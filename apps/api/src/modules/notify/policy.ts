import type { EventState, EventType } from '@yanimda/contracts';

/**
 * T-053 (D-08) bildirim kuralları — saf fonksiyonlar, tablo testiyle sabitlenir.
 *
 * Aile bildirimi hangi geçişte:
 *  - Olay ilk kez operatör kuyruğuna düşünce (kilit düşmesi / amir geri alması hariç): FALL → F-EVT-FALL,
 *    SOS → F-EVT-SOS, INACTIVITY → F-EVT-INACTIVITY, WATCH_OFF → F-WATCH-OFF-4H.
 *    Kişi otomatik aramada yardım istediyse (`helpAsked`) tür ne olursa olsun F-EVT-SOS (acil teslim)
 *  - DISPATCH (112'ye ulaşıldı) → F-EVT-112
 *  - Kişi saatten iptal etti (CANCELLED_BY_USER → CLOSED), FALL/SOS → F-EVT-OK
 *  - Takip araması iyi kapandı (FOLLOW_UP, OK) → F-FOLLOWUP
 *  - T-092 (S6.8): değer olayı (HEART_ANOMALY / SPO2_LOW) "iyi" olmayan sonuçla kapandı (EMERGENCY, UNREACHABLE) →
 *    F-VITAL-RESULT. "İyi" sonuç aileye gitmez (değer kuralları bayrakla kapalıyken bu olaylar hiç açılmaz).
 * Test olayları (T-063) yalnız "test" kodlarıyla: kuyruğa düşünce F-TEST-QUEUED; kapanınca sonuç TEST (konsolun
 * başarılı test sonucu) veya OK ise F-TEST-DONE, değilse F-TEST-FAILED — ulaşılamayan testte "tamamlandı" denmez.
 */
export interface EventFacts {
  id: string;
  type: EventType;
  isTest: boolean;
  confirmedOutcome: string | null;
  /** Sesli ön elemede yardım istedi ("düştüm", "yardım" ya da 2 tuşu). */
  helpAsked?: boolean;
}
export interface TransitionFacts {
  from?: EventState;
  to: EventState;
}

const QUEUE_CODE: Partial<Record<EventType, string>> = {
  FALL: 'F-EVT-FALL',
  SOS: 'F-EVT-SOS',
  INACTIVITY: 'F-EVT-INACTIVITY',
  WATCH_OFF: 'F-WATCH-OFF-4H',
};
/** Test araması başarılı sayılan sonuçlar. */
const TEST_GOOD = new Set(['TEST', 'OK']);
/** T-092 değer olayları ve "iyi" olmayan sonuçları (S6.8). */
const VITAL_TYPES = new Set<EventType>(['HEART_ANOMALY', 'SPO2_LOW']);
const NOT_GOOD = new Set(['EMERGENCY', 'UNREACHABLE']);
/** Kuyruğa dönüş (ilk düşüş değil): aile zaten bilgilendirildi. */
const REQUEUE_FROM = new Set<EventState>(['OPERATOR_ASSIGNED', 'CONTACT_CHAIN', 'CONFIRMED_EMERGENCY']);

export function familyNoticeFor(ev: EventFacts, t: TransitionFacts): string | null {
  if (ev.isTest) {
    if (t.to === 'OPERATOR_QUEUE' && !(t.from && REQUEUE_FROM.has(t.from))) return 'F-TEST-QUEUED';
    if (t.to !== 'CLOSED') return null;
    return TEST_GOOD.has(ev.confirmedOutcome ?? '') ? 'F-TEST-DONE' : 'F-TEST-FAILED';
  }
  if (t.to === 'OPERATOR_QUEUE' && !(t.from && REQUEUE_FROM.has(t.from)))
    return ev.helpAsked ? 'F-EVT-SOS' : (QUEUE_CODE[ev.type] ?? null);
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
  /** URGENT: push + SMS (tüm yakınlar + rehberde yoksa hesap sahibi) + sesli arama (ilk yakın) paralel. */
  parallelSmsVoice: boolean;
  /** INFO: push bu sürede teslim edilmezse (uygulama onayı yok / push başarısız) ilk yakına SMS. null = yedek yok. */
  smsFallbackSec: number | null;
  /**
   * Bildirim olay üstlenilmediği sürece doğrudur ve sesli zinciri vardır: arama bu sürede (sn) tuşla onaylanmazsa
   * sıradaki yakın aranır (liste bitince hesap sahibi). Olay üstlenilince zincir durur.
   */
  voiceFallbackSec?: number;
  /** Yalnız hesap sahibine (abonelik, ödeme, iptal, kurulum): push sahibin cihazları, SMS doğrulanmış telefonu. */
  ownerOnly?: boolean;
  /** Yalnız yaşlının kendi numarasına sesli arama (rehberde ELDER, yoksa saat numarası) — S4.7 kapsama YOK 20. dk. */
  elderVoice?: boolean;
}

const URGENT: Delivery = { urgency: 'URGENT', parallelSmsVoice: true, smsFallbackSec: null };
/**
 * T-106 üstlenilmeyen P1: hizmetin yetişemediği tek an, bu yüzden en geniş dağıtım. Tüm hedeflere push, tüm yakınlara
 * SMS, 1. yakına sesli arama; açıp 1'e basmazsa (telesekreter de açar) sıradaki aranır.
 */
const NO_OPERATOR: Delivery = { ...URGENT, voiceFallbackSec: 60 };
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
  'F-NO-OPERATOR': NO_OPERATOR,
  'V-NO-OPERATOR': NO_OPERATOR, // eski ad (notifyCode aynı metne çevirir)
  'F-EVT-INACTIVITY': INFO,
  'V-COVERAGE-NONE': VOICE_ELDER,
  'F-112-ON-SCENE': INFO, // 112 süreci: ekip ulaştı
  'F-112-TRANSPORT': INFO, // 112 süreci: hastaneye nakil
  'F-112-HOSPITAL': INFO, // 112 süreci: hastaneye ulaştı
  'F-WELLNESS-MISSED': INFO, // düzenli arama: iki denemede ulaşılamadı
  'F-WATCH-OFF-4H': INFO,
  'F-BAT-10': INFO,
  'F-FOLLOWUP': INFO,
  'F-SUB-PAY': INFO,
  'F-SUB-SUSPENDED': INFO, // T-060 ödeme bekleme süresi doldu, koruma askıda
  'F-TEST-DONE': INFO,
  'F-TEST-FAILED': INFO, // test araması sonuçsuz: yeniden denenmeli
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
  // T-106: metinlerini üreten modüller katalogdaki yerine ekler; teslim sınıfı burada tek yerde.
  'F-112-EN-ROUTE': INFO, //     ekip yola çıktı (112 teyidi)
  'F-112-CANCELED': INFO, //     112 ekibi iptal edildi
  'F-FALL-UNSUPPORTED': INFO, // T-103 saat düşmeyi algılayamıyor
  'F-CANCEL-ENDED': INFO, //     T-107 iptal edilmiş koruma bitti (bütün üyelere)
  'F-FALL-OFF': INFO, //         düşme algılama kapandı
  'F-STORAGE-LOW': INFO, //      telefonda yer yok, sinyal saklanamayabilir
  'F-CONTACT-OPTOUT': INFO, //   yakın rehberden çıkmak istedi
  'F-NUMBER-WRONG-PERSON': INFO, //   T-113 olayda numara yanlış çıktı (hesap sahibi düzeltir)
  'F-NUMBER-WRONG-CONTACT': INFO,
  'F-NUMBER-WRONG-NEIGHBOR': INFO,
  'F-WATCH-LOCK': FEED, //       saat kilidi yok
  'F-TTS-MISSING': FEED, //      telefonda Türkçe ses paketi yok
  'F-DEVICE-REMOVED': FEED, //   cihaz kaldırıldı
  'F-LOC-OFF': FEED, //          konum paylaşımı kapandı
  'F-CANCEL-MEMBERS': FEED, //   üyelik iptali: diğer üyelere bilgi
};

/** Hesap sahibini ilgilendiren kodlar: ödeme ve üyelik bilgisi diğer yakınlara gitmez (aile-9). */
const OWNER_ONLY = /^(F-SUB-|F-CANCEL-CONFIRM|F-CANCEL-UNDONE$|F-CONTACT-OPTOUT$|F-NUMBER-WRONG-|F-SETUP-INCOMPLETE$)/;

/** Eski kod adları: metin ve teslim yeni koddan. */
const ALIAS: Record<string, string> = { 'V-NO-OPERATOR': 'F-NO-OPERATOR' };
export const notifyCode = (code: string): string => ALIAS[code] ?? code;

/** Aile kodları için teslim biçimi; kişinin kendi cihazına giden kodlar (W-*, P-*) yalnız cihaz push'u. */
export function deliveryFor(code: string): Delivery {
  const d = DELIVERY[code] ?? INFO;
  return OWNER_ONLY.test(code) ? { ...d, ownerOnly: true } : d;
}
