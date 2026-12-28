"use client";
import { uiText as ui, useUiLanguage } from "@/lib/ui-text";

import { useEffect, useState, useCallback, useRef, startTransition } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { Shell, Brand } from "@/components/brand";
import dynamic from "next/dynamic";

const PlanMap = dynamic(
  () => import("@/components/plan-map").then((mod) => mod.PlanMap),
  {
    ssr: false,
    loading: () => (
      <div className="flex h-full w-full items-center justify-center bg-[#070A0D]">
        <div className="flex items-center gap-2 font-mono text-xs text-white/40">
          <span className="size-2 animate-pulse rounded-full bg-[#74FA6A]" />
          <span>Rendering node graph...</span>
        </div>
      </div>
    ),
  }
);
import { AgentPromptModal } from "@/components/agent-modal";
import { IdeaChatPanel } from "@/components/idea-chat";
import { TaskBoard } from "@/components/task-board";
import { PrdView } from "@/components/prd-view";
import { ProjectSwitcher } from "@/components/project-switcher";
import type { Plan, Task } from "@/lib/types";
import { getCurrentUser } from "@/lib/current-user";
import { startProgressPolling } from "@/lib/progress-polling";

// Query param identitas fallback (dipakai server hanya di mode dev polos;
// di mode Supabase, session cookie yang menang). Sumber: session Supabase.
async function userQs(): Promise<string> {
  const u = await getCurrentUser();
  return u?.email ? `?userId=${encodeURIComponent(u.email)}` : "";
}

const statusMessages = [
  "Parsing sub-fitur dan menentukan layer...",
  "Menyusun dependency graph untuk fitur ini...",
  "Membuat task frontend, backend, dan QA...",
  "Memvalidasi urutan eksekusi task...",
];

const viewTabs = [
  { key: "struktur", label: "Roadmap" },
  { key: "prd", label: "PRD" },
  { key: "task", label: "Tasks" },
] as const;

type ViewKey = (typeof viewTabs)[number]["key"];

/** Banner jujur: bagian PRD ini template generik karena LLM gagal saat generate. */
function FallbackWarningBanner({ warnings }: { warnings?: string[] }) {
  useUiLanguage();
  if (!warnings || warnings.length === 0) return null;
  return (
    <div className="border-b border-amber-400/20 bg-amber-400/[.06] px-4 py-2 md:px-6">
      <p className="text-[11px] leading-relaxed text-amber-200/90">
        <span className="font-semibold">{ui("⚠ Catatan:")}</span> {warnings.join(" · ")}{ui(". Narasi lainnya tetap spesifik untuk project ini.")}</p>
    </div>
  );
}

function ViewTabs({ view, setView, pillId }: { view: ViewKey; setView: (v: ViewKey) => void; pillId: string }) {
  useUiLanguage();
  const reducedMotion = useReducedMotion();
  return (
    <div role="tablist" className="flex items-center gap-1 rounded-lg border border-white/[.06] bg-white/[.025] p-1">
      {viewTabs.map((t) => {
        const active = view === t.key;
        return (
          <motion.button
            key={t.key}
            role="tab"
            aria-selected={active}
            onClick={() => setView(t.key)}
            className={`relative flex min-w-[106px] items-center justify-center gap-1.5 rounded-xl px-4 py-2 text-[12.5px] font-semibold transition-colors duration-300 ${
              active ? "text-white" : "text-slate-400 hover:text-slate-100"
            }`}
          >
            {active && (
              <motion.span
                layoutId={pillId}
                className="absolute inset-0 rounded-md bg-white/10"
                transition={reducedMotion ? { duration: 0 } : { type: "spring", stiffness: 380, damping: 34 }}
              />
            )}
            <span className="relative z-10">{t.label}</span>
          </motion.button>
        );
      })}
    </div>
  );
}

export function PlanClient({ plan: initialPlan, tier = "free" }: { plan: Plan; tier?: "free" | "pro" }) {
  const language = useUiLanguage();
  const reducedMotion = useReducedMotion();
  const [tasksPaused, setTasksPaused] = useState(false);
  const [generationPaused, setGenerationPaused] = useState(false);
  const [retryingStructure, setRetryingStructure] = useState(false);
  const [plan, setPlan] = useState(initialPlan);
  const [liveTasks, setLiveTasks] = useState<Record<string, Task["status"]> | undefined>(undefined);
  const [showModal, setShowModal] = useState(false);
  const [showIdeas, setShowIdeas] = useState(false);
  const [view, setView] = useState<"struktur" | "prd" | "task">("struktur");
  const [statusIdx, setStatusIdx] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const lastPollSig = useRef("");
  const progressEtag = useRef<{ id: string; value: string } | null>(null);
  const progressInFlight = useRef(false);
  const genAllKickAt = useRef(0);
  const structureHydrated = useRef(initialPlan.features.length > 0);
  const generatingTasks = plan.status === "generating";
  const isPro = tier === "pro";

  const taskCount = plan.features.reduce((acc, f) => acc + f.subFeatures.reduce((a, sf) => a + sf.tasks.length, 0), 0);
  const doneCount = liveTasks
    ? Object.values(liveTasks).filter((s) => s === "done").length
    : plan.features.reduce((acc, f) => acc + f.subFeatures.reduce((a, sf) => a + sf.tasks.filter((t) => t.status === "done").length, 0), 0);

  const refreshPlan = useCallback(async (signal?: AbortSignal) => {
    if (progressInFlight.current || signal?.aborted) return true;
    progressInFlight.current = true;
    try {
      const etag = progressEtag.current?.id === plan.id ? progressEtag.current.value : undefined;
      const res = await fetch(`/api/plans/${plan.id}/progress${await userQs()}`, {
        signal, cache: "no-store", headers: etag ? { "If-None-Match": etag } : {},
      });
      if (res.status === 304) return true;
      if (!res.ok) return false;
      const data = await res.json();
      if (signal?.aborted) return true;
      const nextEtag = res.headers.get("etag");
      progressEtag.current = nextEtag ? { id: plan.id, value: nextEtag } : null;
      if (data.features) {
        if (!structureHydrated.current && data.features.length > 0) {
          const snapshot = await fetch(`/api/plans/${plan.id}${await userQs()}`, { signal, cache: "no-store" });
          if (!snapshot.ok) return false;
          const fullPlan: Plan = await snapshot.json();
          if (signal?.aborted || fullPlan.id !== plan.id) return false;
          structureHydrated.current = true;
          startTransition(() => setPlan(fullPlan));
        }
        const map: Record<string, Task["status"]> = {};
        for (const f of data.features) {
          for (const sf of f.subFeatures ?? []) {
            for (const t of sf.tasks ?? []) map[t.ref] = t.status;
          }
        }
        // Selama generating: kick generate-all ulang tiap 20 detik (baik saat
        // masih ada fase kosong maupun saat semua fase sudah terisi tapi status
        // belum sempat difinalisasi) agar tidak pernah perlu refresh manual.
        // Server idempoten: lease + skip fitur yang sudah berisi task.
        setTasksPaused(data.tasksPaused === true);
        if (data.status === "generating" && !data.tasksPaused && Date.now() - genAllKickAt.current > 20_000) {
          genAllKickAt.current = Date.now();
          fetch(`/api/plans/${plan.id}/generate-all${await userQs()}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "{}",
          }).catch(() => {});
        }
        // Skip polling yang isinya identik: tiap setState bikin objek plan baru,
        // dan PlanMap me-recreate node React Flow — node gak perlu di-reinit
        // kalau gak ada yang berubah (ini biang roadmap "muncul lalu hilang").
        // Sig mencakup status + seluruh isi fitur/task, jadi cukup sebagai penanda.
        setGenerationPaused(data.generationFailure?.paused === true);
        const sig = JSON.stringify({ s: data.status, f: data.features, failure: data.generationFailure });
        if (sig === lastPollSig.current) {
          return true;
        }
        lastPollSig.current = sig;
        // startTransition: polling bisa resolve pas React Flow lagi render
        // (komponen ForwardRef internal-nya) — tanpa ini muncul console error
        // "Cannot update a component while rendering a different component".
        startTransition(() => {
          setPlan((prev) => {
          const updated = { ...prev, status: data.status ?? prev.status };
          updated.features = updated.features.map((f) => {
            const serverF = data.features?.find((sf: { slug: string }) => sf.slug === f.slug);
            if (!serverF) return f;
            for (const serverSf of serverF.subFeatures ?? []) {
              for (const t of serverSf.tasks ?? []) map[t.ref] = t.status;
            }
            const serverSubs: {
              title: string;
              tujuan?: string;
              selesaiBila?: string[];
              tasks?: Pick<Task, "ref" | "title" | "layer" | "phase" | "page" | "status" | "deps" | "detail">[];
            }[] = serverF.subFeatures ?? [];
            return {
              ...f,
              subFeatures: [
                // Task baru dari server disuntikkan ke sub-fitur yang sudah ada:
                // inilah yang bikin task terisi satu per satu tanpa refresh.
                ...f.subFeatures.map((sf) => {
                  const serverSf = serverSubs.find((ssf) => ssf.title === sf.title);
                  if (!serverSf) return sf;
                  const existingRefs = new Set(sf.tasks.map((t) => t.ref));
                  const newTasks = (serverSf.tasks ?? []).filter((t: Task) => !existingRefs.has(t.ref));
                  if (newTasks.length === 0) return { ...sf, tasks: sf.tasks.map(t => ({ ...t, ...serverSf.tasks?.find(item => item.ref === t.ref) })) };
                  return {
                    ...sf,
                    tasks: [...sf.tasks, ...newTasks.map((t: Task) => ({
                      detail: t.detail, ref: t.ref, title: t.title, layer: t.layer, phase: t.phase,
                      page: t.page, deps: t.deps ?? [], status: t.status,
                      retryCount: 0, lastFailReason: null, failReason: null,
                      startedAt: null, completedAt: null,
                    }))],
                  };
                }),
                // Sub-fitur yang BELUM ada di state lokal (mis. fase "QA &
                // Integrasi" yang disuntikkan server saat semua fitur terisi)
                // ikut ditambahkan, bukan didiamkan sampai user refresh.
                ...serverSubs
                  .filter((ssf) => !f.subFeatures.some((sf) => sf.title === ssf.title))
                  .map((ssf) => ({
                    title: ssf.title,
                    tujuan: ssf.tujuan ?? "",
                    selesaiBila: ssf.selesaiBila ?? [],
                    tasks: (ssf.tasks ?? []).map((t: Task) => ({
                      detail: t.detail, ref: t.ref, title: t.title, layer: t.layer, phase: t.phase,
                      page: t.page, deps: t.deps ?? [], status: t.status,
                      retryCount: 0, lastFailReason: null, failReason: null,
                      startedAt: null, completedAt: null,
                    })),
                  })),
              ],
            };
          });
          // Fase baru dari server ikut ditambahkan: plan kerangka (asinkron)
          // awalnya kosong, lalu server menyuntikkan struktur lengkap — tanpa
          // ini fase-fasenya tidak pernah muncul sampai user refresh.
          for (const sf of data.features ?? []) {
            if (updated.features.some((f) => f.slug === sf.slug)) continue;
            updated.features.push({
              slug: sf.slug,
              title: sf.title,
              icon: "📦",
              description: sf.title,
              tujuan: sf.title,
              selesaiBila: [],
              status: "direncanakan" as const,
              subFeatures: (sf.subFeatures ?? []).map((ssf: { title: string; tujuan?: string; selesaiBila?: string[]; tasks?: Pick<Task, "ref" | "title" | "layer" | "phase" | "page" | "status" | "deps" | "detail">[] }) => ({
                title: ssf.title,
                tujuan: ssf.tujuan ?? "",
                selesaiBila: ssf.selesaiBila ?? [],
                tasks: (ssf.tasks ?? []).map((t) => ({
                  detail: t.detail, ref: t.ref, title: t.title, layer: t.layer, phase: t.phase,
                  page: t.page, deps: t.deps ?? [], status: t.status,
                  retryCount: 0, lastFailReason: null, failReason: null,
                  startedAt: null, completedAt: null,
                })),
              })),
            });
          }
          return updated;
        });
        });
        setLiveTasks(map);

      }
      return true;
    } catch { return false; }
    finally { progressInFlight.current = false; }
  }, [plan.id]);

  // Hapus struktur (fitur Pro). Target: fase, sub-fitur, atau task.
  // Server menolak bila plan sedang dikerjakan agent (409) atau Free (403).
  const removeStructure = useCallback(async (type: "feature" | "subfeature" | "task", params: Record<string, string>, label: string) => {
    if (!window.confirm(ui("Hapus {0}? Task di dalamnya ikut terhapus.", label))) return;
    try {
      const qs = new URLSearchParams({ type, ...params }).toString();
      const res = await fetch(`/api/plans/${plan.id}/structure?${qs}`, { method: "DELETE" });
      const data = await res.json();
      if (!res.ok) {
        setNotice(data.error ?? ui("Gagal menghapus struktur."));
        return;
      }
      setNotice(null);
      // Update optimis lokal, lalu sinkronkan penuh dari server.
      setPlan((prev) => ({
        ...prev,
        features: type === "feature"
          ? prev.features.filter((f) => f.slug !== params.slug)
          : prev.features.map((f) => type === "subfeature"
            ? { ...f, subFeatures: f.subFeatures.filter((sf) => sf.title !== params.title) }
            : { ...f, subFeatures: f.subFeatures.map((sf) => ({ ...sf, tasks: sf.tasks.filter((t) => t.ref !== params.ref) })) }),
      }));
      await refreshPlan();
    } catch {
      setNotice(ui("Gagal menghapus struktur. Coba lagi."));
    }
  }, [plan.id, refreshPlan]);

  useEffect(() => {
    if (plan.status !== "generating") {
      if (plan.status === "implementing" || plan.status === "done") {
        const doRefresh = async () => { await refreshPlan(); };
        doRefresh();
      }
      return;
    }

    let active = true;

    // Resume missing task batches when this project is open.
    const trigger = async () => {
      try {
        const res = await fetch(`/api/plans/${plan.id}/generate-all${await userQs()}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        });
        const data = await res.json().catch(() => null);
        if (data?.error) {
          console.warn(`[generate-all] error:`, data.error);
        }
      } catch (err) {
        console.warn(`[generate-all] failed:`, err);
      }
    };

    trigger();

    return () => { active = true; };
  }, []);

  useEffect(() => {
    if (plan.status !== "generating" && plan.status !== "implementing" && plan.status !== "done" && plan.status !== "ready") return;
    return startProgressPolling(plan.status, signal => refreshPlan(signal), {
      hidden: () => document.hidden,
      onVisibility: listener => {
        document.addEventListener("visibilitychange", listener);
        return () => document.removeEventListener("visibilitychange", listener);
      },
      schedule: (callback, delay) => { const timer = setTimeout(callback, delay); return () => clearTimeout(timer); },
    });
  }, [plan.id, plan.status, refreshPlan]);

  return (
    <Shell sidebar={false} brand={false}>
      <div className="border-b border-white/8">
        <div className="relative flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 py-2.5 md:flex-nowrap md:px-6">
          <div className="flex min-w-0 items-center gap-3">
            <Brand />
            <span className="h-4 w-px shrink-0 bg-white/10" aria-hidden="true" />
            <ProjectSwitcher currentId={plan.id} fallbackTitle={plan.title} />
          </div>

          <div className="absolute left-1/2 top-1/2 hidden -translate-x-1/2 -translate-y-1/2 md:block">
            <ViewTabs view={view} setView={setView} pillId="view-pill-desktop" />
          </div>

          <div className="flex shrink-0 items-center gap-2.5">
            {taskCount > 0 && (
              <span className="hidden font-mono text-[11px] tabular-nums text-white/30 lg:block">
                {doneCount}/{taskCount} task
              </span>
            )}
            <button
              className="landing-nav-button landing-nav-button-outline"
              onClick={() => setShowIdeas((v) => !v)}
              aria-pressed={showIdeas}
              title={ui("Your ideas")}
            >
              <span>{ui("Ide Kamu")}</span></button>
            <button className="landing-nav-button landing-nav-button-solid disabled:cursor-wait disabled:opacity-60" onClick={() => setShowModal(true)} disabled={generatingTasks}>
              <span>{generatingTasks ? ui("Menyusun task...") : ui("Mulai implementasi")}</span>
            </button>
          </div>

          <div className="flex w-full justify-center md:hidden">
            <ViewTabs view={view} setView={setView} pillId="view-pill-mobile" />
          </div>
        </div>
      </div>

      {tasksPaused && plan.status === "generating" && <div role="alert" className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 px-5 py-3 text-sm text-slate-300">
        <p>{language === "en" ? "AI couldn’t finish the tasks. Your PRD and completed phases are saved." : "AI belum bisa menyelesaikan task. PRD dan fase yang selesai sudah tersimpan."}</p>
        <button disabled={retryingStructure} className="rounded-md border border-white/20 px-4 py-2 text-white disabled:opacity-50" onClick={async () => {
          setRetryingStructure(true);
          try {
            const response = await fetch(`/api/plans/${plan.id}/generate-all${await userQs()}`, { method: "POST", headers: { "x-resume-tasks": "1" } });
            if (!response.ok) throw new Error();
            genAllKickAt.current = Date.now();
          } catch {
            setNotice(language === "en" ? "Couldn’t restart tasks. Try again later." : "Task belum bisa dilanjutkan. Coba lagi nanti.");
          } finally { setRetryingStructure(false); }
        }}>{language === "en" ? "Retry unfinished tasks" : "Coba lagi task yang tersisa"}</button>
      </div>}
      {generationPaused && <div role="alert" className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 px-5 py-3 text-sm text-slate-300">
        <p>{language === "en" ? "Generation paused. Accepted sections are saved and your allowance was restored." : "Pembuatan terhenti. Bagian yang selesai tersimpan dan kuota sudah dikembalikan."}</p>
        <button disabled={retryingStructure} className="rounded-md border border-white/20 px-4 py-2 text-white disabled:opacity-50" onClick={async () => {
          setRetryingStructure(true);
          try { const response = await fetch(`/api/plans/${plan.id}/retry-generation${await userQs()}`, { method: "POST" }); const result = await response.json(); if (!response.ok) { setNotice(result.error ?? "Please try again later."); return; } setGenerationPaused(false); }
          finally { setRetryingStructure(false); }
        }}>{retryingStructure ? (language === "en" ? "Resuming…" : "Melanjutkan…") : (language === "en" ? "Resume saved plan" : "Lanjutkan plan tersimpan")}</button>
      </div>}
      <FallbackWarningBanner warnings={plan.warnings} />
      <AnimatePresence>
        {showIdeas && <IdeaChatPanel planId={plan.id} isPro={isPro} open={showIdeas} onClose={() => setShowIdeas(false)} />}
      </AnimatePresence>
      {notice && (
        <div className="border-b border-rose-400/20 bg-rose-400/[.06] px-4 py-2 md:px-6">
          <p className="text-[11px] leading-relaxed text-rose-200/90">
            <span className="font-semibold">✕</span> {notice}{" "}
            {!isPro && <a href="/pricing" className="underline hover:text-white">{ui("Upgrade ke Pro")}</a>}
          </p>
        </div>
      )}

      <motion.div key={view} initial={reducedMotion ? false : { opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: reducedMotion ? 0 : 0.2, ease: "easeOut" }} className="min-w-0 flex-1">
        {view === "struktur" && <PlanMap plan={plan} liveTasks={liveTasks} isPro={isPro} onRemoveStructure={removeStructure} />}
        {view === "prd" && <PrdView plan={plan} />}
        {view === "task" && <TaskBoard plan={plan} liveTasks={liveTasks} isPro={isPro} onRemoveTask={(ref, label) => removeStructure("task", { ref }, label)} />}
      </motion.div>

      {showModal && <AgentPromptModal planId={plan.id} onClose={() => setShowModal(false)} />}
    </Shell>
  );
}
