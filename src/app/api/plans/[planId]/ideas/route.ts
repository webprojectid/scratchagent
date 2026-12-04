import type { TaskDetail } from "@/lib/task-spec";
import { writeOriginGate } from "@/lib/write-origin";
import { hasProFeatures } from "@/lib/account-capabilities";
import { apiText } from "@/lib/ui-messages";
import { recordAccountActivity } from "@/lib/account-store";
import { NextResponse } from "next/server";
import { accessPlan, getRequestUser } from "@/lib/api-auth";
import { getAccountState } from "@/lib/billing";
import {
  assignTasksToSubFeatures,
  buildTaskRef,
  convertIdeaToFeature,
  generateTasksForFeature,
  sanitizeDeps,
} from "@/lib/generate";
import { IDEAS_PER_PLAN_LIMIT } from "@/lib/plan-limits";
import { getPlan, savePlan } from "@/lib/storage";
import * as generationLease from "@/lib/generation-lease";
const { claimGeneration, releaseGeneration } = generationLease;
import { withPlanMutation } from "@/lib/plan-mutation";
import * as security from "@/lib/security";
const { RATE_LIMITS, clientKey, getClientIp, logSecurity, rateLimit, rateLimitedResponse } = security;



/** Bentuk task final (sama dengan generate-tasks). */
interface FinalTask {
  detail?: TaskDetail;
  ref: string;
  title: string;
  layer: "frontend" | "backend" | "qa";
  phase: number;
  page: string | null;
  deps: string[];
  status: "pending";
  retryCount: number;
  lastFailReason: string | null;
  failReason: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

function makeTask(ref: string, title: string, layer: "frontend" | "backend" | "qa", phase: number, page: string | null): FinalTask {
  return { ref, title, layer, phase, page, deps: [], status: "pending", retryCount: 0, lastFailReason: null, failReason: null, startedAt: null, completedAt: null };
}

/**
 * Kolom chat "Ide Kamu" — khusus Pro, maksimal 2 kali per project.
 * GET  : daftar ide + sisa pemakaian.
 * POST : { idea: string } -> AI mengubah ide menjadi SATU fase baru
 *        lengkap dengan sub-fitur dan task (fase > sub-fitur > task).
 */
export async function GET(_request: Request, { params }: { params: Promise<{ planId: string }> }) {
  const { planId } = await params;
  const user = await getRequestUser();
  const { plan, error } = await accessPlan(planId, user);
  if (error || !plan) return error;
  const account = user ? await getAccountState(user.userId) : null;
  const ideaLimit = hasProFeatures(user, account?.tier) ? IDEAS_PER_PLAN_LIMIT : 0;
  const ideas = plan.ideas ?? [];
  return NextResponse.json({ ideas, used: ideas.length, limit: ideaLimit, left: Math.max(0, ideaLimit - ideas.length) });
}

export async function POST(request: Request, { params }: { params: Promise<{ planId: string }> }) {
  const originGate = writeOriginGate(request);
  if (originGate) return originGate;
  const { planId } = await params;

  // Gate 1: hanya Pro. Dicek sebelum plan di-load (hemat + pesan jelas).
  const user = await getRequestUser();
  const account = user ? await getAccountState(user.userId) : undefined;
  if (!hasProFeatures(user, account?.tier)) {
    return NextResponse.json(
      { error: apiText("Kolom chat ide hanya untuk paket Pro."), upgrade: "/pricing" },
      { status: 403 },
    );
  }

  // Gate 2: akses tulis (sekaligus menolak plan demo yang read-only).
  const { plan: initialPlan, error } = await accessPlan(planId, user, { write: true });
  if (error || !initialPlan) return error;
  let plan = initialPlan;

  // Rem laju + blokir IP: ide memicu 2 panggilan LLM; cegah spam biaya.
  const ip = await getClientIp(request);
  if (typeof security.blockedIpResponse === "function") {
    const blocked = await security.blockedIpResponse(request, ip);
    if (blocked) return blocked;
  }
  const rl = RATE_LIMITS.ideas;
  const retryIn = rateLimit(clientKey(user!.userId, ip), rl.limit, rl.windowMs);
  if (retryIn !== null) return rateLimitedResponse(clientKey(user!.userId, ip), retryIn, { ip, userId: user!.userId, route: "/api/plans/[id]/ideas" });

  // Gate 3: validasi input + keamanan konten ilegal/prompt-injection.
  let body: { idea?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: apiText("Body JSON tidak valid.") }, { status: 400 });
  }
  const text = String(body.idea ?? "").trim();
  if (!text) return NextResponse.json({ error: apiText("Ide tidak boleh kosong.") }, { status: 400 });
  if (text.length > 2000) return NextResponse.json({ error: apiText("Ide terlalu panjang (maks 2000 karakter).") }, { status: 400 });
  if (typeof security.assessContentSafety === "function") {
    const safety = security.assessContentSafety([text]);
    if (!safety.allowed) {
      if (typeof security.recordIllegalContentViolation === "function") {
        await security.recordIllegalContentViolation({ userId: user!.userId, email: user!.email, ip, route: "/api/plans/[id]/ideas", assessment: safety, request });
      }
      return NextResponse.json({ error: apiText(safety.message ?? "Ide ditolak karena melanggar kebijakan keamanan."), code: "CONTENT_POLICY_VIOLATION" }, { status: 422 });
    }
  }

  const lease = await claimGeneration(planId, "ideas", 10);
  if (!lease) return NextResponse.json({ error: "An idea is already being added. Wait for it to finish." }, { status: 409 });
  try {
    const access = await accessPlan(planId, user, { write: true });
    if (access.error || !access.plan) return access.error;
    plan = structuredClone(access.plan);
    if (plan.status !== "ready") return NextResponse.json({ error: "Wait for plan generation to finish before adding an idea." }, { status: 409 });
    const ideaLimit = IDEAS_PER_PLAN_LIMIT;
    // Enforce the active membership allowance before provider work.
    const ideas = plan.ideas ?? [];
    if (ideas.length >= ideaLimit) {
      return NextResponse.json(
        { error: `Maksimal ${ideaLimit} ide per project sudah terpakai.`, used: ideas.length },
        { status: 409 },
      );
    }
    if (typeof generationLease.reserveGenerationAttempt === "function") {
      if (!await generationLease.reserveGenerationAttempt(user!.userId, "pro")) {
        return NextResponse.json({ error: "Generation limit reached. Please try again later." }, { status: 429, headers: { "Retry-After": "600" } });
      }
    }

    // Fase baru menempati urutan terakhir plan (phase = jumlah fitur + 1).
    const featureIndex = plan.features.length;
    const phase = featureIndex + 1;

    // 1) AI membaca ide user dan menyusun fase + sub-fiturnya.
    const ideaFeature = process.env.MOCK_LLM === "1"
      ? {
          title: `Ide User ${ideas.length + 1}`,
          icon: "💡",
          description: `Mock fase dari ide: ${text.slice(0, 80)}`,
          tujuan: text,
          selesaiBila: ["Ide user terimplementasi"],
          subFeatures: [{ title: "Umum", tujuan: text, selesaiBila: [] }],
          usage: { tokensIn: 0, tokensOut: 0, models: [] as string[] },
        }
      : await convertIdeaToFeature(plan.brief, text, phase, plan.generationSettings);

    // 2) AI menyusun task untuk fase baru ini (budget sama dengan fitur reguler;
    //    ide-ide lain ikut disertakan sebagai referensi tambahan).
    const taskGenResult = process.env.MOCK_LLM === "1"
      ? {
          tasks: Array.from({ length: 2 }, (_, i) => ({
            id: `t${i + 1}`,
            feature: ideaFeature.title,
            sub_feature: ideaFeature.subFeatures[0]?.title ?? "Umum",
            title: `Mock task ${i + 1} untuk ${ideaFeature.title}`,
            layer: (i % 2 === 0 ? "backend" : "qa") as "backend" | "qa",
            phase,
            page: null,
            deps: i > 0 ? [`t${i}`] : [],
          })),
          usage: { tokensIn: 0, tokensOut: 0, models: [] as string[] },
        }
      : await generateTasksForFeature(
          plan.brief,
          ideaFeature.title,
          ideaFeature.subFeatures.map((s) => s.title),
          featureIndex,
          "pro",
          plan.features.length + 1,
          plan.ideas,
          plan.generationSettings,
        );
    const rawTasks = taskGenResult.tasks;
    try {
      const tokensIn = (ideaFeature.usage?.tokensIn ?? 0) + (taskGenResult.usage?.tokensIn ?? 0);
      const tokensOut = (ideaFeature.usage?.tokensOut ?? 0) + (taskGenResult.usage?.tokensOut ?? 0);
      const models = [...new Set([...(ideaFeature.usage?.models ?? []), ...(taskGenResult.usage?.models ?? [])])];
      if (tokensIn > 0 || tokensOut > 0) {
        const { recordUsage } = await import("@/lib/quota");
        await recordUsage(user!.userId, "pro", planId, { tokensIn, tokensOut, models }, "ideas");
      }
    } catch { /* optional usage accounting in synthetic VM fixtures */ }

    // 3) Distribusi task ke sub-fitur (satu task satu sub-fitur, dedupe)
    //    + bangun ref + bersihkan deps — pola sama dengan generate-tasks.
    const keyed = rawTasks.map((t, i) => ({ ...t, __key: (t.id && t.id.trim()) || `__auto${i}` }));
    const tempKeyToRef = new Map<string, string>();
    const assigned: { task: FinalTask; rawDeps: string[] }[] = [];
    const subTitles = ideaFeature.subFeatures.map((s) => s.title);
    const subFeaturesWithTasks = ideaFeature.subFeatures.map((s) => ({ ...s, tasks: [] as FinalTask[] }));
    let taskNum = 0;
    const assignment = assignTasksToSubFeatures(keyed, subTitles);
    for (const [subIndex, taskIndexes] of Array.from(assignment.entries()).sort(([a], [b]) => a - b)) {
      const sf = subFeaturesWithTasks[subIndex];
      if (!sf) continue;
      sf.tasks = taskIndexes.map((ti) => {
        const t = keyed[ti];
        const ref = buildTaskRef(featureIndex, subIndex, ++taskNum);
        tempKeyToRef.set(t.__key, ref);
        const task = makeTask(ref, t.title, t.layer, phase, t.page ?? null);
        task.detail = "detail" in t ? t.detail as TaskDetail : undefined;
        assigned.push({ task, rawDeps: t.deps ?? [] });
        return task;
      });
    }
    const nodes = assigned.map(({ task, rawDeps }) => ({
      ref: task.ref,
      deps: rawDeps.map((d) => tempKeyToRef.get((d ?? "").trim())).filter((r): r is string => !!r),
    }));
    const cleanDeps = sanitizeDeps(nodes);
    for (const { task } of assigned) task.deps = cleanDeps.get(task.ref) ?? [];

    // 4) Slug unik: base slug + suffix ide.
    const baseSlug = ideaFeature.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "ide-user";
    const slug = plan.features.some((f) => f.slug === baseSlug) ? `${baseSlug}-ide-${ideas.length + 1}` : baseSlug;

    // 5) Masukin fase baru + catat idenya (bahan bacaan AI berikutnya).
    plan.features.push({
      slug,
      title: ideaFeature.title,
      icon: ideaFeature.icon,
      description: ideaFeature.description,
      tujuan: ideaFeature.tujuan,
      selesaiBila: ideaFeature.selesaiBila,
      priority: "medium",
      status: "direncanakan",
      order: featureIndex,
      subFeatures: subFeaturesWithTasks.map((s) => ({ title: s.title, tujuan: s.tujuan, selesaiBila: s.selesaiBila, tasks: s.tasks })),
    });
    plan.ideas = [
      ...ideas,
      { text, createdAt: new Date().toISOString(), featureTitle: ideaFeature.title, phase },
    ];
    const candidate = plan;
    const committed = await withPlanMutation(planId, async () => {
      const latest = await getPlan(planId);
      if (!latest || latest.features.length !== featureIndex || (latest.ideas ?? []).length !== ideas.length) return false;
      const membership = await getAccountState(user!.userId);
      if (!hasProFeatures(user, membership?.tier) || ideas.length >= IDEAS_PER_PLAN_LIMIT) return false;
      latest.features.push(candidate.features[featureIndex]);
      latest.ideas = candidate.ideas;
      await savePlan(latest, latest.userId ?? user!.userId);
      plan = latest;
      return true;
    });
    if (!committed) return NextResponse.json({ error: "The plan or membership changed. Refresh before adding this idea again." }, { status: 409 });
    const ipAfter = await getClientIp(request);
    await logSecurity("idea_submitted", { planId, phase, featureTitle: ideaFeature.title, used: plan.ideas.length }, { ip: ipAfter, userId: user!.userId });

    if (user) await recordAccountActivity(user.userId, "revision", "Idea added to the PRD", planId);
    return NextResponse.json({
      ok: true,
      idea: plan.ideas.at(-1),
      feature: { slug, title: ideaFeature.title, phase, tasksGenerated: assigned.length },
      used: plan.ideas.length,
      left: Math.max(0, ideaLimit - plan.ideas.length),
    });
  } catch (err) {
    console.error(`[ideas] konversi ide gagal untuk plan ${planId}:`, err);
    return NextResponse.json({ error: apiText("AI gagal mengolah ide. Coba lagi dengan kalimat lebih spesifik.") }, { status: 500 });
  } finally {
    await releaseGeneration(planId, "ideas", lease);
  }
}
