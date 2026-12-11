import 'dotenv/config';
import { appendFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import express from 'express';
import multer from 'multer';
import { z } from 'zod';
import { extractBill } from './extract.js';
import { cleanText, normalizePostalCode, normalizeSupplyNumber } from './normalize.js';
import { MAX_UPLOAD_BYTES, UserInputError } from './prepare.js';

const app = express();
app.disable('x-powered-by');
if (process.env.TRUST_PROXY) app.set('trust proxy', process.env.TRUST_PROXY);

app.use((_req, res, next) => {
  res.set({
    'Content-Security-Policy':
      "default-src 'self'; img-src 'self' blob:; frame-src blob:; object-src blob:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Opener-Policy': 'same-origin',
  });
  next();
});
app.use(express.json({ limit: '50kb' }));

/** Απλό όριο αιτημάτων ανά IP: κάθε εξαγωγή κοστίζει κλήση σε LLM. */
function rateLimit(max: number, windowMs: number): express.RequestHandler {
  const hits = new Map<string, { count: number; resetAt: number }>();
  return (req, res, next) => {
    const now = Date.now();
    const key = req.ip ?? 'unknown';
    const entry = hits.get(key);
    if (!entry || entry.resetAt < now) {
      if (hits.size > 10_000) hits.clear();
      hits.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }
    if (++entry.count > max) {
      res.set('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)));
      return res.status(429).json({ error: 'Πολλά αιτήματα. Δοκίμασε ξανά σε λίγο.' });
    }
    next();
  };
}

// Το αρχείο μένει μόνο στη μνήμη για όσο διαρκεί το αίτημα.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 5, fieldSize: 1024 },
});

app.get('/api/health', (_req, res) => res.json({ ok: true }));

app.post('/api/extract', rateLimit(20, 60_000), upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Ανέβασε ένα αρχείο (πεδίο "file").' });
  try {
    const result = await extractBill(req.file.buffer);
    // Στα logs μόνο μετρικές, ποτέ τιμές πεδίων (προσωπικά δεδομένα).
    console.log(
      JSON.stringify({
        evt: 'extract',
        provider: result.provider,
        model: result.model,
        latencyMs: result.latencyMs,
        inTok: result.usage.inputTokens,
        outTok: result.usage.outputTokens,
        eur: result.cost?.eur,
        lowConfidence: Object.values(result.form).filter((f) => f.confidence === 'low').length,
      }),
    );
    res.json(result);
  } catch (err) {
    const e = err as Error;
    if (e instanceof UserInputError) return res.status(400).json({ error: e.message });
    console.error(JSON.stringify({ evt: 'extract_failed', error: e.message.slice(0, 300) }));
    res.status(502).json({ error: 'Δεν μπόρεσα να διαβάσω τον λογαριασμό. Συμπλήρωσε τη φόρμα χειροκίνητα.' });
  }
});

const text = (max: number) => z.string().trim().max(max);
const submissionSchema = z.object({
  holder_name: text(150).min(3, 'Συμπλήρωσε το ονοματεπώνυμο'),
  street: text(150).min(3, 'Συμπλήρωσε τη διεύθυνση').regex(/\d/, 'Η διεύθυνση θέλει αριθμό'),
  postal_code: text(10).refine((v) => normalizePostalCode(v) !== null, 'Ο ΤΚ πρέπει να είναι 5 ψηφία'),
  city: text(100).min(2, 'Συμπλήρωσε την πόλη/περιοχή'),
  supply_number: text(30).refine((v) => normalizeSupplyNumber(v).value !== null, 'Μη έγκυρος αριθμός παροχής'),
  // Η πρόταση του μοντέλου: η διαφορά από την τελική φόρμα μετράει την ακρίβεια στην παραγωγή.
  extracted: z.record(z.string().max(30), text(150).nullable()).optional(),
  meta: z.object({ provider: text(30), model: text(60), latencyMs: z.number() }).partial().optional(),
});

app.post('/api/submit', rateLimit(30, 60_000), async (req, res) => {
  const parsed = submissionSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: 'Η φόρμα έχει λάθη.',
      issues: parsed.error.issues.map((i) => ({ field: i.path[0], message: i.message })),
    });
  }
  const d = parsed.data;
  const form = {
    holder_name: cleanText(d.holder_name),
    street: cleanText(d.street),
    postal_code: normalizePostalCode(d.postal_code)!,
    city: cleanText(d.city),
    supply_number: normalizeSupplyNumber(d.supply_number).value!,
  };
  const corrected = d.extracted
    ? Object.keys(form).filter((k) => (d.extracted?.[k] ?? null) !== form[k as keyof typeof form])
    : [];

  // Demo: η υποβολή γράφεται τοπικά. Στην παραγωγή εδώ καλείται το σύστημα συμβάσεων.
  const dataDir = fileURLToPath(new URL('../../data/', import.meta.url));
  await mkdir(dataDir, { recursive: true });
  const record = { submittedAt: new Date().toISOString(), form, correctedFields: corrected, meta: d.meta };
  await appendFile(`${dataDir}submissions.jsonl`, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  res.json({ ok: true, form, correctedFields: corrected });
});

const webDist = fileURLToPath(new URL('../../web/dist/', import.meta.url));
if (existsSync(webDist)) {
  app.use(express.static(webDist));
  app.get('*', (_req, res) => res.sendFile(`${webDist}index.html`));
}

app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const code = (err as { code?: string }).code;
  if (code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'Το αρχείο είναι πάνω από 15MB.' });
  if (code?.startsWith('LIMIT_') || err.name === 'MulterError' || (err as { type?: string }).type === 'entity.too.large') {
    return res.status(400).json({ error: 'Μη έγκυρο αίτημα.' });
  }
  console.error(JSON.stringify({ evt: 'server_error', error: err.message.slice(0, 300) }));
  res.status(500).json({ error: 'Σφάλμα διακομιστή.' });
});

// Εξ ορισμού μόνο τοπικά: αλλιώς όποιος είναι στο ίδιο δίκτυο ξοδεύει τα κλειδιά API.
const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 3000);
app.listen(port, host, () => console.log(`API στο http://${host}:${port}`));
