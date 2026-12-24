import { randomBytes } from "node:crypto";
import type { PoolClient } from "pg";
import {
  lockUsers,
  readDeletedUserIds,
  saveUsers,
  withTransaction,
  type StoredUser,
} from "./users.js";

export const TRANSACTIONS_STORE_KEY = "transactions";
export const DEPOSITS_STORE_KEY = "deposits";
export const WALLET_REQUESTS_STORE_KEY = "walletRequests";

export const CRYPTO_ASSETS = ["BTC", "ETH", "SOL", "TON", "USDT"] as const;
export type CryptoAsset = (typeof CRYPTO_ASSETS)[number];

export const MAX_TRANSACTION_AMOUNT = 1_000_000_000;

export class LedgerError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type JsonObject = Record<string, unknown>;
type LedgerRecord = JsonObject;

export function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseBody(body: unknown): JsonObject {
  if (typeof body === "string") {
    try {
      const parsed = JSON.parse(body);
      return isRecord(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return isRecord(body) ? body : {};
}

export function readText(value: unknown, field: string, maxLength: number, required = true): string {
  if (value === undefined || value === null) {
    if (!required) return "";
    throw new LedgerError(400, `${field} is required`);
  }
  if (typeof value !== "string") throw new LedgerError(400, `${field} must be text`);
  const trimmed = value.trim();
  if (required && !trimmed) throw new LedgerError(400, `${field} is required`);
  if (trimmed.length > maxLength) throw new LedgerError(400, `${field} is too long`);
  return trimmed;
}

export function readAmount(value: unknown, field: string): number {
  const numeric =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(numeric)) throw new LedgerError(400, `${field} must be a valid amount`);
  const rounded = Math.round(numeric * 100) / 100;
  if (rounded <= 0) throw new LedgerError(400, `${field} must be greater than zero`);
  if (rounded > MAX_TRANSACTION_AMOUNT) throw new LedgerError(400, `${field} is too large`);
  return rounded;
}

function ledgerId(prefix: string): string {
  return `${prefix}-${Date.now()}-${randomBytes(4).toString("hex")}`;
}

function balanceOf(user: StoredUser): number {
  return typeof user.balance === "number" && Number.isFinite(user.balance) ? user.balance : 0;
}

function withBalance(user: StoredUser, balance: number): StoredUser {
  return { ...user, balance: Math.round(balance * 100) / 100 };
}

function displayName(user: StoredUser): string {
  return [user.firstName, user.middleName, user.lastName]
    .filter((part): part is string => typeof part === "string" && part.trim() !== "")
    .join(" ");
}

function assertCanTransact(user: StoredUser): void {
  if (user.status !== "active") throw new LedgerError(403, "Source account is not active");
  if (!isRecord(user.verification) || user.verification.status !== "verified") {
    throw new LedgerError(403, "Verification required to buy & transfer");
  }
}

/**
 * Collections are JSON documents in nexas_store. Every mutation locks the row
 * so two concurrent requests can never overwrite each other's ledger entries.
 */
async function lockCollection(client: PoolClient, storeKey: string): Promise<LedgerRecord[]> {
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
  const data = result.rows[0]?.data;
  return Array.isArray(data) ? data.filter(isRecord) : [];
}

async function saveCollection(client: PoolClient, storeKey: string, data: LedgerRecord[]): Promise<void> {
  await client.query(
    `UPDATE public.nexas_store
     SET data = $2::jsonb, updated_at = now()
     WHERE store_key = $1`,
    [storeKey, JSON.stringify(data)],
  );
}

export type TransferResult = {
  transaction: LedgerRecord;
  balance: number;
};

/** Move money between two internal accounts atomically. */
export async function performInternalTransfer(requesterId: string, input: JsonObject): Promise<TransferResult> {
  const toAccount = readText(input.toAccount, "Recipient account number", 32);
  if (!/^[0-9]{4,32}$/.test(toAccount)) throw new LedgerError(400, "Enter a valid recipient account number");
  const amount = readAmount(input.amount, "Amount");
  const description = readText(input.description, "Description", 200, false);

  return withTransaction(async (client) => {
    const users = await lockUsers(client);
    const deletedIds = await readDeletedUserIds(client);

    const requesterIndex = users.findIndex((user) => user.id === requesterId && !deletedIds.has(user.id));
    if (requesterIndex === -1) throw new LedgerError(404, "Account not found");
    const requester = users[requesterIndex];
    assertCanTransact(requester);

    const fromAccount = typeof requester.accountNumber === "string" ? requester.accountNumber : "";
    if (!fromAccount) throw new LedgerError(409, "Your account is missing an account number");
    if (fromAccount === toAccount) throw new LedgerError(400, "Cannot transfer to your own account");

    const recipientIndex = users.findIndex(
      (user) => user.accountNumber === toAccount && !deletedIds.has(user.id),
    );
    if (recipientIndex === -1) throw new LedgerError(404, "Recipient account not found");
    const recipient = users[recipientIndex];
    if (recipient.status !== "active") throw new LedgerError(400, "Recipient account is not active");

    const senderBalance = balanceOf(requester);
    if (senderBalance < amount) throw new LedgerError(400, "Insufficient funds for this transfer");

    const transactions = await lockCollection(client, TRANSACTIONS_STORE_KEY);
    const timestamp = new Date().toISOString();
    const transaction: LedgerRecord = {
      id: ledgerId("tx"),
      fromAccount,
      toAccount,
      amount,
      type: "transfer",
      status: "successful",
      description: description || `Transfer to ${displayName(recipient)}`,
      createdAt: timestamp,
      processedAt: timestamp,
    };

    const newBalance = Math.round((senderBalance - amount) * 100) / 100;
    users[requesterIndex] = withBalance(requester, newBalance);
    users[recipientIndex] = withBalance(recipient, balanceOf(recipient) + amount);
    transactions.unshift(transaction);

    await saveUsers(client, users);
    await saveCollection(client, TRANSACTIONS_STORE_KEY, transactions);
    return { transaction, balance: newBalance };
  });
}

/** Debit the sender immediately; the wire settles to an external bank later. */
export async function performWireTransfer(requesterId: string, input: JsonObject): Promise<TransferResult> {
  const beneficiaryName = readText(input.beneficiaryName, "Beneficiary name", 160);
  const accountNumber = readText(input.accountNumber, "Beneficiary account number or IBAN", 64);
  const bankName = readText(input.bankName, "Bank name", 160);
  const swiftBic = readText(input.swiftBic, "SWIFT/BIC code", 32, false);
  const routingNumber = readText(input.routingNumber, "Routing number", 32, false);
  if (!swiftBic && !routingNumber) {
    throw new LedgerError(400, "Provide at least one of SWIFT/BIC or routing number");
  }
  const beneficiaryAddress = readText(input.beneficiaryAddress, "Beneficiary address", 300, false);
  const note = readText(input.note, "Note", 300, false);
  const amount = readAmount(input.amount, "Amount");

  return withTransaction(async (client) => {
    const users = await lockUsers(client);
    const deletedIds = await readDeletedUserIds(client);

    const requesterIndex = users.findIndex((user) => user.id === requesterId && !deletedIds.has(user.id));
    if (requesterIndex === -1) throw new LedgerError(404, "Account not found");
    const requester = users[requesterIndex];
    assertCanTransact(requester);

    const fromAccount = typeof requester.accountNumber === "string" ? requester.accountNumber : "";
    if (!fromAccount) throw new LedgerError(409, "Your account is missing an account number");

    const senderBalance = balanceOf(requester);
    if (senderBalance < amount) throw new LedgerError(400, "Insufficient funds for this wire transfer");

    const transactions = await lockCollection(client, TRANSACTIONS_STORE_KEY);
    const timestamp = new Date().toISOString();
    const transaction: LedgerRecord = {
      id: ledgerId("tx"),
      fromAccount,
      toAccount: accountNumber,
      amount,
      type: "wire",
      status: "pending",
      description: `Wire Transfer to ${beneficiaryName}`,
      createdAt: timestamp,
      beneficiaryName,
      bankName,
      ...(swiftBic ? { swiftBic } : {}),
      ...(routingNumber ? { routingNumber } : {}),
      ...(beneficiaryAddress ? { beneficiaryAddress } : {}),
      ...(note ? { note } : {}),
    };

    const newBalance = Math.round((senderBalance - amount) * 100) / 100;
    users[requesterIndex] = withBalance(requester, newBalance);
    transactions.unshift(transaction);

    await saveUsers(client, users);
    await saveCollection(client, TRANSACTIONS_STORE_KEY, transactions);
    return { transaction, balance: newBalance };
  });
}

function findAssignedWallet(requests: LedgerRecord[], userId: string, crypto: CryptoAsset): string | null {
  const createdAt = (record: LedgerRecord) => {
    const parsed = typeof record.createdAt === "string" ? Date.parse(record.createdAt) : Number.NaN;
    return Number.isNaN(parsed) ? 0 : parsed;
  };

  const latest = requests
    .filter((request) => {
      if (request.userId !== userId || request.status !== "accepted") return false;
      if (!Array.isArray(request.cryptos) || !request.cryptos.includes(crypto)) return false;
      if (!isRecord(request.wallets)) return false;
      return typeof request.wallets[crypto] === "string" && (request.wallets[crypto] as string).trim() !== "";
    })
    .sort((a, b) => createdAt(b) - createdAt(a))[0];

  if (!latest || !isRecord(latest.wallets)) return null;
  return (latest.wallets[crypto] as string).trim();
}

export type DepositResult = {
  deposit: LedgerRecord;
};

/** Submit a pending crypto deposit request for admin review. */
export async function createCryptoDeposit(requesterId: string, input: JsonObject): Promise<DepositResult> {
  const crypto = readText(input.crypto, "Crypto asset", 16).toUpperCase();
  if (!CRYPTO_ASSETS.includes(crypto as CryptoAsset)) {
    throw new LedgerError(400, "Unsupported crypto asset");
  }
  const amountUSD = readAmount(input.amountUSD, "Amount to fund");
  const cryptoAmount = readText(input.cryptoAmount, "Crypto amount", 80, false);
  const txHash = readText(input.txHash, "Transaction hash", 200, false);
  const note = readText(input.note, "Note", 300, false);

  return withTransaction(async (client) => {
    const users = await lockUsers(client);
    const deletedIds = await readDeletedUserIds(client);
    const requester = users.find((user) => user.id === requesterId && !deletedIds.has(user.id));
    if (!requester) throw new LedgerError(404, "Account not found");
    assertCanTransact(requester);

    // The deposit wallet must be one an administrator assigned, never one supplied by the client.
    const walletRequests = await lockCollection(client, WALLET_REQUESTS_STORE_KEY);
    const walletAddress = findAssignedWallet(walletRequests, requesterId, crypto as CryptoAsset);
    if (!walletAddress) throw new LedgerError(400, `No deposit wallet is assigned for ${crypto} yet`);

    const deposits = await lockCollection(client, DEPOSITS_STORE_KEY);
    const deposit: LedgerRecord = {
      id: ledgerId("crypto"),
      userId: requesterId,
      crypto,
      amountUSD,
      ...(cryptoAmount ? { cryptoAmount } : {}),
      walletAddress,
      ...(txHash ? { txHash } : {}),
      ...(note ? { note } : {}),
      status: "pending",
      createdAt: new Date().toISOString(),
    };
    deposits.unshift(deposit);
    await saveCollection(client, DEPOSITS_STORE_KEY, deposits);
    return { deposit };
  });
}

export type DepositReviewResult = {
  deposit: LedgerRecord;
  transaction?: LedgerRecord;
};

/** Approve or reject a pending deposit. Approval credits the member balance once. */
export async function reviewCryptoDeposit(adminId: string, input: JsonObject): Promise<DepositReviewResult> {
  const id = readText(input.id, "Deposit request id", 128);
  if (typeof input.approve !== "boolean") throw new LedgerError(400, "Approve must be true or false");
  const approve = input.approve;
  const adminNote = readText(input.adminNote, "Review note", 300, false);
  if (!approve && !adminNote) throw new LedgerError(400, "Review notes are required for decline");

  return withTransaction(async (client) => {
    const users = await lockUsers(client);
    const deletedIds = await readDeletedUserIds(client);
    const actor = users.find((user) => user.id === adminId && !deletedIds.has(user.id));
    if (!actor || actor.role !== "admin") throw new LedgerError(403, "Administrator access required");

    const deposits = await lockCollection(client, DEPOSITS_STORE_KEY);
    const depositIndex = deposits.findIndex((deposit) => deposit.id === id);
    if (depositIndex === -1) throw new LedgerError(404, "Deposit request not found");
    const deposit = deposits[depositIndex];
    if (deposit.status !== "pending") throw new LedgerError(409, "Request already reviewed");

    const reviewedAt = new Date().toISOString();
    const updatedDeposit: LedgerRecord = {
      ...deposit,
      status: approve ? "approved" : "rejected",
      ...(adminNote ? { adminNote } : {}),
      reviewedAt,
    };

    if (!approve) {
      deposits[depositIndex] = updatedDeposit;
      await saveCollection(client, DEPOSITS_STORE_KEY, deposits);
      return { deposit: updatedDeposit };
    }

    const amountUSD = readAmount(deposit.amountUSD, "Deposit amount");
    const crypto = typeof deposit.crypto === "string" ? deposit.crypto : "CRYPTO";
    const userId = typeof deposit.userId === "string" ? deposit.userId : "";
    const userIndex = users.findIndex((user) => user.id === userId && !deletedIds.has(user.id));
    if (userIndex === -1) throw new LedgerError(404, "Deposit account not found");
    const user = users[userIndex];
    const accountNumber = typeof user.accountNumber === "string" ? user.accountNumber : "";
    if (!accountNumber) throw new LedgerError(409, "Account is missing an account number");

    const transactions = await lockCollection(client, TRANSACTIONS_STORE_KEY);
    const transaction: LedgerRecord = {
      id: ledgerId("tx"),
      fromAccount: `CRYPTO-${crypto}`,
      toAccount: accountNumber,
      amount: amountUSD,
      type: "credit",
      status: "successful",
      description: `Crypto deposit (${crypto}) — card funded`,
      createdAt: reviewedAt,
      processedAt: reviewedAt,
    };

    users[userIndex] = withBalance(user, balanceOf(user) + amountUSD);
    deposits[depositIndex] = updatedDeposit;
    transactions.unshift(transaction);

    await saveUsers(client, users);
    await saveCollection(client, DEPOSITS_STORE_KEY, deposits);
    await saveCollection(client, TRANSACTIONS_STORE_KEY, transactions);
    return { deposit: updatedDeposit, transaction };
  });
}
