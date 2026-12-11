import { normalizeForm, type NormalizedForm } from './normalize.js';
import { computeCost, type Cost, type Usage } from './pricing.js';
import { prepareFile } from './prepare.js';
import { anthropicProvider } from './providers/anthropic.js';
import { geminiProvider } from './providers/gemini.js';
import { groqProvider } from './providers/groq.js';
import { type Provider, RetryableError } from './providers/types.js';
import { modelOutputSchema } from './schema.js';

export interface ExtractionResult {
  form: NormalizedForm;
  warnings: string[];
  provider: string;
  model: string;
  latencyMs: number;
  usage: Usage;
  cost: Cost | null;
  attempts: Array<{ provider: string; model: string; error?: string; latencyMs: number }>;
}

export function getProvider(name: string): Provider {
  if (name === 'anthropic') return anthropicProvider();
  if (name === 'gemini') return geminiProvider();
  if (name === 'groq') return groqProvider();
  throw new Error(`Άγνωστος πάροχος: ${name}`);
}

function providerChain(primary?: string): Provider[] {
  const first = getProvider(primary || process.env.LLM_PROVIDER || 'gemini');
  const chain = [first];
  if (process.env.LLM_FALLBACK !== 'false') {
    // Fallback: όποιος άλλος πάροχος έχει κλειδί, με τη σειρά gemini → groq → anthropic.
    for (const name of ['gemini', 'groq', 'anthropic'] as const) {
      if (name === first.name) continue;
      const p = getProvider(name);
      if (p.isConfigured()) chain.push(p);
    }
  }
  return chain;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Ροή: προετοιμασία αρχείου → κλήση μοντέλου (με timeout) → έλεγχος σχήματος (zod) → κανονικοποίηση.
 * Σε timeout/429/5xx/άκυρο JSON: έως 3 προσπάθειες στον ίδιο πάροχο (αναμονή 2 και 4 δευτ.), μετά fallback.
 */
const MAX_ATTEMPTS = 3;

export async function extractBill(
  buf: Buffer,
  opts: {
    provider?: string;
    fallback?: boolean;
    /** Μέγιστη αναμονή όταν ο πάροχος λέει «ξαναδοκίμασε σε Χ δευτ.». 0 στην εφαρμογή: πάμε στον επόμενο πάροχο. */
    maxRateLimitWaitMs?: number;
  } = {},
): Promise<ExtractionResult> {
  const file = await prepareFile(buf);
  const timeoutMs = Number(process.env.LLM_TIMEOUT_MS || 45_000);
  const chain = opts.fallback === false ? providerChain(opts.provider).slice(0, 1) : providerChain(opts.provider);
  const attempts: ExtractionResult['attempts'] = [];

  for (const provider of chain) {
    if (!provider.isConfigured()) {
      attempts.push({ provider: provider.name, model: provider.model, error: 'Λείπει το κλειδί API', latencyMs: 0 });
      continue;
    }
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const started = performance.now();
      try {
        const r = await provider.extract(file, AbortSignal.timeout(timeoutMs));
        const latencyMs = Math.round(performance.now() - started);
        const parsed = modelOutputSchema.safeParse(r.json);
        if (!parsed.success) throw new RetryableError(`Άκυρο JSON από το μοντέλο: ${parsed.error.issues[0]?.message}`);

        const { form, warnings } = normalizeForm(parsed.data);
        attempts.push({ provider: provider.name, model: r.model, latencyMs });
        return {
          form,
          warnings,
          provider: provider.name,
          model: r.model,
          latencyMs,
          usage: r.usage,
          cost: computeCost(r.model, r.usage),
          attempts,
        };
      } catch (err) {
        const latencyMs = Math.round(performance.now() - started);
        const e = err as Error;
        const retryable = e instanceof RetryableError || e.name === 'TimeoutError' || e.name === 'AbortError';
        attempts.push({ provider: provider.name, model: provider.model, error: e.message, latencyMs });
        if (!retryable || attempt === MAX_ATTEMPTS) break; // π.χ. 400/401/413: δεν βοηθάει νέα προσπάθεια
        const wait = e instanceof RetryableError ? e.retryAfterMs : undefined;
        if (wait !== undefined && wait > 4000) {
          // Ο πάροχος ζητάει μεγάλη αναμονή (όριο ανά λεπτό). Στην εφαρμογή δεν κρατάμε τον χρήστη: επόμενος πάροχος.
          if (wait > (opts.maxRateLimitWaitMs ?? 0)) break;
          await sleep(wait + 500);
        } else {
          await sleep(2000 * attempt);
        }
      }
    }
  }
  const detail = attempts.map((a) => `${a.provider}: ${a.error}`).join(' | ');
  throw new Error(`Η εξαγωγή απέτυχε. ${detail}`);
}
