import { and, eq, gte, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { usageEvents } from "@/db/schema";
import {
  memoryAddUsage,
  memoryCountUsageSinceByTier,
  memoryRemoveUsage,
  memorySetUsagePlan,
} from "@/lib/memory-store";

export interface QuotaInfo {
  remaining: number;
  limit: number;
  resetAt: number;
  tier: "free" | "pro";
  /** Pro tidak dibatasi kuota; UI menampilkan teks berbeda saat true. */
  unlimited: boolean;
}

/** Tanda terima konsumsi kuota. `eventId` ada di DB mode dan memory mode. */
export interface QuotaReceipt {
  userId: string;
  eventId?: string;
  ipEventId?: string;
  canonicalKey?: string;
  ipKey?: string;
  tier: "free" | "pro";
}

export interface ConsumeQuotaOptions {
  skipLimit?: boolean;
  email?: string | null;
  ip?: string | null;
}

export interface TokenUsage {
  tokensIn: number;
  tokensOut: number;
  /** Model LLM yang melayani generate (hasil failover, dipisah koma). */
  models?: string[];
}

const DAY_MS = 24 * 60 * 60 * 1000;
const TEN_MIN_MS = 10 * 60 * 1000;
const ACTIVE_GEN_WINDOW_MS = 25 * 60 * 1000;
const GENERATE_STAGE = "generate";
const IP_QUOTA_STAGE = "ip-quota";

const memoryCanonicalUsage = new Map<string, Array<{ id: string; at: number }>>();
const memoryIpUsage = new Map<string, Array<{ id: string; at: number }>>();

function isMemoryMode() {
  return !process.env.DATABASE_URL;
}

function quotaLimit(): number {
  return Number(process.env.QUOTA_GENERATE_DAILY ?? 3);
}

function freeIpDailyLimit(): number {
  return Number(process.env.QUOTA_FREE_IP_DAILY ?? 5);
}

function proSafetyDailyLimit(): number {
  return Number(process.env.QUOTA_PRO_SAFETY_DAILY ?? 25);
}

function maxConcurrentGenerating(): number {
  return Number(process.env.MAX_CONCURRENT_GENERATING ?? 2);
}

function isTrackablePublicIp(ip: string | null | undefined): ip is string {
  if (!ip) return false;
  const v = ip.trim().replace(/^::ffff:/i, "");
  if (!v || v === "unknown" || v === "fixture" || v === "synthetic" || v === "localhost" || v === "::1" || v === "::") return false;
  if (v.startsWith("127.") || v.startsWith("10.") || v.startsWith("192.168.") || v.startsWith("169.254.")) return false;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(v)) return false;
  return true;
}

function pruneTimestamps(map: Map<string, Array<{ id: string; at: number }>>, key: string, sinceMs: number): Array<{ id: string; at: number }> {
  const fresh = (map.get(key) ?? []).filter((item) => item.at >= sinceMs);
  if (fresh.length) map.set(key, fresh);
  else map.delete(key);
  return fresh;
}

function freeInfo(limit: number, used: number, oldestMs: number | null): QuotaInfo {
  let resetAt = Date.now() + DAY_MS;
  if (oldestMs != null) resetAt = oldestMs + DAY_MS;
  return { remaining: Math.max(0, limit - used), limit, resetAt, tier: "free", unlimited: false };
}

/**
 * Cek kuota generate user dalam rolling 24 jam.
 * Pro: unlimited. Free: dihitung dari usage_events tier free 24 jam terakhir.
 * Opts.unlimited (admin): laporan unlimited tanpa mengubah tier.
 */
export async function getQuota(
  userId: string,
  tier: "free" | "pro" = "free",
  opts: { unlimited?: boolean } = {},
): Promise<QuotaInfo> {
  if (tier === "pro" || opts.unlimited) {
    return { remaining: Infinity, limit: quotaLimit(), resetAt: Date.now() + DAY_MS, tier, unlimited: true };
  }
  const limit = quotaLimit();

  if (isMemoryMode()) {
    const sinceIso = new Date(Date.now() - DAY_MS).toISOString();
    const used = memoryCountUsageSinceByTier(userId, GENERATE_STAGE, "free", sinceIso);
    return freeInfo(limit, used, null);
  }

  const db = getDb();
  const since = new Date(Date.now() - DAY_MS);
  const rows = await db
    .select({ createdAt: usageEvents.createdAt })
    .from(usageEvents)
    .where(
      and(
        eq(usageEvents.userId, userId),
        eq(usageEvents.stage, GENERATE_STAGE),
        eq(usageEvents.tier, "free"),
        gte(usageEvents.createdAt, since),
      ),
    );
  const oldest = rows.length > 0 ? Math.min(...rows.map((r) => r.createdAt.getTime())) : null;
  return freeInfo(limit, rows.length, oldest);
}

/**
 * Konsumsi kuota secara atomik.
 * - Opts.skipLimit (admin): batas harian dilewati, pemakaian tetap dicatat
 *   dengan tier asli untuk audit.
 * - Pro: tanpa limit, tetap dicatat sebagai usage_events tier pro (untuk audit admin).
 * - Free DB mode: dalam satu transaksi, cek event tier free 24 jam terakhir < limit,
 *   lalu INSERT baris usage_events (stage=generate, planId masih null).
 * - Free memory mode: hitung dari usageStore rolling 24 jam.
 * Return null kalau kuota free habis.
 */
export async function consumeQuota(
  userId: string,
  tier: "free" | "pro" = "free",
  opts: ConsumeQuotaOptions = {},
): Promise<QuotaReceipt | null> {
  if (opts.skipLimit) {
    if (isMemoryMode()) {
      const ev = memoryAddUsage(userId, GENERATE_STAGE, tier);
      return { userId, eventId: ev.id, tier };
    }
    const db = getDb();
    const inserted = await db
      .insert(usageEvents)
      .values({ userId, stage: GENERATE_STAGE, tier } as never)
      .returning();
    return { userId, eventId: inserted[0]?.id ?? undefined, tier };
  }

  if (tier === "pro") {
    const proLimit = proSafetyDailyLimit();
    if (isMemoryMode()) {
      const sinceIso = new Date(Date.now() - DAY_MS).toISOString();
      const usedPro = memoryCountUsageSinceByTier(userId, GENERATE_STAGE, "pro", sinceIso);
      if (usedPro >= proLimit) return null;
      const ev = memoryAddUsage(userId, GENERATE_STAGE, "pro");
      return { userId, eventId: ev.id, tier: "pro" };
    }
    const db = getDb();
    const nowMs = Date.now();
    const sinceDay = new Date(nowMs - DAY_MS);
    const sinceBurst = new Date(nowMs - TEN_MIN_MS);
    const sinceActive = new Date(nowMs - ACTIVE_GEN_WINDOW_MS);
    const concurrentCap = maxConcurrentGenerating();
    let proEventId: string | null = null;
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`quota:pro:${userId}`}, 0))`);
      const activeRes = await tx.execute(
        sql`SELECT count(*)::int AS cnt FROM plans WHERE user_id = ${userId}::uuid AND status = 'generating' AND created_at >= ${sinceActive}`,
      );
      const activeCount = Number((activeRes.rows?.[0] as { cnt?: number } | undefined)?.cnt ?? 0);
      if (activeCount >= concurrentCap) return;

      const burstRows = await tx
        .select({ id: usageEvents.id })
        .from(usageEvents)
        .where(and(eq(usageEvents.userId, userId), eq(usageEvents.stage, GENERATE_STAGE), gte(usageEvents.createdAt, sinceBurst)));
      if (burstRows.length >= 10) return;

      const dailyRows = await tx
        .select({ id: usageEvents.id })
        .from(usageEvents)
        .where(
          and(
            eq(usageEvents.userId, userId),
            eq(usageEvents.stage, GENERATE_STAGE),
            eq(usageEvents.tier, "pro"),
            gte(usageEvents.createdAt, sinceDay),
          ),
        );
      if (dailyRows.length >= proLimit) return;

      const inserted = await tx
        .insert(usageEvents)
        .values({ userId, stage: GENERATE_STAGE, tier: "pro" } as never)
        .returning();
      proEventId = inserted[0]?.id ?? null;
    });
    return proEventId ? { userId, eventId: proEventId, tier: "pro" } : null;
  }

  let canonicalKey: string | undefined;
  if (opts.email) {
    try {
      const { canonicalizeEmail } = await import("./email-guard");
      if (typeof canonicalizeEmail === "function") canonicalKey = canonicalizeEmail(opts.email);
    } catch {
      canonicalKey = undefined;
    }
  }
  let ipKey: string | undefined;
  if (isTrackablePublicIp(opts.ip)) {
    const { createHash } = await import("node:crypto");
    ipKey = `ip:${createHash("sha256").update(opts.ip.trim().toLowerCase()).digest("hex").slice(0, 32)}`;
  }

  if (isMemoryMode()) {
    const nowMs = Date.now();
    const sinceMs = nowMs - DAY_MS;
    const sinceIso = new Date(sinceMs).toISOString();
    const limit = quotaLimit();
    const used = memoryCountUsageSinceByTier(userId, GENERATE_STAGE, "free", sinceIso);
    if (used >= limit) return null;
    if (canonicalKey && pruneTimestamps(memoryCanonicalUsage, canonicalKey, sinceMs).length >= limit) {
      return null;
    }
    if (ipKey && pruneTimestamps(memoryIpUsage, ipKey, sinceMs).length >= freeIpDailyLimit()) {
      return null;
    }
    const ev = memoryAddUsage(userId, GENERATE_STAGE, "free");
    if (canonicalKey) {
      const list = pruneTimestamps(memoryCanonicalUsage, canonicalKey, sinceMs);
      memoryCanonicalUsage.set(canonicalKey, [...list, { id: ev.id, at: nowMs }]);
    }
    if (ipKey) {
      const list = pruneTimestamps(memoryIpUsage, ipKey, sinceMs);
      memoryIpUsage.set(ipKey, [...list, { id: ev.id, at: nowMs }]);
    }
    return { userId, eventId: ev.id, canonicalKey, ipKey, tier };
  }

  const limit = quotaLimit();
  const db = getDb();
  const nowMs = Date.now();
  const since = new Date(nowMs - DAY_MS);
  let eventId: string | null = null;
  let ipEventId: string | undefined;

  // Fast default path when no extended email/IP context is passed (preserves
  // minimal DB transaction contract for direct unit & concurrency harnesses).
  if (!canonicalKey && !ipKey) {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`quota:${userId}`}, 0))`);
      const usedRows = await tx
        .select({ id: usageEvents.id })
        .from(usageEvents)
        .where(
          and(
            eq(usageEvents.userId, userId),
            eq(usageEvents.stage, GENERATE_STAGE),
            eq(usageEvents.tier, "free"),
            gte(usageEvents.createdAt, since),
          ),
        );
      if (usedRows.length >= limit) return;
      const inserted = await tx
        .insert(usageEvents)
        .values({ userId, stage: GENERATE_STAGE, tier: "free" } as never)
        .returning();
      eventId = inserted[0]?.id ?? null;
    });
    return eventId ? { userId, eventId, tier } : null;
  }

  const sinceActive = new Date(nowMs - ACTIVE_GEN_WINDOW_MS);
  const concurrentCap = maxConcurrentGenerating();
  const ipLimit = freeIpDailyLimit();
  const { canonicalizeEmail } = await import("./email-guard");

  await db.transaction(async (tx) => {
    const lockKeys = [
      `quota:${userId}`,
      ...(canonicalKey ? [`quota:email:${canonicalKey}`] : []),
      ...(ipKey ? [`quota:${ipKey}`] : []),
    ].sort();
    for (const lockKey of lockKeys) {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
    }

    // 1. Prevent concurrent multi-plan queue flooding per account.
    const activeRes = await tx.execute(
      sql`SELECT count(*)::int AS cnt FROM plans WHERE user_id = ${userId}::uuid AND status = 'generating' AND created_at >= ${sinceActive}`,
    );
    if (Number((activeRes.rows?.[0] as { cnt?: number } | undefined)?.cnt ?? 0) >= concurrentCap) return;

    // 2. Count Free usage across userId AND any alias/dot-variant accounts sharing canonicalEmail.
    const familyIds = new Set<string>([userId]);
    if (canonicalKey) {
      const domain = canonicalKey.split("@")[1] ?? "";
      const candidateDomains = domain === "gmail.com" ? ["gmail.com", "googlemail.com"] : domain === "proton.me" ? ["proton.me", "pm.me", "protonmail.com", "protonmail.ch"] : [domain];
      const siblings = await tx.execute(
        sql`SELECT id, email FROM users WHERE lower(regexp_replace(split_part(email, '@', 2), '\.+$', '')) IN (${sql.join(candidateDomains.map((d) => sql`${d}`), sql`, `)})`,
      );
      for (const row of (siblings.rows ?? []) as Array<{ id: string; email: string }>) {
        if (row?.id && row?.email && canonicalizeEmail(row.email) === canonicalKey) {
          familyIds.add(row.id);
        }
      }
    }

    const familyUsage = await tx.execute(
      sql`SELECT count(*)::int AS cnt FROM usage_events WHERE stage = ${GENERATE_STAGE} AND tier = 'free' AND created_at >= ${since} AND user_id IN (${sql.join([...familyIds].map((id) => sql`${id}::uuid`), sql`, `)})`,
    );
    if (Number((familyUsage.rows?.[0] as { cnt?: number } | undefined)?.cnt ?? 0) >= limit) return;

    // 3. Enforce per-IP rolling 24h Free cap to block multi-account throwaway farming.
    if (ipKey) {
      const ipUsage = await tx.execute(
        sql`SELECT count(*)::int AS cnt FROM usage_events WHERE stage = ${IP_QUOTA_STAGE} AND model = ${ipKey} AND created_at >= ${since}`,
      );
      if (Number((ipUsage.rows?.[0] as { cnt?: number } | undefined)?.cnt ?? 0) >= ipLimit) return;
    }

    const inserted = await tx
      .insert(usageEvents)
      .values({ userId, stage: GENERATE_STAGE, tier: "free" } as never)
      .returning();
    eventId = inserted[0]?.id ?? null;

    if (eventId && ipKey) {
      const ipInserted = await tx
        .insert(usageEvents)
        .values({ userId: null, stage: IP_QUOTA_STAGE, tier: "free", model: ipKey } as never)
        .returning();
      ipEventId = ipInserted[0]?.id ?? undefined;
    }
  });
  return eventId ? { userId, eventId, ipEventId, canonicalKey, ipKey, tier } : null;
}

/**
 * Refund kuota karena generate gagal.
 * - DB mode: hapus baris usage_events yang tadi dibuat (berdasar eventId & ipEventId).
 * - Memory mode: hapus event dari usageStore + bucket alias/IP.
 */
export async function refundQuota(receipt: QuotaReceipt): Promise<void> {
  if (!receipt.eventId) return;
  if (isMemoryMode()) {
    memoryRemoveUsage(receipt.eventId);
    if (receipt.canonicalKey) {
      const filtered = (memoryCanonicalUsage.get(receipt.canonicalKey) ?? []).filter((item) => item.id !== receipt.eventId);
      if (filtered.length) memoryCanonicalUsage.set(receipt.canonicalKey, filtered);
      else memoryCanonicalUsage.delete(receipt.canonicalKey);
    }
    if (receipt.ipKey) {
      const filtered = (memoryIpUsage.get(receipt.ipKey) ?? []).filter((item) => item.id !== receipt.eventId);
      if (filtered.length) memoryIpUsage.set(receipt.ipKey, filtered);
      else memoryIpUsage.delete(receipt.ipKey);
    }
    return;
  }
  const db = getDb();
  await db.delete(usageEvents).where(eq(usageEvents.id, receipt.eventId));
  if (receipt.ipEventId) {
    await db.delete(usageEvents).where(eq(usageEvents.id, receipt.ipEventId));
  }
}

/**
 * Tandai konsumsi kuota sukses: ikat ke plan + catat pemakaian token LLM.
 * Dipanggil setelah savePlan berhasil (planId kini valid untuk FK).
 */
export async function finalizeQuota(receipt: QuotaReceipt, planId: string, usage: TokenUsage): Promise<void> {
  if (!receipt.eventId) return;
  if (isMemoryMode()) {
    memorySetUsagePlan(receipt.eventId, planId);
    return;
  }
  const db = getDb();
  await db
    .update(usageEvents)
    .set({
      planId,
      tokensIn: usage.tokensIn,
      tokensOut: usage.tokensOut,
      model: usage.models?.length ? usage.models.join(", ") : null,
    } as never)
    .where(eq(usageEvents.id, receipt.eventId));
}

/**
 * Catat pemakaian sukses tanpa receipt (jalur retry watchdog: kuota percobaan
 * pertama sudah di-refund, tapi pemakaian yang berhasil tetap harus tercatat).
 */
export async function recordUsage(userId: string, tier: "free" | "pro", planId: string, usage: TokenUsage, stage = GENERATE_STAGE): Promise<void> {
  if (isMemoryMode()) return;
  const db = getDb();
  await db.insert(usageEvents).values({
    userId,
    planId,
    stage,
    tier,
    tokensIn: usage.tokensIn,
    tokensOut: usage.tokensOut,
    model: usage.models?.length ? usage.models.join(", ") : null,
  } as never);
}
