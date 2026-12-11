import sharp from 'sharp';
import { outputJsonSchema, SYSTEM_PROMPT, USER_PROMPT } from '../schema.js';
import { httpError, type PreparedFile, type Provider, type ProviderResult, toJsonSchema } from './types.js';

// Το Groq δέχεται μόνο εικόνες (έως 3, 2.048 tokens η καθεμία). Προεπιλογή 2 σελίδες: εκεί είναι
// τα στοιχεία της φόρμας, και 3 σελίδες δεν χωράνε στο δωρεάν όριο των 7.000 tokens/λεπτό.
const MAX_IMAGES = Math.min(3, Math.max(1, Number(process.env.GROQ_MAX_PAGES || 2)));
const MAX_EDGE = 2000;

export async function toImages(file: PreparedFile): Promise<{ images: string[]; skippedPages: number }> {
  if (file.mimeType !== 'application/pdf') return { images: [file.base64], skippedPages: 0 };

  // Lazy import: μόνο το Groq με PDF χρειάζεται rendering.
  const { getDocument, VerbosityLevel } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const { createCanvas } = await import('@napi-rs/canvas');

  const task = getDocument({
    data: new Uint8Array(Buffer.from(file.base64, 'base64')),
    disableFontFace: true,
    verbosity: VerbosityLevel.ERRORS,
  });
  try {
    const doc = await task.promise;
    const images: string[] = [];
    for (let i = 1; i <= Math.min(doc.numPages, MAX_IMAGES); i++) {
      const page = await doc.getPage(i);
      const base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: MAX_EDGE / Math.max(base.width, base.height) });
      const canvas = createCanvas(Math.round(viewport.width), Math.round(viewport.height));
      await page.render({
        canvas: canvas as unknown as HTMLCanvasElement,
        canvasContext: canvas.getContext('2d') as unknown as CanvasRenderingContext2D,
        viewport,
      }).promise;
      const jpeg = await sharp(canvas.toBuffer('image/png')).jpeg({ quality: 85 }).toBuffer();
      images.push(jpeg.toString('base64'));
    }
    return { images, skippedPages: Math.max(0, doc.numPages - MAX_IMAGES) };
  } finally {
    await task.destroy();
  }
}

/** Qwen 3.8 27B στο Groq. Thinking κλειστό εξ ορισμού: η εργασία είναι ανάγνωση, όχι συλλογισμός. */
export function groqProvider(): Provider {
  const model = process.env.GROQ_MODEL || 'qwen/qwen3.8-27b';
  return {
    name: 'groq',
    model,
    isConfigured: () => Boolean(process.env.GROQ_API_KEY),
    async extract(file: PreparedFile, signal: AbortSignal): Promise<ProviderResult> {
      const { images, skippedPages } = await toImages(file);
      const note = skippedPages
        ? `\n(Στάλθηκαν μόνο οι πρώτες ${MAX_IMAGES} σελίδες· παραλείφθηκαν ${skippedPages}.)`
        : '';

      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        signal,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.GROQ_API_KEY ?? ''}` },
        body: JSON.stringify({
          model,
          temperature: 0,
          max_completion_tokens: 2048,
          reasoning_effort: process.env.GROQ_REASONING_EFFORT || 'none',
          response_format: {
            type: 'json_schema',
            json_schema: { name: 'contract_form', schema: toJsonSchema(outputJsonSchema) },
          },
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            {
              role: 'user',
              content: [
                { type: 'text', text: USER_PROMPT + note },
                ...images.map((b64) => ({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${b64}` } })),
              ],
            },
          ],
        }),
      });
      if (!res.ok) throw await httpError(res, 'Groq');

      const data = (await res.json()) as {
        choices: Array<{ message: { content: string | null } }>;
        usage: { prompt_tokens: number; completion_tokens: number; completion_tokens_details?: { reasoning_tokens?: number } };
      };
      const text = data.choices[0]?.message.content;
      if (!text) throw new Error('Groq: κενή απάντηση.');
      return {
        json: JSON.parse(text),
        usage: {
          inputTokens: data.usage.prompt_tokens,
          outputTokens: data.usage.completion_tokens, // περιλαμβάνει ήδη τα reasoning tokens
          thinkingTokens: data.usage.completion_tokens_details?.reasoning_tokens ?? 0,
        },
        model,
      };
    },
  };
}
