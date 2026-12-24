import { randomBytes, randomInt } from "node:crypto";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import {
  hashPassword,
  lockUsers,
  normalizedEmail,
  pool,
  saveUsers,
  toPublicUser,
  verifyPassword,
  withTransaction,
  type StoredUser,
} from "./_lib/users.js";
import { isSessionConfigured, issueSessionToken } from "./_lib/session.js";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_PATTERN = /^\+?[0-9\s().-]{7,}$/;
const EMPLOYMENT_STATUSES = new Set(["employed", "self_employed", "unemployed", "student", "retired", "other"]);
const DUMMY_HASH = `scrypt$${"00".repeat(16)}$${"00".repeat(64)}`;

class RequestError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type JsonObject = Record<string, unknown>;

type AccountSession = { user: StoredUser; token: string };

function toAccountSession(user: StoredUser): AccountSession {
  const token = issueSessionToken(user);
  if (!token) throw new RequestError(503, "Secure account service is not configured.");
  return { user: toPublicUser(user), token };
}

function parseBody(body: unknown): JsonObject {
  if (typeof body === "string") {
    try {
      const parsed = JSON.parse(body);
      return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as JsonObject) : {};
    } catch {
      return {};
    }
  }
  return typeof body === "object" && body !== null && !Array.isArray(body) ? (body as JsonObject) : {};
}

function readText(value: unknown, field: string, maxLength: number, required = true): string {
  if (value === undefined || value === null) {
    if (!required) return "";
    throw new RequestError(400, `${field} is required`);
  }
  if (typeof value !== "string") throw new RequestError(400, `${field} must be text`);
  const trimmed = value.trim();
  if (required && !trimmed) throw new RequestError(400, `${field} is required`);
  if (trimmed.length > maxLength) throw new RequestError(400, `${field} is too long`);
  return trimmed;
}

function readPassword(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) throw new RequestError(400, `${field} is required`);
  if (value.length > 200) throw new RequestError(400, `${field} is too long`);
  return value;
}

function readAddress(value: unknown): Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new RequestError(400, "A complete residential address is required");
  }
  const address = value as JsonObject;
  return {
    street: readText(address.street, "Street address", 160),
    city: readText(address.city, "City", 100),
    state: readText(address.state, "State or province", 100),
    postalCode: readText(address.postalCode, "Postal code", 32),
    country: readText(address.country, "Country", 80),
  };
}

function isAdult(dateOfBirth: string): boolean {
  const date = new Date(`${dateOfBirth}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.getTime() > Date.now()) return false;
  const adultDate = new Date(date);
  adultDate.setUTCFullYear(adultDate.getUTCFullYear() + 18);
  return adultDate.getTime() <= Date.now();
}

function createAccountNumber(users: StoredUser[]): string {
  for (let attempt = 0; attempt < 25; attempt += 1) {
    const candidate = String(randomInt(1_000_000_000, 10_000_000_000));
    if (!users.some((user) => user.accountNumber === candidate)) return candidate;
  }
  throw new RequestError(503, "Unable to allocate an account number. Please try again.");
}

function buildRegistrationUser(body: JsonObject, users: StoredUser[]): StoredUser {
  const profile = parseBody(body.user);
  const password = readPassword(body.password, "Password");
  if (password.length < 8) throw new RequestError(400, "Password must be at least 8 characters");

  const firstName = readText(profile.firstName, "First name", 80);
  const middleName = readText(profile.middleName, "Middle name", 80, false);
  const lastName = readText(profile.lastName, "Last name", 80);
  const email = readText(profile.email, "Email address", 254).toLowerCase();
  if (!EMAIL_PATTERN.test(email)) throw new RequestError(400, "Enter a valid email address");
  const dateOfBirth = readText(profile.dateOfBirth, "Date of birth", 10);
  if (!isAdult(dateOfBirth)) throw new RequestError(400, "You must be at least 18 years old to create an account");
  const gender = readText(profile.gender, "Gender", 40);
  const phoneNumber = readText(profile.phoneNumber, "Phone number", 40);
  if (!PHONE_PATTERN.test(phoneNumber)) throw new RequestError(400, "Enter a valid phone number");
  const employmentStatus = readText(profile.employmentStatus, "Employment status", 40);
  if (!EMPLOYMENT_STATUSES.has(employmentStatus)) throw new RequestError(400, "Select a valid employment status");
  const occupation = readText(profile.occupation, "Occupation", 120);
  const address = readAddress(profile.address);

  const id = `user-${Date.now()}-${randomBytes(4).toString("hex")}`;
  return {
    id,
    email,
    passwordHash: hashPassword(password),
    firstName,
    middleName,
    lastName,
    dateOfBirth,
    gender,
    phoneNumber,
    address,
    employmentStatus,
    occupation,
    role: "user",
    accountNumber: createAccountNumber(users),
    balance: 0,
    status: "active",
    verification: { status: "unverified" },
    createdAt: new Date().toISOString(),
  };
}

function findUserIndex(users: StoredUser[], identifier: string): number {
  const normalizedIdentifier = identifier.trim().toLowerCase();
  return users.findIndex((candidate) => {
    const emailMatch =
      typeof candidate.email === "string" && candidate.email.trim().toLowerCase() === normalizedIdentifier;
    const idMatch = candidate.id.trim().toLowerCase() === normalizedIdentifier;
    const accountMatch =
      typeof candidate.accountNumber === "string" &&
      candidate.accountNumber.trim().toLowerCase() === normalizedIdentifier;
    return emailMatch || idMatch || accountMatch;
  });
}

async function register(body: JsonObject): Promise<AccountSession> {
  return withTransaction(async (client) => {
    const users = await lockUsers(client);
    const profile = parseBody(body.user);
    const email = readText(profile.email, "Email address", 254).toLowerCase();
    if (!EMAIL_PATTERN.test(email)) throw new RequestError(400, "Enter a valid email address");
    if (users.some((user) => normalizedEmail(user) === email)) {
      throw new RequestError(409, "An account with this email already exists");
    }

    const newUser = buildRegistrationUser(body, users);
    users.push(newUser);
    await saveUsers(client, users);
    return toAccountSession(newUser);
  });
}

async function login(body: JsonObject): Promise<AccountSession> {
  const identifier = readText(body.identifier, "Email address or user ID", 254);
  const password = readPassword(body.password, "Password");

  return withTransaction(async (client) => {
    const users = await lockUsers(client);
    let index = findUserIndex(users, identifier);

    // Provision a configured administrator on its first database login. This
    // keeps the shared account store consistent without trusting a browser seed.
    const bootstrapEmail = process.env.ADMIN_EMAIL?.trim().toLowerCase();
    const bootstrapPassword = process.env.ADMIN_PASSWORD;
    if (
      index === -1 &&
      bootstrapEmail &&
      bootstrapPassword &&
      identifier.trim().toLowerCase() === bootstrapEmail
    ) {
      if (password !== bootstrapPassword) {
        throw new RequestError(401, "Unable to sign in. Check your credentials and try again.");
      }
      const bootstrapUser: StoredUser = {
        id: "admin-nerddavey",
        email: bootstrapEmail,
        passwordHash: hashPassword(bootstrapPassword),
        firstName: "Nerd",
        middleName: "",
        lastName: "Davey",
        dateOfBirth: "1990-01-01",
        gender: "prefer_not_to_say",
        phoneNumber: "+1-555-2492",
        address: {
          street: "100 Admin Avenue",
          city: "New York",
          state: "NY",
          postalCode: "10001",
          country: "USA",
        },
        employmentStatus: "employed",
        occupation: "Administrator",
        role: "admin",
        accountNumber: "8000002492",
        balance: 0,
        status: "active",
        verification: { status: "verified" },
        createdAt: new Date().toISOString(),
      };
      users.push(bootstrapUser);
      await saveUsers(client, users);
      index = users.length - 1;
    }

    if (index === -1) {
      verifyPassword(password, DUMMY_HASH);
      throw new RequestError(401, "Unable to sign in. Check your credentials and try again.");
    }

    const user = users[index];
    const storedPassword = user.passwordHash || user.password || "";
    if (!storedPassword || !verifyPassword(password, storedPassword)) {
      throw new RequestError(401, "Unable to sign in. Check your credentials and try again.");
    }
    if (user.status !== "active") throw new RequestError(403, "Account is inactive. Please contact support.");

    if (!user.passwordHash && user.password) {
      const upgraded = { ...user, passwordHash: hashPassword(password) };
      delete upgraded.password;
      users[index] = upgraded;
      await saveUsers(client, users);
      return toAccountSession(upgraded);
    }

    return toAccountSession(user);
  });
}

async function changePassword(body: JsonObject): Promise<AccountSession> {
  const identifier = readText(body.identifier, "Account identifier", 254);
  const currentPassword = readPassword(body.currentPassword, "Current password");
  const newPassword = readPassword(body.newPassword, "New password");
  if (newPassword.length < 8) throw new RequestError(400, "Password must be at least 8 characters");

  return withTransaction(async (client) => {
    const users = await lockUsers(client);
    const index = findUserIndex(users, identifier);
    if (index === -1) throw new RequestError(401, "Current password is incorrect");

    const user = users[index];
    const storedPassword = user.passwordHash || user.password || "";
    if (!storedPassword || !verifyPassword(currentPassword, storedPassword)) {
      throw new RequestError(401, "Current password is incorrect");
    }
    if (user.status !== "active") throw new RequestError(403, "Account is inactive. Please contact support.");

    const updated = { ...user, passwordHash: hashPassword(newPassword) };
    delete updated.password;
    users[index] = updated;
    await saveUsers(client, users);
    return toAccountSession(updated);
  });
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed" });
  }
  if (!pool) {
    return res.status(500).json({ error: "Secure account service is not configured." });
  }
  if (!isSessionConfigured()) {
    return res.status(503).json({ error: "Secure account service is not configured." });
  }

  const body = parseBody(req.body);
  const action = typeof body.action === "string" ? body.action : "login";

  try {
    if (action === "register") {
      const session = await register(body);
      return res.status(201).json(session);
    }
    if (action === "login") {
      const session = await login(body);
      return res.status(200).json(session);
    }
    if (action === "change-password") {
      const session = await changePassword(body);
      return res.status(200).json(session);
    }
    return res.status(400).json({ error: "Unsupported account action" });
  } catch (error) {
    if (error instanceof RequestError) {
      return res.status(error.status).json({ error: error.message });
    }
    console.error("[v0] Account request failed", error);
    return res.status(503).json({ error: "Secure account service is temporarily unavailable. Please try again shortly." });
  }
}
