import { z } from 'zod';

/** Τα πεδία της φόρμας σύμβασης. */
export const FORM_FIELDS = ['holder_name', 'street', 'postal_code', 'city', 'supply_number'] as const;
export type FormField = (typeof FORM_FIELDS)[number];

export const FIELD_LABELS: Record<FormField, string> = {
  holder_name: 'Ονοματεπώνυμο',
  street: 'Διεύθυνση (οδός και αριθμός)',
  postal_code: 'ΤΚ',
  city: 'Πόλη / Περιοχή',
  supply_number: 'Αριθμός παροχής',
};

const fieldSchema = z.object({
  value: z.string().nullable(),
  /** Η ετικέτα/το σημείο του λογαριασμού απ' όπου βγήκε η τιμή, όπως είναι τυπωμένο. */
  evidence: z.string().nullable(),
  confidence: z.enum(['high', 'medium', 'low']),
});
export type ExtractedField = z.infer<typeof fieldSchema>;

/** Αυτό που πρέπει να επιστρέψει το μοντέλο. Το ελέγχουμε με zod πριν το εμπιστευτούμε. */
export const modelOutputSchema = z.object({
  is_greek_electricity_bill: z.boolean(),
  provider_name: z.string().nullable(),
  holder_name: fieldSchema,
  street: fieldSchema,
  postal_code: fieldSchema,
  city: fieldSchema,
  supply_number: fieldSchema,
  mailing_address: z.string().nullable(),
  supply_address_differs_from_mailing: z.boolean(),
  notes: z.array(z.string()),
});
export type ModelOutput = z.infer<typeof modelOutputSchema>;

/**
 * Το ίδιο σχήμα σε JSON Schema, για structured output.
 * Το κρατάμε απλό (χωρίς anyOf) ώστε να το δέχονται και Anthropic tools και Gemini responseSchema.
 */
const fieldJson = {
  type: 'object',
  properties: {
    value: { type: 'string', nullable: true, description: 'Η τιμή όπως είναι τυπωμένη (κεφαλαία, χωρίς τόνους). null αν δεν υπάρχει.' },
    evidence: { type: 'string', nullable: true, description: 'Η ετικέτα του λογαριασμού δίπλα στην τιμή, π.χ. "Διεύθυνση Παροχής", "Δ/νση Μετρητή", "Αρ. Παροχής".' },
    confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
  },
  required: ['value', 'evidence', 'confidence'],
} as const;

export const outputJsonSchema = {
  type: 'object',
  properties: {
    is_greek_electricity_bill: { type: 'boolean' },
    provider_name: { type: 'string', nullable: true, description: 'Πάροχος/προμηθευτής, π.χ. ΔΕΗ, nrg, Protergia, Ήρων, Elpedison, Ζενίθ.' },
    holder_name: fieldJson,
    street: fieldJson,
    postal_code: fieldJson,
    city: fieldJson,
    supply_number: fieldJson,
    mailing_address: { type: 'string', nullable: true, description: 'Η διεύθυνση αποστολής/αλληλογραφίας όπως είναι στο παράθυρο του φακέλου.' },
    supply_address_differs_from_mailing: { type: 'boolean' },
    notes: { type: 'array', items: { type: 'string' }, description: 'Σύντομες σημειώσεις για ασάφειες. Κενό αν δεν υπάρχουν.' },
  },
  required: [
    'is_greek_electricity_bill',
    'provider_name',
    'holder_name',
    'street',
    'postal_code',
    'city',
    'supply_number',
    'mailing_address',
    'supply_address_differs_from_mailing',
    'notes',
  ],
} as const;

export const SYSTEM_PROMPT = `You extract data from Greek residential/business electricity bills (λογαριασμοί ρεύματος) of ANY Greek supplier (ΔΕΗ, Ήρων, nrg, Protergia, Elpedison, Ζενίθ, Volton, Watt+Volt, ΦΥΣΙΚΟ ΑΕΡΙΟ, etc.).
The data fills a form used to sign a NEW electricity contract for the SUPPLY POINT (παροχή) this bill is about.

Return exactly these fields:
1. holder_name: the account holder (δικαιούχος/πελάτης) exactly as printed, usually "ΕΠΩΝΥΜΟ ΟΝΟΜΑ". Never the supplier's name, never a legal representative.
2. street: street name and number of the SUPPLY address (the property), e.g. "ΛΕΥΚΑΔΟΣ 27".
3. postal_code: 5-digit ΤΚ of the SUPPLY address.
4. city: town/area (πόλη/δήμος/περιοχή) of the SUPPLY address, nominative case, as printed.
5. supply_number: Αριθμός Παροχής (ΔΕΔΔΗΕ), copied digit by digit with its original spacing/dashes.

Critical rules:
- The supply address is labelled e.g. "Διεύθυνση Παροχής", "Διεύθυνση ακινήτου", "Δ/νση Μετρητή", "Τόπος παροχής", "Στοιχεία παροχής".
  The address in the envelope window is the MAILING address (αλληλογραφία) and can differ (different number, street, or town).
  Always prefer the labelled supply address. Use the mailing address only if no supply address is printed anywhere, and then set confidence "low" and add a note.
- If the supply address gives only a regional unit in genitive (e.g. "55134 ΘΕΣΣΑΛΟΝΙΚΗΣ") but the same bill names a more specific municipality for the same ΤΚ (mailing address with the same ΤΚ, or "ΔΗΜΟΣ ..." in municipal charges), use that municipality in nominative (e.g. "ΚΑΛΑΜΑΡΙΑ"), set city confidence to "medium" and add a note.
- Supply number: Greek supply numbers look like "1 00527419-03 6" (region digit, 8 digits, 2 digits, optional check digit). Do NOT confuse with: κωδικός ηλεκτρονικής πληρωμής (starts with RF), αριθμός/Α/Α λογαριασμού, λογαριασμός συμβολαίου, κωδικός πελάτη/εταίρου, αριθμός μετρητή, ΑΦΜ, barcode digits.
  Copy exactly what is printed; do not invent a missing check digit.
- Read every page. Values may be on page 2+ (e.g. "Τα στοιχεία σας").
- Write values in Greek capitals without accents, as printed. Do not translate or transliterate. Do not guess: if a value is not on the document, return null with confidence "low".
- confidence: "high" = clearly printed with an explicit label; "medium" = inferred from context or partly unreadable; "low" = guessed/missing.
- evidence: the printed label next to the value (short).
- Write every note in Greek, short, for the clerk who checks the form.
  Do not add a note about the supply address differing from the mailing address: report that only with supply_address_differs_from_mailing.
- If the document is not a Greek electricity bill, set is_greek_electricity_bill=false and all values null.`;

export const USER_PROMPT = 'Εξήγαγε τα στοιχεία της φόρμας από αυτόν τον λογαριασμό ρεύματος.';
