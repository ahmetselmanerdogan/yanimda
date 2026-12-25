export const ASSIGNMENT_OPTIONS = Symbol('ASSIGNMENT_OPTIONS');
export interface AssignmentOptions {
  /** Operatörün atanan olayı açması için süre (sn); dolunca olay kuyruğa döner. */
  acceptSec?: number;
  /** Tur aralığı (ms); 0 = zamanlayıcı yok (testler run() çağırır). */
  everyMs?: number;
}
export const acceptSecOf = (o: AssignmentOptions) => o.acceptSec ?? Number(process.env.ASSIGN_ACCEPT_SEC ?? 20);

/** Operatörün devri (audit.log). Otomatik atama, olayı bırakana hemen geri vermemek için okur. */
export const HANDOVER_ACTION = 'event.handover';
