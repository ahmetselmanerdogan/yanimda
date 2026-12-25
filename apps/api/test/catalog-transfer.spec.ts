import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

/** T-106: API kaynağında geçen her dış adres docs/security/aktarim-envanteri.md'de yazılı (yeni aktarım gözden kaçmaz). */
const ROOT = join(__dirname, '../../..');
/** Aktarım değil: belge bağlantısı, OAuth kapsam adı, örnek alan adı. */
const NOT_TRANSFER =
  /^(developer\.apple\.com|www\.googleapis\.com|www\.w3\.org|schema\.org|.*\.invalid)$|yanimda|example/;

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? sources(p) : p.endsWith('.ts') ? [readFileSync(p, 'utf8')] : [];
  });
}

describe('aktarım envanteri', () => {
  it('kaynaktaki dış adreslerin hepsi envanterde', () => {
    const doc = readFileSync(join(ROOT, 'docs/security/aktarim-envanteri.md'), 'utf8');
    const hosts = new Set(
      [
        ...sources(join(ROOT, 'apps/api/src'))
          .join('\n')
          .matchAll(/https:\/\/([a-z0-9.-]+\.[a-z]{2,})/g),
      ].map((m) => m[1]!),
    );
    const external = [...hosts].filter((h) => !NOT_TRANSFER.test(h));
    expect(external).toContain('api.twilio.com');
    expect(external.filter((h) => !doc.includes(h))).toEqual([]);
  });
});
