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
app.use(express.json({ limit: '100kb' }));

// Το αρχείο μένει μόνο στη μνήμη για όσο διαρκεί το αίτημα: δεν γράφεται στον δίσκο.
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 } });

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    provider: process.env.LLM_PROVIDER || 'gemini',
    anthropic: Boolean(process.env.ANTHROPIC_API_KEY),
    gemini: Boolean(process.env.GEMINI_API_KEY),
    groq: Boolean(process.env.GROQ_API_KEY),
  });
});

app.post('/api/extract', upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Ανέβασε ένα αρχείο (πεδίο "file").' });
  try {
    const result = await extractBill(req.file.buffer);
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
    console.error(JSON.stringify({ evt: 'extract_failed', error: e.message }));
    res.status(502).json({ error: 'Δεν μπόρεσα να διαβάσω τον λογαριασμό. Συμπλήρωσε τη φόρμα χειροκίνητα.' });
  }
});

const submissionSchema = z.object({
  holder_name: z.string().trim().min(3, 'Συμπλήρωσε το ονοματεπώνυμο'),
  street: z.string().trim().min(3, 'Συμπλήρωσε τη διεύθυνση').regex(/\d/, 'Η διεύθυνση θέλει αριθμό'),
  postal_code: z.string().refine((v) => normalizePostalCode(v) !== null, 'Ο ΤΚ πρέπει να είναι 5 ψηφία'),
  city: z.string().trim().min(2, 'Συμπλήρωσε την πόλη/περιοχή'),
  supply_number: z.string().refine((v) => normalizeSupplyNumber(v).value !== null, 'Μη έγκυρος αριθμός παροχής'),
  /** Τι είχε προτείνει το μοντέλο: κρατάμε τη διαφορά ως μέτρο ακρίβειας στην παραγωγή. */
  extracted: z.record(z.string(), z.string().nullable()).optional(),
  meta: z.object({ provider: z.string(), model: z.string(), latencyMs: z.number() }).partial().optional(),
});

app.post('/api/submit', async (req, res) => {
  const parsed = submissionSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Η φόρμα έχει λάθη.', issues: parsed.error.issues.map((i) => ({ field: i.path[0], message: i.message })) });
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

  // Στο demo η "υποβολή" γράφεται σε JSONL. Στην παραγωγή εδώ καλείται το CRM/σύστημα συμβάσεων.
  const dataDir = fileURLToPath(new URL('../../data/', import.meta.url));
  await mkdir(dataDir, { recursive: true });
  const record = { submittedAt: new Date().toISOString(), form, correctedFields: corrected, meta: d.meta };
  await appendFile(`${dataDir}submissions.jsonl`, `${JSON.stringify(record)}\n`);
  res.json({ ok: true, form, correctedFields: corrected });
});

// Παραγωγή: σερβίρει το build του Vue.
const webDist = fileURLToPath(new URL('../../web/dist/', import.meta.url));
if (existsSync(webDist)) {
  app.use(express.static(webDist));
  app.get('*', (_req, res) => res.sendFile(`${webDist}index.html`));
}

app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const tooBig = (err as { code?: string }).code === 'LIMIT_FILE_SIZE';
  res.status(tooBig ? 413 : 500).json({ error: tooBig ? 'Το αρχείο είναι πάνω από 15MB.' : 'Σφάλμα διακομιστή.' });
});

const port = Number(process.env.PORT || 3000);
app.listen(port, () => console.log(`API στο http://localhost:${port}`));
