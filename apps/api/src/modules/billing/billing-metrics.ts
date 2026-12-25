import { Gauge, type Registry } from 'prom-client';

/**
 * Abonelik taramasının son başarılı bitişi (unix sn; süreç açılışında o an). Duran tarama hiçbir hata üretmez: deneme
 * sonu bildirimi gitmez, bekleyen iptal işlenmez. Uyarı: infra/monitoring/alerts.yml BillingSweepStalled.
 */
export const billingSweepAt = new Gauge({
  name: 'yanimda_billing_sweep_last_success_timestamp_seconds',
  help: 'Abonelik taramasının son başarılı bitişi (unix sn)',
  registers: [],
});

export function registerBillingMetrics(registry: Registry): void {
  const name = 'yanimda_billing_sweep_last_success_timestamp_seconds';
  if (!registry.getSingleMetric(name)) registry.registerMetric(billingSweepAt);
}
