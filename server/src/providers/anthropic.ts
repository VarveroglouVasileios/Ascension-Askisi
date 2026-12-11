import { outputJsonSchema, SYSTEM_PROMPT, USER_PROMPT } from '../schema.js';
import { httpError, type PreparedFile, type Provider, type ProviderResult, toJsonSchema } from './types.js';

const TOOL_NAME = 'fill_contract_form';

/**
 * Claude μέσω Messages API. Το PDF πάει ως `document` (το μοντέλο βλέπει κάθε σελίδα ως εικόνα),
 * οι φωτογραφίες ως `image`. Η έξοδος είναι υποχρεωτικά κλήση εργαλείου με JSON schema.
 */
export function anthropicProvider(): Provider {
  const model = process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5';
  return {
    name: 'anthropic',
    model,
    isConfigured: () => Boolean(process.env.ANTHROPIC_API_KEY),
    async extract(file: PreparedFile, signal: AbortSignal): Promise<ProviderResult> {
      const source = { type: 'base64', media_type: file.mimeType, data: file.base64 };
      const fileBlock = file.mimeType === 'application/pdf' ? { type: 'document', source } : { type: 'image', source };

      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        signal,
        headers: {
          'content-type': 'application/json',
          'x-api-key': process.env.ANTHROPIC_API_KEY ?? '',
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model,
          max_tokens: 1024,
          temperature: 0,
          system: SYSTEM_PROMPT,
          tools: [
            {
              name: TOOL_NAME,
              description: 'Συμπληρώνει τη φόρμα σύμβασης με τα στοιχεία του λογαριασμού.',
              input_schema: toJsonSchema(outputJsonSchema),
            },
          ],
          tool_choice: { type: 'tool', name: TOOL_NAME },
          messages: [{ role: 'user', content: [fileBlock, { type: 'text', text: USER_PROMPT }] }],
        }),
      });
      if (!res.ok) throw await httpError(res, 'Anthropic');

      const data = (await res.json()) as {
        content: Array<{ type: string; name?: string; input?: unknown }>;
        usage: { input_tokens: number; output_tokens: number };
        model: string;
      };
      const toolUse = data.content.find((c) => c.type === 'tool_use' && c.name === TOOL_NAME);
      if (!toolUse) throw new Error('Anthropic: το μοντέλο δεν επέστρεψε δομημένη απάντηση.');
      return {
        json: toolUse.input,
        usage: { inputTokens: data.usage.input_tokens, outputTokens: data.usage.output_tokens },
        model,
      };
    },
  };
}
