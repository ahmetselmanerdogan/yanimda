import type { EventLocationView } from '@yanimda/contracts';

import { distanceM } from './ladder';

/**
 * T-105 (docs/07 S5.5): kişi evde mi. Yanlış "evden uzakta" iki kez can yakar: anahtar sahibi ve komşu aranmaz, 112'ye
 * yanlış yer söylenir. Bu yüzden AWAY yalnız konum taze, isabetli ve hata payı düşülünce bile uzaksa söylenir; şüphede
 * UNKNOWN (adımlar atlanmaz, betik önce ev adresini okur).
 */
export const LOCATION_FRESH_MIN = 10;
export const LOCATION_ACCURACY_M = 100;

export interface RawLocation {
  lat: number;
  lng: number;
  accuracyM?: number | null;
}
export interface Point {
  lat: number;
  lng: number;
}

export function locationView(
  loc: RawLocation | null | undefined,
  /** Ölçüm anı (konumu taşıyan sinyalin zamanı). */
  at: Date,
  home: Point | null,
  awayFromHomeM: number,
  now: Date,
): EventLocationView | null {
  if (!loc || !Number.isFinite(loc.lat) || !Number.isFinite(loc.lng)) return null;
  const ageMs = Math.max(0, now.getTime() - at.getTime());
  const accuracyM = typeof loc.accuracyM === 'number' && loc.accuracyM >= 0 ? loc.accuracyM : null;
  const distance = home ? distanceM(loc, home) : null;
  const usable = ageMs <= LOCATION_FRESH_MIN * 60_000 && accuracyM !== null && accuracyM <= LOCATION_ACCURACY_M;
  return {
    state: !usable || distance === null ? 'UNKNOWN' : distance - accuracyM > awayFromHomeM ? 'AWAY' : 'HOME',
    distanceM: distance === null ? null : Math.round(distance),
    accuracyM: accuracyM === null ? null : Math.round(accuracyM),
    ageMin: Math.floor(ageMs / 60_000),
    lat: loc.lat,
    lon: loc.lng,
  };
}

/**
 * T-105: 112'ye önce konum mu, ev adresi mi okunur. Adım atlatmadan ayrı karar: isabetli ve hata payı düşülünce bile
 * uzak olan konum eskise de önce okunur (yaşı söylenir). Cihaz sustu diye ekip, kişinin bulunmadığı eve gitmesin.
 */
export function locationFirst(loc: EventLocationView | null, awayFromHomeM: number): boolean {
  if (!loc || loc.state !== 'UNKNOWN') return loc?.state === 'AWAY';
  const { distanceM: d, accuracyM: acc } = loc;
  return d !== null && acc !== null && acc <= LOCATION_ACCURACY_M && d - acc > awayFromHomeM;
}

/** Okunacak koordinat: 5 basamak (≈1 m). */
export const coordsText = (p: { lat: number; lon: number }) => `${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}`;

/** 112'ye söylenen yer (dispatch.spoken_place): betiğin ilk okuttuğu yer (dispatch-script.ts ile aynı sıra). */
export function spokenPlace(
  loc: EventLocationView | null,
  first: boolean,
  person: { address: string | null; home: Point | null } | null,
): string | null {
  if (loc && first) return coordsText(loc);
  if (person?.address) return person.address;
  if (person?.home && loc?.state !== 'HOME') return coordsText({ lat: person.home.lat, lon: person.home.lng });
  return loc ? coordsText(loc) : null;
}
/** `spokenPlace` koordinat mı (adres değil). */
export const isCoords = (s: string) => /^-?\d+\.\d{5}, -?\d+\.\d{5}$/.test(s);
