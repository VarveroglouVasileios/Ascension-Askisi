import { outputJsonSchema, SYSTEM_PROMPT, USER_PROMPT } from '../schema.js';
import { httpError, type PreparedFile, type Provider, type ProviderResult } from './types.js';

/** Το responseSchema του Gemini θέλει τύπους με κεφαλαία (OpenAPI subset). */
function toGeminiSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(toGeminiSchema);
  if (node && typeof node === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      if (k === 'type' && typeof v === 'string') out.type = v.toUpperCase();
      else out[k] = toGeminiSchema(v);
    }
    return out;
  }
  return node;
}

/**
 * Gemini μέσω generateContent. Το PDF/η εικόνα πάει inline (base64, όριο ~20MB ανά αίτημα).
 * Η έξοδος είναι JSON με responseSchema.
 */
export function geminiProvider(): Provider {
  const model = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
  return {
    name: 'gemini',
    model,
    isConfigured: () => Boolean(process.env.GEMINI_API_KEY),
    async extract(file: PreparedFile, signal: AbortSignal): Promise<ProviderResult> {
      const generationConfig: Record<string, unknown> = {
        temperature: 0,
        maxOutputTokens: 2048,
        responseMimeType: 'application/json',
        responseSchema: toGeminiSchema(outputJsonSchema),
      };
      if (process.env.GEMINI_THINKING_BUDGET !== undefined) {
        generationConfig.thinkingConfig = { thinkingBudget: Number(process.env.GEMINI_THINKING_BUDGET) };
      }

      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
        {
          method: 'POST',
          signal,
          headers: { 'content-type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY ?? '' },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
            contents: [
              {
                role: 'user',
                parts: [{ inlineData: { mimeType: file.mimeType, data: file.base64 } }, { text: USER_PROMPT }],
              },
            ],
            generationConfig,
          }),
        },
      );
      if (!res.ok) throw await httpError(res, 'Gemini');

      const data = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> }; finishReason?: string }>;
        usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
      };
      const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
      if (!text) throw new Error(`Gemini: κενή απάντηση (finishReason=${data.candidates?.[0]?.finishReason ?? '?'}).`);

      const u = data.usageMetadata ?? {};
      const thinking = u.thoughtsTokenCount ?? 0;
      return {
        json: JSON.parse(text),
        usage: {
          inputTokens: u.promptTokenCount ?? 0,
          // Τα thinking tokens χρεώνονται ως output.
          outputTokens: (u.candidatesTokenCount ?? 0) + thinking,
          thinkingTokens: thinking,
        },
        model,
      };
    },
  };
}
