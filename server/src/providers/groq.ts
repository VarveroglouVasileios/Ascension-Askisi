import sharp from 'sharp';
import { outputJsonSchema, SYSTEM_PROMPT, USER_PROMPT } from '../schema.js';
import { httpError, type PreparedFile, type Provider, type ProviderResult, toJsonSchema } from './types.js';

/**
 * Το Qwen 3.8 27B στο Groq δέχεται έως 3 εικόνες ανά αίτημα και καμία PDF. Κάθε εικόνα = 2.048 tokens.
 * Προεπιλογή 2 σελίδες: τα στοιχεία της φόρμας είναι στις 2 πρώτες σελίδες των ελληνικών λογαριασμών,
 * και 3 σελίδες (~7.000 tokens) δεν χωράνε στο όριο 7.000 tokens/λεπτό του δωρεάν πλάνου.
 */
const MAX_IMAGES = Math.min(3, Math.max(1, Number(process.env.GROQ_MAX_PAGES || 2)));
const MAX_EDGE = 2000;

/** PDF → εικόνες JPEG, μία ανά σελίδα (έως 3). Οι εικόνες περνάνε όπως είναι. */
export async function toImages(file: PreparedFile): Promise<{ images: string[]; skippedPages: number }> {
  if (file.mimeType !== 'application/pdf') return { images: [file.base64], skippedPages: 0 };

  // Φορτώνεται μόνο όταν χρειάζεται (Groq + PDF): οι άλλοι πάροχοι δεν εξαρτώνται από το mupdf.
  const mupdf = await import('mupdf');

  const doc = mupdf.Document.openDocument(Buffer.from(file.base64, 'base64'), 'application/pdf');
  const pages = doc.countPages();
  const images: string[] = [];
  for (let i = 0; i < Math.min(pages, MAX_IMAGES); i++) {
    const page = doc.loadPage(i);
    const [x0, y0, x1, y1] = page.getBounds();
    // Κλίμακα ώστε η μεγάλη πλευρά να βγει ~2000px (≈170 dpi σε A4): διαβάζονται τα μικρά ψηφία.
    const scale = MAX_EDGE / Math.max(x1 - x0, y1 - y0);
    const png = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, true).asPNG();
    const jpeg = await sharp(Buffer.from(png)).jpeg({ quality: 85 }).toBuffer();
    images.push(jpeg.toString('base64'));
  }
  return { images, skippedPages: Math.max(0, pages - MAX_IMAGES) };
}

/**
 * Qwen 3.8 27B στο Groq (OpenAI-compatible API). Κύριο πλεονέκτημα: ταχύτητα.
 * Thinking κλειστό εξ ορισμού (reasoning_effort=none): η εργασία είναι ανάγνωση, όχι συλλογισμός.
 */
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
          // Στο Groq τα reasoning tokens περιλαμβάνονται ήδη στα completion_tokens.
          outputTokens: data.usage.completion_tokens,
          thinkingTokens: data.usage.completion_tokens_details?.reasoning_tokens ?? 0,
        },
        model,
      };
    },
  };
}
