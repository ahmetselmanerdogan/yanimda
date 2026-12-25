import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  type OnModuleDestroy,
  type OnModuleInit,
  Optional,
} from '@nestjs/common';
import {
  type ChainStep,
  type ChainView,
  type DevicePromptView,
  DISPATCH_REASONS,
  type DispatchReason,
  type EventLocationView,
  type EventState,
  type EventTimelineItem,
  FAMILY_SUMMARY_CODES,
  type FamilySummaryCode,
  type LadderView,
  type NotifyRequest,
  type PersonFlags,
  STEP_RESULTS,
  type StepAssessment,
  type StepParty,
  type StepResult,
  type StepTarget,
  type StepTriage,
  TOPICS,
  type WelfareReason,
} from '@yanimda/contracts';
import { t } from '@yanimda/messages';
import { and, asc, desc, eq, sql } from 'drizzle-orm';

import { bus as globalBus, type LocalBus } from '../../common/bus';
import { fail } from '../../common/catalog-error';
import { DB, type Db, type Tx } from '../../db/client';
import { auditLog, call, devicePrompt, event } from '../../db/schema';
import { subscriptionProtection } from '../billing/subscription-protection';
import { deviceSummaries } from '../event/coverage.service';
import {
  emergencyConfirmed,
  type EventRecord,
  EventService,
  OPERATOR_STATES,
  type OperatorCtx,
} from '../event/event.service';
import {
  call112DeadlineSecOf,
  ladderOf,
  loadRulePack,
  RULES,
  type RulesProvider,
  staticRules,
} from '../event/rules.loader';
import { type ChainContact, chainContacts, contactForStep, pickKeyHolder } from '../profile/contacts';
import { type EventPersonCard, ProfileService } from '../profile/profile.service';
import { type CallView, TelephonyService } from '../telephony/telephony.service';
import { ChainRepository, currentStep, type Run, view } from './chain.repository';
import { buildDispatchScript, type DispatchScript, type ScriptInput } from './dispatch-script';
import {
  autoSkip,
  call112Deadline,
  deviceForStep,
  dropMissingVoiceSteps,
  isDeviceStep,
  type LadderContext,
  orderForCorroboration,
  SKIP,
  voiceTargetOf,
} from './ladder';
import { locationFirst, locationView, type RawLocation, spokenPlace } from './location';
import { DEFAULT_TZ, isTriage, latestTriage, measuredAt, type PersonFacts, personFacts } from './person';
import { buildSteps, loadProcedures, type ProcedurePack, stepOf } from './procedures';
import { p1OfflineSkipMinOf, provinceOf } from './rule-extras';

export const PROCEDURES = Symbol('PROCEDURES');

export type { DispatchScript };

export interface StepResultBody {
  result: StepResult;
  assessment?: StepAssessment;
  note?: string;
  reason?: string;
  /** Yakın / komşu / anahtar sahibi kişinin yanında: "iyi" ancak o zaman teyit sayılır. */
  withPerson?: boolean;
  triage?: StepTriage;
}
/** Numara gösterme gerekçeleri. */
export const REVEAL_REASONS = ['CPAAS_DOWN', 'ASKED_BY_112', 'CALL_FAILED', 'OTHER'] as const;
export const REVEAL_SEC = 60;

export interface EventWithChain {
  event: EventRecord;
  chain: ChainView | null;
  /** T-050 CPaaS aramaları (numarasız özet). */
  calls: CallView[];
  /** T-087/T-088: 112 son sınırı, doğrulama ("2 cihaz"), olası acil durum, Apple akışı. */
  ladder: LadderView;
  /** T-105 operatör kartı: konum, kişi uyarıları, "seyahatte / hastanede", abonelik, zaman çizelgesi. */
  location: EventLocationView | null;
  personFlags: PersonFlags;
  hold: { reason: 'TRAVEL' | 'HOSPITAL'; until: string } | null;
  subscription: { status: string | null; protectionActive: boolean };
  timeline: EventTimelineItem[];
  /** Kişiyle görüşüldü (kapanış denetiminin kuralı); false iken P1/P2 "iyi" kapanışı gerekçe ister. */
  personReached: boolean;
}

/** Yakın adımları: "iyi" diyen kişinin kendisi değildir (T-105). */
const CONTACT_TARGETS = new Set<StepTarget>(['CONTACT', 'KEY_HOLDER', 'NEIGHBOR']);
/** Yakını "iyi" dedi ama kişinin yanında değil: teyit sayılmaz (adımın gerekçesi, konsol gösterir). */
const OK_NOT_WITH = 'O-STEP-OK-NOT-WITH';
/**
 * T-113 (S-B-042): yanlış çıkan numaranın sahibi (rehber rolü). Metin numara ve kişi adı içermez; yalnız hesap
 * sahibine gider (notify/policy OWNER_ONLY), SMS yedeği yanlış numaradaki yabancıya düşmesin.
 */
const WRONG_NUMBER_TEXT = {
  WATCH: 'F-NUMBER-WRONG-PERSON',
  ELDER: 'F-NUMBER-WRONG-PERSON',
  CONTACT: 'F-NUMBER-WRONG-CONTACT',
  NEIGHBOR: 'F-NUMBER-WRONG-NEIGHBOR',
} as const;
/** Geri araması açılamadan bu kadar gün geçen yanlış numara artık aranmaz (hesap sahibine haber zaten gitti). */
const WRONG_NUMBER_DAYS = 7;
const REASON_TEXT: Record<DispatchReason, string> = {
  UNREACHABLE: 'O-112-REASON-UNREACHABLE',
  EMERGENCY_CONFIRMED: 'O-112-REASON-EMERGENCY_CONFIRMED',
  CONTACT_REQUESTED: 'O-112-REASON-CONTACT_REQUESTED',
};
/** 112'ye karar verildikten sonra: ulaşılabilir saat süzgeci kalkar. */
const AFTER_112 = new Set<EventState>(['CONFIRMED_EMERGENCY', 'DISPATCH', 'FOLLOW_UP']);
/** T-105 (S5.6): P1'de ve 112 sonrasında anahtar sahibi saatine bakılmadan aranır. */
const ignoreHours = (ev: Pick<EventRecord, 'priority' | 'state'>, step?: Pick<ChainStep, 'reopenedAt'>) =>
  ev.priority === 1 || AFTER_112.has(ev.state) || !!step?.reopenedAt;

/**
 * E1 sürüm geçişi: `off` iken `withPerson` alanını hiç göndermeyen (eski) konsolun yakın adımındaki "iyi"si teyit
 * sayılır; `false` gönderen konsolunki yine sayılmaz. Varsayılan açık (güvenli yön: zincir sürer).
 */
const requireWithPerson = () => process.env.CHAIN_REQUIRE_WITH_PERSON !== 'off';

const FAMILY_NOTE_MAX = 200;
const NOTE_MAX = 2000;
const REASON_MAX = 500;
const CALL_112 = 'CALL_112';
/** Olay yükseltilince yerine yeni plan gelen eski adımların gerekçesi. */
const UPGRADED = 'upgraded';

const text = (v: unknown, max: number, field: string): string | undefined => {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string') throw fail(BadRequestException, 'A-ERR-FIELD-TEXT', { field });
  const s = v.trim();
  if (s.length > max) throw fail(BadRequestException, 'A-ERR-FIELD-MAX', { field, max });
  return s || undefined;
};

/**
 * T-021 (D-03, D-04) prosedür zinciri. Olay üstlenilince adımlar oluşur; sonuçlar sırayla yazılır (sıra dışı 409),
 * SKIPPED gerekçe ister. Sonuçlar olay geçişlerini tetikler:
 *  - ilk işlem: OPERATOR_ASSIGNED → CONTACT_CHAIN
 *  - ulaşıldı + "kişi iyi" → CONFIRMED_OK (yakın / komşu / anahtar sahibi "iyi" dediyse yalnız kişinin yanındaysa;
 *    T-105); ulaşıldı + "acil" → CONFIRMED_EMERGENCY (kalan adımlar 112'ye atlanır)
 *  - 112 adımı ulaşıldı → CONFIRMED_EMERGENCY → DISPATCH; 112 ulaşılamadı → yeni 112 adımı (tekrar dene)
 * Her işlem EventService.operate içinde: olay kilidi, sahiplik, operatör kilidinin uzatılması, tek transaction.
 */
@Injectable()
export class ChainService implements OnModuleInit, OnModuleDestroy {
  private unsub?: () => void;
  private readonly repo: ChainRepository;
  private readonly proc: ProcedurePack;
  private readonly rules: RulesProvider;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(EventService) private readonly events: EventService,
    @Optional() @Inject(PROCEDURES) proc?: ProcedurePack,
    @Optional() @Inject(TelephonyService) private readonly telephony?: TelephonyService,
    @Optional() @Inject(ProfileService) private readonly profile?: ProfileService,
    @Optional() @Inject(RULES) rules?: RulesProvider,
  ) {
    this.repo = new ChainRepository(db);
    this.proc = proc ?? loadProcedures();
    this.rules = rules ?? staticRules(loadRulePack());
  }

  onModuleInit() {
    this.subscribe();
  }

  onModuleDestroy() {
    this.unsub?.();
  }

  /** Kapanan olaylar (side şerit: hatası alarm akışını bekletmez, işçi yeniden dener). Testler için ayrı bus. */
  subscribe(bus: LocalBus = globalBus) {
    this.unsub?.();
    this.unsub = bus.subscribe<Pick<EventRecord, 'protectedPersonId'>>(
      TOPICS.eventClosed,
      (e) => this.wrongNumberCallback(e.payload.protectedPersonId),
      { lane: 'side', name: 'chain.wrong-number' },
    );
  }

  /**
   * T-113 (S-B-042): gerçek olayda bir numara yanlış çıktıysa olay kapanınca P4 geri arama: operatör numarayı kişiyle
   * ya da hesap sahibiyle düzeltir. Kaynak kimliği olaydan: yeniden teslim ve ikinci API sunucusu ikinci iş açmaz.
   * Kişinin başka olayı açıksa ona eklenmez (o olay kapanınca kaybolurdu): kaynak yazılmaz, o olayın kapanışı bu
   * işlevi yeniden çağırır. Bu yüzden her türün ve test olayının kapanışı dinlenir; geri aramanın kendisi yanlış
   * numarayla biterse yenisi açılmaz (sonsuz döngü).
   */
  private async wrongNumberCallback(personId: string): Promise<void> {
    const [first, ...rest] = await this.repo.pendingWrongNumbers(personId, WRONG_NUMBER_DAYS);
    const note = t('O-NOTE-WRONG-NUMBER');
    if (!first || !(await this.events.raiseCallback(personId, first, note, { exclusive: true }))) return;
    for (const source of rest) await this.events.raiseCallback(personId, source, note); // aynı geri aramaya eklenir
  }

  /** `viewer`: isteyen operatör. Aranan kişinin adı ve dört soru yalnız olayı yürüten operatöre döner (T-105). */
  async get(id: string, viewer?: string): Promise<EventWithChain> {
    await this.replanIfStale(id);
    const ev = await this.events.get(id);
    const run = await this.repo.run(id);
    return this.present(this.db, ev, run, viewer);
  }

  /** Üstlenme: zincir oluşur; çevrimdışı / uygulanamaz ilk adımlar sistemce atlanır (T-087). */
  claim(id: string, operatorId: string, now?: Date): Promise<EventWithChain> {
    return this.events.operate(
      id,
      operatorId,
      async (c) => {
        const run = await this.ensureRun(c);
        await this.advance(c, run);
        return this.result(c, run);
      },
      { claim: true, now },
    );
  }

  /** Operatör kilidini uzatır (konsol açıkken periyodik). */
  heartbeat(id: string, operatorId: string, now?: Date): Promise<{ lockUntil?: string }> {
    return this.events.operate(id, operatorId, async (c) => ({ lockUntil: c.ev.lockUntil }), { now, accept: false });
  }

  /**
   * "Ara" (A): sıradaki adımın arama başlangıcı; ilk arama olayı CONTACT_CHAIN'e taşır. Telefoni açıksa ve adımın
   * numarası kayıtlıysa (112 hariç: masa hattından, T-052) CPaaS araması commit'ten sonra başlatılır (T-050).
   */
  async call(id: string, n: number, operatorId: string, now?: Date): Promise<EventWithChain> {
    await this.replanIfStale(id, now);
    let plan: { callId: string; fresh: boolean; timeoutSec: number } | null = null;
    const res = await this.events.operate(
      id,
      operatorId,
      async (c) => {
        const run = await this.ensureRun(c);
        const step = this.current(run, n, c);
        if (!step.calledAt) {
          step.calledAt = c.now.toISOString();
          step.operatorId = operatorId;
          await this.repo.updateStep(c.tx, run.id, step);
        }
        if (c.ev.state === 'OPERATOR_ASSIGNED') c.transition('CONTACT_CHAIN');
        // T-087 (S5.2): sesli cihaz adımı sırası gelen cihazı kendi numarasından arar (1. / 2. sesli cihaz, telefon);
        // "en iyi cihaza yeniden" doğrulayan veya sesli arama sırasında ilk çevrimiçi sesli cihaz. Cihazın numarası
        // yoksa rehberdeki rol numarası (saat / telefon; rehberde tek saat numarası olduğundan 2. cihaz kendi
        // numarası olmadan CPaaS'la aranmaz).
        const dev =
          isDeviceStep(step) && this.telephony?.enabled
            ? deviceForStep(step, await this.ladderContext(c.tx, c.ev, c.now), corroboratorOf(c.ev))
            : undefined;
        const voice = step.target === 'VOICE_DEVICE' && dev ? (voiceTargetOf(dev) ?? undefined) : undefined;
        const p = await this.telephony?.prepare(c.tx, {
          eventId: c.ev.id,
          personId: c.ev.protectedPersonId,
          step,
          operatorId,
          ignoreHours: ignoreHours(c.ev, step),
          ...(voice ? { voice } : {}),
          ...(dev ? { deviceId: dev.id } : {}),
        });
        if (p) plan = { ...p, timeoutSec: step.timeoutSec };
        return this.result(c, run);
      },
      { now },
    );
    const started = plan as { callId: string; fresh: boolean; timeoutSec: number } | null;
    if (!started?.fresh || !this.telephony) return res;
    await this.telephony.dial(started.callId, started.timeoutSec);
    return { ...res, calls: await this.telephony.callsFor(id) };
  }

  /** Okunan operatör metni (ör. 112 şablonu) için zaman damgası (T-024). */
  scriptRead(id: string, n: number, operatorId: string, now?: Date): Promise<EventWithChain> {
    return this.events.operate(
      id,
      operatorId,
      async (c) => {
        const run = await this.ensureRun(c);
        const step = run.steps.find((s) => s.n === n);
        if (!step) throw fail(ConflictException, 'O-ERR-STEP-NONE');
        step.scriptReadAt = c.now.toISOString();
        await this.repo.updateStep(c.tx, run.id, step);
        return this.result(c, run);
      },
      { now },
    );
  }

  async stepResult(id: string, n: number, operatorId: string, body: unknown, now?: Date): Promise<EventWithChain> {
    const b = this.parseResult(body);
    await this.replanIfStale(id, now);
    return this.events.operate(
      id,
      operatorId,
      async (c) => {
        const run = await this.ensureRun(c);
        const step = this.current(run, n, c);
        // T-087 (S5.1): "bağlandı, ses yok" yalnız sesli cihaz aramasında (otomatik cevap) anlamlıdır.
        if (b.result === 'SILENT' && !isDeviceStep(step)) throw fail(BadRequestException, 'O-ERR-SILENT-DEVICE-ONLY');
        // T-105 (S-B-053): yakını uzaktan "iyidir" dediyse kişiye ulaşılmış değildir; zincir sürer.
        const contactOk = b.result === 'REACHED' && b.assessment === 'OK' && CONTACT_TARGETS.has(step.target);
        const hearsay = contactOk && !b.withPerson && (b.withPerson === false || requireWithPerson());
        Object.assign(step, {
          result: b.result,
          assessment: b.assessment,
          note: b.note ?? step.note,
          reason: hearsay ? OK_NOT_WITH : b.reason,
          triage: b.triage,
          withPerson: CONTACT_TARGETS.has(step.target) ? b.withPerson : undefined,
          operatorId,
          completedAt: c.now.toISOString(),
        });
        await this.repo.updateStep(c.tx, run.id, step);
        if (c.ev.state === 'OPERATOR_ASSIGNED') c.transition('CONTACT_CHAIN');

        if (c.ev.state === 'DISPATCH') {
          // T-105: 112 arandıktan sonra geri açılan yakın / anahtar sahibi adımı; 112 süreci değişmez, yalnız kaydedilir.
        } else if (step.kind === CALL_112) {
          if (b.result === 'REACHED') {
            if (c.ev.state !== 'CONFIRMED_EMERGENCY') c.transition('CONFIRMED_EMERGENCY', '112');
            c.transition('DISPATCH', '112 arandı');
          } else {
            await this.append112(c, run); // 112'ye ulaşılamadı: tekrar denenir
            if (b.result !== 'SKIPPED') this.alert112Unreached(c, run);
          }
        } else if (b.result === 'REACHED' && b.assessment === 'OK' && !hearsay) {
          c.transition('CONFIRMED_OK', `adım ${step.n}`);
          await this.skipPending(c, run, operatorId, 'resolved');
        } else if (b.result === 'REACHED' && b.assessment === 'EMERGENCY') {
          c.transition('CONFIRMED_EMERGENCY', `adım ${step.n}`);
          await this.toEmergency(c, run, operatorId, 'emergency');
        } else if (b.result === 'SILENT') {
          // S5.1: otomatik cevaplı arama 20 sn sessiz → "cevap yok" değil, olası acil durum (işitme/konuşma güçlüğü
          // varsa yalnız "ulaşılamadı"; S5.9). Zincir sürer, konsol uyarır; 112 kararı operatörün (S5.8).
          if (!(await personFacts(c.tx, c.ev.protectedPersonId, c.now))?.impaired) {
            await this.repo.audit(c.tx, c.ev.id, operatorId, 'chain.possible_emergency', {
              n: step.n,
              kind: step.kind,
            });
            c.publish(TOPICS.eventUpdated, { eventId: c.ev.id, reason: 'POSSIBLE_EMERGENCY', n: step.n });
          }
        }

        if (b.result === 'WRONG_NUMBER') await this.reportWrongNumber(c, step);

        c.publish(TOPICS.chainStepResult, {
          eventId: c.ev.id,
          n: step.n,
          kind: step.kind,
          result: b.result,
          ...(b.assessment ? { assessment: b.assessment } : {}),
          operatorId,
          at: c.now.toISOString(),
        });
        await this.repo.audit(c.tx, c.ev.id, operatorId, 'chain.step.result', {
          n: step.n,
          kind: step.kind,
          result: b.result,
          assessment: b.assessment ?? null,
          ...(hearsay ? { withPerson: false } : contactOk && !b.withPerson ? { withPerson: null } : {}),
        });
        await this.advance(c, run);
        return this.result(c, run);
      },
      { now },
    );
  }

  /**
   * Ctrl+1: doğrudan 112. Kalan adımlar SKIPPED(reason=escalate) olur, olay CONFIRMED_EMERGENCY. Gerekçe isteğe bağlı
   * (kod ya da serbest metin). T-105 (S-B-060): "iyi" teyidinden sonra durum kötüleşirse de çalışır; o zaman gerekçe
   * zorunludur (verilmiş bir teyit geri alınıyor).
   */
  async escalate112(id: string, operatorId: string, body: unknown, now?: Date): Promise<EventWithChain> {
    const raw = text((body as { reason?: unknown } | null)?.reason, REASON_MAX, 'reason');
    const code = DISPATCH_REASONS.find((x) => x === raw);
    const note = code ? t(REASON_TEXT[code]) : raw;
    return this.events.operate(
      id,
      operatorId,
      async (c) => {
        const run = await this.ensureRun(c);
        const from = c.ev.state;
        if (from === 'CONFIRMED_OK' && !raw) throw fail(BadRequestException, 'O-ERR-REASON-REQUIRED');
        if (from === 'OPERATOR_ASSIGNED' || from === 'CONTACT_CHAIN' || from === 'CONFIRMED_OK')
          c.transition('CONFIRMED_EMERGENCY', note);
        else if (from !== 'CONFIRMED_EMERGENCY') throw fail(ConflictException, 'O-ERR-NO-112-SHORTCUT');
        await this.toEmergency(c, run, operatorId, 'escalate', note);
        await this.repo.audit(c.tx, c.ev.id, operatorId, 'chain.escalate_112', {
          from,
          ...(code ? { reason: code } : {}),
        });
        return this.result(c, run);
      },
      { now },
    );
  }

  /**
   * T-105: atlanmış adımı geri aç (ör. saat dışı diye atlanan anahtar sahibi). T-113: meşgul çıkan yakın, komşu ve
   * anahtar sahibi adımı da açılır; hattı birkaç dakika sonra boşalmış olabilir. 112 bekliyorsa önce o tamamlanır; 112
   * arandıktan sonra (DISPATCH) yakın adımları yine açılabilir: kapıyı açacak kişiyi aramak için. Aranmakta olan (sonucu
   * yazılmamış) adım varken açılmaz: geri açılan adım sıraya girer, süren aramanın sonucu yazılamaz olurdu. Yükseltilen
   * olayın eski planı da açılmaz; yeni planda aynı kişiler vardır.
   */
  async reopen(id: string, n: number, operatorId: string, body: unknown, now?: Date): Promise<EventWithChain> {
    const reason = text((body as { reason?: unknown } | null)?.reason, REASON_MAX, 'reason');
    if (!reason) throw fail(BadRequestException, 'O-ERR-REASON-REQUIRED');
    return this.events.operate(
      id,
      operatorId,
      async (c) => {
        const run = await this.ensureRun(c);
        const step = run.steps.find((s) => s.n === n);
        if (!step) throw fail(ConflictException, 'O-ERR-STEP-NONE');
        const skipped = step.result === 'SKIPPED' || step.result === 'OFFLINE_SKIPPED';
        const busy = step.result === 'BUSY' && CONTACT_TARGETS.has(step.target);
        const oldPlan = run.steps.some((s) => s.reason === UPGRADED && s.n >= step.n);
        if ((!skipped && !busy) || oldPlan) throw fail(ConflictException, 'O-ERR-STEP-NOT-SKIPPED');
        if (c.ev.state === 'CONFIRMED_EMERGENCY') throw fail(ConflictException, 'O-ERR-STEP-112-FIRST');
        const open = c.ev.state === 'OPERATOR_ASSIGNED' || c.ev.state === 'CONTACT_CHAIN';
        if (!open && !(c.ev.state === 'DISPATCH' && step.kind !== CALL_112))
          throw fail(ConflictException, 'O-ERR-STEP-STATE');
        if (run.steps.some((s) => s.calledAt && !s.result)) throw fail(ConflictException, 'O-ERR-CALL-IN-PROGRESS');
        const was = { result: step.result, code: step.reason?.startsWith('O-') ? step.reason : null };
        Object.assign(step, {
          result: undefined,
          reason: undefined,
          assessment: undefined,
          completedAt: undefined,
          calledAt: undefined,
          operatorId: undefined,
          note: reason,
          reopenedAt: c.now.toISOString(),
        });
        await this.repo.updateStep(c.tx, run.id, step);
        c.publish(TOPICS.eventUpdated, { eventId: c.ev.id, reason: 'STEP_REOPENED', n });
        await this.repo.audit(c.tx, c.ev.id, operatorId, 'chain.step.reopened', { n, kind: step.kind, was });
        return this.result(c, run);
      },
      { now },
    );
  }

  /**
   * T-105: adımın numarasını göster (arama sistemi çalışmıyor ya da 112 soruyor). Yalnız olayı yürüten operatöre;
   * her gösterim denetlenir (numara ve not yazılmaz). 112 adımında kişinin kendi numarası döner.
   */
  async revealNumber(
    id: string,
    n: number,
    operatorId: string,
    body: unknown,
    now?: Date,
  ): Promise<{ number: string; expiresInSec: number }> {
    const b = (body ?? {}) as { reason?: unknown; note?: unknown };
    const reason = REVEAL_REASONS.find((x) => x === b.reason);
    if (!reason) throw fail(BadRequestException, 'O-ERR-REASON-REQUIRED');
    const note = text(b.note, REASON_MAX, 'note');
    return this.events.operate(
      id,
      operatorId,
      async (c) => {
        const run = await this.ensureRun(c);
        const step = run.steps.find((s) => s.n === n);
        if (!step) throw fail(ConflictException, 'O-ERR-STEP-NONE');
        const dev = isDeviceStep(step)
          ? deviceForStep(step, await this.ladderContext(c.tx, c.ev, c.now), corroboratorOf(c.ev))
          : undefined;
        const number = await this.telephony?.numberFor(c.tx, {
          personId: c.ev.protectedPersonId,
          step,
          now: c.now,
          ignoreHours: ignoreHours(c.ev, step),
          ...(dev ? { deviceId: dev.id, voice: voiceTargetOf(dev) ?? undefined } : {}),
        });
        if (!number) throw fail(ConflictException, 'O-ERR-NUMBER-NOT-SET');
        if (note && !step.note) {
          step.note = note;
          await this.repo.updateStep(c.tx, run.id, step);
        }
        await this.repo.audit(c.tx, c.ev.id, operatorId, 'contact.number_revealed', {
          n,
          kind: step.kind,
          reason,
          ...(note ? { note: true } : {}),
        });
        return { number, expiresInSec: REVEAL_SEC };
      },
      { now },
    );
  }

  /** E-07 kapatma: bekleyen adımlar SKIPPED(reason=closed), olay kapanır. */
  async close(id: string, operatorId: string, body: unknown, now?: Date): Promise<EventWithChain> {
    const b = (body ?? {}) as {
      outcome?: unknown;
      note?: unknown;
      followUpAfterHours?: unknown;
      notified112?: unknown;
      familySummary?: unknown;
      seenSources?: unknown;
    };
    const note = text(b.note, NOTE_MAX, 'note');
    if (typeof b.outcome !== 'string') throw fail(BadRequestException, 'O-ERR-OUTCOME-REQUIRED');
    const outcome = b.outcome;
    if (b.followUpAfterHours !== undefined && b.followUpAfterHours !== null && typeof b.followUpAfterHours !== 'number')
      throw fail(BadRequestException, 'A-ERR-FIELD-NUMBER', { field: 'followUpAfterHours' });
    const hours = typeof b.followUpAfterHours === 'number' ? b.followUpAfterHours : undefined;
    if (b.notified112 !== undefined && typeof b.notified112 !== 'boolean')
      throw fail(BadRequestException, 'A-ERR-FIELD-BOOLEAN', { field: 'notified112' });
    const notified112 = b.notified112 === true;
    const summary = parseSummary(b.familySummary);
    if (b.seenSources !== undefined && !(Number.isInteger(b.seenSources) && Number(b.seenSources) >= 0))
      throw fail(BadRequestException, 'A-ERR-FIELD-NUMBER', { field: 'seenSources' });
    const seen = b.seenSources as number | undefined;
    return this.events.operate(
      id,
      operatorId,
      async (c) => {
        // Konsolun görmediği bir alarm eklenmiş: operatör ona bakmadan olay kapanmasın.
        if (seen !== undefined && seen < c.ev.lastAlarmSource) throw fail(ConflictException, 'O-ERR-NEW-ALARM-SINCE');
        const run = await this.repo.run(c.ev.id, c.tx);
        if (summary && !summaryFits(summary.code, { outcome, notified112, ev: c.ev, steps: run?.steps ?? [] }))
          throw fail(BadRequestException, 'O-ERR-SUMMARY-MISMATCH');
        await c.finish(outcome, note, hours, notified112);
        if (summary) await c.tx.update(event).set({ familySummary: summary }).where(eq(event.id, c.ev.id));
        if (run) await this.skipPending(c, run, operatorId, 'closed');
        return this.result(c, run);
      },
      { now },
    );
  }

  /**
   * GET /events/{id}/script?kind=dispatch112 — 112'ye okunacak metin, olay ve kişi bilgisiyle doldurulur (sıra ve
   * boş alan kuralı: dispatch-script.ts). Yalnız olayı yürüten operatöre (sağlık verisi yalnız olay anında çözülür);
   * erişim audit.log'a yazılır (içerik yazılmaz).
   */
  async dispatchScript(id: string, operatorId: string, kind: unknown, now?: Date): Promise<DispatchScript> {
    if (kind !== 'dispatch112') throw fail(BadRequestException, 'O-ERR-UNKNOWN-TEMPLATE');
    return this.events.operate(
      id,
      operatorId,
      async (c) => {
        const card = await this.cardOf(c, operatorId, 'dispatch112');
        const person = await personFacts(c.tx, c.ev.protectedPersonId, c.now);
        const run = await this.repo.run(c.ev.id, c.tx);
        const steps = run?.steps ?? [];
        const location = await this.locationOf(c.tx, c.ev, person, c.now);
        const first = locationFirst(location, ladderOf(this.rules.current()).awayFromHomeM);
        const script = buildDispatchScript({
          type: c.ev.type,
          confirmedBy: confirmedBy(steps, await this.repo.escalateReason(c.tx, c.ev.id)),
          person,
          location,
          locationFirst: first,
          triage: latestTriage(steps),
          medical: card?.medical ?? null,
          doorNote: card?.doorAccessNote ?? null,
          year: c.now.getUTCFullYear(),
        });
        // 112'ye söylenen yer burada saklanır (dispatch.spoken_place bundan yazılır): sonuç dakikalar sonra girilince
        // yeniden hesaplanan yer, okunandan farklı çıkabilir. "Okundu"dan sonra değişmez.
        const step = steps.find((s) => s.kind === CALL_112 && !s.result);
        if (run && step && !step.scriptReadAt)
          await this.repo.saveSpokenPlace(c.tx, run.id, step.n, spokenPlace(location, first, person));
        await this.repo.audit(c.tx, c.ev.id, operatorId, 'event.script_viewed', { kind });
        return script;
      },
      { now, accept: false },
    );
  }

  /**
   * GET /v1/events/{id}/person — olayı yürüten operatöre kişi kartı (adres, kapı notu, tıbbi özet). Sağlık verisi
   * yalnız burada ve 112 şablonunda çözülür; her çözüm denetim kaydına yazılır. Profil yoksa null.
   */
  async personCard(id: string, operatorId: string, now?: Date): Promise<EventPersonCard | null> {
    return this.events.operate(id, operatorId, (c) => this.cardOf(c, operatorId, 'event_card'), {
      now,
      accept: false,
    });
  }

  // ---- iç ----

  private async cardOf(c: OperatorCtx, operatorId: string, purpose: string) {
    if (!this.profile) return null;
    return this.profile.eventCard(c.tx, c.ev.protectedPersonId, { eventId: c.ev.id, operatorId, purpose }, c.now);
  }

  private result(c: OperatorCtx, run: Run | null): Promise<EventWithChain> {
    return this.present(c.tx, c.ev, run, c.ev.operatorId, c.now);
  }

  /** Olay görünümü (GET ve operatör işlemlerinin cevabı). */
  private async present(
    q: Db | Tx,
    ev: EventRecord,
    run: Run | null,
    viewer: string | undefined,
    now = new Date(),
  ): Promise<EventWithChain> {
    const personId = ev.protectedPersonId;
    const person = await personFacts(q, personId, now);
    const contacts = await chainContacts(q, personId);
    const mine = !!viewer && viewer === ev.operatorId && OPERATOR_STATES.has(ev.state);
    const chain = run ? view(run) : null;
    const sub = await subscriptionProtection(q, personId, now);
    const personReached = await this.events.personReached(ev.id, q);
    return {
      event: ev,
      chain: chain && {
        ...chain,
        steps: chain.steps.map(({ triage, ...s }) =>
          mine
            ? { ...s, ...(triage ? { triage } : {}), ...partyOf(contacts, s, ev, person?.timezone ?? DEFAULT_TZ, now) }
            : s,
        ),
      },
      calls: (await this.telephony?.callsFor(ev.id, q)) ?? [],
      ladder: await this.ladderView(q, ev, run, person, personReached),
      location: await this.locationOf(q, ev, person, now),
      personFlags: {
        noAddress: !person?.address,
        noContacts: !contacts.some((x) => x.role === 'CONTACT' || x.role === 'NEIGHBOR'),
        neighborOnly: contacts.some((x) => x.role === 'NEIGHBOR') && !contacts.some((x) => x.role === 'CONTACT'),
        city: person?.city ?? null,
        ...provinceOf(this.rules.current(), person?.city ?? null),
      },
      hold: person?.hold ?? null,
      subscription: { status: sub.status, protectionActive: sub.protectionActive },
      timeline: await timelineOf(q, ev),
      personReached,
    };
  }

  /** Kişi evde mi, nerede (T-105): taze ve isabetli değilse UNKNOWN. */
  private async locationOf(
    q: Db | Tx,
    ev: EventRecord,
    person: PersonFacts | null,
    now: Date,
  ): Promise<EventLocationView | null> {
    if (!ev.location) return null;
    return locationView(
      ev.location as RawLocation,
      await measuredAt(q, ev),
      person?.home ?? null,
      ladderOf(this.rules.current()).awayFromHomeM,
      now,
    );
  }

  // ---- T-087 merdiven ----

  private async ladderContext(q: Db | Tx, ev: EventRecord, now: Date): Promise<LadderContext> {
    const pack = this.rules.current();
    const person = await personFacts(q, ev.protectedPersonId, now);
    const keyHolders = (await chainContacts(q, ev.protectedPersonId)).filter((x) => x.hasKey);
    const open = pickKeyHolder(keyHolders, now, person?.timezone ?? DEFAULT_TZ, { ignoreHours: ignoreHours(ev) });
    return {
      now,
      devices: await deviceSummaries(q, pack, ev.protectedPersonId, now),
      impaired: !!person?.impaired,
      awayFromHome: (await this.locationOf(q, ev, person, now))?.state === 'AWAY',
      keyHolder: open ? 'AVAILABLE' : keyHolders.length ? 'OUT_OF_HOURS' : 'NONE',
      p1OfflineSkipMin: ev.priority === 1 ? p1OfflineSkipMinOf(pack) : null,
    };
  }

  /**
   * Sıradaki adım(lar) sistemce atlanabiliyorsa atlanır (S5.1 çevrimdışı cihaz, S5.5 evden uzak, S5.6 anahtar sahibi
   * yok, S5.9 işitme/konuşma güçlüğü). Operatör yalnız aranabilir adımı görür; her atlama kayıtlı (SYSTEM).
   */
  private async advance(c: OperatorCtx, run: Run) {
    if (c.ev.state !== 'OPERATOR_ASSIGNED' && c.ev.state !== 'CONTACT_CHAIN') return;
    let ctx: LadderContext | undefined;
    for (let step = currentStep(run.steps); step; step = currentStep(run.steps)) {
      ctx ??= await this.ladderContext(c.tx, c.ev, c.now);
      const skip = autoSkip(
        step,
        run.steps.filter((s) => s.result),
        ctx,
      );
      if (!skip) return;
      Object.assign(step, { result: skip.result, reason: skip.reason, completedAt: c.now.toISOString() });
      await this.repo.updateStep(c.tx, run.id, step);
      c.publish(TOPICS.chainStepResult, {
        eventId: c.ev.id,
        n: step.n,
        kind: step.kind,
        result: skip.result,
        reason: skip.reason,
        operatorId: null,
        at: c.now.toISOString(),
      });
      await this.repo.audit(c.tx, c.ev.id, null, 'chain.step.auto_skipped', {
        n: step.n,
        kind: step.kind,
        result: skip.result,
        reason: skip.reason,
      });
    }
  }

  /**
   * Olay türünün adımları: P1'de sesli cihaz adımları otomatik cevap süresini taşır (yanınızdayız aramasında asla;
   * S5.8). Kuralı P1 olmayan olay P1'e yükseldiyse (kişi yardım istedi) zincirin sonuna 112 adımı da girer.
   * Doğrulanmış düşmede doğrulayan cihaz önce aranır (S3.3).
   */
  private async plan(c: OperatorCtx): Promise<ChainStep[]> {
    if (!c.rule) return [];
    const { autoAnswerSec } = ladderOf(this.rules.current());
    const devices = await deviceSummaries(c.tx, this.rules.current(), c.ev.protectedPersonId, c.now);
    // S5.2: "2. sesli cihaz" yalnız kişinin ikinci sesli giyilebilir cihazı varsa.
    let steps = dropMissingVoiceSteps(buildSteps(c.rule, c.ev.isTest, this.proc), devices);
    const urgent = c.ev.priority === 1 && !c.ev.isTest;
    if (urgent && !steps.some((s) => s.kind === CALL_112))
      steps = [...steps, stepOf(CALL_112, (steps.at(-1)?.n ?? 0) + 1, c.rule, this.proc)];
    if (urgent && autoAnswerSec > 0) steps = steps.map((s) => (isDeviceStep(s) ? { ...s, autoAnswerSec } : s));
    const by = corroboratorOf(c.ev);
    if (by) {
      const d = devices.find((x) => x.id === by);
      steps = orderForCorroboration(steps, d ? voiceTargetOf(d) : null);
    }
    return steps;
  }

  /** Konsol özeti: 112 son sınırı (kuyruğa düşüşten), doğrulama, olası acil durum, Apple akışı. */
  private async ladderView(
    q: Db | Tx,
    ev: EventRecord,
    run: Run | null,
    person: PersonFacts | null,
    personReached: boolean,
  ): Promise<LadderView> {
    const sec = ev.isTest ? null : call112DeadlineSecOf(this.rules.current(), ev);
    const impaired = !!person?.impaired;
    return {
      // Kişiye ulaşıldıysa geri sayım durur; acil teyidinde 112 bildirilene kadar sürer (queue-view.ts ile aynı).
      call112DeadlineAt: personReached && !emergencyConfirmed(ev) ? null : call112Deadline(ev, sec),
      call112DeadlineSec: sec,
      corroborated: !!ev.corroboratedAt,
      sourceDeviceCount: ev.sourceDeviceIds.length,
      cancelledByDeviceId: ev.cancelledByDeviceId ?? null,
      possibleEmergency: !impaired && !!run?.steps.some((s) => s.result === 'SILENT'),
      hearingSpeechImpaired: impaired,
      platformSosFlow: await platformSosFlow(q, ev.protectedPersonId, ev.sourceSignalIds),
      welfareReason: ev.type === 'WELFARE_CHECK' ? await welfareReasonOf(q, ev.id) : null,
      prompts: await promptsOf(q, ev.id, new Date()),
    };
  }

  /**
   * Olay operatördeyken yükseltildiyse (ör. üstlenilmiş TEST'e SOS) zincir, olayı tutan operatör adına AYRI bir
   * transaction'da yeniden planlanır. Uçtan uca bulgu (2026-11-13): yeniden planlama yalnız adım işleminin içinde
   * yapılıyordu; konsol eski adım numarasını gönderince 409 ile birlikte geri alınıyor, operatör zinciri hiç
   * ilerletemiyor ve GET eski TEST metnini gösteriyordu. Eş zamanlı devralma / kapanışta sessizce geçilir.
   */
  private async replanIfStale(id: string, now?: Date): Promise<void> {
    const run = await this.repo.run(id);
    if (!run?.eventType) return;
    const ev = await this.events.get(id).catch(() => null);
    if (!ev?.operatorId || !OPERATOR_STATES.has(ev.state)) return;
    if (run.eventType === ev.type && run.isTest === ev.isTest) return;
    await this.events
      .operate(
        id,
        ev.operatorId,
        async (c) => {
          const r = await this.ensureRun(c);
          await this.advance(c, r);
          return null;
        },
        { now, accept: false },
      )
      .catch((e: unknown) => {
        if (!(e instanceof ConflictException)) throw e;
      });
  }

  private async ensureRun(c: OperatorCtx): Promise<Run> {
    const existing = await this.repo.run(c.ev.id, c.tx);
    if (existing) {
      const stale = existing.eventType && (existing.eventType !== c.ev.type || existing.isTest !== c.ev.isTest);
      return stale ? this.replan(c, existing) : existing;
    }
    const steps = await this.plan(c);
    return this.repo.createRun(
      c.tx,
      c.ev.id,
      {
        country: this.proc.country,
        procedureVersion: this.proc.version,
        rulesVersion: c.rulesVersion,
        eventType: c.ev.type,
        isTest: c.ev.isTest,
      },
      steps,
    );
  }

  /**
   * Olay yükseltildi (ör. TEST'e SOS geldi): eski planın bekleyen adımları 'upgraded' ile atlanır, yeni türün planı
   * (gerçek olay → 112 dahil) arkasına eklenir. Tamamlanmış adımlar ve sonuçları korunur.
   */
  private async replan(c: OperatorCtx, run: Run): Promise<Run> {
    for (const s of run.steps.filter((x) => !x.result)) {
      Object.assign(s, { result: 'SKIPPED', reason: UPGRADED, completedAt: c.now.toISOString() });
      await this.repo.updateStep(c.tx, run.id, s);
    }
    const base = run.steps.at(-1)?.n ?? 0;
    const fresh = (await this.plan(c)).map((s, i) => ({ ...s, n: base + i + 1 }));
    for (const s of fresh) await this.repo.appendStep(c.tx, run.id, s);
    await this.repo.replanned(c.tx, run.id, c.ev.type, c.ev.isTest);
    return { ...run, steps: [...run.steps, ...fresh], eventType: c.ev.type, isTest: c.ev.isTest };
  }

  private current(run: Run, n: number, c: OperatorCtx): ChainStep {
    const step = currentStep(run.steps);
    if (!step || step.n !== n) throw fail(ConflictException, 'O-ERR-STEP-ORDER');
    const ok =
      c.ev.state === 'OPERATOR_ASSIGNED' ||
      c.ev.state === 'CONTACT_CHAIN' ||
      (c.ev.state === 'CONFIRMED_EMERGENCY' && step.kind === CALL_112) ||
      (c.ev.state === 'DISPATCH' && !!step.reopenedAt);
    if (!ok) throw fail(ConflictException, 'O-ERR-STEP-STATE');
    return step;
  }

  private async skipPending(c: OperatorCtx, run: Run, operatorId: string, reason: string, note?: string) {
    for (const s of run.steps.filter((x) => !x.result)) await this.skip(c, run, s, operatorId, reason, note);
  }

  private async skip(c: OperatorCtx, run: Run, s: ChainStep, operatorId: string, reason: string, note?: string) {
    Object.assign(s, { result: 'SKIPPED', reason, note, operatorId, completedAt: c.now.toISOString() });
    await this.repo.updateStep(c.tx, run.id, s);
  }

  /** Acil: 112 dışındaki bekleyen adımlar atlanır; bekleyen 112 adımı yoksa eklenir (test olayı dahil). */
  private async toEmergency(c: OperatorCtx, run: Run, operatorId: string, reason: string, note?: string) {
    for (const s of run.steps.filter((x) => !x.result && x.kind !== CALL_112))
      await this.skip(c, run, s, operatorId, reason, note);
    if (!run.steps.some((x) => !x.result && x.kind === CALL_112)) await this.append112(c, run);
  }

  /**
   * T-113 (S-B-057): 112'ye ikinci ve sonraki her başarısız denemede amire hemen O-112-UNREACHED (60 sn'lik
   * O-EMERGENCY-NO-112 taraması beklenmez). Gerekçeyle atlanan adım deneme sayılmaz; test olayında uyarı yok.
   */
  private alert112Unreached(c: OperatorCtx, run: Run) {
    const failed = run.steps.filter(
      (s) => s.kind === CALL_112 && s.result && s.result !== 'REACHED' && s.result !== 'SKIPPED',
    ).length;
    if (c.ev.isTest || failed < 2) return;
    c.publish(TOPICS.supervisorAlert, {
      code: 'O-112-UNREACHED',
      eventId: c.ev.id,
      eventType: c.ev.type,
      at: c.now.toISOString(),
      dedupeKey: `112-unreached:${c.ev.id}:${failed}`,
    });
  }

  /**
   * T-113 (S-B-042): numarayı düzeltebilecek hesap sahibine haber (acil değil). Olay + rehber kaydı başına bir kez;
   * kayıt düzeltilmezse sonraki olay yeniden hatırlatır (kayıt düzenlenince kimliği değişmediği için yalnız kayıt
   * kimliğine bağlanan anahtar ikinci yanlış numarayı sonsuza dek susturur). Yükte numara ve ad yok.
   */
  private async reportWrongNumber(c: OperatorCtx, step: ChainStep) {
    if (c.ev.isTest || step.kind === CALL_112) return;
    const contacts = await chainContacts(c.tx, c.ev.protectedPersonId);
    const [dialed] = await c.tx
      .select({ contactId: call.contactId })
      .from(call)
      .where(and(eq(call.eventId, c.ev.id), eq(call.stepN, step.n)))
      .orderBy(desc(call.createdAt))
      .limit(1);
    const who =
      contacts.find((x) => x.id === dialed?.contactId) ??
      contactForStep(contacts, step, {
        now: c.now,
        timeZone: (await personFacts(c.tx, c.ev.protectedPersonId, c.now))?.timezone ?? DEFAULT_TZ,
        ignoreHours: ignoreHours(c.ev, step),
      });
    const role = (who?.role ??
      (isDeviceStep(step)
        ? 'ELDER'
        : step.target === 'CONTACT'
          ? 'CONTACT'
          : 'NEIGHBOR')) as keyof typeof WRONG_NUMBER_TEXT;
    c.publish(TOPICS.notifyRequested, {
      code: WRONG_NUMBER_TEXT[role],
      audience: 'FAMILY',
      memberRole: 'OWNER',
      protectedPersonId: c.ev.protectedPersonId,
      eventId: c.ev.id,
      dedupeKey: `wrong-number:${c.ev.id}:${who?.id ?? step.target}`,
      ...(role === 'CONTACT' ? { vars: { n: who?.priority ?? step.contactIndex ?? 1 } } : {}),
    } satisfies NotifyRequest);
  }

  private async append112(c: OperatorCtx, run: Run) {
    const step = stepOf(CALL_112, (run.steps.at(-1)?.n ?? 0) + 1, c.rule, this.proc);
    await this.repo.appendStep(c.tx, run.id, step);
    run.steps.push(step);
  }

  private parseResult(body: unknown): StepResultBody {
    const b = (body ?? {}) as Record<string, unknown>;
    if (!STEP_RESULTS.includes(b.result as StepResult)) throw fail(BadRequestException, 'O-ERR-RESULT-INVALID');
    const result = b.result as StepResult;
    if (b.assessment !== undefined && b.assessment !== 'OK' && b.assessment !== 'EMERGENCY')
      throw fail(BadRequestException, 'O-ERR-ASSESSMENT-INVALID');
    if (b.assessment !== undefined && result !== 'REACHED')
      throw fail(BadRequestException, 'O-ERR-ASSESSMENT-REACHED-ONLY');
    if (b.withPerson !== undefined && typeof b.withPerson !== 'boolean')
      throw fail(BadRequestException, 'A-ERR-FIELD-BOOLEAN', { field: 'withPerson' });
    if (b.triage !== undefined && !isTriage(b.triage)) throw fail(BadRequestException, 'O-ERR-TRIAGE-INVALID');
    const reason = text(b.reason, REASON_MAX, 'reason');
    if (result === 'SKIPPED' && !reason) throw fail(BadRequestException, 'O-ERR-SKIP-REASON');
    return {
      result,
      ...(b.assessment ? { assessment: b.assessment as StepAssessment } : {}),
      ...(text(b.note, NOTE_MAX, 'note') ? { note: text(b.note, NOTE_MAX, 'note') } : {}),
      ...(reason ? { reason } : {}),
      ...(b.withPerson !== undefined ? { withPerson: b.withPerson as boolean } : {}),
      ...(b.triage ? { triage: b.triage as StepTriage } : {}),
    };
  }
}

const said = (s: ChainStep, assessment: StepAssessment) => s.result === 'REACHED' && s.assessment === assessment;
/** Kişi kendisi "iyiyim" dedi ya da yakını yanındayken "iyi" dedi. */
const okConfirmed = (s: ChainStep) =>
  said(s, 'OK') && (isDeviceStep(s) || (CONTACT_TARGETS.has(s.target) && s.withPerson === true));

/** 112 betiğinin "ne oldu" satırı: yalnız gerçekten söylenen (ScriptInput.confirmedBy). */
function confirmedBy(steps: ChainStep[], escalated: DispatchReason | undefined): ScriptInput['confirmedBy'] {
  if (steps.some((s) => isDeviceStep(s) && said(s, 'EMERGENCY'))) return 'PERSON';
  if (escalated === 'CONTACT_REQUESTED' || steps.some((s) => CONTACT_TARGETS.has(s.target) && said(s, 'EMERGENCY')))
    return 'CONTACT';
  return steps.some(okConfirmed) ? 'AFTER_OK' : null;
}

/** Aileye bırakılan özet olayda olanla uyuşuyor mu: olmamış bir şey ("görüştük", "112 yönlendirildi") söylenmez. */
function summaryFits(
  code: FamilySummaryCode,
  x: { outcome: string; notified112: boolean; ev: EventRecord; steps: ChainStep[] },
): boolean {
  switch (code) {
    case 'F-SUM-OK':
      return x.outcome !== 'UNREACHABLE' && x.outcome !== 'EMERGENCY' && x.steps.some(okConfirmed);
    case 'F-SUM-112':
      return (
        x.ev.transitions.some((s) => s.to === 'DISPATCH') ||
        (x.notified112 && (x.outcome === 'EMERGENCY' || x.outcome === 'UNREACHABLE'))
      );
    case 'F-SUM-FALSE':
      return x.outcome === 'FALSE_ALARM';
    case 'F-SUM-UNREACHABLE':
      return x.outcome === 'UNREACHABLE';
  }
}

/** Kapanışta aileye bırakılan özet (biçim; zincirle uyumu `summaryFits`). */
function parseSummary(v: unknown): { code: FamilySummaryCode; note: string | null } | null {
  if (v === undefined || v === null) return null;
  const b = v as { code?: unknown; note?: unknown };
  const code = FAMILY_SUMMARY_CODES.find((x) => x === b.code);
  if (!code) throw fail(BadRequestException, 'A-ERR-FIELD-INVALID', { field: 'familySummary.code' });
  return { code, note: text(b.note, FAMILY_NOTE_MAX, 'familySummary.note') ?? null };
}

/** T-105: adımda kim var (numarasız). Aranmış adımda arama anındaki seçim gösterilir. */
function partyOf(
  contacts: ChainContact[],
  step: ChainStep,
  ev: EventRecord,
  timeZone: string,
  now: Date,
): { party?: StepParty } {
  if (!CONTACT_TARGETS.has(step.target)) return {};
  const at = step.calledAt ? new Date(step.calledAt) : now;
  // Saat dışı diye atlanan adımda da kim olduğu görünür: operatör geri açmaya buna bakarak karar verir.
  const any = ignoreHours(ev, step) || step.reason === SKIP.outOfHours;
  const c = contactForStep(contacts, step, { now: at, timeZone, ignoreHours: any });
  if (!c) return {};
  return { party: { name: c.displayName, relation: c.relation, hasKey: c.hasKey, arrivalMin: c.arrivalMin } };
}

/** T-105: olayın geçişleri ve aileden gelen "yolda" notları, eskiden yeniye. */
async function timelineOf(q: Db | Tx, ev: EventRecord): Promise<EventTimelineItem[]> {
  const items: EventTimelineItem[] = ev.transitions.map((x) => ({
    at: x.at,
    from: x.from ?? null,
    to: x.to,
    actor: x.actorId ?? x.actorKind,
    note: x.note ?? null,
  }));
  const coming = await q
    .select({
      at: auditLog.at,
      data: auditLog.data,
      name: sql<string | null>`(
        SELECT coalesce(to_jsonb(m) ->> 'display_name', m.relation) FROM profile.family_member m
        WHERE m.id::text = ${auditLog.data} ->> 'memberId')`,
    })
    .from(auditLog)
    .where(and(eq(auditLog.entityId, ev.id), eq(auditLog.action, 'family.on_my_way')))
    .orderBy(asc(auditLog.id));
  for (const a of coming) {
    const state = (a.data as { state: EventState }).state;
    items.push({
      at: a.at.toISOString(),
      from: state,
      to: state,
      actor: 'FAMILY',
      note: t('O-NOTE-ON-MY-WAY', 'tr', { name: a.name ?? t('O-NOTE-FAMILY-MEMBER') }),
    });
  }
  return items.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/** T-087: YERİNDE KONTROL nedeni (olay açılırken / yükseltilirken denetime yazılır). */
async function welfareReasonOf(q: Db | Tx, eventId: string): Promise<WelfareReason | null> {
  const [a] = await q
    .select({ data: auditLog.data })
    .from(auditLog)
    .where(and(eq(auditLog.entityId, eventId), eq(auditLog.action, 'event.welfare_raised')))
    .orderBy(desc(auditLog.id))
    .limit(1);
  return ((a?.data as { reason?: WelfareReason } | null)?.reason as WelfareReason | undefined) ?? null;
}

/** T-089: operatörün cihaz soruları ve cevapları; cevapsız ve süresi geçmiş soru NO_ANSWER. */
async function promptsOf(q: Db | Tx, eventId: string, now: Date): Promise<DevicePromptView[]> {
  const rows = await q
    .select()
    .from(devicePrompt)
    .where(eq(devicePrompt.eventId, eventId))
    .orderBy(asc(devicePrompt.sentAt));
  return rows.map((r) => ({
    deviceId: r.deviceId,
    sentAt: r.sentAt.toISOString(),
    until: r.until.toISOString(),
    delivered: r.delivered,
    answer: (r.answer as 'OK' | 'HELP' | null) ?? (r.until <= now ? 'NO_ANSWER' : null),
    answeredAt: r.answeredAt?.toISOString() ?? null,
    answeredByDeviceId: r.answeredBy ?? null,
  }));
}

/** S3.3: doğrulayan cihaz (alarmı açandan sonraki ilk farklı cihaz); doğrulanmamışsa null. */
const corroboratorOf = (ev: EventRecord) => (ev.corroboratedAt ? (ev.sourceDeviceIds[1] ?? null) : null);

/** S5.7: olayın sinyallerinden biri kaynağın kendi SOS akışını (ör. Apple düşme → 112) çalıştırdığını bildirdi mi. */
async function platformSosFlow(q: Db | Tx, personId: string, keys: string[]): Promise<boolean> {
  if (!keys.length) return false;
  const list = sql.join(
    keys.map((k) => sql`${k}`),
    sql`, `,
  );
  const r = (await q.execute(sql`
    SELECT 1 FROM signal.signal
    WHERE idempotency_key IN (${list}) AND protected_person_id = ${personId}
      AND payload->'payload'->>'platformSosFlow' = 'true'
    LIMIT 1`)) as unknown as { rows: unknown[] };
  return r.rows.length > 0;
}
