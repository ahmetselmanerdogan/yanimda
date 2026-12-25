import type { Api } from './api';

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
