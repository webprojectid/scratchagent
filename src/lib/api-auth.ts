import { NextResponse } from "next/server";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { eq } from "drizzle-orm";
import { verifyToken } from "@/lib/tokens";
import { getDb } from "@/db";
import { users } from "@/db/schema";
import { memoryGetOrCreateUser, memoryGetUserById } from "@/lib/memory-store";
import { getPlan } from "@/lib/storage";
import type { Plan } from "@/lib/types";
import { trackSession, type TokenPolicy } from "./account-store";
import { apiText } from "./ui-messages";

export interface AuthUser {
  /** ID kanonik user: UUID users.id (DB mode) atau UUID memory-store (memory mode). */
  userId: string;
  email: string | null;
  via: "token" | "session" | "legacy-dev";
  tokenPolicy?: TokenPolicy;
  sessionId?: string;
  emailVerified?: boolean;
}

function isMemoryMode() {
  return !process.env.DATABASE_URL;
}

function supabaseConfigured() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  return !!url && !!anonKey && url.startsWith("https://") && !anonKey.startsWith("ISI_");
}

async function emailById(userId: string): Promise<string | null> {
  if (isMemoryMode()) return memoryGetUserById(userId)?.email ?? null;
  try {
    const db = getDb();
    const rows = await db.select({ email: users.email }).from(users).where(eq(users.id, userId));
    return rows[0]?.email ?? null;
  } catch {
    return null;
  }
}

/** Resolve email -> userId (get-or-create). Dipakai untuk session Supabase. */
async function userIdByEmail(rawEmail: string): Promise<string | null> {
  const email = rawEmail.trim().toLowerCase();
  if (isMemoryMode()) {
    try {
      const { isDisposableEmail } = await import("./email-guard");
      if (typeof isDisposableEmail === "function" && isDisposableEmail(email)) return null;
    } catch { /* synthetic harness fallback */ }
    return memoryGetOrCreateUser(email).id;
  }
  const db = getDb();
  const existing = await db.select({ id: users.id }).from(users).where(eq(users.email, email));
  if (existing[0]) return existing[0].id;
  try {
    const { isDisposableEmail } = await import("./email-guard");
    if (typeof isDisposableEmail === "function" && isDisposableEmail(email)) return null;
  } catch { /* synthetic harness fallback */ }
  const inserted = await db
    .insert(users)
    .values({ email, name: email.split("@")[0] } as never)
    .onConflictDoUpdate({ target: users.email, set: { email } as never })
    .returning();
  return inserted[0]?.id ?? null;
}

/**
 * Identitas dari Bearer token (CLI) atau session Supabase (browser).
 * Return null kalau tidak ada identitas valid.
 */
export async function getAuthUser(): Promise<AuthUser | null> {
  const h = await headers();
  const auth = h.get("authorization");
  if (auth?.startsWith("Bearer ")) {
    const result = await verifyToken(auth.slice(7));
    if (result) {
      return { userId: result.userId, email: await emailById(result.userId), via: "token", tokenPolicy: result.policy };
    }
    return null;
  }

  if (supabaseConfigured()) {
    try {
      const { getSupabaseSessionIdentity } = await import("@/lib/supabase/session-identity");
      const { isSocialSessionVerified } = await import("./social-email-otp");
      const session = await getSupabaseSessionIdentity();
      if (session && await isSocialSessionVerified(session.identity)) {
        const email = session.identity.email.trim().toLowerCase();
        const userId = await userIdByEmail(email);
        if (!userId) return null;
        const sessionId = session.identity.sessionId;
        const agent = h.get("user-agent") ?? "Browser";
        const device = `${/Edg\//.test(agent) ? "Edge" : /Firefox\//.test(agent) ? "Firefox" : /Chrome\//.test(agent) ? "Chromium" : /Safari\//.test(agent) ? "Safari" : "Browser"} · ${/Windows/.test(agent) ? "Windows" : /Android/.test(agent) ? "Android" : /iPhone|iPad/.test(agent) ? "iOS" : /Mac/.test(agent) ? "macOS" : "Perangkat lain"}`;
        if (!await trackSession(sessionId, userId, device, session.issuedAt)) return null;
        return { userId, email, via: "session", sessionId, emailVerified: !!session.user.email_confirmed_at };
      }
    } catch {
      // Session tidak terbaca / Supabase error: anggap belum login.
    }
  }

  return null;
}

/**
 * Mode dev "polos": memory mode tanpa Supabase dan bukan production.
 * Hanya di mode ini identitas legacy (param userId dari client) diterima,
 * supaya flow README "demo tanpa konfigurasi" tetap jalan di localhost.
 */
export function legacyDevMode(): boolean {
  return process.env.NODE_ENV !== "production" && isMemoryMode() && !supabaseConfigured();
}

export async function getRequestUser(legacyUserId?: string | null): Promise<AuthUser | null> {
  const user = await getAuthUser();
  if (user) return user;
  // Identitas legacy (userId/email dari client, mis. ?userId=...) HANYA boleh
  // dipakai di mode dev polos (legacyDevMode): bukan production, memory mode,
  // tanpa Supabase. Tanpa guard ini, di production siapa pun bisa menyamar
  // sebagai user/admin lain cukup dengan mengirim ?userId=admin@evil.tld,
  // karena nilai dari client dipercaya mentah-mentah sebagai identitas.
  if (legacyUserId && legacyDevMode()) {
    const email = legacyUserId.includes("@") ? legacyUserId : null;
    const userId = email ? memoryGetOrCreateUser(email).id : legacyUserId;
    return { userId, email, via: "legacy-dev" };
  }
  return null;
}

/**
 * Kunci ownership plan per mode storage:
 * - DB mode: plan.userId adalah UUID users.id -> pakai userId.
 * - Memory mode: plan.userId disimpan sebagai email/"shared" -> pakai email.
 */
export function planOwnerKey(user: AuthUser): string {
  if (isMemoryMode()) return user.email ?? user.userId;
  return user.userId;
}

export function ownsPlan(plan: Pick<Plan, "userId">, user: AuthUser): boolean {
  const owner = plan.userId;
  if (!owner || owner === "demo") return false;
  if (owner === user.userId) return true;
  if (user.email && owner.toLowerCase() === user.email.toLowerCase()) return true;
  return false;
}

export function unauthorized() {
  return NextResponse.json({ error: apiText("Silakan masuk kembali atau gunakan token akses yang valid."), code: "AUTH_REQUIRED" }, { status: 401 });
}

export function forbidden(message = "Akses ditolak") {
  return NextResponse.json({ error: apiText(message) }, { status: 403 });
}

/** 404 (bukan 403) supaya keberadaan plan orang lain tidak bocor. */
export function planNotFound() {
  return NextResponse.json({ error: apiText("Plan tidak ditemukan") }, { status: 404 });
}

/**
 * Gate akses plan: auth + ownership.
 * - planId "demo": publik untuk read-only (sesuai flow demo README); write = 403.
 * - Tanpa user: 401. Plan tidak ditemukan / bukan milik user: 404.
 * - Admin terdaftar di ADMIN_EMAILS dapat mengakses plan pengguna lain.
 */
export async function accessPlan(
  planId: string,
  user: AuthUser | null,
  opts: { write?: boolean; loadPlan?: typeof getPlan } = {},
): Promise<{ plan?: Plan; error?: NextResponse }> {
  if (planId === "demo") {
    if (opts.write) return { error: forbidden("Plan demo bersifat read-only") };
    const plan = await (opts.loadPlan ?? getPlan)("demo");
    return plan ? { plan } : { error: planNotFound() };
  }
  if (!user) return { error: unauthorized() };
  if (opts.write) {
    const { getAccountState } = await import("./billing");
    if ((await getAccountState(user.userId))?.bannedAt) return { error: forbidden("Account is disabled.") };
  }
  if (user.tokenPolicy && (user.tokenPolicy.projectIds.length > 0 && !user.tokenPolicy.projectIds.includes(planId) || opts.write && user.tokenPolicy.access === "read")) return { error: forbidden("Token tidak memiliki izin untuk operasi proyek ini.") };
  const plan = await (opts.loadPlan ?? getPlan)(planId);
  if (!plan) return { error: planNotFound() };
  if (!ownsPlan(plan, user)) {
    const { isAdminEmail } = await import("@/lib/billing");
    if (user.via !== "session" || !isAdminEmail(user.email)) return { error: planNotFound() };
  }
  return { plan };
}

/**
 * Gate plan untuk HALAMAN (server component): auth + ownership.
 * - planId "demo": publik (read-only).
 * - Mode dev polos: identitas tak terdeteksi server-side, lanjut tanpa gate.
 * - Belum login: redirect ke /login. Plan tak ditemukan / bukan milik user: notFound().
 * - Admin terdaftar di ADMIN_EMAILS dapat mengakses plan pengguna lain.
 * Hanya panggil dari server component (pakai redirect/notFound).
 */
export async function requirePlanForPage(planId: string): Promise<Plan> {
  const publicAccess = planId === "demo" || legacyDevMode();
  if (!publicAccess) {
    const user = await getAuthUser();
    if (!user) redirect("/login");
    const plan = await getPlan(planId);
    if (!plan) notFound();
    if (!ownsPlan(plan, user)) {
      const { isAdminEmail } = await import("@/lib/billing");
      if (!isAdminEmail(user.email)) notFound();
    }
    return plan;
  }
  const plan = await getPlan(planId);
  if (!plan) notFound();
  return plan;
}

/** Gate route yang hanya boleh ada di luar production (mis. /api/test/*). */
export function devOnlyGate(): NextResponse | null {
  if (process.env.NODE_ENV === "production") {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  return null;
}

/** Admin access belongs to the designated owner and requires a browser session. */
export async function requireAdmin(user: AuthUser | null): Promise<NextResponse | null> {
  if (!user?.email) return unauthorized();
  if (user.via !== "session") return forbidden("Akses admin membutuhkan sesi browser.");
  const { isAdminEmail } = await import("@/lib/billing");
  if (!isAdminEmail(user.email)) {
    return forbidden("Akses admin ditolak. Hanya email admin yang terdaftar.");
  }
  return null;
}
