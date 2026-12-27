// ─────────────────────────────────────────────────────────────
// Nexasdigital Bank — central data store (localStorage-backed demo ledger)
// Keys intentionally mirror the original deployment so data stays portable.
// ─────────────────────────────────────────────────────────────

export type Role = "admin" | "user";
export type AccountStatus = "active" | "inactive";
export type VerificationStatus = "unverified" | "pending" | "verified" | "declined";
export type CardStatus = "active" | "frozen";
export type TxType = "transfer" | "wire" | "credit" | "debit" | "card";
export type TxStatus = "successful" | "pending" | "failed";
export type CryptoAsset = "BTC" | "ETH" | "SOL" | "TON" | "USDT";
export type CryptoRequestStatus = "pending" | "accepted" | "rejected";
export type DepositStatus = "pending" | "approved" | "rejected";

export interface Address {
  street: string;
  city: string;
  state: string;
  postalCode: string;
  country: string;
}

export interface Verification {
  status: VerificationStatus;
  idDocumentType?: string;
  idDocumentNumber?: string;
  nationality?: string;
  dateOfBirth?: string;
  employmentStatus?: string;
  occupation?: string;
  address?: Address;
  idDocumentImage?: string;
  profilePhoto?: string;
  hasIdDocument?: boolean;
  hasProfilePhoto?: boolean;
  submittedAt?: string;
  reviewedAt?: string;
  adminNote?: string;
}

export interface VirtualCard {
  cardNumber: string;
  cardHolder: string;
  expiryDate: string;
  cvv: string;
  cardType: "mastercard" | "visa";
  status: CardStatus;
  issuedAt: string;
}

export interface User {
  id: string;
  email: string;
  password?: string;
  firstName: string;
  middleName: string;
  lastName: string;
  dateOfBirth: string;
  gender: string;
  phoneNumber: string;
  address: Address;
  employmentStatus: string;
  occupation: string;
  role: Role;
  accountNumber: string;
  balance: number;
  status: AccountStatus;
  verification: Verification;
  virtualCard?: VirtualCard;
  createdAt: string;
}

export interface Transaction {
  id: string;
  fromAccount: string;
  toAccount: string;
  amount: number;
  type: TxType;
  status: TxStatus;
  description: string;
  createdAt: string;
  processedAt?: string;
  // wire details
  beneficiaryName?: string;
  bankName?: string;
  swiftBic?: string;
  routingNumber?: string;
  beneficiaryAddress?: string;
  note?: string;
}

export interface CryptoWalletRequest {
  id: string;
  userId: string;
  cryptos: CryptoAsset[];
  wallets: Partial<Record<CryptoAsset, string>>;
  status: CryptoRequestStatus;
  message?: string;
  adminNote?: string;
  createdAt: string;
  reviewedAt?: string;
}

export interface CryptoDeposit {
  id: string;
  userId: string;
  crypto: CryptoAsset;
  amountUSD: number;
  cryptoAmount?: string;
  walletAddress: string;
  txHash?: string;
  note?: string;
  status: DepositStatus;
  adminNote?: string;
  createdAt: string;
  reviewedAt?: string;
}

// ── storage keys ──────────────────────────────────────────────
const K_USERS = "nexasdigital_users";
const K_DELETED_USER_IDS = "nexasdigital_deleted_user_ids";
const K_TXS = "nexasdigital_transactions";
const K_SESSION = "nexasdigital_current_user";
const K_TOKEN = "nexasdigital_session_token";
const K_DEPOSITS = "nexasdigital_crypto_deposits";
const K_WALLETS = "nexasdigital_crypto_wallet_requests";
const K_CRYPTO_CONFIG = "nexasdigital_crypto_config";

const day = 864e5;
const now = Date.now();
const iso = (t: number) => new Date(t).toISOString();

// ── helpers ───────────────────────────────────────────────────
export const uid = (p = "id") =>
  `${p}-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;

export const money = (n: number) =>
  n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export const fmtDate = (s?: string) => {
  if (!s) return "—";
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) +
    " · " + d.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit" });
};

export const fullName = (u: Pick<User, "firstName" | "middleName" | "lastName">) =>
  [u.firstName, u.middleName, u.lastName].filter(Boolean).join(" ");

export const maskCard = (n: string) => `•••• •••• •••• ${n.slice(-4)}`;
export const groupCard = (n: string) => n.replace(/(\d{4})(?=\d)/g, "$1 ");

function read<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}
function write(key: string, value: unknown) {
  localStorage.setItem(key, JSON.stringify(value));
  void persistStoreKey(key, value);
}

const remoteKeyByLocalKey: Record<string, string> = {
  [K_USERS]: "users",
  [K_DELETED_USER_IDS]: "deletedUserIds",
  [K_TXS]: "transactions",
  [K_DEPOSITS]: "deposits",
  [K_WALLETS]: "walletRequests",
  [K_CRYPTO_CONFIG]: "cryptoConfig",
};

let remoteHydrated = false;
let remoteHydrationPromise: Promise<void> | null = null;
let remoteStoreEtag: string | null = null;

function getSessionToken(): string | null {
  try {
    return localStorage.getItem(K_TOKEN);
  } catch {
    return null;
  }
}

function setSessionToken(token: string | null) {
  // A different account sees a different slice of the store, so its cached
  // snapshot version must not be reused.
  remoteStoreEtag = null;
  if (token) localStorage.setItem(K_TOKEN, token);
  else localStorage.removeItem(K_TOKEN);
}

/** True when the browser holds a token for the shared account API (not local demo mode). */
export function hasServerSession(): boolean {
  return Boolean(getSessionToken());
}

async function persistStoreKey(key: string, data: unknown): Promise<boolean> {
  const storeKey = remoteKeyByLocalKey[key];
  if (!storeKey || typeof window === "undefined") return false;
  const token = getSessionToken();
  if (!token) return false;
  try {
    const response = await fetch("/api/store", {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ storeKey, data }),
    });
    return response.ok;
  } catch {
    return false;
  }
}

async function fetchStoreFromDatabase(): Promise<boolean> {
  const token = getSessionToken();
  if (!token) throw new Error("Sign in required to sync the shared store");
  const response = await fetch("/api/store", {
    cache: "no-store",
    headers: {
      Authorization: `Bearer ${token}`,
      ...(remoteStoreEtag ? { "If-None-Match": remoteStoreEtag } : {}),
    },
  });
  if (response.status === 401) {
    // Token expired or was revoked (e.g. password changed elsewhere): drop the stale session.
    setSessionToken(null);
    localStorage.removeItem(K_SESSION);
    throw new Error("Session expired. Please sign in again.");
  }
  if (response.status === 304) return false;
  if (!response.ok) throw new Error("Unable to load the shared store");
  const etag = response.headers.get("etag");
  if (etag) remoteStoreEtag = etag;
  const contentType = response.headers.get("content-type") ?? "";
  const payload = contentType.includes("application/json")
    ? await response.json().catch(() => null) as { entries?: Array<{ storeKey: string; data: unknown }> } | null
    : null;
  if (!payload) throw new Error("Unable to load the shared store");
  const entries = payload.entries ?? [];
  const remoteKeys = new Set(entries.map((entry) => entry.storeKey));
  const deletedUserIds = new Set(read<string[]>(K_DELETED_USER_IDS, []));
  const remoteDeletedUserIds = entries.find((entry) => entry.storeKey === "deletedUserIds")?.data;
  if (Array.isArray(remoteDeletedUserIds)) {
    for (const id of remoteDeletedUserIds) {
      if (typeof id === "string") deletedUserIds.add(id);
    }
  }
  const deletedIds = [...deletedUserIds];
  localStorage.setItem(K_DELETED_USER_IDS, JSON.stringify(deletedIds));
  const session = read<User | null>(K_SESSION, null);
  if (session && deletedUserIds.has(session.id)) localStorage.removeItem(K_SESSION);
  if (
    !remoteKeys.has("deletedUserIds") ||
    JSON.stringify(remoteDeletedUserIds) !== JSON.stringify(deletedIds)
  ) {
    void persistStoreKey(K_DELETED_USER_IDS, deletedIds);
  }

  for (const entry of entries) {
    const localKey = Object.keys(remoteKeyByLocalKey).find((key) => remoteKeyByLocalKey[key] === entry.storeKey);
    if (!localKey || entry.data === undefined) continue;
    if (localKey === K_DELETED_USER_IDS) continue;

    // Keep locally registered members when the shared database contains an older snapshot.
    // This prevents hydration from erasing a just-created account before login.
    if (localKey === K_USERS && Array.isArray(entry.data)) {
      const remoteUsers = (entry.data as User[]).filter((user) => !deletedUserIds.has(user.id));
      const localUsers = read<User[]>(K_USERS, []).filter((user) => !deletedUserIds.has(user.id));
      const mergedUsers = [...remoteUsers];
      for (const localUser of localUsers) {
        const existingIndex = mergedUsers.findIndex(
          (user) => user.id === localUser.id || user.email.trim().toLowerCase() === localUser.email.trim().toLowerCase(),
        );
        // The database is authoritative for registered accounts. Only retain a
        // local account when it has not reached the shared store yet; otherwise
        // stale browser data must not overwrite its password or account status.
        if (existingIndex === -1) mergedUsers.push(localUser);
      }
      localStorage.setItem(localKey, JSON.stringify(mergedUsers));
      if ((entry.data as User[]).some((user) => deletedUserIds.has(user.id))) {
        void persistStoreKey(K_USERS, mergedUsers);
      }
    } else {
      localStorage.setItem(localKey, JSON.stringify(entry.data));
    }
  }

  // Seed an empty database only after checking it. A new device must never
  // upload its demo snapshot over real accounts already stored remotely.
  for (const [localKey, storeKey] of Object.entries(remoteKeyByLocalKey)) {
    if (!remoteKeys.has(storeKey)) {
      const localData = localStorage.getItem(localKey);
      if (localData) {
        const data = JSON.parse(localData);
        if (localKey === K_USERS && Array.isArray(data)) {
          const activeUsers = (data as User[]).filter((user) => !deletedUserIds.has(user.id));
          localStorage.setItem(localKey, JSON.stringify(activeUsers));
          void persistStoreKey(localKey, activeUsers);
        } else {
          void persistStoreKey(localKey, data);
        }
      }
    }
  }
  return true;
}

export function hydrateStoreFromDatabase() {
  if (remoteHydrated) return Promise.resolve();
  if (remoteHydrationPromise) return remoteHydrationPromise;
  remoteHydrationPromise = fetchStoreFromDatabase()
    .then(() => {
      initStore();
      remoteHydrated = true;
    })
    .catch(() => {
      initStore();
      remoteHydrated = true;
    });
  return remoteHydrationPromise;
}

export type StoreRefreshResult = { ok: boolean; error?: string };

/** Refreshes shared data so admin screens can see registrations from other browsers. */
export async function refreshStoreFromDatabase(): Promise<StoreRefreshResult> {
  let result: StoreRefreshResult = { ok: true };
  try {
    await fetchStoreFromDatabase();
  } catch (error) {
    // Shared storage may be unavailable in local development. The local store
    // remains usable and initStore restores the built-in administrator account.
    result = {
      ok: false,
      error: error instanceof Error ? error.message : "Unable to refresh the shared store.",
    };
  } finally {
    initStore();
  }
  window.dispatchEvent(new Event("nexas-store-hydrated"));
  return result;
}

const STORE_SYNC_INTERVAL_MS = 30_000;

/**
 * Runs `sync` immediately, then on a slow interval and whenever the tab becomes
 * visible again. Hidden tabs stay idle: each sync reaches the database, and the
 * Neon free plan metered 5 GB of transfer in a month when screens polled every
 * few seconds.
 */
export function startStoreSync(sync: () => void | Promise<void>): () => void {
  let active = true;
  const run = () => {
    if (active) void sync();
  };
  const runWhenVisible = () => {
    if (document.visibilityState === "visible") run();
  };
  run();
  const timer = window.setInterval(runWhenVisible, STORE_SYNC_INTERVAL_MS);
  document.addEventListener("visibilitychange", runWhenVisible);
  return () => {
    active = false;
    window.clearInterval(timer);
    document.removeEventListener("visibilitychange", runWhenVisible);
  };
}

// ── seed data (mirrors the original deployment) ────────────────
const sampleIdDoc = (name: string, idNo: string, dob: string) =>
  "data:image/svg+xml;charset=utf-8," +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400" viewBox="0 0 640 400"><rect width="640" height="400" rx="18" fill="#0f172a"/><rect x="24" y="24" width="592" height="352" rx="12" fill="#1e293b" stroke="#38bdf8" stroke-width="2"/><text x="48" y="70" fill="#7dd3fc" font-family="Arial" font-size="22" font-weight="700">PASSPORT / ID DOCUMENT</text><text x="48" y="120" fill="#e2e8f0" font-family="Arial" font-size="18">Name: ${name}</text><text x="48" y="155" fill="#e2e8f0" font-family="Arial" font-size="18">ID No: ${idNo}</text><text x="48" y="190" fill="#e2e8f0" font-family="Arial" font-size="18">DOB: ${dob}</text><text x="48" y="225" fill="#94a3b8" font-family="Arial" font-size="14">Sample uploaded ID for admin review</text><rect x="430" y="100" width="140" height="170" rx="10" fill="#334155"/><circle cx="500" cy="155" r="34" fill="#64748b"/><rect x="460" y="205" width="80" height="40" rx="8" fill="#64748b"/></svg>`
  );

const sampleSelfie = () =>
  "data:image/svg+xml;charset=utf-8," +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400" viewBox="0 0 400 400"><rect width="400" height="400" fill="#dbeafe"/><circle cx="200" cy="150" r="70" fill="#60a5fa"/><ellipse cx="200" cy="340" rx="120" ry="100" fill="#60a5fa"/><text x="200" y="380" text-anchor="middle" fill="#1e3a8a" font-family="Arial" font-size="16">Profile Photo</text></svg>`
  );

export const ADMIN_EMAIL = "nerddavey@gmail.com";
export const ADMIN_PASSWORD = "Geniusva1@";

function seedUsers(): User[] {
  return [
    {
      id: "1",
      email: "admin@nexasdigital.com",
      password: "admin123",
      firstName: "System",
      middleName: "",
      lastName: "Administrator",
      dateOfBirth: "1990-01-01",
      gender: "prefer_not_to_say",
      phoneNumber: "+1-555-0000",
      address: { street: "123 Admin St", city: "New York", state: "NY", postalCode: "10001", country: "USA" },
      employmentStatus: "employed",
      occupation: "System Administrator",
      role: "admin",
      accountNumber: "8000000000",
      balance: 0,
      status: "active",
      verification: { status: "verified" },
      createdAt: iso(now),
    },
    {
      id: "admin-nerddavey",
      email: ADMIN_EMAIL,
      password: ADMIN_PASSWORD,
      firstName: "Nerd",
      middleName: "",
      lastName: "Davey",
      dateOfBirth: "1990-01-01",
      gender: "prefer_not_to_say",
      phoneNumber: "+1-555-2492",
      address: { street: "100 Admin Avenue", city: "New York", state: "NY", postalCode: "10001", country: "USA" },
      employmentStatus: "employed",
      occupation: "Administrator",
      role: "admin",
      accountNumber: "8000002492",
      balance: 0,
      status: "active",
      verification: { status: "verified" },
      createdAt: iso(now),
    },
    {
      id: "2",
      email: "john.doe@email.com",
      password: "password123",
      firstName: "John",
      middleName: "Michael",
      lastName: "Doe",
      dateOfBirth: "1985-03-15",
      gender: "male",
      phoneNumber: "+1-555-1234",
      address: { street: "456 Oak Avenue", city: "Los Angeles", state: "CA", postalCode: "90001", country: "USA" },
      employmentStatus: "employed",
      occupation: "Software Engineer",
      role: "user",
      accountNumber: "4729183650",
      balance: 5000,
      status: "active",
      verification: {
        status: "verified",
        idDocumentType: "drivers_license",
        idDocumentNumber: "DL123456789",
        submittedAt: iso(now - day * 30),
        reviewedAt: iso(now - day * 29),
      },
      virtualCard: {
        cardNumber: "5425233184729103",
        cardHolder: "JOHN DOE",
        expiryDate: "12/27",
        cvv: "847",
        cardType: "mastercard",
        status: "active",
        issuedAt: iso(now),
      },
      createdAt: iso(now),
    },
    {
      id: "3",
      email: "jane.smith@email.com",
      password: "password123",
      firstName: "Jane",
      middleName: "",
      lastName: "Smith",
      dateOfBirth: "1990-07-22",
      gender: "female",
      phoneNumber: "+1-555-5678",
      address: { street: "789 Pine Street", city: "Chicago", state: "IL", postalCode: "60601", country: "USA" },
      employmentStatus: "self_employed",
      occupation: "Marketing Consultant",
      role: "user",
      accountNumber: "8391052746",
      balance: 3500.5,
      status: "active",
      verification: {
        status: "pending",
        idDocumentType: "passport",
        idDocumentNumber: "P987654321",
        nationality: "USA",
        dateOfBirth: "1990-07-22",
        employmentStatus: "self_employed",
        occupation: "Marketing Consultant",
        address: { street: "789 Pine Street", city: "Chicago", state: "IL", postalCode: "60601", country: "USA" },
        idDocumentImage: sampleIdDoc("JANE SMITH", "P987654321", "1990-07-22"),
        profilePhoto: sampleSelfie(),
        submittedAt: iso(now),
      },
      virtualCard: {
        cardNumber: "5184729310584621",
        cardHolder: "JANE SMITH",
        expiryDate: "08/26",
        cvv: "392",
        cardType: "mastercard",
        status: "active",
        issuedAt: iso(now),
      },
      createdAt: iso(now),
    },
    {
      id: "4",
      email: "mike.wilson@email.com",
      password: "password123",
      firstName: "Mike",
      middleName: "James",
      lastName: "Wilson",
      dateOfBirth: "1978-11-08",
      gender: "male",
      phoneNumber: "+1-555-9012",
      address: { street: "321 Elm Road", city: "Houston", state: "TX", postalCode: "77001", country: "USA" },
      employmentStatus: "employed",
      occupation: "Sales Manager",
      role: "user",
      accountNumber: "6158290473",
      balance: 1200,
      status: "inactive",
      verification: { status: "unverified" },
      virtualCard: {
        cardNumber: "5367184950237148",
        cardHolder: "MIKE WILSON",
        expiryDate: "03/28",
        cvv: "651",
        cardType: "mastercard",
        status: "frozen",
        issuedAt: iso(now),
      },
      createdAt: iso(now),
    },
  ];
}

function seedTransactions(): Transaction[] {
  return [
    {
      id: "tx-001",
      fromAccount: "4729183650",
      toAccount: "8391052746",
      amount: 500,
      type: "transfer",
      status: "successful",
      description: "Rent payment",
      createdAt: iso(now - day),
      processedAt: iso(now - day + 1e5),
    },
    {
      id: "tx-002",
      fromAccount: "SYSTEM",
      toAccount: "4729183650",
      amount: 1000,
      type: "credit",
      status: "successful",
      description: "Salary deposit",
      createdAt: iso(now - day * 2),
      processedAt: iso(now - day * 2 + 1e5),
    },
    {
      id: "tx-003",
      fromAccount: "8391052746",
      toAccount: "6158290473",
      amount: 200,
      type: "transfer",
      status: "pending",
      description: "Loan repayment",
      createdAt: iso(now),
    },
  ];
}

// ── bootstrap ─────────────────────────────────────────────────
export function initStore() {
  if (!localStorage.getItem(K_USERS)) localStorage.setItem(K_USERS, JSON.stringify(seedUsers()));
  if (!localStorage.getItem(K_DELETED_USER_IDS)) localStorage.setItem(K_DELETED_USER_IDS, JSON.stringify([]));
  if (!localStorage.getItem(K_TXS)) localStorage.setItem(K_TXS, JSON.stringify(seedTransactions()));
  if (!localStorage.getItem(K_DEPOSITS)) localStorage.setItem(K_DEPOSITS, JSON.stringify([]));
  if (!localStorage.getItem(K_WALLETS)) localStorage.setItem(K_WALLETS, JSON.stringify([]));
  if (!localStorage.getItem(K_CRYPTO_CONFIG)) localStorage.setItem(K_CRYPTO_CONFIG, JSON.stringify(["BTC", "ETH", "SOL", "TON", "USDT"] satisfies CryptoAsset[]));
  // Guarantee the nerddavey admin always exists with the correct credentials
  // and privileges, even if an older seed was stored previously.
  const users = read<User[]>(K_USERS, []);
  const idx = users.findIndex((u) => u.email.toLowerCase() === ADMIN_EMAIL.toLowerCase());
  const adminSeed = seedUsers().find((u) => u.email === ADMIN_EMAIL)!;
  let usersChanged = false;
  if (idx === -1) {
    users.push(adminSeed);
    usersChanged = true;
  } else {
    const existingAdmin = users[idx];
    const needsAdminCorrection =
      existingAdmin.role !== "admin" ||
      existingAdmin.status !== "active" ||
      existingAdmin.verification?.status !== "verified";
    const needsLocalPasswordReset =
      typeof existingAdmin.password === "string" && existingAdmin.password !== ADMIN_PASSWORD;
    if (needsAdminCorrection || needsLocalPasswordReset) {
      users[idx] = {
        ...existingAdmin,
        ...(needsLocalPasswordReset ? { password: ADMIN_PASSWORD } : {}),
        role: "admin",
        status: "active",
        firstName: adminSeed.firstName,
        lastName: adminSeed.lastName,
        verification: { ...existingAdmin.verification, status: "verified" },
      };
      usersChanged = true;
    }
  }
  if (usersChanged) write(K_USERS, users);
}

// ── users ─────────────────────────────────────────────────────
export const getUsers = () => read<User[]>(K_USERS, []);
export const saveUsers = (u: User[]) => write(K_USERS, u);
export const getUserById = (id: string) => getUsers().find((u) => u.id === id);
export const getUserByEmail = (email: string) =>
  getUsers().find((u) => u.email.toLowerCase() === email.trim().toLowerCase());
export const getUserByAccount = (acct: string) =>
  getUsers().find((u) => u.accountNumber === acct.trim());

export function updateUser(id: string, patch: Partial<User>): User {
  const users = getUsers();
  const i = users.findIndex((u) => u.id === id);
  if (i === -1) throw new Error("User not found");
  users[i] = { ...users[i], ...patch };
  saveUsers(users);
  // keep session in sync
  const s = getSession();
  if (s && s.id === id) setSession(users[i]);
  return users[i];
}

export function addUser(u: User) {
  const users = getUsers();
  const duplicate = users.some((existing) =>
    existing.email.trim().toLowerCase() === u.email.trim().toLowerCase() ||
    existing.accountNumber === u.accountNumber,
  );
  if (duplicate) throw new Error("An account with these details already exists");
  users.push(u);
  saveUsers(users);
}

export function getUserDeleteBlockReason(id: string): string | null {
  const users = getUsers();
  const target = users.find((user) => user.id === id);
  if (!target) return "This account no longer exists.";

  const session = getSession();
  const actor = session && users.find((user) => user.id === session.id);
  if (!actor || actor.role !== "admin" || actor.status !== "active") {
    return "An active administrator must be signed in to delete accounts.";
  }
  if (actor.id === target.id) return "You cannot delete the administrator account currently in use.";
  if (target.email.trim().toLowerCase() === ADMIN_EMAIL.toLowerCase()) {
    return "The primary system administrator account is protected.";
  }
  if (Math.abs(target.balance) >= 0.005) {
    return `The balance must be $0.00 before deletion. Current balance: $${money(target.balance)}.`;
  }

  const activeAdmins = users.filter((user) => user.role === "admin" && user.status === "active").length;
  if (target.role === "admin" && target.status === "active" && activeAdmins <= 1) {
    return "At least one active administrator must remain.";
  }
  if (getDeposits().some((deposit) => deposit.userId === id && deposit.status === "pending")) {
    return "Resolve pending deposit requests before deleting this account.";
  }
  if (getWalletRequests().some((request) => request.userId === id && request.status === "pending")) {
    return "Resolve pending wallet requests before deleting this account.";
  }

  return null;
}

/** Delete a zero-balance profile while retaining its transaction and deposit history. */
export async function deleteUser(id: string) {
  const blockReason = getUserDeleteBlockReason(id);
  if (blockReason) throw new Error(blockReason);

  const deletedUserIds = new Set(read<string[]>(K_DELETED_USER_IDS, []));
  deletedUserIds.add(id);
  const deletedIds = [...deletedUserIds];
  localStorage.setItem(K_DELETED_USER_IDS, JSON.stringify(deletedIds));
  await persistStoreKey(K_DELETED_USER_IDS, deletedIds);
  saveUsers(getUsers().filter((user) => user.id !== id));
}

// ── session ───────────────────────────────────────────────────
export const getSession = () => {
  const session = read<User | null>(K_SESSION, null);
  if (!session) return null;

  const user = getUsers().find((candidate) => candidate.id === session.id);
  if (!user || user.status !== "active") {
    localStorage.removeItem(K_SESSION);
    return null;
  }

  return user;
};

export const setSession = (u: User | null) =>
  u ? localStorage.setItem(K_SESSION, JSON.stringify(u)) : localStorage.removeItem(K_SESSION);

type AuthResult =
  | { ok: true; user: User }
  | { ok: false; error?: string; unavailable?: boolean; status?: number };

async function requestAuth(body: Record<string, unknown>): Promise<AuthResult> {
  try {
    const response = await fetch("/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const contentType = response.headers.get("content-type") ?? "";
    // Local Vite previews answer missing API routes with a 404/405 or an app-shell
    // page. A deployed API that crashes returns 5xx, which must surface as an error
    // instead of silently creating a browser-only account.
    if (!contentType.includes("application/json")) {
      if (response.ok || response.status === 404 || response.status === 405) {
        return { ok: false, unavailable: true };
      }
      return {
        ok: false,
        status: response.status,
        error:
          response.status >= 500
            ? "Secure account service is temporarily unavailable. Please try again shortly."
            : "Unable to complete the account request.",
      };
    }

    const payload = (await response.json().catch(() => null)) as { user?: User; token?: string; error?: string } | null;
    if (response.ok && payload?.user) {
      if (typeof payload.token === "string" && payload.token) setSessionToken(payload.token);
      return { ok: true, user: payload.user };
    }
    if ((response.status === 404 || response.status === 405) && !payload?.error) {
      return { ok: false, unavailable: true };
    }
    return {
      ok: false,
      status: response.status,
      error:
        payload?.error ??
        (response.status >= 500
          ? "Secure account service is temporarily unavailable. Please try again shortly."
          : "Unable to complete the account request."),
    };
  } catch {
    return { ok: false, error: "Unable to reach the secure account service. Check your connection and try again." };
  }
}

type LedgerOutcome<T> =
  | { ok: true; data: T }
  | { ok: false; error: string }
  | { ok: false; unavailable: true };

async function requestLedger<T>(
  path: string,
  method: "POST" | "PATCH",
  body: unknown,
): Promise<LedgerOutcome<T>> {
  const token = getSessionToken();
  if (!token) return { ok: false, unavailable: true };
  try {
    const response = await fetch(path, {
      method,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    const contentType = response.headers.get("content-type") ?? "";
    // Local Vite previews serve index.html for missing API routes.
    if (!contentType.includes("application/json")) {
      if (response.status === 200 || response.status === 404) return { ok: false, unavailable: true };
      return { ok: false, error: "Secure banking service is temporarily unavailable. Please try again shortly." };
    }

    const payload = (await response.json().catch(() => null)) as
      | ({ error?: string } & Record<string, unknown>)
      | null;
    if (response.status === 401) {
      setSessionToken(null);
      try { localStorage.removeItem(K_SESSION); } catch { /* ignore */ }
      return { ok: false, error: "Session expired. Please sign in again." };
    }
    if (response.ok && payload) return { ok: true, data: payload as T };
    return { ok: false, error: payload?.error ?? "Unable to complete the request. Please try again." };
  } catch {
    return { ok: false, error: "Unable to reach the secure banking service. Check your connection and try again." };
  }
}

function cacheServerUser(user: User): User {
  const cached: User = { ...user };
  delete cached.password;
  const users = getUsers();
  const index = users.findIndex(
    (candidate) =>
      candidate.id === cached.id ||
      candidate.email.trim().toLowerCase() === cached.email.trim().toLowerCase(),
  );
  if (index === -1) users.push(cached);
  else users[index] = { ...users[index], ...cached, password: undefined };
  localStorage.setItem(K_USERS, JSON.stringify(users));
  return cached;
}

/** Register in the shared account store before creating a browser session. */
export async function registerAccount(user: User, password: string): Promise<User> {
  const profile = { ...user };
  delete profile.password;
  const result = await requestAuth({ action: "register", user: profile, password });
  if (result.ok) {
    const created = cacheServerUser(result.user);
    setSession(created);
    return created;
  }
  if (!result.unavailable) throw new Error(result.error ?? "Unable to create account. Please try again.");

  // Local Vite previews do not run the Vercel API, so keep their demo flow usable.
  addUser(user);
  setSession(user);
  return user;
}

export function login(identifier: string, password: string): User {
  const normalizedIdentifier = identifier.trim().toLowerCase();
  const user = getUsers().find(
    (candidate) =>
      (typeof candidate.email === "string" && candidate.email.trim().toLowerCase() === normalizedIdentifier) ||
      (typeof candidate.id === "string" && candidate.id.trim().toLowerCase() === normalizedIdentifier) ||
      (typeof candidate.accountNumber === "string" && candidate.accountNumber.trim().toLowerCase() === normalizedIdentifier),
  );
  if (!user || !user.password || user.password !== password) {
    throw new Error("Unable to sign in. Check your credentials and try again.");
  }
  if (user.status !== "active") throw new Error("Account is inactive. Please contact support.");
  setSession(user);
  return user;
}

function findBrowserOnlyAccount(identifier: string, password: string): User | null {
  const normalized = identifier.trim().toLowerCase();
  const match = getUsers().find(
    (candidate) =>
      typeof candidate.id === "string" &&
      candidate.id.startsWith("user-") &&
      candidate.role === "user" &&
      typeof candidate.password === "string" &&
      candidate.password === password &&
      ((typeof candidate.email === "string" && candidate.email.trim().toLowerCase() === normalized) ||
        (typeof candidate.id === "string" && candidate.id.trim().toLowerCase() === normalized) ||
        (typeof candidate.accountNumber === "string" &&
          candidate.accountNumber.trim().toLowerCase() === normalized)),
  );
  return match ?? null;
}

/**
 * Sign-ups created while the shared API was unreachable live only in this
 * browser. Register them with the server so their owner can sign in again.
 */
async function migrateBrowserOnlyAccount(identifier: string, password: string): Promise<User | null> {
  const local = findBrowserOnlyAccount(identifier, password);
  if (!local) return null;

  const profile = { ...local };
  delete profile.password;
  const result = await requestAuth({ action: "register", user: profile, password });
  if (!result.ok) return null;

  const users = getUsers();
  const index = users.findIndex(
    (candidate) =>
      candidate.id === local.id ||
      (typeof candidate.email === "string" &&
        candidate.email.trim().toLowerCase() === result.user.email.trim().toLowerCase()),
  );
  if (index === -1) users.push(result.user);
  else users[index] = { ...result.user, password: undefined };
  write(K_USERS, users);
  return result.user;
}

export async function loginWithStoreRefresh(identifier: string, password: string): Promise<User> {
  const result = await requestAuth({ action: "login", identifier, password });
  if (result.ok) {
    const user = cacheServerUser(result.user);
    setSession(user);
    return user;
  }
  if (!result.unavailable) {
    if (result.status === 401) {
      const migrated = await migrateBrowserOnlyAccount(identifier, password);
      if (migrated) {
        setSession(migrated);
        return migrated;
      }
    }
    throw new Error(result.error ?? "Unable to sign in. Check your credentials and try again.");
  }

  // Local Vite previews do not run the Vercel API; fall back to the local ledger.
  await refreshStoreFromDatabase();
  return login(identifier, password);
}

export async function changePassword(user: User, currentPassword: string, newPassword: string): Promise<User> {
  if (newPassword.length < 8) throw new Error("Password must be at least 8 characters");
  if (newPassword.length > 200) throw new Error("Password is too long");

  const result = await requestAuth({
    action: "change-password",
    identifier: user.id,
    currentPassword,
    newPassword,
  });
  if (result.ok) {
    const updated = cacheServerUser(result.user);
    const session = getSession();
    if (session?.id === updated.id) setSession(updated);
    return updated;
  }
  if (!result.unavailable) throw new Error(result.error ?? "Unable to update password");

  const localUser = getUserById(user.id);
  if (!localUser?.password) {
    throw new Error("Secure account service is temporarily unavailable. Please try again shortly.");
  }
  if (localUser.password !== currentPassword) throw new Error("Current password is incorrect");
  return updateUser(user.id, { password: newPassword });
}

export function logout() {
  setSessionToken(null);
  setSession(null);
}

// ── transactions ──────────────────────────────────────────────
export const getTransactions = () => read<Transaction[]>(K_TXS, []);
export const saveTransactions = (t: Transaction[]) => write(K_TXS, t);

export function userTransactions(accountNumber: string): Transaction[] {
  return getTransactions()
    .filter((t) => t.fromAccount === accountNumber || t.toAccount === accountNumber)
    .sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt));
}

export function addTransaction(t: Omit<Transaction, "id" | "createdAt"> & { id?: string }): Transaction {
  const txs = getTransactions();
  const tx: Transaction = {
    ...t,
    id: t.id ?? uid("tx"),
    createdAt: new Date().toISOString(),
  };
  txs.unshift(tx);
  saveTransactions(txs);
  return tx;
}

function transactionBalanceImpact(tx: Transaction, users: User[]) {
  const impact = new Map<string, number>();
  const add = (userId: string, amount: number) => {
    impact.set(userId, (impact.get(userId) ?? 0) + amount);
  };

  const reservesFunds = tx.status === "successful" || (tx.status === "pending" && tx.type === "wire");
  if (reservesFunds && tx.fromAccount !== "SYSTEM" && !tx.fromAccount.startsWith("CRYPTO")) {
    const sender = users.find((user) => user.accountNumber === tx.fromAccount);
    if (sender) add(sender.id, -tx.amount);
  }
  if (tx.status === "successful" && tx.toAccount !== "SYSTEM") {
    const recipient = users.find((user) => user.accountNumber === tx.toAccount);
    if (recipient) add(recipient.id, tx.amount);
  }

  return impact;
}

function reconcileTransactionBalances(previous: Transaction, next: Transaction) {
  const users = getUsers();
  const previousImpact = transactionBalanceImpact(previous, users);
  const nextImpact = transactionBalanceImpact(next, users);
  const updatedUsers = users.map((user) => {
    const delta = (nextImpact.get(user.id) ?? 0) - (previousImpact.get(user.id) ?? 0);
    if (delta === 0) return user;

    const balance = +(user.balance + delta).toFixed(2);
    if (balance < 0) throw new Error(`Insufficient funds to apply this edit to ${fullName(user)}`);
    return { ...user, balance };
  });

  if (updatedUsers.some((user, index) => user !== users[index])) {
    saveUsers(updatedUsers);
    const session = getSession();
    const updatedSession = session && updatedUsers.find((user) => user.id === session.id);
    if (updatedSession) setSession(updatedSession);
  }
}

export function updateTransaction(id: string, patch: Partial<Transaction>): Transaction {
  const txs = getTransactions();
  const i = txs.findIndex((t) => t.id === id);
  if (i === -1) throw new Error("Transaction not found");

  const previous = txs[i];
  const next = { ...previous, ...patch };
  if (!Number.isFinite(next.amount) || next.amount <= 0) throw new Error("Transaction amount must be greater than zero");
  if (!next.fromAccount.trim() || !next.toAccount.trim()) throw new Error("Both transaction accounts are required");
  if (Number.isNaN(new Date(next.createdAt).getTime())) throw new Error("Enter a valid transaction date");

  reconcileTransactionBalances(previous, next);
  txs[i] = next;
  saveTransactions(txs);
  return next;
}

/** Remove a transaction and reverse its balance impact first. */
export function deleteTransaction(id: string): Transaction {
  const txs = getTransactions();
  const tx = txs.find((t) => t.id === id);
  if (!tx) throw new Error("Transaction not found");

  reconcileTransactionBalances(tx, { ...tx, status: "failed" });
  saveTransactions(txs.filter((entry) => entry.id !== id));
  return tx;
}

/** Move money between two internal accounts on the server ledger. Returns the created tx. */
export async function internalTransfer(from: User, toAccount: string, amount: number, description: string): Promise<Transaction> {
  const outcome = await requestLedger<{ transaction: Transaction }>("/api/transfers", "POST", {
    kind: "internal",
    toAccount,
    amount,
    description,
  });
  if (outcome.ok) {
    await refreshStoreFromDatabase();
    return outcome.data.transaction;
  }
  if ("error" in outcome) throw new Error(outcome.error);

  // Local Vite previews do not run the Vercel API; keep their demo ledger usable.
  if (from.accountNumber === toAccount) throw new Error("Cannot transfer to your own account");
  const dest = getUserByAccount(toAccount);
  if (!dest) throw new Error("Recipient account not found");
  if (dest.status !== "active") throw new Error("Recipient account is not active");
  if (from.status !== "active") throw new Error("Source account is not active");
  const fresh = getUserById(from.id)!;
  if (amount <= 0) throw new Error("Please enter a valid amount");
  if (fresh.balance < amount) throw new Error("Insufficient funds for this transfer");
  updateUser(fresh.id, { balance: +(fresh.balance - amount).toFixed(2) });
  updateUser(dest.id, { balance: +(dest.balance + amount).toFixed(2) });
  return addTransaction({
    fromAccount: fresh.accountNumber,
    toAccount: dest.accountNumber,
    amount,
    type: "transfer",
    status: "successful",
    description: description || `Transfer to ${fullName(dest)}`,
    processedAt: new Date().toISOString(),
  });
}

/** Debit the sender immediately on the server ledger; wire settles to an external bank. */
export async function wireTransfer(from: User, amount: number, details: {
  beneficiaryName: string;
  accountNumber: string;
  bankName: string;
  swiftBic?: string;
  routingNumber?: string;
  beneficiaryAddress?: string;
  note?: string;
}): Promise<Transaction> {
  const outcome = await requestLedger<{ transaction: Transaction }>("/api/transfers", "POST", {
    kind: "wire",
    amount,
    ...details,
  });
  if (outcome.ok) {
    await refreshStoreFromDatabase();
    return outcome.data.transaction;
  }
  if ("error" in outcome) throw new Error(outcome.error);

  // Local Vite previews do not run the Vercel API; keep their demo ledger usable.
  const fresh = getUserById(from.id)!;
  if (fresh.status !== "active") throw new Error("Source account is not active");
  if (amount <= 0) throw new Error("Please enter a valid amount");
  if (fresh.balance < amount) throw new Error("Insufficient funds for this wire transfer");
  updateUser(fresh.id, { balance: +(fresh.balance - amount).toFixed(2) });
  return addTransaction({
    fromAccount: fresh.accountNumber,
    toAccount: details.accountNumber,
    amount,
    type: "wire",
    status: "pending",
    description: `Wire Transfer to ${details.beneficiaryName}`,
    beneficiaryName: details.beneficiaryName,
    bankName: details.bankName,
    swiftBic: details.swiftBic,
    routingNumber: details.routingNumber,
    beneficiaryAddress: details.beneficiaryAddress,
    note: details.note,
  });
}

/** Admin credit/debit — adjusts balance and logs a tx. */
export function adminAdjust(userId: string, kind: "credit" | "debit", amount: number, note?: string): Transaction {
  const u = getUserById(userId);
  if (!u) throw new Error("User not found");
  if (amount <= 0) throw new Error("Please enter a valid amount");
  if (kind === "debit" && u.balance < amount) throw new Error("Insufficient funds");
  const next = kind === "credit" ? u.balance + amount : u.balance - amount;
  updateUser(u.id, { balance: +next.toFixed(2) });
  return addTransaction({
    fromAccount: kind === "credit" ? "SYSTEM" : u.accountNumber,
    toAccount: kind === "credit" ? u.accountNumber : "SYSTEM",
    amount,
    type: kind,
    status: "successful",
    description: kind === "credit"
      ? `Admin credit${note ? ` — ${note}` : ""}`
      : `Admin debit${note ? ` — ${note}` : ""}`,
    processedAt: new Date().toISOString(),
  });
}

// ── crypto wallet configuration ─────────────────────────────���─
export const getEnabledCryptoAssets = (): CryptoAsset[] => {
  const configured = read<CryptoAsset[]>(K_CRYPTO_CONFIG, ["BTC", "ETH", "SOL", "TON", "USDT"]);
  return configured.filter((asset, index, all) => asset in CRYPTO_META && all.indexOf(asset) === index);
};

export function setEnabledCryptoAssets(assets: CryptoAsset[]) {
  if (!assets.length) throw new Error("Keep at least one crypto wallet type enabled");
  write(K_CRYPTO_CONFIG, assets);
}

// ── crypto wallet requests ────────────────────────────────────
export const getWalletRequests = () => read<CryptoWalletRequest[]>(K_WALLETS, []);
export const saveWalletRequests = (r: CryptoWalletRequest[]) => write(K_WALLETS, r);
export const userWalletRequests = (userId: string) =>
  getWalletRequests()
    .filter((r) => r.userId === userId)
    .sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt));

export function createWalletRequest(userId: string, cryptos: CryptoAsset[], message?: string): CryptoWalletRequest {
  if (!cryptos.length) throw new Error("Please select at least one crypto type");
  const existing = userWalletRequests(userId).filter((r) => r.status === "pending");
  if (existing.some((r) => r.cryptos.some((c) => cryptos.includes(c))))
    throw new Error("You already have a pending request for one of these crypto types");
  const req: CryptoWalletRequest = {
    id: uid("wreq"),
    userId,
    cryptos,
    wallets: {},
    status: "pending",
    message,
    createdAt: new Date().toISOString(),
  };
  const all = getWalletRequests();
  all.unshift(req);
  saveWalletRequests(all);
  return req;
}

export function reviewWalletRequest(id: string, accept: boolean, wallets?: Partial<Record<CryptoAsset, string>>, adminNote?: string) {
  const all = getWalletRequests();
  const i = all.findIndex((r) => r.id === id);
  if (i === -1) throw new Error("Wallet request not found");
  if (all[i].status !== "pending") throw new Error("Request already reviewed");
  all[i] = {
    ...all[i],
    status: accept ? "accepted" : "rejected",
    wallets: accept ? { ...all[i].wallets, ...(wallets ?? {}) } : all[i].wallets,
    adminNote,
    reviewedAt: new Date().toISOString(),
  };
  saveWalletRequests(all);
  return all[i];
}

export function updateWalletAddresses(id: string, wallets: Partial<Record<CryptoAsset, string>>) {
  const all = getWalletRequests();
  const i = all.findIndex((r) => r.id === id);
  if (i === -1) throw new Error("Wallet request not found");
  all[i] = { ...all[i], wallets: { ...all[i].wallets, ...wallets } };
  saveWalletRequests(all);
  return all[i];
}

/** Latest accepted wallet per asset for a user. */
export function assignedWallets(userId: string): Partial<Record<CryptoAsset, string>> {
  const out: Partial<Record<CryptoAsset, string>> = {};
  for (const r of userWalletRequests(userId)) {
    if (r.status !== "accepted") continue;
    for (const c of r.cryptos) {
      if (!out[c] && r.wallets[c]) out[c] = r.wallets[c];
    }
  }
  return out;
}

// ── crypto deposits ───────────────────────────────────────────
export const getDeposits = () => read<CryptoDeposit[]>(K_DEPOSITS, []);
export const saveDeposits = (d: CryptoDeposit[]) => write(K_DEPOSITS, d);
export const userDeposits = (userId: string) =>
  getDeposits()
    .filter((d) => d.userId === userId)
    .sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt));

export async function createDeposit(d: Omit<CryptoDeposit, "id" | "createdAt" | "status">): Promise<CryptoDeposit> {
  const outcome = await requestLedger<{ deposit: CryptoDeposit }>("/api/deposits", "POST", {
    crypto: d.crypto,
    amountUSD: d.amountUSD,
    cryptoAmount: d.cryptoAmount,
    txHash: d.txHash,
    note: d.note,
  });
  if (outcome.ok) {
    await refreshStoreFromDatabase();
    return outcome.data.deposit;
  }
  if ("error" in outcome) throw new Error(outcome.error);

  // Local Vite previews do not run the Vercel API; keep their demo ledger usable.
  const dep: CryptoDeposit = {
    ...d,
    id: uid("crypto"),
    status: "pending",
    createdAt: new Date().toISOString(),
  };
  const all = getDeposits();
  all.unshift(dep);
  saveDeposits(all);
  return dep;
}

export async function reviewDeposit(id: string, approve: boolean, adminNote?: string): Promise<CryptoDeposit> {
  const outcome = await requestLedger<{ deposit: CryptoDeposit }>("/api/deposits", "PATCH", {
    id,
    approve,
    adminNote,
  });
  if (outcome.ok) {
    await refreshStoreFromDatabase();
    return outcome.data.deposit;
  }
  if ("error" in outcome) throw new Error(outcome.error);

  // Local Vite previews do not run the Vercel API; keep their demo ledger usable.
  const all = getDeposits();
  const i = all.findIndex((d) => d.id === id);
  if (i === -1) throw new Error("Deposit request not found");
  if (all[i].status !== "pending") throw new Error("Request already reviewed");
  all[i] = {
    ...all[i],
    status: approve ? "approved" : "rejected",
    adminNote,
    reviewedAt: new Date().toISOString(),
  };
  saveDeposits(all);
  if (approve) {
    const u = getUserById(all[i].userId);
    if (u) {
      updateUser(u.id, { balance: +(u.balance + all[i].amountUSD).toFixed(2) });
      addTransaction({
        fromAccount: `CRYPTO-${all[i].crypto}`,
        toAccount: u.accountNumber,
        amount: all[i].amountUSD,
        type: "credit",
        status: "successful",
        description: `Crypto deposit (${all[i].crypto}) — card funded`,
        processedAt: new Date().toISOString(),
      });
    }
  }
  return all[i];
}

// ── verification ──────────────────────────────────────────────
export type VerificationDocuments = {
  idDocumentImage?: string | null;
  profilePhoto?: string | null;
  hasIdDocument?: boolean;
  hasProfilePhoto?: boolean;
};

/** Uploaded ID files are fetched on demand so store syncs stay small. */
export async function fetchVerificationDocuments(userId: string): Promise<VerificationDocuments | null> {
  const token = getSessionToken();
  if (!token) return null;
  try {
    const response = await fetch(`/api/verification-documents?userId=${encodeURIComponent(userId)}`, {
      cache: "no-store",
      headers: { Authorization: `Bearer ${token}` },
    });
    const contentType = response.headers.get("content-type") ?? "";
    if (!response.ok || !contentType.includes("application/json")) return null;
    return (await response.json().catch(() => null)) as VerificationDocuments | null;
  } catch {
    return null;
  }
}

async function persistVerificationDocuments(
  userId: string,
  documents: Pick<Verification, "idDocumentImage" | "profilePhoto">,
): Promise<boolean> {
  const token = getSessionToken();
  if (!token) return false;
  try {
    const response = await fetch("/api/verification-documents", {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        userId,
        idDocumentImage: documents.idDocumentImage,
        profilePhoto: documents.profilePhoto,
      }),
    });
    const contentType = response.headers.get("content-type") ?? "";
    if (!response.ok || !contentType.includes("application/json")) return false;
    const payload = (await response.json().catch(() => null)) as { ok?: boolean } | null;
    return payload?.ok === true;
  } catch {
    return false;
  }
}

export async function submitVerification(userId: string, v: Verification) {
  const u = getUserById(userId);
  if (!u) throw new Error("User not found");

  const { idDocumentImage, profilePhoto, ...details } = v;
  // Local Vite previews have no shared API, so their demo flow keeps inline files.
  const storedSeparately = hasServerSession() && Boolean(idDocumentImage || profilePhoto);
  if (storedSeparately) {
    if (!await persistVerificationDocuments(userId, { idDocumentImage, profilePhoto })) {
      throw new Error("Your verification documents could not be uploaded. Please try again.");
    }
  }

  const verification: Verification = {
    ...details,
    ...(storedSeparately
      ? {
          idDocumentImage: undefined,
          profilePhoto: undefined,
          hasIdDocument: Boolean(idDocumentImage),
          hasProfilePhoto: Boolean(profilePhoto),
        }
      : { idDocumentImage, profilePhoto }),
    status: "pending",
    submittedAt: new Date().toISOString(),
    adminNote: undefined,
    reviewedAt: undefined,
  };

  const updated = updateUser(userId, { verification });
  if (!await persistStoreKey(K_USERS, getUsers())) {
    throw new Error("Your verification could not be saved to the shared account store. Please try again.");
  }
  return updated;
}

export async function reviewVerification(userId: string, approve: boolean, adminNote?: string) {
  const u = getUserById(userId);
  if (!u) throw new Error("User not found");
  if (u.verification.status !== "pending") throw new Error("Verification has already been reviewed");
  if (!approve && !adminNote?.trim()) throw new Error("A decline reason is required");

  const reviewedAt = new Date().toISOString();
  const updated = updateUser(userId, {
    status: "active",
    verification: {
      ...u.verification,
      status: approve ? "verified" : "declined",
      adminNote: adminNote?.trim() || undefined,
      reviewedAt,
    },
  });
  if (!await persistStoreKey(K_USERS, getUsers())) {
    throw new Error("The verification decision could not be saved to the shared account store. Please try again.");
  }
  return updated;
}

// ── account helpers ───────────────────────────────────────────
export function randomAccountNumber(): string {
  const users = getUsers();
  let n = "";
  do {
    n = String(Math.floor(1e9 + Math.random() * 9e9));
  } while (users.some((u) => u.accountNumber === n));
  return n;
}

export function issueVirtualCard(userId: string): VirtualCard {
  const u = getUserById(userId);
  if (!u) throw new Error("User not found");
  const digits = Array.from({ length: 16 }, () => Math.floor(Math.random() * 10)).join("");
  const card: VirtualCard = {
    cardNumber: "5" + digits.slice(1),
    cardHolder: fullName(u).toUpperCase().slice(0, 26) || "NEXASDIGITAL CLIENT",
    expiryDate: `${String(1 + Math.floor(Math.random() * 12)).padStart(2, "0")}/${String(new Date().getFullYear() + 3).slice(2)}`,
    cvv: String(100 + Math.floor(Math.random() * 900)),
    cardType: "mastercard",
    status: "active",
    issuedAt: new Date().toISOString(),
  };
  updateUser(userId, { virtualCard: card });
  return card;
}

// ── synthetic history generator (admin tool) ──────────────────
const GEN_DESC = [
  "Card Purchase - Starbucks", "Card Purchase - Amazon", "Card Purchase - Uber",
  "Card Purchase - Grocery", "Card Payment - Online Store", "Salary Deposit",
  "Wire Transfer In", "Wire Transfer Out", "Bill Payment", "Refund",
  "Interest Credit", "Service Fee", "Transfer received", "Transfer sent",
];

export function generateHistory(userId: string, count: number, low: number, high: number, from: string, to: string) {
  const u = getUserById(userId);
  if (!u) throw new Error("Please select a user");
  if (count < 1 || count > 50) throw new Error("Generate between 1 and 50 transactions");
  if (low <= 0 || high <= 0 || low > high) throw new Error("Lowest amount cannot be greater than highest amount");
  const t0 = +new Date(from);
  const t1 = +new Date(to);
  if (!t0 || !t1 || t0 > t1) throw new Error("Invalid date range");
  let bal = u.balance;
  const made: Transaction[] = [];
  for (let k = 0; k < count; k++) {
    const amount = +(low + Math.random() * (high - low)).toFixed(2);
    const credit = Math.random() > 0.45;
    const desc = GEN_DESC[Math.floor(Math.random() * GEN_DESC.length)];
    const created = iso(t0 + Math.random() * (t1 - t0));
    if (credit) bal += amount; else bal = Math.max(0, bal - amount);
    made.push({
      id: uid("tx"),
      fromAccount: credit ? "SYSTEM" : u.accountNumber,
      toAccount: credit ? u.accountNumber : "SYSTEM",
      amount,
      type: desc.startsWith("Card") ? "card" : credit ? "credit" : "debit",
      status: "successful",
      description: desc,
      createdAt: created,
      processedAt: created,
    });
  }
  const all = [...made, ...getTransactions()];
  saveTransactions(all);
  updateUser(u.id, { balance: +bal.toFixed(2) });
  return made;
}

export const CRYPTO_META: Record<CryptoAsset, { name: string; symbol: string; color: string; bg: string }> = {
  BTC: { name: "Bitcoin", symbol: "₿", color: "#f7931a", bg: "rgba(247,147,26,.14)" },
  ETH: { name: "Ethereum", symbol: "Ξ", color: "#8a9cff", bg: "rgba(138,156,255,.14)" },
  SOL: { name: "Solana", symbol: "◎", color: "#53eafd", bg: "rgba(83,234,253,.12)" },
  TON: { name: "Toncoin", symbol: "◈", color: "#33b5e5", bg: "rgba(51,181,229,.14)" },
  USDT: { name: "Tether", symbol: "₮", color: "#26a17b", bg: "rgba(38,161,123,.14)" },
};

export const COUNTRIES = [
  "USA", "United States", "Canada", "Mexico", "Brazil", "Nigeria", "South Africa",
  "United Kingdom", "France", "Germany", "Spain", "Italy", "Netherlands",
  "Singapore", "Japan", "China", "India", "Australia",
];
