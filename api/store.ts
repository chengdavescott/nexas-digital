import { createHash } from "node:crypto";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import {
  asStoredUsers,
  DELETED_USERS_STORE_KEY,
  hashPassword,
  lockUsers,
  normalizedEmail,
  pool,
  readDeletedUserIds,
  saveUsers,
  toPublicUser,
  USERS_STORE_KEY,
  VERIFICATION_DOCUMENT_KEY_PREFIX,
  withPreservedVerificationMedia,
  withoutVerificationMedia,
  withTransaction,
  type StoredUser,
} from "./_lib/users.js";
import { authenticateSession, readBearerToken } from "./_lib/session.js";

const ADMIN_ONLY_STORE_KEYS = new Set([DELETED_USERS_STORE_KEY, "cryptoConfig"]);
// Transfers and deposits now run through /api/transfers and /api/deposits.
const MEMBER_WRITABLE_STORE_KEYS = new Set(["users", "walletRequests"]);

type StoreActor = {
  requester: StoredUser;
  isAdmin: boolean;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAdminUser(user: StoredUser): boolean {
  return typeof user.role === "string" && user.role === "admin";
}

/**
 * Members may submit identity details for review, but only an administrator
 * can verify them or change the review state.
 */
function sanitizeMemberVerification(incoming: unknown, existing: unknown): unknown {
  if (isRecord(existing) && existing.status === "verified") return existing;
  if (isRecord(incoming) && incoming.status === "pending") {
    return { ...incoming, status: "pending", adminNote: undefined, reviewedAt: undefined };
  }
  return existing ?? incoming;
}

/**
 * Client snapshots can be stale, so merge user records under a row lock.
 * Existing credentials are preserved and new accounts from other browsers are
 * never dropped by an older snapshot. Members can only edit non-financial
 * fields on their own profile; balances and statuses are server-controlled.
 */
async function persistUsers(data: unknown, actor: StoreActor): Promise<void> {
  const incoming = asStoredUsers(data);
  const isAdmin = actor.isAdmin;

  await withTransaction(async (client) => {
    const existing = await lockUsers(client);
    const deletedIds = await readDeletedUserIds(client);
    const activeExisting = existing.filter((user) => !deletedIds.has(user.id));
    const matchedExisting = new Set<string>();
    const merged: StoredUser[] = [];

    for (const rawUser of incoming) {
      if (deletedIds.has(rawUser.id)) continue;

      const candidate: StoredUser = { ...rawUser };
      const suppliedPassword = typeof candidate.password === "string" ? candidate.password : "";
      delete candidate.password;
      delete candidate.passwordHash;
      // Uploaded ID files are stored separately by the verification-documents API.
      candidate.verification = withoutVerificationMedia(candidate.verification);

      const match =
        activeExisting.find((user) => user.id === candidate.id) ??
        activeExisting.find(
          (user) => normalizedEmail(user) !== "" && normalizedEmail(user) === normalizedEmail(candidate),
        );

      if (!match) {
        // Accounts are only created through the account API, never by store snapshots.
        if (!isAdmin) continue;
        if (!suppliedPassword) continue;
        candidate.passwordHash = hashPassword(suppliedPassword);
        merged.push(candidate);
        continue;
      }

      matchedExisting.add(match.id);

      if (!isAdmin && match.id !== actor.requester.id) {
        // Member snapshots include directory entries for other accounts; keep them untouched.
        merged.push({ ...match });
        continue;
      }

      const record: StoredUser = isAdmin
        ? { ...candidate, id: match.id }
        : {
            ...candidate,
            id: match.id,
            email: match.email,
            role: match.role,
            status: match.status,
            accountNumber: match.accountNumber,
            balance: match.balance,
            createdAt: match.createdAt,
            verification: sanitizeMemberVerification(candidate.verification, match.verification),
          };
      record.verification = withPreservedVerificationMedia(record.verification, match.verification);

      if (typeof match.passwordHash === "string" && match.passwordHash) {
        record.passwordHash = match.passwordHash;
      } else if (typeof match.password === "string" && match.password) {
        record.passwordHash = hashPassword(match.password);
      } else if (suppliedPassword) {
        record.passwordHash = hashPassword(suppliedPassword);
      }

      merged.push(record);
    }

    for (const rawUser of activeExisting) {
      if (matchedExisting.has(rawUser.id)) continue;
      const preserved: StoredUser = { ...rawUser };
      const legacyPassword = typeof preserved.password === "string" ? preserved.password : "";
      if (!preserved.passwordHash && legacyPassword) {
        preserved.passwordHash = hashPassword(legacyPassword);
      }
      delete preserved.password;
      merged.push(preserved);
    }

    await saveUsers(client, merged);
  });
}

/**
 * Members can submit new pending wallet requests, but assigned wallet addresses
 * and review status are only written by administrators.
 */
async function mergePendingWalletRequests(
  storeKey: string,
  incoming: unknown[],
  requester: StoredUser,
): Promise<void> {
  await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO public.nexas_store (store_key, data)
       VALUES ($1, '[]'::jsonb)
       ON CONFLICT (store_key) DO NOTHING`,
      [storeKey],
    );
    const result = await client.query<{ data: unknown }>(
      "SELECT data FROM public.nexas_store WHERE store_key = $1 FOR UPDATE",
      [storeKey],
    );
    const existing = Array.isArray(result.rows[0]?.data) ? (result.rows[0].data as unknown[]) : [];
    const existingIds = new Set(
      existing.filter((item): item is Record<string, unknown> => isRecord(item) && typeof item.id === "string").map(
        (item) => item.id as string,
      ),
    );

    const merged = [...existing];
    for (const item of incoming) {
      if (!isRecord(item) || typeof item.id !== "string" || existingIds.has(item.id)) continue;
      if (item.userId !== requester.id || item.status !== "pending") continue;
      if (isRecord(item.wallets) && Object.keys(item.wallets).length > 0) continue;
      const cryptos = Array.isArray(item.cryptos)
        ? item.cryptos.filter((crypto): crypto is string => typeof crypto === "string")
        : [];
      if (cryptos.length === 0) continue;
      merged.push({ ...item, userId: requester.id, cryptos, wallets: {}, status: "pending" });
      existingIds.add(item.id);
    }

    await client.query(
      `UPDATE public.nexas_store SET data = $2::jsonb, updated_at = now() WHERE store_key = $1`,
      [storeKey, JSON.stringify(merged)],
    );
  });
}

/** Directory entry for another member: enough to address a transfer, no personal profile data. */
function toDirectoryEntry(user: StoredUser) {
  return {
    id: user.id,
    email: typeof user.email === "string" ? user.email : "",
    firstName: user.firstName,
    middleName: user.middleName,
    lastName: user.lastName,
    accountNumber: user.accountNumber,
    status: user.status,
    role: typeof user.role === "string" ? user.role : "user",
  };
}

function filterOwnedRecords(data: unknown, owns: (item: Record<string, unknown>) => boolean): unknown[] {
  if (!Array.isArray(data)) return [];
  return data.filter((item) => isRecord(item) && owns(item));
}

function scopeEntriesForMember(
  entries: Array<{ storeKey: string; data: unknown }>,
  requester: StoredUser,
): Array<{ storeKey: string; data: unknown }> {
  const requesterId = requester.id;
  const requesterAccount = typeof requester.accountNumber === "string" ? requester.accountNumber : "";

  return entries.map((entry) => {
    if (entry.storeKey === USERS_STORE_KEY) {
      return {
        ...entry,
        data: asStoredUsers(entry.data).map((user) =>
          user.id === requesterId ? toPublicUser(user) : toDirectoryEntry(user),
        ),
      };
    }
    if (entry.storeKey === "transactions") {
      return {
        ...entry,
        data: filterOwnedRecords(
          entry.data,
          (item) => item.fromAccount === requesterAccount || item.toAccount === requesterAccount,
        ),
      };
    }
    if (entry.storeKey === "deposits" || entry.storeKey === "walletRequests") {
      return { ...entry, data: filterOwnedRecords(entry.data, (item) => item.userId === requesterId) };
    }
    return entry;
  });
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader("Cache-Control", "no-store");

  if (!pool) {
    return res.status(500).json({
      error: "DATABASE_URL is not configured. Add the PostgreSQL connection string in Vercel or your local .env file.",
    });
  }

  if (req.method !== "GET" && req.method !== "PUT") {
    res.setHeader("Allow", "GET, PUT");
    return res.status(405).json({ error: "Method not allowed" });
  }

  const token = readBearerToken(req.headers.authorization);
  let requester: StoredUser | null = null;
  if (token) {
    try {
      requester = await authenticateSession(token);
    } catch (error) {
      console.error("[v0] Session verification failed", error);
      return res.status(503).json({ error: "Secure account service is temporarily unavailable. Please try again shortly." });
    }
  }
  if (!requester) {
    res.setHeader("WWW-Authenticate", 'Bearer realm="nexasdigital"');
    return res.status(401).json({ error: "Sign in required" });
  }

  const actor: StoreActor = { requester, isAdmin: isAdminUser(requester) };

  try {
    if (req.method === "GET") {
      // Polling clients revalidate cheaply: when no row changed since their last
      // snapshot, answer 304 so the whole store is not transferred again.
      const versionResult = await pool.query<{ version: string }>(
        "SELECT COALESCE(EXTRACT(EPOCH FROM MAX(updated_at))::text, 'empty') AS version FROM public.nexas_store WHERE store_key NOT LIKE $1",
        [`${VERIFICATION_DOCUMENT_KEY_PREFIX}%`],
      );
      const scope = createHash("sha256")
        .update(`${requester.id}:${actor.isAdmin ? "admin" : "member"}`)
        .digest("hex")
        .slice(0, 12);
      const etag = `"${versionResult.rows[0]?.version ?? "empty"}-${scope}"`;
      res.setHeader("ETag", etag);
      const ifNoneMatch = req.headers["if-none-match"];
      if ((Array.isArray(ifNoneMatch) ? ifNoneMatch[0] : ifNoneMatch) === etag) {
        return res.status(304).end();
      }

      const result = await pool.query<{ storeKey: string; data: unknown }>(
        'SELECT store_key AS "storeKey", data FROM public.nexas_store WHERE store_key NOT LIKE $1 ORDER BY store_key',
        [`${VERIFICATION_DOCUMENT_KEY_PREFIX}%`],
      );
      let entries = result.rows.map((entry) =>
        entry.storeKey === USERS_STORE_KEY
          ? { ...entry, data: asStoredUsers(entry.data).map(toPublicUser) }
          : entry,
      );
      if (!actor.isAdmin) entries = scopeEntriesForMember(entries, requester);
      return res.status(200).json({ entries });
    }

    const { storeKey, data } = req.body ?? {};
    if (typeof storeKey !== "string" || !storeKey || data === undefined) {
      return res.status(400).json({ error: "storeKey and data are required" });
    }
    if (storeKey.startsWith(VERIFICATION_DOCUMENT_KEY_PREFIX)) {
      return res.status(403).json({ error: "Verification documents are managed by the verification service" });
    }

    if (!actor.isAdmin) {
      if (ADMIN_ONLY_STORE_KEYS.has(storeKey)) {
        return res.status(403).json({ error: "Administrator access required" });
      }
      if (!MEMBER_WRITABLE_STORE_KEYS.has(storeKey)) {
        return res.status(403).json({ error: "This record cannot be modified by this account" });
      }
      if (storeKey === USERS_STORE_KEY) {
        if (!Array.isArray(data)) return res.status(400).json({ error: "Users must be an array" });
        await persistUsers(data, actor);
        return res.status(204).end();
      }
      if (!Array.isArray(data)) return res.status(400).json({ error: "Records must be an array" });
      await mergePendingWalletRequests(storeKey, data, requester);
      return res.status(204).end();
    }

    if (storeKey === USERS_STORE_KEY) {
      if (!Array.isArray(data)) return res.status(400).json({ error: "Users must be an array" });
      await persistUsers(data, actor);
      return res.status(204).end();
    }

    await pool.query(
      `INSERT INTO public.nexas_store (store_key, data, updated_at)
       VALUES ($1, $2::jsonb, now())
       ON CONFLICT (store_key) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
      [storeKey, JSON.stringify(data)],
    );
    return res.status(204).end();
  } catch (error) {
    console.error("[v0] Neon store request failed", error);
    return res.status(500).json({ error: "Database request failed" });
  }
}
