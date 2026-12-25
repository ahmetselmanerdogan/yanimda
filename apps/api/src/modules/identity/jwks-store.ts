import { eq } from 'drizzle-orm';

import type { Db } from '../../db/client';
import { jwksCache } from '../../db/schema';

export interface StoredJwks {
  jwks: unknown;
  fetchedAt: Date;
}
/** Son başarılı JWKS'in kalıcı kopyası (yalnız açık anahtarlar). */
export interface JwksStore {
  load(issuer: string): Promise<StoredJwks | null>;
  save(issuer: string, jwks: unknown, at: Date): Promise<void>;
}

/**
 * S-C-114 (T-104): kimlik sunucusu kapalıyken yeniden başlayan API hiçbir token'ı doğrulayamazdı. Redis değil
 * PostgreSQL: Redis de aynı anda boş açılabilir ve API veritabanı olmadan zaten çalışmaz.
 */
export class DbJwksStore implements JwksStore {
  constructor(private readonly db: Db) {}

  async load(issuer: string): Promise<StoredJwks | null> {
    const [r] = await this.db.select().from(jwksCache).where(eq(jwksCache.issuer, issuer));
    return r ? { jwks: r.jwks, fetchedAt: r.fetchedAt } : null;
  }

  async save(issuer: string, jwks: unknown, at: Date): Promise<void> {
    await this.db
      .insert(jwksCache)
      .values({ issuer, jwks, fetchedAt: at })
      .onConflictDoUpdate({ target: jwksCache.issuer, set: { jwks, fetchedAt: at } });
  }
}
