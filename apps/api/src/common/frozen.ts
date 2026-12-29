/**
 * Sahip kararıyla (2026-12-29) dondurulan modüller: kod ve veri durur, bayrak `true` olmadıkça çalışmaz.
 *  - WELLNESS_ENABLED: düzenli "yanınızdayız" aramaları (planı ayarlayan ekran yok).
 *  - PARTNER_ENABLED: üretici ortaklığı (webhook, cihaz bağlama, gecikme taraması; yalnız sahte ortak var).
 * Bluetooth kolye ve pil / aylık test takibi (PendantMaintenanceService) bu bayraklara bağlı DEĞİLDİR.
 */
export const wellnessEnabled = (env: NodeJS.ProcessEnv = process.env) => env.WELLNESS_ENABLED === 'true';
export const partnerEnabled = (env: NodeJS.ProcessEnv = process.env) => env.PARTNER_ENABLED === 'true';
