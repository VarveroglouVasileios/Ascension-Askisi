import type { Usage } from '../pricing.js';

export interface PreparedFile {
  mimeType: 'application/pdf' | 'image/jpeg' | 'image/png';
  base64: string;
}

export interface ProviderResult {
  /** Το JSON που επέστρεψε το μοντέλο (χωρίς έλεγχο ακόμα). */
  json: unknown;
  usage: Usage;
  model: string;
}

export interface Provider {
  name: 'anthropic' | 'gemini' | 'groq';
  model: string;
  isConfigured(): boolean;
  extract(file: PreparedFile, signal: AbortSignal): Promise<ProviderResult>;
}

/** Σφάλμα που αξίζει retry/fallback (timeout, 429, 5xx). */
export class RetryableError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    /** Πόσο ζητάει ο πάροχος να περιμένουμε (429), αν το λέει. */
    public readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

/** Μετατρέπει `nullable: true` (OpenAPI) σε `type: [T, "null"]` (JSON Schema). */
export function toJsonSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(toJsonSchema);
  if (node && typeof node === 'object') {
    const { nullable, ...rest } = node as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rest)) out[k] = toJsonSchema(v);
    if (nullable && typeof out.type === 'string') out.type = [out.type, 'null'];
    return out;
  }
  return node;
}

export async function httpError(res: Response, provider: string): Promise<Error> {
  const body = (await res.text()).slice(0, 500);
  const msg = `${provider} HTTP ${res.status}: ${body}`;
  if (res.status !== 429 && res.status < 500) return new Error(msg);
  // Header retry-after (δευτ.) ή κείμενο τύπου "try again in 41.27s" (Groq).
  const header = Number(res.headers.get('retry-after'));
  const inText = /try again in ([\d.]+)s/i.exec(body)?.[1];
  const seconds = Number.isFinite(header) && header > 0 ? header : inText ? Number(inText) : undefined;
  return new RetryableError(msg, res.status, seconds ? Math.ceil(seconds * 1000) : undefined);
}
