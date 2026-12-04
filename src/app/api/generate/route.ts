import { writeOriginGate } from "@/lib/write-origin";
import { resolveLlmProviders } from "@/lib/llm-config";
import { apiText } from "@/lib/ui-messages";
import { getAccountSettings, saveProjectState } from "@/lib/account-store";
import { handoffSettingsSchema, resolveHandoff, effectiveTechPrefs } from "@/lib/account-preferences";
import { NextResponse } from "next/server";
import { scheduleGeneration } from "@/lib/run-generation";
import { z } from "zod";
import { getRequestUser, legacyDevMode, planOwnerKey, unauthorized } from "@/lib/api-auth";
import { readRequestJson, RequestJsonError } from "@/lib/request-json";
import { savePlan, deletePlan } from "@/lib/storage";
import { refundQuota, consumeQuota, getQuota } from "@/lib/quota";
import { getAccountState, isAdminEmail } from "@/lib/billing";
import * as security from "@/lib/security";
const { RATE_LIMITS, blockedIpResponse, clientKey, getClientIp, logSecurity, rateLimit, rateLimitedResponse } = security;
import { randomUUID } from "crypto";

const safeStackField = z.string().trim().max(120).refine((v) => !/[\r\n\u0000]/.test(v), "Invalid stack value");

const input = z.object({
  brief: z.string().trim().min(3).max(5000),
  techPrefs: z.object({
    mode: z.enum(["auto", "custom"]),
    frontend: safeStackField.optional(),
    backend: safeStackField.optional(),
    database: safeStackField.optional(),
    deployment: safeStackField.optional(),
  }),
  handoff: handoffSettingsSchema.partial().optional(),
  userId: z.string().max(320).default("shared"),
  answers: z
    .array(
      z.object({
        question: z.string().trim().max(300),
        answer: z.string().trim().max(1000),
      }),
    )
    .max(12)
    .optional()
    .default([]),
});

// Batas maksimum function Vercel untuk paket Hobby: generasi butuh waktu panjang.
export const maxDuration = 300;

export async function POST(request: Request) {
  const originGate = writeOriginGate(request);
  if (originGate) return originGate;
  const ip = await getClientIp(request);

  // IP yang diblokir admin dari Pusat Keamanan ditolak sebelum apa pun
  // (menghentikan serangan biaya LLM dari IP yang sudah ditandai).
  const blocked = await blockedIpResponse(request, ip);
  if (blocked) return blocked;

  try {
    const legacy = legacyDevMode();
    let rawBody: unknown = legacy ? await readRequestJson(request) : undefined;
    const rawUserId = rawBody && typeof rawBody === "object" && "userId" in rawBody ? rawBody.userId : undefined;
    const user = await getRequestUser(legacy ? typeof rawUserId === "string" ? rawUserId : "shared" : undefined);
    if (!user) {
      await logSecurity("auth_failed", { route: "/api/generate", reason: "no identity" }, { ip, request });
      return unauthorized();
    }
    if (!legacy) rawBody = await readRequestJson(request);
    const data = input.parse(rawBody);
    if (user.tokenPolicy && (user.tokenPolicy.access === "read" || user.tokenPolicy.projectIds.length)) return NextResponse.json({ error: apiText("Token ini tidak dapat membuat proyek baru.") }, { status: 403 });
    if (user.email && typeof security.isDisposableEmail === "function" && security.isDisposableEmail(user.email)) {
      await logSecurity("access_denied", { route: "/api/generate", reason: "disposable_email" }, { ip, userId: user.userId, request });
      return NextResponse.json({ error: apiText("Email sementara (temp-mail) tidak diizinkan. Gunakan email utama yang valid."), code: "DISPOSABLE_EMAIL" }, { status: 403 });
    }
    if (typeof security.assessContentSafety === "function") {
      const safety = security.assessContentSafety([
        data.brief,
        ...data.answers.flatMap((item) => [item.question, item.answer]),
        data.techPrefs.frontend,
        data.techPrefs.backend,
        data.techPrefs.database,
        data.techPrefs.deployment,
      ]);
      if (!safety.allowed) {
        if (typeof security.recordIllegalContentViolation === "function") {
          await security.recordIllegalContentViolation({ userId: user.userId, email: user.email, ip, route: "/api/generate", assessment: safety, request });
        }
        return NextResponse.json({ error: apiText(safety.message ?? "Permintaan ditolak karena melanggar kebijakan keamanan."), code: "CONTENT_POLICY_VIOLATION" }, { status: 422 });
      }
    }
    const ownerId = planOwnerKey(user);
    const handoff = resolveHandoff((await getAccountSettings(user.userId)).handoff, data.handoff);
    const techPrefs = effectiveTechPrefs(data.techPrefs, handoff);

    // Rem kedua selain kuota harian: maks 10 generate per 10 menit per akun.
    const rl = RATE_LIMITS.generate;
    const retryIn = rateLimit(clientKey(user.userId, ip), rl.limit, rl.windowMs);
    if (retryIn !== null) return rateLimitedResponse(clientKey(user.userId, ip), retryIn, { ip, userId: user.userId, route: "/api/generate" });

    // Tier + status banned: Pro bypass kuota, banned ditolak total.
    const account = await getAccountState(user.userId);
    if (account?.bannedAt) {
      await logSecurity("access_denied", { route: "/api/generate", reason: "banned" }, { ip, userId: user.userId, request });
      return NextResponse.json({ error: apiText("Akun ini telah diblokir secara permanen.") }, { status: 403 });
    }
    const tier = account?.tier ?? "free";
    // Designated admin bypasses the daily quota limit,
    // tapi pemakaian tetap tercatat di usage_events dengan tier asli untuk
    // audit. Batas struktur PRD (jumlah fase/sub-fitur/task) tetap tier akun.

    if (!(await resolveLlmProviders()).length) {
      return NextResponse.json({ error: apiText("Konfigurasi LLM belum lengkap. Konfigurasikan provider melalui Developer Setting") }, { status: 503 });
    }

    const receipt = await consumeQuota(ownerId, tier, { skipLimit: await isAdminEmail(user.email), email: user.email, ip });
    if (!receipt) {
      await logSecurity("quota_exhausted", { route: "/api/generate", tier }, { ip, userId: user.userId, request });
      return NextResponse.json({ error: apiText("Kuota generate harian habis. Coba besok.") }, { status: 429 });
    }

    // ASINKRON: balas planId seketinda dengan plan kerangka (status generating),
    // generate jalan di background lewat after(). Dulu generate blocking 1-5
    // menit di satu function — di Vercel pasti kena batas waktu function dan
    // user menerima "Misi gagal: Unexpected token" berupa halaman error.
    const planId = randomUUID();
    try {
    await savePlan(
      {
        id: planId,
        title: data.brief.slice(0, 48),
        brief: data.brief,
        stack: [],
        asumsi: [],
        status: "generating",
        features: [],
        tier,
        createdAt: new Date().toISOString(),
      },
      ownerId,
    );

    await saveProjectState(planId, { generationSettings: handoff, generationInput: { techPrefs, answers: data.answers } });
    } catch (error) {
      await refundQuota(receipt);
      await deletePlan(planId);
      throw error;
    }

    let scheduled: boolean;
    try {
      scheduled = await scheduleGeneration(
      {
        planId,
        brief: data.brief,
        techPrefs,
        handoff,
        answers: data.answers,
        tier,
        ownerId,
        userId: user.userId,
        receipt,
        ip,
      },
      1,
    );
    } catch (error) {
      await refundQuota(receipt);
      await deletePlan(planId);
      throw error;
    }

    if (!scheduled) {
      await refundQuota(receipt);
      await deletePlan(planId);
      return NextResponse.json({ error: "Generation limit reached. Please try again later." }, { status: 429 });
    }
    return NextResponse.json({ id: planId, async: true });
  } catch (error) {
    if (error instanceof RequestJsonError) return NextResponse.json({ error: apiText(error.code === "PAYLOAD_TOO_LARGE" ? "Ukuran permintaan terlalu besar." : "Body harus berupa JSON yang valid."), code: error.code }, { status: error.status });
    if (error instanceof z.ZodError) return NextResponse.json({ error: error.issues.map((i) => i.message).join("; "), code: "INVALID_INPUT" }, { status: 400 });
    console.error("[generate]", error);
    return NextResponse.json({ error: "Generation could not be started. Please try again." }, { status: 500 });
  }
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const user = await getRequestUser(searchParams.get("userId"));
  if (!user) return unauthorized();
  const account = await getAccountState(user.userId);
  const tier = account?.tier ?? "free";
  return NextResponse.json(await getQuota(planOwnerKey(user), tier, { unlimited: await isAdminEmail(user.email) }));
}
