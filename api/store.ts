import type { VercelRequest, VercelResponse } from "@vercel/node";
import {
  asStoredUsers,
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

/**
 * Client snapshots can be stale, so merge user records under a row lock.
 * Existing credentials are preserved and new accounts from other browsers are
 * never dropped by an older snapshot.
 */
async function persistUsers(data: unknown): Promise<void> {
  const incoming = asStoredUsers(data);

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

      if (match) {
        matchedExisting.add(match.id);
        if (typeof match.passwordHash === "string" && match.passwordHash) {
          candidate.passwordHash = match.passwordHash;
        } else if (typeof match.password === "string" && match.password) {
          candidate.passwordHash = hashPassword(match.password);
        } else if (suppliedPassword) {
          candidate.passwordHash = hashPassword(suppliedPassword);
        }
      } else if (suppliedPassword) {
        candidate.passwordHash = hashPassword(suppliedPassword);
      } else {
        continue;
      }

      merged.push(candidate);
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

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader("Cache-Control", "no-store");

  if (!pool) {
    return res.status(500).json({
      error: "DATABASE_URL is not configured. Add the PostgreSQL connection string in Vercel or your local .env file.",
    });
  }

  try {
    if (req.method === "GET") {
      const result = await pool.query<{ storeKey: string; data: unknown }>(
        'SELECT store_key AS "storeKey", data FROM public.nexas_store ORDER BY store_key',
      );
      const entries = result.rows.map((entry) =>
        entry.storeKey === USERS_STORE_KEY
          ? { ...entry, data: asStoredUsers(entry.data).map(toPublicUser) }
          : entry,
      );
      return res.status(200).json({ entries });
    }

    if (req.method === "PUT") {
      const { storeKey, data } = req.body ?? {};
      if (typeof storeKey !== "string" || !storeKey || data === undefined) {
        return res.status(400).json({ error: "storeKey and data are required" });
      }

      if (storeKey === USERS_STORE_KEY) {
        if (!Array.isArray(data)) {
          return res.status(400).json({ error: "Users must be an array" });
        }
        await persistUsers(data);
        return res.status(204).end();
      }

      await pool.query(
        `INSERT INTO public.nexas_store (store_key, data, updated_at)
         VALUES ($1, $2::jsonb, now())
         ON CONFLICT (store_key) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
        [storeKey, JSON.stringify(data)],
      );
      return res.status(204).end();
    }

    res.setHeader("Allow", "GET, PUT");
    return res.status(405).json({ error: "Method not allowed" });
  } catch (error) {
    console.error("[v0] Neon store request failed", error);
    return res.status(500).json({ error: "Database request failed" });
  }
}
