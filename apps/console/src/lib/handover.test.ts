import { describe, expect, it, vi } from 'vitest';

import { ApiError } from './api';
import { handoverTargets } from './handover';

/** T-104: operatör de müsait operatörleri görür; uç yoksa amir panosundan, operatörde boş liste (bugünkü davranış). */
const card = (subject: string, x: object = {}) => ({ subject, name: subject, status: 'AVAILABLE', online: true, ...x });
const dashboard = async () =>
  ({ operators: [card('me'), card('o2'), card('o3', { status: 'BREAK' }), card('o4', { online: false })] }) as never;
const missing = async () => Promise.reject(new ApiError(404, 'Cannot GET /v1/operators/available'));

describe('devir hedefleri', () => {
  it('yeni uçtan: ben hariç, açık olay sayısıyla; adı olmayan kimliğiyle', async () => {
    const availableOperators = async () => ({
      items: [
        { subject: 'me', name: 'Ben', openEvents: 1 },
        { subject: 'o2', name: 'Zehra', openEvents: 0 },
        { subject: 'o3', name: null, openEvents: 2 },
      ],
    });
    const dash = vi.fn(dashboard);
    expect(await handoverTargets({ availableOperators, dashboard: dash }, 'me', true)).toEqual([
      { id: 'o2', name: 'Zehra', openEvents: 0 },
      { id: 'o3', name: 'o3', openEvents: 2 },
    ]);
    expect(dash).not.toHaveBeenCalled();
  });
  it.each([404, 403])('uç %i verirse amirde pano, operatörde boş', async (status) => {
    const availableOperators = async () => Promise.reject(new ApiError(status, 'x'));
    expect(await handoverTargets({ availableOperators, dashboard }, 'me', true)).toEqual([{ id: 'o2', name: 'o2' }]);
    const dash = vi.fn(dashboard);
    expect(await handoverTargets({ availableOperators, dashboard: dash }, 'me', false)).toEqual([]);
    expect(dash).not.toHaveBeenCalled();
  });
  it('pano da gelmezse boş; pencere kilitlenmez', async () => {
    expect(await handoverTargets({ availableOperators: missing, dashboard: missing }, 'me', true)).toEqual([]);
  });
});
