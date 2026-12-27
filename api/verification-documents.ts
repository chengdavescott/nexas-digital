import type { VercelRequest, VercelResponse } from "@vercel/node";
import type { PoolClient } from "pg";
import { requireSession } from "./_lib/http.js";
import {
  isRecord,
  lockUsers,
  pool,
  saveUsers,
  verificationDocumentKey,
  withTransaction,
  type StoredUser,
} from "./_lib/users.js";

// Vercel Functions reject request bodies above 4.5 MB; base64 adds a third, so a
// 3 MB upload fits. This also keeps verification files small.
const MAX_DATA_URL_LENGTH = 4_200_000;
const ID_DOCUMENT_PATTERN = /^data:(?:image\/(?:jpeg|jpg|png|webp)|application\/pdf);base64,[A-Za-z0-9+/]+=*$/;
const PROFILE_PHOTO_PATTERN = /^data:image\/(?:jpeg|jpg|png|webp);base64,[A-Za-z0-9+/]+=*$/;
const USER_ID_PATTERN = /^[A-Za-z0-9_-]{1,120}$/;

class RequestError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type DocumentPayload = {
  idDocumentImage?: string;
  profilePhoto?: string;
  updatedAt?: string;
};

function isAdmin(user: StoredUser): boolean {
  return typeof user.role === "string" && user.role === "admin";
}

function parseBody(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return isRecord(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return isRecord(value) ? value : {};
}

function readUserId(value: unknown): string {
  const userId = typeof value === "string" ? value.trim() : "";
  if (!USER_ID_PATTERN.test(userId)) throw new RequestError(400, "A valid user id is required");
  return userId;
}

function readOptionalDataUrl(value: unknown, field: string, pattern: RegExp): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !value) throw new RequestError(400, `${field} must be an uploaded document`);
  if (value.length > MAX_DATA_URL_LENGTH) throw new RequestError(413, `${field} is too large`);
  if (!pattern.test(value)) throw new RequestError(400, `${field} must be a JPG, PNG, WEBP, or PDF file`);
  return value;
}

async function readDocumentRow(client: PoolClient, userId: string): Promise<DocumentPayload | null> {
  const result = await client.query<{ data: unknown }>(
    "SELECT data FROM public.nexas_store WHERE store_key = $1 FOR UPDATE",
    [verificationDocumentKey(userId)],
  );
  const data = result.rows[0]?.data;
  return isRecord(data) ? (data as DocumentPayload) : null;
}

async function writeDocumentRow(client: PoolClient, userId: string, documents: DocumentPayload): Promise<void> {
  await client.query(
    `INSERT INTO public.nexas_store (store_key, data)
     VALUES ($1, $2::jsonb)
     ON CONFLICT (store_key) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
    [verificationDocumentKey(userId), JSON.stringify(documents)],
  );
}

/** Remove legacy inline copies so the shared users document stays lightweight. */
async function stripInlineDocuments(client: PoolClient, userId: string, documents: DocumentPayload): Promise<void> {
  const users = await lockUsers(client);
  const index = users.findIndex((candidate) => candidate.id === userId);
  if (index === -1) return;

  const verification = isRecord(users[index].verification) ? { ...users[index].verification } : null;
  if (!verification) return;
  if (!("idDocumentImage" in verification) && !("profilePhoto" in verification)) return;

  delete verification.idDocumentImage;
  delete verification.profilePhoto;
  verification.hasIdDocument = Boolean(documents.idDocumentImage);
  verification.hasProfilePhoto = Boolean(documents.profilePhoto);
  users[index] = { ...users[index], verification };
  await saveUsers(client, users);
}

/**
 * Returns a member's uploaded files. Older accounts stored them inside the users
 * document; those are moved to their own row the first time they are opened.
 */
async function loadOrMigrateDocuments(client: PoolClient, userId: string): Promise<DocumentPayload | null> {
  const stored = await readDocumentRow(client, userId);
  if (stored) return stored;

  const users = await lockUsers(client);
  const user = users.find((candidate) => candidate.id === userId);
  const verification = isRecord(user?.verification) ? user!.verification : null;
  const idDocumentImage = typeof verification?.idDocumentImage === "string" ? verification.idDocumentImage : "";
  const profilePhoto = typeof verification?.profilePhoto === "string" ? verification.profilePhoto : "";
  if (!idDocumentImage && !profilePhoto) return null;

  const documents: DocumentPayload = {
    ...(idDocumentImage ? { idDocumentImage } : {}),
    ...(profilePhoto ? { profilePhoto } : {}),
    updatedAt: new Date().toISOString(),
  };
  await writeDocumentRow(client, userId, documents);
  await stripInlineDocuments(client, userId, documents);
  return documents;
}

function sendFailure(res: VercelResponse, error: unknown): VercelResponse {
  if (error instanceof RequestError) {
    return res.status(error.status).json({ error: error.message });
  }
  console.error("[v0] Verification document request failed", error);
  return res.status(503).json({ error: "Secure account service is temporarily unavailable. Please try again shortly." });
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "GET" && req.method !== "PUT") {
    res.setHeader("Allow", "GET, PUT");
    return res.status(405).json({ error: "Method not allowed" });
  }

  const requester = await requireSession(req, res);
  if (!requester) return;
  if (!pool) {
    return res.status(500).json({ error: "Secure account service is not configured." });
  }

  try {
    if (req.method === "GET") {
      const userId = readUserId(Array.isArray(req.query.userId) ? req.query.userId[0] : req.query.userId);
      if (!isAdmin(requester) && requester.id !== userId) {
        return res.status(403).json({ error: "You cannot view these verification documents" });
      }

      const documents = await withTransaction((client) => loadOrMigrateDocuments(client, userId));
      return res.status(200).json({
        idDocumentImage: documents?.idDocumentImage ?? null,
        profilePhoto: documents?.profilePhoto ?? null,
        hasIdDocument: Boolean(documents?.idDocumentImage),
        hasProfilePhoto: Boolean(documents?.profilePhoto),
      });
    }

    const body = parseBody(req.body);
    const userId = readUserId(body.userId);
    if (requester.id !== userId) {
      return res.status(403).json({ error: "You can only upload your own verification documents" });
    }

    const idDocumentImage = readOptionalDataUrl(body.idDocumentImage, "ID document", ID_DOCUMENT_PATTERN);
    const profilePhoto = readOptionalDataUrl(body.profilePhoto, "Profile photo", PROFILE_PHOTO_PATTERN);
    if (!idDocumentImage && !profilePhoto) {
      throw new RequestError(400, "No verification document was provided");
    }

    const saved = await withTransaction(async (client) => {
      const previous = (await readDocumentRow(client, userId)) ?? {};
      const documents: DocumentPayload = {
        ...(previous.idDocumentImage ? { idDocumentImage: previous.idDocumentImage } : {}),
        ...(previous.profilePhoto ? { profilePhoto: previous.profilePhoto } : {}),
        ...(idDocumentImage ? { idDocumentImage } : {}),
        ...(profilePhoto ? { profilePhoto } : {}),
        updatedAt: new Date().toISOString(),
      };
      await writeDocumentRow(client, userId, documents);
      await stripInlineDocuments(client, userId, documents);
      return documents;
    });

    return res.status(200).json({
      ok: true,
      hasIdDocument: Boolean(saved.idDocumentImage),
      hasProfilePhoto: Boolean(saved.profilePhoto),
    });
  } catch (error) {
    return sendFailure(res, error);
  }
}
