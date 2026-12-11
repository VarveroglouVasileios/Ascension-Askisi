import type { ExtractedField, FormField, ModelOutput } from './schema.js';
import { FORM_FIELDS } from './schema.js';

export interface FieldResult extends ExtractedField {
  /** Προειδοποιήσεις από τους δικούς μας ελέγχους (όχι από το μοντέλο). */
  warnings: string[];
}

export type NormalizedForm = Record<FormField, FieldResult>;

const GREEK_ACCENTS: Record<string, string> = {
  Ά: 'Α', Έ: 'Ε', Ή: 'Η', Ί: 'Ι', Ϊ: 'Ι', Ό: 'Ο', Ύ: 'Υ', Ϋ: 'Υ', Ώ: 'Ω',
};

/** Κεφαλαία, χωρίς τόνους, ένα κενό ανάμεσα στις λέξεις. Έτσι γράφουν οι πάροχοι και ο ΔΕΔΔΗΕ. */
export function cleanText(s: string): string {
  return s
    .normalize('NFC')
    .toLocaleUpperCase('el-GR')
    .replace(/[ΆΈΉΊΪΌΎΫΏ]/g, (c) => GREEK_ACCENTS[c] ?? c)
    .replace(/\s+/g, ' ')
    .replace(/\s*-\s*/g, '-')
    .trim();
}

/**
 * Αριθμός παροχής ΔΕΔΔΗΕ: 1 ψηφίο περιοχής + 8 ψηφία + 2 ψηφία (+ 1 ψηφίο ελέγχου, που δεν το τυπώνουν όλοι).
 * Επιστρέφει την κανονική μορφή "1 00527419-03 6" ή null αν δεν ταιριάζει.
 */
export function normalizeSupplyNumber(raw: string): { value: string | null; hasCheckDigit: boolean } {
  const digits = raw.replace(/\D/g, '');
  if (digits.length !== 11 && digits.length !== 12) return { value: null, hasCheckDigit: false };
  if (digits[0] === '0') return { value: null, hasCheckDigit: false };
  const base = `${digits[0]} ${digits.slice(1, 9)}-${digits.slice(9, 11)}`;
  return digits.length === 12
    ? { value: `${base} ${digits[11]}`, hasCheckDigit: true }
    : { value: base, hasCheckDigit: false };
}

/** ΤΚ: 5 ψηφία, ελληνικό εύρος 10xxx–85xxx. */
export function normalizePostalCode(raw: string): string | null {
  const digits = raw.replace(/\D/g, '');
  if (digits.length !== 5) return null;
  const n = Number(digits);
  return n >= 10000 && n <= 85999 ? digits : null;
}

export function normalizeForm(out: ModelOutput): { form: NormalizedForm; warnings: string[] } {
  const globalWarnings: string[] = [];
  if (!out.is_greek_electricity_bill) {
    globalWarnings.push('Το έγγραφο δεν αναγνωρίστηκε ως ελληνικός λογαριασμός ρεύματος.');
  }

  const form = {} as NormalizedForm;
  for (const key of FORM_FIELDS) {
    const f = out[key];
    const warnings: string[] = [];
    let value = f.value?.trim() ? cleanText(f.value) : null;
    let confidence = f.confidence;

    if (value === null) {
      warnings.push('Δεν βρέθηκε στο έγγραφο, συμπλήρωσέ το χειροκίνητα.');
      confidence = 'low';
    } else if (key === 'supply_number') {
      const n = normalizeSupplyNumber(value);
      if (!n.value) {
        warnings.push('Δεν έχει τη μορφή αριθμού παροχής ΔΕΔΔΗΕ (11-12 ψηφία). Έλεγξέ τον.');
        confidence = 'low';
      } else {
        value = n.value;
        if (!n.hasCheckDigit) warnings.push('Ο λογαριασμός δεν τυπώνει ψηφίο ελέγχου (12ο ψηφίο).');
      }
    } else if (key === 'postal_code') {
      const pc = normalizePostalCode(value);
      if (!pc) {
        warnings.push('Ο ΤΚ πρέπει να είναι 5 ψηφία (10000-85999).');
        confidence = 'low';
      } else value = pc;
    } else if (key === 'street') {
      if (!/\d/.test(value)) {
        warnings.push('Λείπει ο αριθμός της οδού.');
        if (confidence === 'high') confidence = 'medium';
      }
    }

    form[key] = { value, evidence: f.evidence, confidence, warnings };
  }

  if (out.supply_address_differs_from_mailing) {
    globalWarnings.push(
      `Η διεύθυνση παροχής διαφέρει από τη διεύθυνση αλληλογραφίας${out.mailing_address ? ` (${cleanText(out.mailing_address)})` : ''}. Στη φόρμα μπήκε η διεύθυνση παροχής.`,
    );
  }
  globalWarnings.push(...out.notes.filter((n) => n.trim()));
  return { form, warnings: globalWarnings };
}
