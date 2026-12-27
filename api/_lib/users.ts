import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { Pool, type PoolClient } from "pg";

export const USERS_STORE_KEY = "users";
export const DELETED_USERS_STORE_KEY = "deletedUserIds";
export const VERIFICATION_DOCUMENT_KEY_PREFIX = "verificationDocument:";

/** Each member's uploaded ID files live in their own row, never in the users document. */
export function verificationDocumentKey(userId: string): string {
  return `${VERIFICATION_DOCUMENT_KEY_PREFIX}${userId}`;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const HASH_PREFIX = "scrypt";
const HASH_KEY_LENGTH = 64;

export type StoredUser = Record<string, unknown> & {
  id: string;
  email?: string;
  accountNumber?: string;
  status?: string;
  password?: string;
  passwordHash?: string;
};

export const pool = process.env.DATABASE_URL
  ? new Pool({ connectionString: process.env.DATABASE_URL, max: 3 })
  : null;

let schemaReady: Promise<void> | null = null;

/** Create the shared store table on a fresh database; runs once per server instance. */
export function ensureSchema(): Promise<void> {
  if (!pool) return Promise.resolve();
  if (!schemaReady) {
    schemaReady = pool
      .query(
        `CREATE TABLE IF NOT EXISTS public.nexas_store (
           store_key TEXT PRIMARY KEY,
           data JSONB NOT NULL,
           updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
         );
         CREATE INDEX IF NOT EXISTS idx_nexas_store_updated_at
           ON public.nexas_store (updated_at DESC);`,
      )
      .then(() => undefined)
      .catch((error) => {
        schemaReady = null;
        throw error;
      });
  }
  return schemaReady;
}

export function asStoredUsers(value: unknown): StoredUser[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is StoredUser =>
      typeof entry === "object" &&
      entry !== null &&
      !Array.isArray(entry) &&
      typeof (entry as Record<string, unknown>).id === "string",
  );
}

export function normalizedEmail(user: StoredUser): string {
  return typeof user.email === "string" ? user.email.trim().toLowerCase() : "";
}

export function toPublicUser(user: StoredUser): StoredUser {
  const safeUser = { ...user };
  delete safeUser.password;
  delete safeUser.passwordHash;
  if (isRecord(safeUser.verification)) {
    const verification = { ...safeUser.verification };
    const hasIdDocument = Boolean(verification.idDocumentImage || verification.hasIdDocument);
    const hasProfilePhoto = Boolean(verification.profilePhoto || verification.hasProfilePhoto);
    delete verification.idDocumentImage;
    delete verification.profilePhoto;
    verification.hasIdDocument = hasIdDocument;
    verification.hasProfilePhoto = hasProfilePhoto;
    safeUser.verification = verification;
  }
  return safeUser;
}

/**
 * Uploaded files are only returned by the verification-documents API. Keeping them
 * out of store snapshots stops each poll and profile save from re-transferring
 * megabytes of base64 data.
 */
export function withoutVerificationMedia(verification: unknown): unknown {
  if (!isRecord(verification)) return verification;
  const next = { ...verification };
  delete next.idDocumentImage;
  delete next.profilePhoto;
  return next;
}

/** Client snapshots never carry files, so keep the authoritative copy already stored. */
export function withPreservedVerificationMedia(verification: unknown, existing: unknown): unknown {
  const next = isRecord(verification) ? { ...verification } : {};
  delete next.idDocumentImage;
  delete next.profilePhoto;
  if (isRecord(existing)) {
    if (typeof existing.idDocumentImage === "string" && existing.idDocumentImage) {
      next.idDocumentImage = existing.idDocumentImage;
    }
    if (typeof existing.profilePhoto === "string" && existing.profilePhoto) {
      next.profilePhoto = existing.profilePhoto;
    }
  }
  return next;
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const derived = scryptSync(password, salt, HASH_KEY_LENGTH);
  return `${HASH_PREFIX}$${salt.toString("hex")}$${derived.toString("hex")}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  if (stored.startsWith(`${HASH_PREFIX}$`)) {
    const [, saltHex, hashHex] = stored.split("$");
    if (!saltHex || !hashHex) return false;
    try {
      const expected = Buffer.from(hashHex, "hex");
      if (expected.length !== HASH_KEY_LENGTH) return false;
      const actual = scryptSync(password, Buffer.from(saltHex, "hex"), HASH_KEY_LENGTH);
      return timingSafeEqual(actual, expected);
    } catch {
      return false;
    }
  }

  // Legacy accounts stored a plain password in the shared JSON document.
  const supplied = createHash("sha256").update(password).digest();
  const existing = createHash("sha256").update(stored).digest();
  return timingSafeEqual(supplied, existing);
}

export async function withTransaction<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
  if (!pool) throw new Error("DATABASE_URL is not configured");
  await ensureSchema();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await run(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function lockUsers(client: PoolClient): Promise<StoredUser[]> {
  await client.query(
    `INSERT INTO public.nexas_store (store_key, data)
     VALUES ($1, '[]'::jsonb)
     ON CONFLICT (store_key) DO NOTHING`,
    [USERS_STORE_KEY],
  );
  const result = await client.query<{ data: unknown }>(
    "SELECT data FROM public.nexas_store WHERE store_key = $1 FOR UPDATE",
    [USERS_STORE_KEY],
  );
  return asStoredUsers(result.rows[0]?.data);
}

export async function saveUsers(client: PoolClient, users: StoredUser[]): Promise<void> {
  await client.query(
    `UPDATE public.nexas_store
     SET data = $2::jsonb, updated_at = now()
     WHERE store_key = $1`,
    [USERS_STORE_KEY, JSON.stringify(users)],
  );
}

export async function readDeletedUserIds(client: PoolClient): Promise<Set<string>> {
  const result = await client.query<{ data: unknown }>(
    "SELECT data FROM public.nexas_store WHERE store_key = $1",
    [DELETED_USERS_STORE_KEY],
  );
  const ids = result.rows[0]?.data;
  return new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []);
}
