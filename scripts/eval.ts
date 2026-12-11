/**
 * Τρέχει την ίδια ροή εξαγωγής με την εφαρμογή πάνω στα samples/*.pdf|jpg|png,
 * συγκρίνει με το samples/expected.json και γράφει results/<provider>__<model>.json.
 *
 *   npm run eval                    # τον πάροχο του LLM_PROVIDER
 *   npm run eval -- --provider all  # gemini, groq, anthropic: όποιον έχει κλειδί
 *   npm run eval -- --provider groq
 *   npm run eval -- --runs 3        # 3 επαναλήψεις ανά αρχείο (σταθερότητα/χρόνος)
 */
import 'dotenv/config';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { extractBill, getProvider } from '../server/src/extract.js';
import { cleanText, normalizePostalCode, normalizeSupplyNumber } from '../server/src/normalize.js';
import { FORM_FIELDS, type FormField } from '../server/src/schema.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv.slice(2);
const argVal = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const which = argVal('provider') ?? process.env.LLM_PROVIDER ?? 'gemini';
const runs = Number(argVal('runs') ?? 1);

type Expected = Record<string, Record<string, unknown>>;

/** Σύγκριση μετά την ίδια κανονικοποίηση που κάνει η εφαρμογή (κεφαλαία, τόνοι, κενά, μορφή παροχής). */
function canon(field: FormField, v: string | null): string | null {
  if (v === null) return null;
  if (field === 'supply_number') return normalizeSupplyNumber(v).value?.replace(/\D/g, '') ?? cleanText(v);
  if (field === 'postal_code') return normalizePostalCode(v) ?? cleanText(v);
  return cleanText(v).replace(/[.\s]/g, '');
}

async function main() {
  const expected = JSON.parse(await readFile(`${root}samples/expected.json`, 'utf8')) as Expected;
  const files = (await readdir(`${root}samples`)).filter((f) => /\.(pdf|jpe?g|png)$/i.test(f)).sort();
  const providers = which === 'all' ? ['gemini', 'groq', 'anthropic'] : [which];

  await mkdir(`${root}results`, { recursive: true });
  for (const name of providers) {
    const provider = getProvider(name);
    if (!provider.isConfigured()) {
      console.warn(`- ${name}: λείπει το κλειδί API, παραλείπεται`);
      continue;
    }
    console.log(`\n== ${name} / ${provider.model} ==`);
    const bills = [];
    for (const file of files) {
      const buf = await readFile(`${root}samples/${file}`);
      for (let run = 1; run <= runs; run++) {
        try {
          const r = await extractBill(buf, { provider: name, fallback: false, maxRateLimitWaitMs: 70_000 });
          const exp = expected[file];
          const fields = Object.fromEntries(FORM_FIELDS.map((k) => [k, r.form[k].value]));
          let correct: Record<string, boolean> | undefined;
          if (exp) {
            const acceptable = (exp._acceptable ?? {}) as Record<string, string[]>;
            correct = Object.fromEntries(
              FORM_FIELDS.map((k) => {
                const options = [exp[k] as string, ...(acceptable[k] ?? [])].map((o) => canon(k, o));
                return [k, options.includes(canon(k, r.form[k].value))];
              }),
            );
          }
          bills.push({
            file,
            run,
            fields,
            expected: exp ? Object.fromEntries(FORM_FIELDS.map((k) => [k, exp[k]])) : null,
            correct,
            confidence: Object.fromEntries(FORM_FIELDS.map((k) => [k, r.form[k].confidence])),
            warnings: r.warnings,
            latency_ms: r.latencyMs,
            tokens: { input: r.usage.inputTokens, output: r.usage.outputTokens, thinking_included_in_output: r.usage.thinkingTokens ?? 0 },
            cost_usd: r.cost ? Number(r.cost.usd.toFixed(6)) : null,
            cost_eur: r.cost ? Number(r.cost.eur.toFixed(6)) : null,
            cost_calculation: r.cost?.calculation ?? 'Το μοντέλο δεν υπάρχει στο pricing.json',
            price_source: r.cost?.priceSource ?? null,
          });
          const ok = correct ? Object.values(correct).filter(Boolean).length : '?';
          console.log(`  ${file} #${run}: ${r.latencyMs} ms, ${r.usage.inputTokens}/${r.usage.outputTokens} tok, €${r.cost?.eur.toFixed(5) ?? '?'}, σωστά ${ok}/5`);
        } catch (err) {
          bills.push({ file, run, error: (err as Error).message });
          console.log(`  ${file} #${run}: ΣΦΑΛΜΑ ${(err as Error).message}`);
        }
      }
    }

    const ok = bills.filter((b) => 'correct' in b && b.correct);
    const fieldTotal = ok.length * FORM_FIELDS.length;
    const fieldCorrect = ok.reduce((s, b) => s + Object.values((b as { correct: Record<string, boolean> }).correct).filter(Boolean).length, 0);
    const lat = bills.flatMap((b) => ('latency_ms' in b ? [b.latency_ms as number] : [])).sort((a, b) => a - b);
    const eur = bills.reduce((s, b) => s + (('cost_eur' in b && (b.cost_eur as number)) || 0), 0);
    const summary = {
      provider: name,
      model: provider.model,
      run_at: new Date().toISOString(),
      bills_processed: bills.length,
      errors: bills.filter((b) => 'error' in b).length,
      field_accuracy: fieldTotal ? `${fieldCorrect}/${fieldTotal} (${((100 * fieldCorrect) / fieldTotal).toFixed(1)}%)` : null,
      bills_fully_correct: ok.filter((b) => Object.values((b as { correct: Record<string, boolean> }).correct).every(Boolean)).length,
      latency_ms: lat.length ? { min: lat[0], median: lat[Math.floor(lat.length / 2)], max: lat[lat.length - 1] } : null,
      total_cost_eur: Number(eur.toFixed(6)),
      avg_cost_eur_per_bill: bills.length ? Number((eur / bills.length).toFixed(6)) : null,
      cost_per_1000_bills_eur: bills.length ? Number(((eur / bills.length) * 1000).toFixed(2)) : null,
    };
    const out = `${root}results/${name}__${provider.model.replace(/[^\w.-]+/g, '-')}.json`;
    await writeFile(out, `${JSON.stringify({ summary, bills }, null, 2)}\n`);
    console.log(`  → ${out}\n  ακρίβεια πεδίων ${summary.field_accuracy}, διάμεσος χρόνος ${summary.latency_ms?.median} ms, €${summary.avg_cost_eur_per_bill}/λογαριασμό`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
