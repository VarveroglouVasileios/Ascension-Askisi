<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref } from 'vue';

type Field = 'holder_name' | 'street' | 'postal_code' | 'city' | 'supply_number';
type Confidence = 'high' | 'medium' | 'low';

interface FieldResult {
  value: string | null;
  evidence: string | null;
  confidence: Confidence;
  warnings: string[];
}
interface ExtractResponse {
  form: Record<Field, FieldResult>;
  warnings: string[];
  provider: string;
  model: string;
  latencyMs: number;
  usage: { inputTokens: number; outputTokens: number };
  cost: { eur: number; calculation: string } | null;
}

const FIELDS: Array<{ key: Field; label: string; hint: string }> = [
  { key: 'holder_name', label: 'Ονοματεπώνυμο', hint: 'του δικαιούχου του λογαριασμού' },
  { key: 'street', label: 'Διεύθυνση', hint: 'οδός και αριθμός της παροχής' },
  { key: 'postal_code', label: 'ΤΚ', hint: '5 ψηφία' },
  { key: 'city', label: 'Πόλη / Περιοχή', hint: '' },
  { key: 'supply_number', label: 'Αριθμός παροχής', hint: 'π.χ. 1 00527419-03 6' },
];

const form = reactive<Record<Field, string>>({ holder_name: '', street: '', postal_code: '', city: '', supply_number: '' });
const result = ref<ExtractResponse | null>(null);
const fileUrl = ref<string | null>(null);
const fileType = ref('');
const status = ref<'idle' | 'extracting' | 'ready' | 'submitting' | 'done'>('idle');
const error = ref('');
const fieldErrors = reactive<Partial<Record<Field, string>>>({});
const dragging = ref(false);

const pending = computed(() => status.value === 'extracting' || status.value === 'submitting');

function setPreview(file: File) {
  if (fileUrl.value) URL.revokeObjectURL(fileUrl.value);
  fileUrl.value = URL.createObjectURL(file);
  fileType.value = file.type;
}
onBeforeUnmount(() => fileUrl.value && URL.revokeObjectURL(fileUrl.value));

async function handleFile(file: File | undefined) {
  if (!file) return;
  if (!/^(application\/pdf|image\/(jpeg|png))$/.test(file.type)) {
    error.value = 'Δεκτά αρχεία: PDF, JPG, PNG.';
    return;
  }
  error.value = '';
  result.value = null;
  Object.keys(fieldErrors).forEach((k) => delete fieldErrors[k as Field]);
  setPreview(file);
  status.value = 'extracting';

  const body = new FormData();
  body.append('file', file);
  try {
    const res = await fetch('/api/extract', { method: 'POST', body });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
    result.value = data as ExtractResponse;
    for (const { key } of FIELDS) form[key] = data.form[key].value ?? '';
    status.value = 'ready';
  } catch (e) {
    // Αν το μοντέλο αποτύχει, ο χρήστης δεν μένει κολλημένος: συμπληρώνει με το χέρι.
    error.value = (e as Error).message;
    status.value = 'ready';
  }
}

function onDrop(e: DragEvent) {
  dragging.value = false;
  handleFile(e.dataTransfer?.files?.[0]);
}

function confidenceOf(key: Field): Confidence | null {
  const f = result.value?.form[key];
  if (!f) return null;
  return form[key] === (f.value ?? '') ? f.confidence : null; // αν ο χρήστης το άλλαξε, δεν δείχνουμε πια βεβαιότητα μοντέλου
}

async function submit() {
  status.value = 'submitting';
  error.value = '';
  Object.keys(fieldErrors).forEach((k) => delete fieldErrors[k as Field]);
  try {
    const extracted = result.value ? Object.fromEntries(FIELDS.map(({ key }) => [key, result.value!.form[key].value])) : undefined;
    const res = await fetch('/api/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...form,
        extracted,
        meta: result.value ? { provider: result.value.provider, model: result.value.model, latencyMs: result.value.latencyMs } : undefined,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      for (const i of data.issues ?? []) fieldErrors[i.field as Field] = i.message;
      throw new Error(data.error ?? `HTTP ${res.status}`);
    }
    Object.assign(form, data.form);
    status.value = 'done';
  } catch (e) {
    error.value = (e as Error).message;
    status.value = 'ready';
  }
}

function reset() {
  status.value = 'idle';
  result.value = null;
  error.value = '';
  for (const { key } of FIELDS) form[key] = '';
  if (fileUrl.value) URL.revokeObjectURL(fileUrl.value);
  fileUrl.value = null;
}

const CONF_LABEL: Record<Confidence, string> = { high: 'σίγουρο', medium: 'έλεγξέ το', low: 'αβέβαιο' };
</script>

<template>
  <main>
    <header>
      <h1>Νέα σύμβαση ρεύματος</h1>
      <p>Ανέβασε τον λογαριασμό ρεύματος του πελάτη. Η φόρμα συμπληρώνεται μόνη της, εσύ ελέγχεις και υποβάλλεις.</p>
    </header>

    <div class="layout">
      <section class="left">
        <label
          class="drop"
          :class="{ dragging, compact: fileUrl }"
          @dragover.prevent="dragging = true"
          @dragleave="dragging = false"
          @drop.prevent="onDrop"
        >
          <input type="file" accept="application/pdf,image/jpeg,image/png" :disabled="pending" @change="handleFile(($event.target as HTMLInputElement).files?.[0])" />
          <strong>{{ fileUrl ? 'Άλλος λογαριασμός' : 'Σύρε εδώ τον λογαριασμό' }}</strong>
          <span>PDF, JPG ή PNG, έως 15MB</span>
        </label>

        <div v-if="fileUrl" class="preview">
          <iframe v-if="fileType === 'application/pdf'" :src="fileUrl" title="Λογαριασμός" />
          <img v-else :src="fileUrl" alt="Λογαριασμός" />
        </div>
      </section>

      <section class="right">
        <div v-if="status === 'extracting'" class="banner info">Διαβάζω τον λογαριασμό…</div>
        <div v-if="error" class="banner err">{{ error }}</div>
        <div v-if="status === 'done'" class="banner ok">Η φόρμα υποβλήθηκε.</div>
        <ul v-if="result?.warnings.length" class="banner warn">
          <li v-for="w in result.warnings" :key="w">{{ w }}</li>
        </ul>

        <form @submit.prevent="submit">
          <div v-for="f in FIELDS" :key="f.key" class="field" :class="confidenceOf(f.key) ?? ''">
            <label :for="f.key">
              {{ f.label }} <small v-if="f.hint">{{ f.hint }}</small>
              <span v-if="confidenceOf(f.key)" class="badge">{{ CONF_LABEL[confidenceOf(f.key)!] }}</span>
            </label>
            <input :id="f.key" v-model="form[f.key]" :disabled="pending || status === 'done'" autocomplete="off" />
            <small v-if="result?.form[f.key]?.evidence && confidenceOf(f.key)" class="evidence">από: «{{ result.form[f.key].evidence }}»</small>
            <small v-for="w in result?.form[f.key]?.warnings ?? []" :key="w" class="fwarn">{{ w }}</small>
            <small v-if="fieldErrors[f.key]" class="ferr">{{ fieldErrors[f.key] }}</small>
          </div>

          <div class="actions">
            <button v-if="status !== 'done'" type="submit" :disabled="pending || status === 'idle'">Υποβολή</button>
            <button v-else type="button" @click="reset">Νέος λογαριασμός</button>
          </div>
        </form>

        <p v-if="result" class="meta">
          {{ result.provider }} / {{ result.model }} · {{ (result.latencyMs / 1000).toFixed(1) }} s ·
          {{ result.usage.inputTokens }} + {{ result.usage.outputTokens }} tokens
          <template v-if="result.cost"> · €{{ result.cost.eur.toFixed(5) }}</template>
        </p>
      </section>
    </div>
  </main>
</template>

<style>
* { box-sizing: border-box; }
body { margin: 0; font-family: system-ui, -apple-system, 'Segoe UI', sans-serif; color: #1c2430; background: #f5f6f8; }
main { max-width: 1200px; margin: 0 auto; padding: 24px; }
h1 { margin: 0 0 4px; font-size: 22px; }
header p { margin: 0 0 20px; color: #5a6472; }
.layout { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; align-items: start; }
@media (max-width: 860px) { .layout { grid-template-columns: 1fr; } }
.drop { display: flex; flex-direction: column; align-items: center; gap: 4px; padding: 36px; border: 2px dashed #b8c0cc; border-radius: 10px; background: #fff; cursor: pointer; text-align: center; }
.drop.compact { padding: 12px; flex-direction: row; justify-content: center; gap: 12px; }
.drop.dragging { border-color: #2f6fed; background: #eef3ff; }
.drop input { display: none; }
.drop span { color: #5a6472; font-size: 13px; }
.preview { margin-top: 12px; background: #fff; border-radius: 10px; overflow: hidden; border: 1px solid #dde2e8; }
.preview iframe { width: 100%; height: 75vh; border: 0; }
.preview img { width: 100%; display: block; }
.right { background: #fff; border: 1px solid #dde2e8; border-radius: 10px; padding: 20px; }
.field { margin-bottom: 14px; display: flex; flex-direction: column; gap: 4px; }
.field label { font-weight: 600; font-size: 14px; display: flex; gap: 8px; align-items: baseline; }
.field label small { font-weight: 400; color: #5a6472; }
.field input { padding: 9px 10px; font-size: 15px; border: 1px solid #c4cbd5; border-radius: 6px; }
.field input:focus { outline: 2px solid #2f6fed; outline-offset: -1px; }
.field.medium input { border-color: #d99a00; background: #fffaf0; }
.field.low input { border-color: #c9372c; background: #fff5f4; }
.badge { margin-left: auto; font-size: 12px; font-weight: 500; padding: 1px 8px; border-radius: 10px; background: #e6f4ea; color: #1e6b34; }
.field.medium .badge { background: #fff1cc; color: #7a5600; }
.field.low .badge { background: #fde2df; color: #9b2c22; }
.evidence { color: #5a6472; }
.fwarn { color: #7a5600; }
.ferr { color: #c9372c; }
.banner { padding: 10px 12px; border-radius: 6px; margin: 0 0 14px; font-size: 14px; }
ul.banner { padding-left: 28px; }
.info { background: #eef3ff; color: #1d4bb3; }
.err { background: #fde2df; color: #9b2c22; }
.ok { background: #e6f4ea; color: #1e6b34; }
.warn { background: #fff6dc; color: #6b4b00; }
.actions { display: flex; justify-content: flex-end; }
button { padding: 10px 20px; font-size: 15px; border: 0; border-radius: 6px; background: #2f6fed; color: #fff; cursor: pointer; }
button:disabled { background: #a9b7d6; cursor: not-allowed; }
.meta { margin: 14px 0 0; font-size: 12px; color: #7a8492; }
</style>
