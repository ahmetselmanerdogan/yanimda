import type { EventLocationView, EventType, StepTriage, TriageAnswer } from '@yanimda/contracts';
import { t } from '@yanimda/messages';

import type { Medical } from '../profile/profile.service';
import { coordsText } from './location';
import type { PersonFacts } from './person';

/** T-024 112 şablon alanları (05 "112 bildirimi"); T-105 ek alanlar. Eski alanlarda boş değer "bilinmiyor". */
export interface DispatchScript {
  kind: 'dispatch112';
  code: string;
  fields: Record<
    'type' | 'name' | 'age' | 'address' | 'conditions' | 'medications' | 'allergies' | 'doorNote',
    string
  > & {
    city: string | null;
    location: string | null;
    homeAddress: string | null;
    away: boolean;
    locationAgeMin: number | null;
    accuracyM: number | null;
    conscious: TriageAnswer;
    breathing: TriageAnswer;
  };
  /** Okunacak satırlar, 112'nin sorduğu sırayla; bilinmeyen bilginin satırı yoktur. */
  lines: { key: string; text: string }[];
  /** Satırların tek metin hali (kopyalama). */
  text: string;
}

export interface ScriptInput {
  type: EventType;
  /**
   * Acil olduğunu kim söyledi: kişinin kendisi / yakını. AFTER_OK: önce "iyi" teyidi alındı, sonra kötüleşti ("ona
   * ulaşamadık" da "acil istiyor" da doğru olmaz). null: söyleyen yok, olay türünün satırı okunur.
   */
  confirmedBy: 'PERSON' | 'CONTACT' | 'AFTER_OK' | null;
  person: PersonFacts | null;
  location: EventLocationView | null;
  /** Konum ev adresinden önce okunur (location.ts `locationFirst`). */
  locationFirst: boolean;
  triage: StepTriage;
  medical: Medical | null;
  doorNote: string | null;
  year: number;
}

/** 112'ye ne olduğu (olay türünün konsol etiketi 112 için anlamlı değil). */
const WHAT: Partial<Record<EventType, string>> = {
  SOS: 'O-112-WHAT-SOS',
  FALL: 'O-112-WHAT-FALL',
  INACTIVITY: 'O-112-WHAT-INACTIVITY',
  WELFARE_CHECK: 'O-112-WHAT-WELFARE',
  HEART_ANOMALY: 'O-112-WHAT-VITALS',
  SPO2_LOW: 'O-112-WHAT-VITALS',
};
const HOLD = { TRAVEL: 'O-112-HOLD-TRAVEL', HOSPITAL: 'O-112-HOLD-HOSPITAL' } as const;
/** Kişi evinden bu kadar uzaktaysa kayıtlı ilin adı söylenmez (başka ilde olabilir; ters adres araması yapılmaz). */
const SAME_CITY_M = 10_000;

/** "…. ." olmasın: serbest metnin sonundaki nokta satırın kendi noktasıyla çakışır. */
const clean = (s: string) => s.trim().replace(/[.\s]+$/, '');

/** T-105 112 betiği (saf). Sıra: kimiz ve hangi il → yer → kişi → ne oldu → bilinç, solunum → sağlık → kapı. */
export function buildDispatchScript(i: ScriptInput): DispatchScript {
  const { person: p, location: loc } = i;
  const lines: DispatchScript['lines'] = [];
  const add = (key: string, vars: Record<string, string | number> = {}) =>
    lines.push({ key, text: t(key, 'tr', vars) });

  const away = loc?.state === 'AWAY';
  const elsewhere =
    (i.locationFirst && (loc?.distanceM ?? 0) > SAME_CITY_M) || (p?.hold?.reason === 'TRAVEL' && loc?.state !== 'HOME');
  if (p?.city && !elsewhere) add('O-112-OPEN', { city: p.city });
  else add('O-112-OPEN-NO-CITY');

  // 2. yer: evde değilse konum önce, ev adresi ikinci; konum eskiyse "evinde değil" denmez, "bilinen son konumu" denir.
  // Kaba konumda ya da şüphede ev adresi önce, bilinen konum da söylenir.
  const address = p?.address ? clean(p.address) : null;
  const last = () => {
    if (!loc) return;
    const v = { coords: coordsText(loc), min: loc.ageMin };
    if (loc.accuracyM === null) add('O-112-LAST-LOCATION', v);
    else add('O-112-LAST-LOCATION-ACC', { ...v, accuracy: loc.accuracyM });
  };
  if (away) {
    add('O-112-AWAY', { coords: coordsText(loc), accuracy: loc.accuracyM!, min: loc.ageMin });
    if (address) add('O-112-HOME-REGISTERED', { address });
  } else {
    if (p?.hold && loc?.state !== 'HOME') add(HOLD[p.hold.reason]);
    if (i.locationFirst) last();
    if (address) add(i.locationFirst ? 'O-112-HOME-REGISTERED' : 'O-112-ADDRESS', { address });
    else if (p?.home && loc?.state !== 'HOME')
      add('O-112-HOME-LOCATION', { coords: coordsText({ lat: p.home.lat, lon: p.home.lng }) });
    if (!i.locationFirst && (!address || loc?.state === 'UNKNOWN')) last();
  }

  // 3. kişi
  const name = p ? (p.fullName ?? p.displayName) : null;
  const age = p?.birthYear ? i.year - p.birthYear : null;
  if (name && age !== null) add('O-112-PERSON', { name: name.trim(), age });
  else if (name) add('O-112-PERSON-NO-AGE', { name: clean(name) });

  // 4. ne oldu
  if (i.confirmedBy === 'PERSON') add('O-112-WHAT-CONFIRMED');
  else if (i.confirmedBy === 'CONTACT') add('O-112-WHAT-CONTACT');
  else if (i.confirmedBy === 'AFTER_OK') add('O-112-WHAT-AFTER-OK');
  else add(WHAT[i.type] ?? 'O-112-WHAT-OTHER');

  // 5. bilinç ve solunum
  const { conscious, breathing } = i.triage;
  if (conscious === 'YES') add('O-112-CONSCIOUS-YES');
  if (conscious === 'NO') add('O-112-CONSCIOUS-NO');
  if (breathing === 'YES') add('O-112-BREATHING-YES');
  if (breathing === 'NO') add('O-112-BREATHING-NO');
  if (i.triage.bleedingOrPain === 'YES') add('O-112-BLEEDING');
  if (i.triage.fell === 'YES') add('O-112-FELL');

  // 6. sağlık, 7. kapı
  const list = (xs: string[] | undefined) => (xs?.length ? clean(xs.join(', ')) : null);
  const conditions = list(i.medical?.conditions);
  const medications = list(i.medical?.medications);
  const allergies = list(i.medical?.allergies);
  const doorNote = i.doorNote ? clean(i.doorNote) : null;
  if (conditions) add('O-112-CONDITIONS', { conditions });
  if (medications) add('O-112-MEDICATIONS', { medications });
  if (allergies) add('O-112-ALLERGIES', { allergies });
  if (doorNote) add('O-112-DOOR', { doorNote });

  const unknown = t('O-UI-UNKNOWN');
  const coords = loc ? coordsText(loc) : p?.home ? coordsText({ lat: p.home.lat, lon: p.home.lng }) : null;
  return {
    kind: 'dispatch112',
    code: 'O-SCRIPT-112',
    fields: {
      type: t(`O-TYPE-${i.type}`),
      name: name ?? unknown,
      age: age !== null ? String(age) : unknown,
      address: (p?.address && coords ? `${p.address} (${coords})` : (p?.address ?? coords)) ?? unknown,
      conditions: conditions ?? unknown,
      medications: medications ?? unknown,
      allergies: allergies ?? unknown,
      doorNote: i.doorNote ?? unknown,
      city: p?.city ?? null,
      location: loc ? coordsText(loc) : null,
      homeAddress: p?.address ?? null,
      away,
      locationAgeMin: loc?.ageMin ?? null,
      accuracyM: loc?.accuracyM ?? null,
      conscious,
      breathing,
    },
    lines,
    text: lines.map((l) => l.text).join(' '),
  };
}
