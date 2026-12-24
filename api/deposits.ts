import type { VercelRequest, VercelResponse } from "@vercel/node";
import {
  createCryptoDeposit,
  LedgerError,
  parseBody,
  reviewCryptoDeposit,
} from "./_lib/ledger.js";
import { requireSession } from "./_lib/http.js";
import { pool } from "./_lib/users.js";

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Allow", "POST, PATCH");

  if (!pool) {
    return res.status(500).json({
      error: "DATABASE_URL is not configured. Add the PostgreSQL connection string in Vercel or your local .env file.",
    });
  }
  if (req.method !== "POST" && req.method !== "PATCH") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const requester = await requireSession(req, res);
  if (!requester) return;

  try {
    const body = parseBody(req.body);

    if (req.method === "POST") {
      const result = await createCryptoDeposit(requester.id, body);
      return res.status(201).json(result);
    }

    if (requester.role !== "admin") {
      return res.status(403).json({ error: "Administrator access required" });
    }
    const result = await reviewCryptoDeposit(requester.id, body);
    return res.status(200).json(result);
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.status).json({ error: error.message });
    }
    console.error("[v0] Deposit request failed", error);
    return res.status(500).json({ error: "Deposit request could not be completed. Please try again." });
  }
}
