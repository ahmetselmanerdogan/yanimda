#!/usr/bin/env node
/* eslint-disable no-console -- komut satırı betiği */
/**
 * Var olan Keycloak'a realm dosyalarında sonradan değişenleri taşır (`--import-realm` realm varsa hiçbir şey yapmaz):
 *   1. istemci ve roller (yalnız geliştirme): eksik olan eklenir, var olan DEĞİŞTİRİLMEZ (SKIP);
 *   2. realm ayarları (REALM_SETTINGS): dosyadakinden farklıysa güncellenir, listede olmayan ayara dokunulmaz.
 *
 *   geliştirme:  KEYCLOAK_URL=http://localhost:8080 node infra/keycloak/sync-realms.mjs
 *   üretim:      … node infra/keycloak/sync-realms.mjs --settings-only [--dry-run]
 *
 * Üretimde `--settings-only` zorunludur: istemci içe aktarması, ortam verilmezse yer tutucuların geliştirme
 * varsayılanlarını (localhost adresleri, dev-only sırlar) yazardı. `--dry-run` yalnız farkı gösterir.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const REALMS = ['operations', 'consumers'];

/** Var olan realm'e uygulanan ayarlar. `operations` bilerek yok: personel oturumu yalnız elle değiştirilir. */
export const REALM_SETTINGS = {
  consumers: [
    'offlineSessionIdleTimeout',
    'offlineSessionMaxLifespanEnabled',
    'refreshTokenMaxReuse',
    'resetPasswordAllowed',
    'actionTokenGeneratedByUserLifespan',
  ],
};

const readRealm = (name, env) =>
  JSON.parse(resolvePlaceholders(readFileSync(join(here, `realm-${name}.json`), 'utf8'), env));

/** Sunucudaki realm ile dosya arasındaki fark (yalnız listelenen ayarlar); PUT gövdesi. Boşsa istek gönderilmez. */
export function settingsPatch(realmName, current, env = process.env) {
  const want = readRealm(realmName, env);
  return Object.fromEntries(
    (REALM_SETTINGS[realmName] ?? []).filter((k) => current[k] !== want[k]).map((k) => [k, want[k]]),
  );
}

/** Keycloak içe aktarmasındaki `${AD:varsayılan}` çözümünün aynısı: ortamda varsa o, yoksa varsayılan. */
export const resolvePlaceholders = (text, env = process.env) =>
  text.replace(/\$\{([A-Z0-9_]+):([^}]*)\}/g, (_, name, def) => env[name] ?? def);

/** partialImport gövdesi: realm dosyasındaki istemciler ve realm rolleri, var olanlar atlanır. */
export function syncBody(realmName, env = process.env) {
  const realm = readRealm(realmName, env);
  return { ifResourceExists: 'SKIP', clients: realm.clients ?? [], roles: { realm: realm.roles?.realm ?? [] } };
}

async function syncSettings(kc, token, name, dryRun) {
  const url = `${kc}/admin/realms/${name}`;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const cur = await fetch(url, { headers });
  if (!cur.ok) throw new Error(`${name}: ayarlar okunamadı, HTTP ${cur.status}`);
  const current = await cur.json();
  const patch = settingsPatch(name, current);
  const keys = Object.keys(patch);
  if (!keys.length) return console.log(`${name}: ayarlar güncel`);
  if (!dryRun) {
    const r = await fetch(url, { method: 'PUT', headers, body: JSON.stringify({ realm: name, ...patch }) });
    if (!r.ok) throw new Error(`${name}: ayarlar yazılamadı, HTTP ${r.status}`);
  }
  console.log(
    `${name}: ${dryRun ? 'değişecek' : 'güncellendi'}: ${keys.map((k) => `${k} ${current[k]} → ${patch[k]}`).join(', ')}`,
  );
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const settingsOnly = process.argv.includes('--settings-only');
  const kc = (process.env.KEYCLOAK_URL ?? 'http://localhost:8080').replace(/\/+$/, '');
  const t = await fetch(`${kc}/realms/master/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: 'admin-cli',
      username: process.env.KEYCLOAK_ADMIN_USER ?? 'admin',
      password: process.env.KEYCLOAK_ADMIN_PASSWORD ?? 'admin',
    }),
  });
  if (!t.ok) throw new Error(`Keycloak yönetici girişi başarısız: HTTP ${t.status}`);
  const token = (await t.json()).access_token;
  for (const name of Object.keys(REALM_SETTINGS)) await syncSettings(kc, token, name, dryRun);
  if (settingsOnly || dryRun) return;
  for (const name of REALMS) {
    const r = await fetch(`${kc}/admin/realms/${name}/partialImport`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(syncBody(name)),
    });
    if (!r.ok) throw new Error(`${name}: HTTP ${r.status} ${await r.text()}`);
    const j = await r.json();
    const added = (j.results ?? [])
      .filter((x) => x.action === 'ADDED')
      .map((x) => `${x.resourceType}:${x.resourceName}`);
    console.log(
      `${name}: ${j.added ?? 0} eklendi, ${j.skipped ?? 0} zaten vardı${added.length ? ` (${added.join(', ')})` : ''}`,
    );
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
