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
  withTransaction,
  type StoredUser,
} from "./_lib/users.js";
import { authenticateSession, readBearerToken } from "./_lib/session.js";

const ADMIN_ONLY_STORE_KEYS = new Set([DELETED_USERS_STORE_KEY, "cryptoConfig"]);
const MEMBER_WRITABLE_STORE_KEYS = new Set(["users", "transactions", "deposits", "walletRequests"]);

type StoreActor = {
  requester: StoredUser;
  isAdmin: boolean;
};

type OwnsRecord = (item: Record<string, unknown>, requester: StoredUser) => boolean;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAdminUser(user: StoredUser): boolean {
  return typeof user.role === "string" && user.role === "admin";
}

/**
 * Client snapshots can be stale, so merge user records under a row lock.
 * Existing credentials are preserved and new accounts from other browsers are
 * never dropped by an older snapshot. Members can only edit their own profile
 * and credit/debit another member's balance for internal transfers.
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
        const preserved: StoredUser = { ...match };
        if (typeof candidate.balance === "number" && Number.isFinite(candidate.balance)) {
          preserved.balance = candidate.balance;
        }
        merged.push(preserved);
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
            createdAt: match.createdAt,
          };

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
 * Members only receive the records they are allowed to see, so their writes are
 * merged by id: their own records are upserted while every other record that
 * already exists stays untouched.
 */
async function mergeOwnedCollection(
  storeKey: string,
  incoming: unknown[],
  requester: StoredUser,
  owns: OwnsRecord,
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
    const incomingById = new Map<string, Record<string, unknown>>();
    for (const item of incoming) {
      if (isRecord(item) && typeof item.id === "string") incomingById.set(item.id, item);
    }

    const existingIds = new Set(
      existing.filter((item): item is Record<string, unknown> => isRecord(item) && typeof item.id === "string").map(
        (item) => item.id as string,
      ),
    );
    const appliedIds = new Set<string>();
    const merged = existing.map((item) => {
      if (!isRecord(item) || typeof item.id !== "string") return item;
      const replacement = incomingById.get(item.id);
      if (!replacement) return item;
      if (!owns(item, requester) || !owns(replacement, requester)) return item;
      appliedIds.add(item.id);
      return replacement;
    });

    for (const [id, item] of incomingById) {
      if (appliedIds.has(id) || existingIds.has(id)) continue;
      if (!owns(item, requester)) continue;
      merged.push(item);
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
  const requesterAccount = typeof requester.accountNumber === "string" ? requester.accountNumber : "";

  try {
    if (req.method === "GET") {
      const result = await pool.query<{ storeKey: string; data: unknown }>(
        'SELECT store_key AS "storeKey", data FROM public.nexas_store ORDER BY store_key',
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
      if (storeKey === "transactions") {
        // Members can only create or update transactions sent from their own account.
        await mergeOwnedCollection(storeKey, data, requester, (item) => item.fromAccount === requesterAccount);
        return res.status(204).end();
      }
      await mergeOwnedCollection(storeKey, data, requester, (item) => item.userId === requester.id);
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
