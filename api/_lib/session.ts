import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  asStoredUsers,
  DELETED_USERS_STORE_KEY,
  ensureStoreSchema,
  pool,
  USERS_STORE_KEY,
  type StoredUser,
} from "./users.js";

const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

type SessionClaims = {
  sub: string;
  pwv: string;
  exp: number;
};

function sessionSecret(): string | null {
  const secret = process.env.BETTER_AUTH_SECRET;
  return typeof secret === "string" && secret.length >= 16 ? secret : null;
}

export function isSessionConfigured(): boolean {
  return sessionSecret() !== null;
}

/** Fingerprint of the stored credential so a password change revokes older tokens. */
function credentialVersion(user: StoredUser): string {
  const stored =
    (typeof user.passwordHash === "string" && user.passwordHash) ||
    (typeof user.password === "string" && user.password) ||
    "";
  if (!stored) return "";
  return createHash("sha256").update(stored).digest("hex").slice(0, 16);
}

function sign(payload: string, secret: string): string {
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

export function issueSessionToken(user: StoredUser): string | null {
  const secret = sessionSecret();
  if (!secret) return null;
  const claims: SessionClaims = {
    sub: user.id,
    pwv: credentialVersion(user),
    exp: Date.now() + TOKEN_TTL_MS,
  };
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${payload}.${sign(payload, secret)}`;
}

function readClaims(token: string): SessionClaims | null {
  const secret = sessionSecret();
  if (!secret) return null;
  const [payload, signature, ...rest] = token.split(".");
  if (!payload || !signature || rest.length > 0) return null;

  const expected = Buffer.from(sign(payload, secret));
  const supplied = Buffer.from(signature);
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return null;

  try {
    const raw = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Partial<SessionClaims>;
    if (typeof raw.sub !== "string" || !raw.sub) return null;
    if (typeof raw.pwv !== "string" || !raw.pwv) return null;
    if (typeof raw.exp !== "number" || raw.exp <= Date.now()) return null;
    return { sub: raw.sub, pwv: raw.pwv, exp: raw.exp };
  } catch {
    return null;
  }
}

export function readBearerToken(header: string | string[] | undefined): string {
  const value = Array.isArray(header) ? header[0] : header;
  if (!value) return "";
  const match = /^Bearer\s+(\S+)$/i.exec(value.trim());
  return match ? match[1] : "";
}

/**
 * Validates a bearer token against the live account store. The role, status and
 * credential version always come from the database, never from the token payload.
 */
export async function authenticateSession(token: string): Promise<StoredUser | null> {
  const claims = readClaims(token);
  if (!claims || !pool) return null;

  await ensureStoreSchema();
  const result = await pool.query<{ storeKey: string; data: unknown }>(
    'SELECT store_key AS "storeKey", data FROM public.nexas_store WHERE store_key = ANY($1::text[])',
    [[USERS_STORE_KEY, DELETED_USERS_STORE_KEY]],
  );
  const usersRow = result.rows.find((row) => row.storeKey === USERS_STORE_KEY);
  const deletedRow = result.rows.find((row) => row.storeKey === DELETED_USERS_STORE_KEY);
  const deletedIds = new Set(
    Array.isArray(deletedRow?.data)
      ? deletedRow.data.filter((id): id is string => typeof id === "string")
      : [],
  );

  const user = asStoredUsers(usersRow?.data).find((candidate) => candidate.id === claims.sub);
  if (!user || user.status !== "active" || deletedIds.has(user.id)) return null;

  const version = credentialVersion(user);
  if (!version || version !== claims.pwv) return null;
  return user;
}
