import type { EventState, EventType } from '@yanimda/contracts';

/**
 * T-053 (D-08) bildirim kuralları — saf fonksiyonlar, tablo testiyle sabitlenir.
 *
 * Aile bildirimi hangi geçişte:
 *  - Olay ilk kez operatör kuyruğuna düşünce (kilit düşmesi / amir geri alması hariç): FALL → F-EVT-FALL,
 *    SOS → F-EVT-SOS, WATCH_OFF → F-WATCH-OFF-4H, CONNECTION_LOST → F-CONN-LOST
 *  - DISPATCH (112'ye ulaşıldı) → F-EVT-112
 *  - Kişi saatten iptal etti (CANCELLED_BY_USER → CLOSED), FALL/SOS → F-EVT-OK
 *  - Takip araması iyi kapandı (FOLLOW_UP, OK) → F-FOLLOWUP
 *  - T-092 (S6.8): değer olayı (HEART_ANOMALY / SPO2_LOW) "iyi" olmayan sonuçla kapandı (EMERGENCY, UNREACHABLE) →
 *    F-VITAL-RESULT. "İyi" sonuç aileye gitmez (değer kuralları bayrakla kapalıyken bu olaylar hiç açılmaz).
 * Test olayları (T-063) yalnız "test" kodlarıyla: kuyruğa düşünce F-TEST-QUEUED, kapanınca F-TEST-DONE.
 */
export interface EventFacts {
  id: string;
  type: EventType;
  isTest: boolean;
  confirmedOutcome: string | null;
}
export interface TransitionFacts {
  from?: EventState;
  to: EventState;
}

const QUEUE_CODE: Partial<Record<EventType, string>> = {
  FALL: 'F-EVT-FALL',
  SOS: 'F-EVT-SOS',
  WATCH_OFF: 'F-WATCH-OFF-4H',
  CONNECTION_LOST: 'F-CONN-LOST',
};
/** T-092 değer olayları ve "iyi" olmayan sonuçları (S6.8). */
const VITAL_TYPES = new Set<EventType>(['HEART_ANOMALY', 'SPO2_LOW']);
const NOT_GOOD = new Set(['EMERGENCY', 'UNREACHABLE']);
/** Kuyruğa dönüş (ilk düşüş değil): aile zaten bilgilendirildi. */
const REQUEUE_FROM = new Set<EventState>(['OPERATOR_ASSIGNED', 'CONTACT_CHAIN']);

export function familyNoticeFor(ev: EventFacts, t: TransitionFacts): string | null {
  if (ev.isTest) {
    if (t.to === 'OPERATOR_QUEUE' && !(t.from && REQUEUE_FROM.has(t.from))) return 'F-TEST-QUEUED';
    return t.to === 'CLOSED' ? 'F-TEST-DONE' : null;
  }
  if (t.to === 'OPERATOR_QUEUE' && !(t.from && REQUEUE_FROM.has(t.from))) return QUEUE_CODE[ev.type] ?? null;
  if (t.to === 'DISPATCH') return 'F-EVT-112';
  if (t.to === 'CLOSED' && t.from === 'CANCELLED_BY_USER' && (ev.type === 'FALL' || ev.type === 'SOS'))
    return 'F-EVT-OK';
  if (t.to === 'CLOSED' && ev.type === 'FOLLOW_UP' && ev.confirmedOutcome === 'OK') return 'F-FOLLOWUP';
  if (t.to === 'CLOSED' && VITAL_TYPES.has(ev.type) && NOT_GOOD.has(ev.confirmedOutcome ?? '')) return 'F-VITAL-RESULT';
  return null;
}

export type Urgency = 'URGENT' | 'INFO';
export interface Delivery {
  urgency: Urgency;
  /** URGENT: push + SMS (tüm yakınlar) + sesli arama (ilk yakın) paralel. */
  parallelSmsVoice: boolean;
  /** INFO: push bu sürede teslim edilmezse (uygulama onayı yok / push başarısız) ilk yakına SMS. null = yedek yok. */
  smsFallbackSec: number | null;
  /** Yalnız ilk yakına sesli arama (push/SMS yok) — T-087 üstlenilmeyen P1 sesli mesajı. */
  voiceOnly?: boolean;
  /** Yalnız yaşlının kendi numarasına sesli arama (rehberde ELDER, yoksa saat numarası) — S4.7 kapsama YOK 20. dk. */
  elderVoice?: boolean;
}

const URGENT: Delivery = { urgency: 'URGENT', parallelSmsVoice: true, smsFallbackSec: null };
/** T-087 (docs/07 S5.3): üstlenilmeyen P1'de 1. yakına sesli mesaj ("lütfen 112'yi arayın"). */
const VOICE_FIRST_CONTACT: Delivery = {
  urgency: 'URGENT',
  parallelSmsVoice: false,
  smsFallbackSec: null,
  voiceOnly: true,
};
/** T-087 (docs/07 S4.7): kapsama YOK (uyanık) 20. dk yaşlının numarasına otomatik sesli arama. */
const VOICE_ELDER: Delivery = { urgency: 'URGENT', parallelSmsVoice: false, smsFallbackSec: null, elderVoice: true };
const INFO: Delivery = { urgency: 'INFO', parallelSmsVoice: false, smsFallbackSec: 10 };
/** Zamana bağlı ama acil olmayan (T-103): yüksek öncelikli push, teslim edilmezse ilk yakına SMS; sesli arama yok. */
const HIGH: Delivery = { urgency: 'URGENT', parallelSmsVoice: false, smsFallbackSec: 10 };
/** Akış bilgisi: yalnız push (aile o olaydan haberdar değildi; SMS gürültü olur). */
const FEED: Delivery = { urgency: 'INFO', parallelSmsVoice: false, smsFallbackSec: null };

const DELIVERY: Record<string, Delivery> = {
  'F-EVT-FALL': URGENT,
  'F-EVT-SOS': URGENT,
  'F-EVT-112': URGENT,
  'V-NO-OPERATOR': VOICE_FIRST_CONTACT,
  'V-COVERAGE-NONE': VOICE_ELDER,
  'F-112-ON-SCENE': INFO, // 112 süreci: ekip ulaştı
  'F-112-TRANSPORT': INFO, // 112 süreci: hastaneye nakil
  'F-112-HOSPITAL': INFO, // 112 süreci: hastaneye ulaştı
  'F-WELLNESS-MISSED': INFO, // düzenli arama: iki denemede ulaşılamadı
  'F-WATCH-OFF-4H': INFO,
  'F-CONN-LOST': INFO,
  'F-BAT-10': INFO,
  'F-FOLLOWUP': INFO,
  'F-SUB-PAY': INFO,
  'F-SUB-SUSPENDED': INFO, // T-060 ödeme bekleme süresi doldu, koruma askıda
  'F-TEST-DONE': INFO,
  'F-EVT-OK': FEED,
  'F-TEST-QUEUED': FEED,
  'F-DAILY': FEED,
  'F-LEARN-REPORT': FEED, // T-070 dönem sonu profil raporu
  'F-FA-REVIEW': INFO, //   T-071 eşik önerisi (operatör arayacak)
  'F-PERM': INFO, //        T-042 telefonda izin eksik (kurulum durumu)
  'F-CHARGE-GAP': INFO, //  T-086 şarj boşluğu 90 dk (plan dışında 60 dk), günde bir
  'F-COVERAGE-NONE': INFO, // T-086 hiçbir SOS yolu yok (uyanık 45 dk)
  'F-COVERAGE-BACK': FEED, // T-086 kapsama geri geldi
  'F-BAT-PLAN': INFO, //    T-086 18:00 pil akşama yetmeyecek (%15 altı)
  'F-DEVICE-LIMIT': INFO, // T-085 kişi başına cihaz sınırı aşıldı
  'F-FALL-CONFIRM': INFO, // T-103 Galaxy Watch düşme algılama onayı (hesap sahibine, cihaz başına bir)
  'F-DEVICE-REPLACED': HIGH, // T-103 yeni cihaz eskisinin yerine geçti; hesap sahibi 24 saat içinde geri alabilir
  'F-DEVICE-REPLACED-MEMBER': { ...HIGH, smsFallbackSec: null }, // aynı olay, diğer üyeler (SMS yedeği sahibinkinde)
  'F-VITAL-RESULT': INFO, // T-092 değer olayı "iyi" olmayan sonuçla kapandı
  'F-VITAL-TREND': FEED, //  T-092 dinlenme nabzı tabandan uzak (P4 eğilim; yalnız push, SMS yok)
  'F-PENDANT-BATTERY': INFO, // T-085 OEM (S4.9) kolye pili iş emri açıldı (ekip değiştirecek)
  'F-PENDANT-TEST': FEED, //    T-085 OEM (S4.9) kolyenin aylık düğme testi yapılmadı
  'F-COVERAGE-CHRONIC': INFO, // S4.10 kronik kapsama boşluğu: plan (dönem başına bir)
};

/** Aile kodları için teslim biçimi; kişinin kendi cihazına giden kodlar (W-*, P-*) yalnız cihaz push'u. */
export function deliveryFor(code: string): Delivery {
  return DELIVERY[code] ?? INFO;
}
