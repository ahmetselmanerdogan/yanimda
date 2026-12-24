import { Counter, Gauge, type Metric, type Registry } from 'prom-client';

/**
 * T-102 alarm giriş yollarının metrikleri. Olay motoru ve outbox işçisi metrik modülünü içe aktaramaz (döngü):
 * sayaçlar burada kayıtsız durur, telefoni modülü açılışta MetricsService kayıt defterine ekler (`/metrics`).
 */
export const signalSideEffectErrors = new Counter({
  name: 'yanimda_signal_side_effect_errors_total',
  help: 'Alarm işlenirken hata veren yan işler (kapsama, soru cevabı, konum); alarm yine de işlendi',
  labelNames: ['step'],
  registers: [],
});

export const alarmDlq = new Counter({
  name: 'yanimda_alarm_dlq_total',
  help: 'İşlenemeyip DLQ yoluna giren SOS / düşme sinyali; her biri için ham olay açılır',
  labelNames: ['kind'],
  registers: [],
});

/** 1 çalışıyor, 0 çalışmıyor. Sağlayıcı kapalıysa ya da henüz yoklanmadıysa -1. */
export const cpaasUp = new Gauge({
  name: 'yanimda_cpaas_up',
  help: 'Telefon sağlayıcısı hesap yoklaması (1 çalışıyor, 0 çalışmıyor, -1 bilinmiyor)',
  registers: [],
});
cpaasUp.set(-1);

export function registerAlarmMetrics(registry: Registry): void {
  for (const m of [signalSideEffectErrors, alarmDlq, cpaasUp] as unknown as (Metric<string> & { name: string })[])
    if (!registry.getSingleMetric(m.name)) registry.registerMetric(m);
}
