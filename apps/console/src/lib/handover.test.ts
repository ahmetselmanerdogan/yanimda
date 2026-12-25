import { describe, expect, it, vi } from 'vitest';

import { ApiError, type EventWithChain, type QueueItem } from './api';
import { emergencyConfirmed } from './card';
import { emergencyCandidates, handoverTargets } from './handover';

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

describe('kuyrukta acil teyidi', () => {
  const item = (eventId: string, x: Partial<QueueItem> = {}) =>
    ({ eventId, priority: 1, state: 'OPERATOR_QUEUE', headOfQueue: true, isTest: false, ...x }) as QueueItem;
  it('yalnız öne alınmış, bekleyen P1 sorulur: öne alma tek başına teyit değildir', () => {
    const offer = item('b', { state: 'OPERATOR_ASSIGNED' });
    const rest = [
      item('c', { headOfQueue: false }),
      item('d', { state: 'CONTACT_CHAIN' }),
      item('e', { priority: 2 }),
      item('f', { state: 'CONFIRMED_EMERGENCY' }),
    ];
    expect(emergencyCandidates([item('a'), offer, ...rest])).toEqual(['a', 'b']);
  });
  it('teyit olayın geçişlerinden okunur', () => {
    const d = (to: string) => ({ event: { transitions: [{ to }] } }) as unknown as EventWithChain;
    expect(emergencyConfirmed(d('CONFIRMED_EMERGENCY').event)).toBe(true);
    expect(emergencyConfirmed(d('OPERATOR_QUEUE').event)).toBe(false);
  });
});
