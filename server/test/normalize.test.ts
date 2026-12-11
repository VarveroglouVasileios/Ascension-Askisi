import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanText, normalizeForm, normalizePostalCode, normalizeSupplyNumber } from '../src/normalize.js';
import { sniffType } from '../src/prepare.js';
import { toJsonSchema } from '../src/providers/types.js';
import { outputJsonSchema, type ModelOutput } from '../src/schema.js';

test('αριθμός παροχής: όλες οι μορφές των 3 δειγμάτων', () => {
  assert.deepEqual(normalizeSupplyNumber('1 00527419-03 6'), { value: '1 00527419-03 6', hasCheckDigit: true });
  assert.deepEqual(normalizeSupplyNumber('1-07214837-09'), { value: '1 07214837-09', hasCheckDigit: false });
  assert.deepEqual(normalizeSupplyNumber('221849307-02 5'), { value: '2 21849307-02 5', hasCheckDigit: true });
});

test('αριθμός παροχής: απορρίπτει RF κωδικό πληρωμής και αριθμό λογαριασμού', () => {
  assert.equal(normalizeSupplyNumber('RF149077380003000274813').value, null);
  assert.equal(normalizeSupplyNumber('1503827716').value, null);
  assert.equal(normalizeSupplyNumber('0 12345678-90 1').value, null);
});

test('ΤΚ', () => {
  assert.equal(normalizePostalCode('113 62'), '11362');
  assert.equal(normalizePostalCode('5513'), null);
  assert.equal(normalizePostalCode('99999'), null);
});

test('cleanText: τόνοι, κεφαλαία, κενά', () => {
  assert.equal(cleanText('  Καλαμαριά '), 'ΚΑΛΑΜΑΡΙΑ');
  assert.equal(cleanText('Ανδρέας - Κωνσταντίνος'), 'ΑΝΔΡΕΑΣ-ΚΩΝΣΤΑΝΤΙΝΟΣ');
});

test('sniffType από magic bytes', () => {
  assert.equal(sniffType(Buffer.from('%PDF-1.7')), 'pdf');
  assert.equal(sniffType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'jpeg');
  assert.equal(sniffType(Buffer.from('<html>')), null);
});

test('toJsonSchema: nullable → ["string","null"]', () => {
  const s = toJsonSchema(outputJsonSchema) as { properties: { provider_name: { type: unknown } } };
  assert.deepEqual(s.properties.provider_name.type, ['string', 'null']);
});

test('normalizeForm: προειδοποίηση για διαφορετική διεύθυνση αλληλογραφίας και κενά πεδία', () => {
  const f = (value: string | null) => ({ value, evidence: 'x', confidence: 'high' as const });
  const out: ModelOutput = {
    is_greek_electricity_bill: true,
    provider_name: 'nrg',
    holder_name: f('Καραγιάννη Μαρία'),
    street: f('ΣΜΥΡΝΗΣ 22'),
    postal_code: f('13561'),
    city: f(null),
    supply_number: f('1-07214837-09'),
    mailing_address: 'ΣΜΥΡΝΗΣ 14 13561 ΑΓ.ΑΝΑΡΓΥΡΟΙ',
    supply_address_differs_from_mailing: true,
    notes: [],
  };
  const { form, warnings } = normalizeForm(out);
  assert.equal(form.holder_name.value, 'ΚΑΡΑΓΙΑΝΝΗ ΜΑΡΙΑ');
  assert.equal(form.city.confidence, 'low');
  assert.equal(form.supply_number.value, '1 07214837-09');
  assert.ok(warnings.some((w) => w.includes('ΣΜΥΡΝΗΣ 14')));
});

test('Groq: το PDF γίνεται μία εικόνα ανά σελίδα (προεπιλογή έως 2)', async () => {
  const { readFileSync } = await import('node:fs');
  const { toImages } = await import('../src/providers/groq.js');
  for (const [file, pages, skipped] of [['logariasmos_1.pdf', 2, 0], ['logariasmos_3.pdf', 2, 1]] as const) {
    const base64 = readFileSync(new URL(`../../samples/${file}`, import.meta.url)).toString('base64');
    const { images, skippedPages } = await toImages({ mimeType: 'application/pdf', base64 });
    assert.equal(images.length, pages);
    assert.equal(skippedPages, skipped);
    assert.equal(Buffer.from(images[0], 'base64')[0], 0xff); // JPEG
  }
});
