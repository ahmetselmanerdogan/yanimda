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
 *  - Operatör kapattı (docs/07 S5.10): alarm (SOS, FALL ya da yardım istenen her tür) iyi → F-EVT-RESOLVED, yanlış alarm →
 *    F-EVT-FALSE; alarm, hareketsizlik ya da yerinde kontrol ulaşılamadı → F-EVT-UNREACHABLE, 112'siz acil →
 *    F-EVT-EMERGENCY. Hareketsizliğin iyi sonucu ve "saat takılı değil"in her sonucu yalnız aileye kuyruk haberi
 *    (F-EVT-INACTIVITY, F-WATCH-OFF-4H) gittiyse (T-113). 112 süreci açıldıysa yinelenmez (F-EVT-112 ve F-112-* zaten
 *    anlatır). Sistemin kapattığı olayda (yeni alarm eskisinin yerine
 *    geçti) sonuç gitmez: "durum iyi" yeni alarmı gölgelemesin.
 *  - Operatör takip aramasını iyi kapattı (FOLLOW_UP, OK) → F-FOLLOWUP
 *  - T-092 (S6.8): operatör değer olayını (HEART_ANOMALY / SPO2_LOW) 112 süreci açılmadan "iyi" olmayan sonuçla
 *    kapattı (EMERGENCY, UNREACHABLE) → F-VITAL-RESULT. "İyi" sonuç aileye gitmez (değer kuralları bayrakla
 *    kapalıyken bu olaylar hiç açılmaz).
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
  /** Aileye bu olay için "operatörümüz arayacak" haberi (`queueNotice`) gitti: sonucu da öğrenir. */
  told?: boolean;
}
export interface TransitionFacts {
  from?: EventState;
  to: EventState;
  /** Geçişi yapan (OPERATOR, SYSTEM, USER). */
  actorKind?: string;
}

const QUEUE_CODE: Partial<Record<EventType, string>> = {
  FALL: 'F-EVT-FALL',
  SOS: 'F-EVT-SOS',
  INACTIVITY: 'F-EVT-INACTIVITY',
  WATCH_OFF: 'F-WATCH-OFF-4H',
};
/** Olay kuyruğa düşünce aileye giden haberin kodu; tür haber vermiyorsa null. */
export const queueNotice = (type: EventType): string | null => QUEUE_CODE[type] ?? null;
/** Test araması başarılı sayılan sonuçlar. */
const TEST_GOOD = new Set(['TEST', 'OK']);
/** T-092 değer olayları ve "iyi" olmayan sonuçları (S6.8). */
const VITAL_TYPES = new Set<EventType>(['HEART_ANOMALY', 'SPO2_LOW']);
const NOT_GOOD = new Set(['EMERGENCY', 'UNREACHABLE']);
/**
 * Ailenin sonucunu beklediği olaylar: alarmın her sonucu; hareketsizlik ve yerinde kontrolün kötü sonucu (haberi
 * verilmiş olayın her sonucu da, bkz. `told`).
 */
const ALARM_TYPES = new Set<EventType>(['SOS', 'FALL']);
const CHECK_TYPES = new Set<EventType>(['INACTIVITY', 'WELFARE_CHECK']);
const RESULT_CODE: Record<string, string> = {
  OK: 'F-EVT-RESOLVED',
  FALSE_ALARM: 'F-EVT-FALSE',
  UNREACHABLE: 'F-EVT-UNREACHABLE',
  EMERGENCY: 'F-EVT-EMERGENCY',
};
/** 112 süreci açılmış: aile 112 bildirimlerini alır. */
const DISPATCHED = new Set<EventState>(['DISPATCH', 'FOLLOW_UP']);
/** Kuyruğa dönüş (ilk düşüş değil): aile zaten bilgilendirildi. */
const REQUEUE_FROM = new Set<EventState>(['OPERATOR_ASSIGNED', 'CONTACT_CHAIN', 'CONFIRMED_EMERGENCY']);

export function familyNoticeFor(ev: EventFacts, t: TransitionFacts): string | null {
  if (ev.isTest) {
    if (t.to === 'OPERATOR_QUEUE' && !(t.from && REQUEUE_FROM.has(t.from))) return 'F-TEST-QUEUED';
    if (t.to !== 'CLOSED') return null;
    return TEST_GOOD.has(ev.confirmedOutcome ?? '') ? 'F-TEST-DONE' : 'F-TEST-FAILED';
  }
  if (t.to === 'OPERATOR_QUEUE' && !(t.from && REQUEUE_FROM.has(t.from)))
    return ev.helpAsked ? 'F-EVT-SOS' : queueNotice(ev.type);
  if (t.to === 'DISPATCH') return 'F-EVT-112';
  if (t.to === 'CLOSED' && t.from === 'CANCELLED_BY_USER' && (ev.type === 'FALL' || ev.type === 'SOS'))
    return 'F-EVT-OK';
  const result = resultCode(ev, t);
  if (result) return result;
  if (!closedByOperator(t)) return null;
  if (ev.type === 'FOLLOW_UP' && ev.confirmedOutcome === 'OK') return 'F-FOLLOWUP';
  if (VITAL_TYPES.has(ev.type) && NOT_GOOD.has(ev.confirmedOutcome ?? '')) return 'F-VITAL-RESULT';
  return null;
}

/** Operatör, 112 süreci açılmadan kapattı: sonucu aileye yalnız bu bildirim söyler. */
const closedByOperator = (t: TransitionFacts) =>
  t.to === 'CLOSED' && t.actorKind === 'OPERATOR' && !(t.from && DISPATCHED.has(t.from));

/** Operatörün kapattığı alarmın aileye giden sonucu. */
function resultCode(ev: EventFacts, t: TransitionFacts): string | null {
  if (!closedByOperator(t)) return null;
  const outcome = ev.confirmedOutcome ?? '';
  const told =
    ALARM_TYPES.has(ev.type) || ev.helpAsked || ev.told || (CHECK_TYPES.has(ev.type) && NOT_GOOD.has(outcome));
  return told ? (RESULT_CODE[outcome] ?? null) : null;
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
  /**
   * Alarmın iyi sonucu: bu olayı SMS ya da aramayla öğrenen herkese SMS de gider (uygulaması olmayan yakın merakta
   * kalmasın); öyle biri yoksa bilgi yedeği (`smsFallbackSec`) işler. Kişinin yeni açık alarmı varsa hiç gönderilmez.
   */
  goodNews?: boolean;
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

/** Operatörün kapattığı alarmın iyi sonucu: sıradan bilgi, ama alarmın gittiği kanallardan. */
const GOOD_NEWS: Delivery = { ...INFO, goodNews: true };

const DELIVERY: Record<string, Delivery> = {
  'F-EVT-FALL': URGENT,
  'F-EVT-SOS': URGENT,
  'F-EVT-112': URGENT,
  'F-EVT-UNREACHABLE': URGENT, // olay kapandı, kişiyle görüşülemedi: artık yalnız aile bakabilir
  'F-EVT-EMERGENCY': URGENT, //   acil teyitli, 112 ekibi istenmeden kapandı
  'F-EVT-RESOLVED': GOOD_NEWS,
  'F-EVT-FALSE': GOOD_NEWS,
  'F-NO-OPERATOR': NO_OPERATOR,
  'V-NO-OPERATOR': NO_OPERATOR, // eski ad (notifyCode aynı metne çevirir)
  'F-EVT-INACTIVITY': INFO,
  'V-COVERAGE-NONE': VOICE_ELDER,
  'F-112-ON-SCENE': INFO, // 112 süreci: ekip ulaştı
  'F-112-TRANSPORT': INFO, // 112 süreci: hastaneye nakil
  'F-112-HOSPITAL': INFO, // 112 süreci: hastaneye ulaştı
  'F-WELLNESS-MISSED': INFO, // düzenli arama: kişi telefonu açmadı
  'F-WELLNESS-NOT-CALLED': INFO, // düzenli arama: pencere doldu, kişi hiç aranamadı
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

/** Eski kod adları (saklı kural paketi, eski outbox kaydı): metin ve teslim yeni koddan. */
const ALIAS: Record<string, string> = { 'V-NO-OPERATOR': 'F-NO-OPERATOR' };
export const notifyCode = (code: string): string => ALIAS[code] ?? code;

/** Aile kodları için teslim biçimi; kişinin kendi cihazına giden kodlar (W-*, P-*) yalnız cihaz push'u. */
export function deliveryFor(code: string): Delivery {
  const d = DELIVERY[code] ?? INFO;
  return OWNER_ONLY.test(code) ? { ...d, ownerOnly: true } : d;
}
