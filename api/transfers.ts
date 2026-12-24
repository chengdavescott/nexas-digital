import type { VercelRequest, VercelResponse } from "@vercel/node";
import {
  LedgerError,
  parseBody,
  performInternalTransfer,
  performWireTransfer,
} from "./_lib/ledger.js";
import { requireSession } from "./_lib/http.js";
import { pool } from "./_lib/users.js";

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Allow", "POST");

  if (!pool) {
    return res.status(500).json({
      error: "DATABASE_URL is not configured. Add the PostgreSQL connection string in Vercel or your local .env file.",
    });
  }
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const requester = await requireSession(req, res);
  if (!requester) return;

  try {
    const body = parseBody(req.body);
    const kind = typeof body.kind === "string" ? body.kind : "";

    if (kind === "internal") {
      const result = await performInternalTransfer(requester.id, body);
      return res.status(201).json(result);
    }
    if (kind === "wire") {
      const result = await performWireTransfer(requester.id, body);
      return res.status(201).json(result);
    }
    return res.status(400).json({ error: "Unsupported transfer type" });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.status).json({ error: error.message });
    }
    console.error("[v0] Transfer request failed", error);
    return res.status(500).json({ error: "Transfer could not be completed. Please try again." });
  }
}
