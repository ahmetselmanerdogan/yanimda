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

/** Okunacak koordinat: 5 basamak (≈1 m). */
export const coordsText = (p: { lat: number; lon: number }) => `${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}`;

/** 112'ye söylenen yer (dispatch.spoken_place): kişi evden uzaktaysa konumu, değilse ev adresi, o da yoksa konum. */
export function spokenPlace(loc: EventLocationView | null, address: string | null): string | null {
  if (loc?.state === 'AWAY') return coordsText(loc);
  return address ?? (loc ? coordsText(loc) : null);
}
/** `spokenPlace` koordinat mı (adres değil). */
export const isCoords = (s: string) => /^-?\d+\.\d{5}, -?\d+\.\d{5}$/.test(s);
