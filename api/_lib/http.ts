import type { VercelRequest, VercelResponse } from "@vercel/node";
import { authenticateSession, readBearerToken } from "./session.js";
import type { StoredUser } from "./users.js";

/** Resolve the signed-in member from the bearer token, or send the failure response. */
export async function requireSession(req: VercelRequest, res: VercelResponse): Promise<StoredUser | null> {
  const token = readBearerToken(req.headers.authorization);
  if (!token) {
    res.setHeader("WWW-Authenticate", 'Bearer realm="nexasdigital"');
    res.status(401).json({ error: "Sign in required" });
    return null;
  }
  try {
    const user = await authenticateSession(token);
    if (!user) {
      res.setHeader("WWW-Authenticate", 'Bearer realm="nexasdigital"');
      res.status(401).json({ error: "Session expired. Please sign in again." });
      return null;
    }
    return user;
  } catch (error) {
    console.error("[v0] Session verification failed", error);
    res.status(503).json({ error: "Secure account service is temporarily unavailable. Please try again shortly." });
    return null;
  }
}
