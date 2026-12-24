import { readdirSync, readFileSync } from 'node:fs';

import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import YAML from 'yaml';
const ajv = new Ajv2020({ allErrors: true });
addFormats(ajv);
const schema = (f) => ajv.compile(JSON.parse(readFileSync(new URL(`./${f}`, import.meta.url), 'utf8')));
const validateRules = schema('schema.json');
const validateProcedures = schema('procedures.schema.json');
const catalog = JSON.parse(readFileSync(new URL('../messages/tr.json', import.meta.url), 'utf8'));
const read = (f) => YAML.parse(readFileSync(new URL(`./${f}`, import.meta.url), 'utf8'));

let failed = false;
const fail = (...m) => {
  failed = true;
  console.error(...m);
};
const yamls = readdirSync(new URL('.', import.meta.url)).filter((f) => f.endsWith('.yaml'));
const procedures = new Map();
for (const f of yamls.filter((f) => f.startsWith('procedures.'))) {
  const doc = read(f);
  if (!validateProcedures(doc)) fail(f, validateProcedures.errors);
  else {
    for (const [kind, s] of Object.entries(doc.steps))
      for (const code of [s.label, s.script].filter(Boolean))
        if (!catalog[code]) fail(`${f}: ${kind} → ${code} mesaj kataloğunda yok`);
    for (const code of Object.values(doc.scripts ?? {}).flat())
      if (!catalog[code]) fail(`${f}: scripts → ${code} mesaj kataloğunda yok`);
    procedures.set(doc.country, doc);
    console.log(`${f}: ok (${Object.keys(doc.steps).length} adım türü)`);
  }
}
for (const f of yamls.filter((f) => !f.startsWith('procedures.'))) {
  const doc = read(f);
  if (!validateRules(doc)) {
    fail(f, validateRules.errors);
    continue;
  }
  const proc = procedures.get(doc.country);
  if (!proc) fail(`${f}: ${doc.country} için procedures.*.yaml yok`);
  else
    for (const r of doc.rules) {
      for (const step of r.chain)
        if (!proc.steps[step.split(':')[0]]) fail(`${f}: ${r.type} zincirindeki ${step} prosedürde tanımlı değil`);
      const scripts = typeof r.operatorScript === 'string' ? [r.operatorScript] : Object.values(r.operatorScript ?? {});
      for (const code of scripts) if (!catalog[code]) fail(`${f}: ${r.type} → ${code} mesaj kataloğunda yok`);
      const phrase = r.autoVoiceScreening?.phrase;
      if (phrase && catalog[phrase]?.channel !== 'voice')
        fail(`${f}: ${r.type} → ${phrase} mesaj kataloğunda voice kanalında yok`);
    }
  // T-087: üstlenilmeyen P1 sesli mesajı katalogda voice kanalında olmalı.
  const noOperator = doc.ladder?.unclaimedVoiceContact?.phrase;
  if (noOperator && catalog[noOperator]?.channel !== 'voice')
    fail(`${f}: ladder.unclaimedVoiceContact → ${noOperator} mesaj kataloğunda voice kanalında yok`);
  // T-089: operatörün "Soru gönder" metni saat kanalında olmalı (cihaz katalogdan okur).
  const opPrompt = doc.ladder?.operatorPrompt?.tts;
  if (opPrompt && catalog[opPrompt]?.channel !== 'watch')
    fail(`${f}: ladder.operatorPrompt → ${opPrompt} mesaj kataloğunda watch kanalında yok`);
  // T-092: değer eğilimi bildirimi aile kanalında bir katalog kodu olmalı; değer kuralları varsayılan kapalı kalır.
  const trend = doc.vitals?.trendCode;
  if (trend && catalog[trend]?.channel !== 'family')
    fail(`${f}: vitals.trendCode → ${trend} mesaj kataloğunda family kanalında yok`);
  // T-105: merkezin ili girilmeden "il dışı" uyarısı çalışmaz (hata değil; canlıya çıkmadan doldurulur).
  if (doc.center && !doc.center.city) console.warn(`${f}: center.city boş — il dışı 112 uyarısı kapalı`);
  console.log(`${f}: ok (${doc.rules.length} kural)`);
}
process.exit(failed ? 1 : 0);
