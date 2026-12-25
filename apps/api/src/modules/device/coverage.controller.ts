import {
  BadRequestException,
  Body,
  type CanActivate,
  ConflictException,
  Controller,
  Delete,
  type ExecutionContext,
  ForbiddenException,
  Get,
  HttpCode,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import type { DeviceSummary, EventType } from '@yanimda/contracts';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import { fail } from '../../common/catalog-error';
import { OpenApiBody } from '../../common/openapi-body';
import { OutboxBus } from '../../common/outbox';
import { DB, type Db } from '../../db/client';
import { auditLog, device, devicePrompt } from '../../db/schema';
import { isBodyLocation } from '../event/coverage.service';
import { ProtectionService } from '../event/protection.service';
import { ladderOf, loadRulePack, ruleFor, RULES, type RulesProvider, staticRules } from '../event/rules.loader';
import { authenticate, type UserRequest } from '../identity/oidc.guard';
import { OidcVerifier } from '../identity/oidc-verifier';
import { adminTokenEnabled, AdminTokenGuard } from '../rules/admin-token.guard';
import { BridgedDeviceService } from './bridged.service';
import { DeviceService } from './device.service';
import type { PromptRequest } from './device.types';
import { DeviceLifecycleService, type LifecycleActor } from './device-lifecycle.service';
import { assertDeviceLimits, classOf, lockPerson } from './device-limits';
import { EnrollmentService, FRESH_PAIRING } from './enrollment.service';
import { delivered, type PushOutcome } from './push.port';

/**
 * T-085 / T-086 kapsama ve cihaz uçlarının çağıranı: kişinin kendi cihaz token'ı, operasyon (OIDC operations
 * OPERATOR / SUPERVISOR / ADMIN), aile (consumers FAMILY; kişiye OWNER veya MEMBER olarak bağlı) veya betikler için
 * `x-admin-token` (yalnız geliştirme/test; üretimde yok sayılır, T-081 G-4). Bearer önce cihaz token'ı olarak
 * denenir (HMAC; Keycloak token'ı imzayı geçemez), olmazsa OIDC.
 */
export type CoverageActor =
  | { kind: 'DEVICE'; personId: string; deviceId: string }
  | { kind: 'OPS'; sub: string; supervisor: boolean }
  | { kind: 'FAMILY'; sub: string }
  | { kind: 'ADMIN'; sub?: string };

export interface ActorRequest extends UserRequest {
  coverageActor?: CoverageActor;
}
const actorOf = (req: ActorRequest) => req.coverageActor!;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class CoverageAccessGuard implements CanActivate {
  private readonly shared = new AdminTokenGuard();
  constructor(
    @Inject(EnrollmentService) private readonly enrollment: Pick<EnrollmentService, 'authenticate'>,
    @Inject(OidcVerifier) private readonly verifier: OidcVerifier,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<ActorRequest>();
    const h = req.headers.authorization;
    const auth = Array.isArray(h) ? h[0] : h;
    if (!auth) {
      if (!adminTokenEnabled() || !req.headers['x-admin-token'])
        throw fail(UnauthorizedException, 'A-ERR-LOGIN-REQUIRED');
      this.shared.canActivate(ctx);
      req.coverageActor = { kind: 'ADMIN' };
      return true;
    }
    try {
      const d = await this.enrollment.authenticate(auth);
      req.coverageActor = { kind: 'DEVICE', personId: d.protectedPersonId, deviceId: d.deviceId };
      return true;
    } catch (e) {
      if (!(e instanceof UnauthorizedException)) throw e;
    }
    const u = await authenticate(this.verifier, req);
    req.user = u;
    if (u.roles.includes('ADMIN')) req.coverageActor = { kind: 'ADMIN', sub: u.sub };
    else if (u.realm === 'operations' && u.roles.some((r) => r === 'OPERATOR' || r === 'SUPERVISOR'))
      req.coverageActor = { kind: 'OPS', sub: u.sub, supervisor: u.roles.includes('SUPERVISOR') };
    else if (u.realm === 'consumers' && u.roles.includes('FAMILY')) req.coverageActor = { kind: 'FAMILY', sub: u.sub };
    else throw fail(ForbiddenException, 'A-ERR-FORBIDDEN');
    return true;
  }
}

type PersonOp = 'read' | 'plan' | 'owner';
type DeviceOp = 'patch' | 'delete' | 'intent' | 'command' | 'restore';

/** Yetki kuralları (erişimi olmayan kişi / cihaz 404, rolü yetmeyen 403). */
@Injectable()
export class CoverageAccess {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(ProtectionService) private readonly protection: Pick<ProtectionService, 'familyRoleOf'>,
  ) {}

  async person(a: CoverageActor, personId: string, op: PersonOp): Promise<void> {
    // T-103: geri alma ve düşme onayı ailenin kararıdır (operasyon / yönetici / cihaz adına yapılamaz).
    if (op === 'owner' && a.kind !== 'FAMILY') throw fail(ForbiddenException, 'A-ERR-FORBIDDEN');
    switch (a.kind) {
      case 'ADMIN':
        return;
      case 'OPS':
        if (op === 'plan') throw fail(ForbiddenException, 'O-ERR-PLAN-FAMILY-ONLY');
        return;
      case 'DEVICE':
        if (a.personId !== personId) throw fail(NotFoundException, 'F-ERR-PERSON-NOT-FOUND');
        if (op === 'plan') throw fail(ForbiddenException, 'O-ERR-PLAN-FAMILY-ONLY');
        return;
      case 'FAMILY':
        await this.family(a.sub, personId, op === 'owner', 'F-ERR-PERSON-NOT-FOUND');
    }
  }

  /**
   * Cihazın kişisi (etkin cihaz; kaldırma ve yeniden ekleme için kaldırılmış da bulunur). Yeniden ekleme yalnız aile
   * (sahip karar: aile / yönetici kaldırdığı saat yalnız aile yeniden ekleyince döner).
   */
  async device(a: CoverageActor, deviceId: string, op: DeviceOp): Promise<string> {
    if (!UUID.test(deviceId)) throw fail(NotFoundException, 'F-ERR-DEVICE-NOT-FOUND');
    if (op === 'restore' && a.kind !== 'FAMILY') throw fail(ForbiddenException, 'A-ERR-FORBIDDEN');
    const [d] = await this.db
      .select({ personId: device.protectedPersonId })
      .from(device)
      .where(
        op === 'delete' || op === 'restore'
          ? eq(device.id, deviceId)
          : and(eq(device.id, deviceId), isNull(device.revokedAt)),
      );
    if (!d) throw fail(NotFoundException, 'F-ERR-DEVICE-NOT-FOUND');
    switch (a.kind) {
      case 'ADMIN':
        // Cihaz komutu denetime operatör kimliğiyle yazılır: paylaşılan x-admin-token komut gönderemez.
        if (op === 'command' && !a.sub) throw fail(ForbiddenException, 'O-ERR-COMMAND-NEEDS-OPERATOR');
        break;
      case 'OPS':
        if (op === 'intent') throw fail(ForbiddenException, 'A-ERR-FORBIDDEN');
        if (op === 'delete' && !a.supervisor) throw fail(ForbiddenException, 'O-ERR-DELETE-FAMILY-OR-SUPERVISOR');
        break;
      case 'DEVICE':
        if (a.personId !== d.personId) throw fail(NotFoundException, 'F-ERR-DEVICE-NOT-FOUND');
        if (op !== 'intent') throw fail(ForbiddenException, 'A-ERR-FORBIDDEN');
        break;
      case 'FAMILY':
        // T-103 (aile-14): cihazı kaldırmak ve kaldırılanı geri eklemek korumayı değiştirir: yalnız hesap sahibi.
        await this.family(a.sub, d.personId, op === 'delete' || op === 'restore', 'F-ERR-DEVICE-NOT-FOUND');
        if (op === 'command') throw fail(ForbiddenException, 'F-ERR-COMMAND-OPERATOR-ONLY');
    }
    return d.personId;
  }

  /** Kişiyi görmeyen 404; `owner` istenirken üye 403. */
  private async family(sub: string, personId: string, owner: boolean, notFound: string): Promise<void> {
    const role = await this.protection.familyRoleOf(sub, personId);
    if (!role) throw fail(NotFoundException, notFound);
    if (owner && role !== 'OWNER') throw fail(ForbiddenException, 'F-MEMBER-OWNER-ONLY');
  }
}

export const lifecycleActor = (a: CoverageActor): LifecycleActor => ({ kind: actorKindOf(a), id: subOf(a) });

/** T-085 (S8.3) kapsama, cihaz listesi; T-086 şarj penceresi. */
@Controller('protected-persons')
@UseGuards(CoverageAccessGuard)
export class CoverageController {
  constructor(
    @Inject(ProtectionService) private readonly protection: ProtectionService,
    @Inject(CoverageAccess) private readonly access: CoverageAccess,
  ) {}

  /** GET /v1/protected-persons/{id}/coverage */
  @Get(':id/coverage')
  async coverage(@Param('id') id: string, @Req() req: ActorRequest) {
    await this.access.person(actorOf(req), id, 'read');
    return this.protection.coverage.view(id);
  }

  /**
   * GET /v1/protected-persons/{id}/coverage/history?days=7 — T-085 (S7.3, S7.4) son `days` (1–30) yerel günün
   * kapsama zaman çizelgesi ve gün başına uyanık zaman yüzdeleri (korunan / yalnız telefon / YOK). Aile, operasyon,
   * kişinin kendi cihazı.
   */
  @Get(':id/coverage/history')
  async history(@Param('id') id: string, @Query('days') days: string | undefined, @Req() req: ActorRequest) {
    await this.access.person(actorOf(req), id, 'read');
    const d = days === undefined || days === '' ? 7 : Number(days);
    return this.protection.coverage.history(id, d);
  }

  /**
   * GET /v1/protected-persons/{id}/devices — etkin cihazlar. `includeRemoved=true`: ardından kaldırılmış cihazlar
   * (`removedAt`; en yeni kaldırılan önce, en çok 20) — aile "Yeniden ekle" sunar (POST /devices/{id}/restore).
   */
  @Get(':id/devices')
  async devices(
    @Param('id') id: string,
    @Req() req: ActorRequest,
    @Query('includeRemoved') includeRemoved?: string,
  ): Promise<DeviceSummary[]> {
    if (includeRemoved !== undefined && !['', 'true', 'false'].includes(includeRemoved))
      throw fail(BadRequestException, 'A-ERR-FIELD-BOOLEAN', { field: 'includeRemoved' });
    await this.access.person(actorOf(req), id, 'read');
    const active = await this.protection.coverage.devices(id);
    if (includeRemoved !== 'true') return active;
    return [...active.map((d) => ({ ...d, removedAt: null })), ...(await this.protection.coverage.removedDevices(id))];
  }

  /** GET /v1/protected-persons/{id}/charging-plan */
  @Get(':id/charging-plan')
  async plan(@Param('id') id: string, @Req() req: ActorRequest) {
    await this.access.person(actorOf(req), id, 'read');
    return this.protection.coverage.chargingPlan(id);
  }

  /** PUT /v1/protected-persons/{id}/charging-plan — aile (OWNER/MEMBER) veya yönetici. */
  @Put(':id/charging-plan')
  async setPlan(
    @Param('id') id: string,
    @Body(new OpenApiBody('putChargingPlan')) body: unknown,
    @Req() req: ActorRequest,
  ) {
    const a = actorOf(req);
    await this.access.person(a, id, 'plan');
    return this.protection.coverage.setChargingPlan(id, body, 'sub' in a && a.sub ? a.sub : 'admin');
  }
}

/** T-085 (S1.8, S1.9, S9.4) cihaz düzenleme ve kaldırma; T-086 (S4.5) "şarj ediyorum". */
@Controller('devices')
@UseGuards(CoverageAccessGuard)
export class DeviceManageController {
  private readonly log = new Logger('Devices');
  private readonly devices: DeviceService;
  private readonly lifecycle: DeviceLifecycleService;
  private readonly rules: RulesProvider;
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(EnrollmentService) _enrollment: EnrollmentService,
    @Inject(ProtectionService) private readonly protection: ProtectionService,
    @Inject(CoverageAccess) private readonly access: CoverageAccess,
    @Optional() @Inject(DeviceService) devices?: DeviceService,
    @Optional() @Inject(RULES) rules?: RulesProvider,
    @Optional() @Inject(BridgedDeviceService) bridged?: Pick<BridgedDeviceService, 'revokeBridgedOf'>,
    @Optional() @Inject(DeviceLifecycleService) lifecycle?: DeviceLifecycleService,
  ) {
    this.lifecycle = lifecycle ?? new DeviceLifecycleService(db, new OutboxBus(db), protection, bridged);
    this.devices = devices ?? new DeviceService(db);
    this.rules = rules ?? staticRules(loadRulePack());
  }

  /**
   * PATCH /v1/devices/{id} — vücut konumu, takma ad, sesli arama sırası (aile / operasyon); cihaza özel sesli arama
   * numarası `voiceNumber` (T-087 S5.2; yalnız operasyon, E.164; denetime değeri yazılmaz).
   */
  @Patch(':id')
  async patch(
    @Param('id') id: string,
    @Body(new OpenApiBody('patchDevice')) body: unknown,
    @Req() req: ActorRequest,
  ): Promise<DeviceSummary> {
    const personId = await this.access.device(actorOf(req), id, 'patch');
    const set = parsePatch(body);
    if (set.voiceNumber !== undefined && actorOf(req).kind === 'FAMILY')
      throw fail(ForbiddenException, 'F-ERR-VOICE-NUMBER-OPS');
    await this.db.transaction(async (tx) => {
      await tx.update(device).set(set).where(eq(device.id, id));
      await tx.insert(auditLog).values({
        actorKind: actorKindOf(actorOf(req)),
        actorId: subOf(actorOf(req)),
        action: 'device.updated',
        entityType: 'device',
        entityId: id,
        data: { fields: Object.keys(set) },
      });
    });
    const s = (await this.protection.coverage.devices(personId)).find((d) => d.id === id.toLowerCase());
    if (!s) throw fail(NotFoundException, 'F-ERR-DEVICE-NOT-FOUND');
    return s;
  }

  /**
   * DELETE /v1/devices/{id} — kayıp / çalıntı / değişim: token anında iptal (401), cihaz emekli, kapsama hemen
   * yeniden hesaplanır. Hesap sahibi (OWNER), amir veya yönetici. Açık P1 / P2 olay varken 409 (S-C-088).
   */
  @Delete(':id')
  @HttpCode(204)
  async remove(@Param('id') id: string, @Req() req: ActorRequest) {
    const personId = await this.access.device(actorOf(req), id, 'delete');
    await this.lifecycle.remove(id.toLowerCase(), personId, lifecycleActor(actorOf(req)));
  }

  /**
   * POST /v1/devices/{id}/restore — hesap sahibi, kaldırılmış saati yeniden ekler (yalnız WEAROS_WATCH; kişiyi görmeyen
   * 404, operasyon / yönetici / cihaz 403). enrolledAt yenilenir: kaldırmadan önceki token'lar geçersiz kalır; saat
   * yeni token'ı telefonun bir sonraki `POST /devices/{telefon}/companions` çağrısında alır. Sınırlar (S1.7) geçerli.
   * Zaten etkin saat: değişiklik yok, 200.
   */
  @Post(':id/restore')
  @HttpCode(200)
  async restore(@Param('id') id: string, @Req() req: ActorRequest): Promise<DeviceSummary> {
    const a = actorOf(req);
    const personId = await this.access.device(a, id, 'restore');
    const deviceId = id.toLowerCase();
    const now = new Date();
    const restored = await this.db.transaction(async (tx) => {
      await lockPerson(tx, personId); // kilit sırası: kişi → cihaz → kapsama
      const [row] = await tx
        .select({ kind: device.kind, revokedAt: device.revokedAt })
        .from(device)
        .where(eq(device.id, deviceId))
        .for('update');
      if (!row) throw fail(NotFoundException, 'F-ERR-DEVICE-NOT-FOUND');
      if (!row.revokedAt) return false;
      if (row.kind !== 'WEAROS_WATCH') throw fail(ConflictException, 'F-ERR-DEVICE-RESTORE-WATCH-ONLY');
      await assertDeviceLimits(tx, personId, await classOf(tx, row.kind), deviceId);
      await tx
        .update(device)
        .set({ ...FRESH_PAIRING, retiredAt: null, enrolledAt: now })
        .where(eq(device.id, deviceId));
      await this.protection.coverage.syncDevices(tx, personId, { add: deviceId }, now);
      await tx.insert(auditLog).values({
        actorKind: actorKindOf(a),
        actorId: subOf(a),
        action: 'device.restored',
        entityType: 'device',
        entityId: deviceId,
        data: null,
      });
      return true;
    });
    if (restored) this.log.log('Kaldırılmış saat aile tarafından yeniden eklendi');
    const s = (await this.protection.coverage.devices(personId)).find((d) => d.id === deviceId);
    if (!s) throw fail(NotFoundException, 'F-ERR-DEVICE-NOT-FOUND');
    return { ...s, removedAt: null };
  }

  /** POST /v1/devices/{id}/charging-intent — kişinin kendi cihazı veya aile. 202 { until }. */
  @Post(':id/charging-intent')
  @HttpCode(202)
  async chargingIntent(
    @Param('id') id: string,
    @Body(new OpenApiBody('chargingIntent')) body: unknown,
    @Req() req: ActorRequest,
  ) {
    const a = actorOf(req);
    const personId = await this.access.device(a, id, 'intent');
    const b = (body ?? {}) as { minutes?: unknown };
    if (b.minutes !== undefined && typeof b.minutes !== 'number')
      throw fail(BadRequestException, 'A-ERR-FIELD-NUMBER', { field: 'minutes' });
    const r = await this.protection.coverage.chargingIntent(personId, b.minutes as number | undefined, a.kind);
    return { until: r.until };
  }

  /**
   * POST /v1/devices/{id}/commands — T-089 (S7.1, S8.3) operatör komutu: RING (çaldır), PROMPT (soru gönder), LOCATE
   * (konum iste) yalnız kişinin açık olayı varken (olay kimliği push'ta gider); TEST (cihaz testi) her zaman. Yalnız
   * operasyon (OPERATOR / SUPERVISOR, OIDC ADMIN); her komut sonucuyla denetime yazılır. 202 { type, eventId, sent,
   * outcome } — sent: cihaza ulaştı (doğrudan veya köprü telefon üzerinden, `outcome` 'sent' / 'relayed'); false ise
   * `outcome` nedeni verir (unsupported, no-token, unconfigured, retry …).
   */
  @Post(':id/commands')
  @HttpCode(202)
  async command(
    @Param('id') id: string,
    @Body(new OpenApiBody('deviceCommand')) body: unknown,
    @Req() req: ActorRequest,
  ) {
    const a = actorOf(req);
    const personId = await this.access.device(a, id, 'command');
    const { type, eventId: asked } = parseCommand(body);
    const [open] = (
      (await this.db.execute(sql`
        SELECT id::text AS id, type FROM event.event
        WHERE protected_person_id = ${personId} AND state <> 'CLOSED'
        ORDER BY created_at DESC LIMIT 1`)) as unknown as { rows: { id: string; type: string }[] }
    ).rows;
    if (type !== 'TEST' && !open) throw fail(ConflictException, 'O-ERR-NO-OPEN-EVENT');
    if (asked !== undefined && asked !== open?.id) throw fail(ConflictException, 'O-ERR-EVENT-NOT-PERSONS-OPEN');
    const deviceId = id.toLowerCase();
    const sentAt = new Date();
    let outcome: PushOutcome;
    let prompt: PromptRequest | null = null;
    if (type === 'RING') outcome = await this.devices.ring(deviceId, { eventId: open!.id });
    else if (type === 'PROMPT') {
      prompt = this.operatorPrompt(open!, sentAt);
      outcome = await this.devices.promptUser(deviceId, prompt);
    } else if (type === 'LOCATE') outcome = await this.devices.command(deviceId, { type, eventId: open!.id });
    else outcome = await this.devices.command(deviceId, { type });
    const sent = delivered(outcome);
    await this.db.transaction(async (tx) => {
      await tx.insert(auditLog).values({
        actorKind: actorKindOf(a),
        actorId: subOf(a),
        action: 'device.command',
        entityType: 'device',
        entityId: deviceId,
        data: { type, eventId: open?.id ?? null, sent, outcome },
      });
      // T-089: sorunun cevabı (OK / yardım / cevapsız) olay ekranında gösterilir (event.device_prompt).
      if (prompt)
        await tx.insert(devicePrompt).values({
          id: uuidv7(),
          eventId: open!.id,
          deviceId,
          operatorId: subOf(a),
          sentAt,
          until: new Date(prompt.until),
          delivered: sent,
        });
    });
    this.log.log(`Cihaz komutu ${type}: ${outcome}`);
    return { type, eventId: open?.id ?? null, sent, outcome };
  }

  /** Operatörün sorusu: olay türünün cihaz sorusu (metin, süre), yoksa kural paketi `ladder.operatorPrompt`. */
  private operatorPrompt(ev: { id: string; type: string }, now: Date): PromptRequest {
    const pack = this.rules.current();
    const dp = ruleFor(pack, ev.type as EventType)?.devicePrompt;
    const op = ladderOf(pack).operatorPrompt;
    const windowSec = dp?.enabled && dp.tts ? (dp.windowSec ?? op.windowSec) : op.windowSec;
    return {
      eventId: ev.id,
      kind: ev.type,
      tts: dp?.enabled && dp.tts ? dp.tts : op.tts,
      windowSec,
      until: new Date(now.getTime() + windowSec * 1000).toISOString(),
      silent: false, // operatör soruyu sesli ister
    };
  }
}

const COMMANDS = ['RING', 'PROMPT', 'LOCATE', 'TEST'] as const;
type CommandType = (typeof COMMANDS)[number];
function parseCommand(body: unknown): { type: CommandType; eventId?: string } {
  if (typeof body !== 'object' || body === null || Array.isArray(body))
    throw fail(BadRequestException, 'A-ERR-OBJECT-EXPECTED');
  const b = body as Record<string, unknown>;
  const unknownKeys = Object.keys(b).filter((k) => k !== 'type' && k !== 'eventId');
  if (unknownKeys.length) throw fail(BadRequestException, 'A-ERR-UNKNOWN-FIELD', { fields: unknownKeys.join(', ') });
  if (!COMMANDS.includes(b.type as CommandType))
    throw fail(BadRequestException, 'A-ERR-FIELD-ENUM', { field: 'type', values: COMMANDS.join(' | ') });
  if (b.eventId !== undefined && (typeof b.eventId !== 'string' || !UUID.test(b.eventId)))
    throw fail(BadRequestException, 'A-ERR-FIELD-INVALID', { field: 'eventId' });
  return {
    type: b.type as CommandType,
    ...(b.eventId !== undefined ? { eventId: (b.eventId as string).toLowerCase() } : {}),
  };
}

const actorKindOf = (a: CoverageActor) => (a.kind === 'DEVICE' ? 'USER' : a.kind === 'FAMILY' ? 'FAMILY' : 'OPERATOR');
const subOf = (a: CoverageActor) => (a.kind === 'DEVICE' ? a.deviceId : 'sub' in a ? (a.sub ?? null) : null);

/** PATCH gövdesi: en az bir alan; null alanı temizler. */
function parsePatch(body: unknown): Partial<typeof device.$inferInsert> {
  if (typeof body !== 'object' || body === null || Array.isArray(body))
    throw fail(BadRequestException, 'A-ERR-OBJECT-EXPECTED');
  const b = body as Record<string, unknown>;
  const set: Partial<typeof device.$inferInsert> = {};
  const unknownKeys = Object.keys(b).filter(
    (k) => !['bodyLocation', 'nickname', 'voiceOrder', 'voiceNumber'].includes(k),
  );
  if (unknownKeys.length) throw fail(BadRequestException, 'A-ERR-UNKNOWN-FIELD', { fields: unknownKeys.join(', ') });
  if (b.bodyLocation !== undefined) {
    if (b.bodyLocation !== null && !isBodyLocation(b.bodyLocation))
      throw fail(BadRequestException, 'A-ERR-FIELD-INVALID', { field: 'bodyLocation' });
    set.bodyLocation = b.bodyLocation as string | null;
  }
  if (b.nickname !== undefined) {
    const n = typeof b.nickname === 'string' ? b.nickname.trim() : b.nickname;
    if (n !== null && (typeof n !== 'string' || n.length < 1 || n.length > 40))
      throw fail(BadRequestException, 'A-ERR-FIELD-LENGTH', { field: 'nickname', min: 1, max: 40 });
    set.nickname = n as string | null;
  }
  if (b.voiceOrder !== undefined) {
    const v = b.voiceOrder;
    if (v !== null && (!Number.isInteger(v) || (v as number) < 1 || (v as number) > 6))
      throw fail(BadRequestException, 'A-ERR-FIELD-RANGE', { field: 'voiceOrder', min: 1, max: 6 });
    set.voiceOrder = v as number | null;
  }
  if (b.voiceNumber !== undefined) {
    const v = b.voiceNumber;
    if (v !== null && (typeof v !== 'string' || !/^\+[1-9]\d{6,14}$/.test(v)))
      throw fail(BadRequestException, 'A-ERR-FIELD-E164', { field: 'voiceNumber' });
    set.voiceNumber = v as string | null;
  }
  if (!Object.keys(set).length) throw fail(BadRequestException, 'A-ERR-NO-CHANGES');
  return set;
}
