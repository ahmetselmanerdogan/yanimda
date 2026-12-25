import { useEffect, useRef, useState } from 'react';

import type { Api, QueueItem } from './api';
import { emergencyConfirmed } from './card';

export interface HandoverTarget {
  id: string;
  name: string;
  /** Üzerindeki açık olay sayısı; amir panosundan gelen listede yok. */
  openEvents?: number;
}

/**
 * Olayın devredilebileceği müsait operatörler (ben hariç). GET /operators/available, devri kabul edecek olanları
 * verir. Uç yoksa ya da rol yetmezse amirde pano listesi, operatörde
 * boş liste (yalnız kuyruğa bırakır).
 */
export async function handoverTargets(
  api: Pick<Api, 'availableOperators' | 'dashboard'>,
  me: string,
  supervisor: boolean,
): Promise<HandoverTarget[]> {
  try {
    const { items } = await api.availableOperators();
    return items
      .filter((o) => o.subject !== me)
      .map((o) => ({ id: o.subject, name: o.name ?? o.subject, openEvents: o.openEvents }));
  } catch {
    if (!supervisor) return [];
    return api.dashboard().then(
      (d) =>
        d.operators
          .filter((o) => o.subject !== me && o.online && o.status === 'AVAILABLE')
          .map((o) => ({ id: o.subject, name: o.name ?? o.subject })),
      () => [],
    );
  }
}

/**
 * Acil teyidi verilip bırakılmış olabilecek satırlar. Öne alınmış P1 olmak yetmez (otomatik aramada yardım isteyen
 * kişi de öne alınır); kuyruk satırında teyit alanı olmadığından olayın geçişlerine bakılır.
 */
export const emergencyCandidates = (items: QueueItem[]): string[] =>
  items
    .filter(
      (i) => i.priority === 1 && !!i.headOfQueue && (i.state === 'OPERATOR_QUEUE' || i.state === 'OPERATOR_ASSIGNED'),
    )
    .map((i) => i.eventId);

/** Kuyruktaki acil teyitli olaylar; her aday olay bir kez sorulur (cevap gelmezse kuyruk değişince yeniden). */
export function useEmergencyRows(api: Pick<Api, 'event'>, items: QueueItem[]): ReadonlySet<string> {
  const [known, setKnown] = useState<ReadonlyMap<string, boolean>>(new Map());
  const asked = useRef(new Set<string>());
  const ids = emergencyCandidates(items);
  const key = ids.join(',');
  useEffect(() => {
    const now = new Set(key ? key.split(',') : []);
    // Kuyruktan çıkan olay teyit edilip geri dönebilir: yeniden sorulur.
    for (const id of asked.current) if (!now.has(id)) asked.current.delete(id);
    for (const id of now) {
      if (asked.current.has(id)) continue;
      asked.current.add(id);
      api.event(id).then(
        (d) => setKnown((m) => new Map(m).set(id, emergencyConfirmed(d.event))),
        () => asked.current.delete(id),
      );
    }
  }, [api, key]);
  return new Set(ids.filter((id) => known.get(id)));
}
