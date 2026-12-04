export interface GenerationProgressSnapshot {
  activeStage?: string | null;
  completedSections?: string[];
  completedCount?: number;
  tier?: "free" | "pro";
}

export interface ProgressWindow {
  /** Minimum real percentage warranted by completed backend checkpoints. */
  floor: number;
  /** Soft asymptotic ceiling for the currently executing wave/stage. */
  ceiling: number;
  /** Carousel/description stage indices (0..9) relevant while this wave runs. */
  stageIndices: number[];
  /** Time constant (ms) controlling how gently progress glides toward ceiling. */
  tauMs: number;
}

/**
 * Map real backend checkpoint state to a monotonic progress window `[floor, ceiling]`
 * and the matching stage captions so the progress bar glides smoothly without
 * freezing at 10% for a minute or jumping backwards.
 */
export function resolveProgressWindow(
  progress: GenerationProgressSnapshot | null | undefined,
  done: boolean,
): ProgressWindow {
  if (done) {
    return { floor: 100, ceiling: 100, stageIndices: [9], tauMs: 250 };
  }

  const tier = progress?.tier === "pro" ? "pro" : "free";
  const stage = progress?.activeStage ?? null;
  const completed = progress?.completedSections ?? [];
  const count = Math.max(progress?.completedCount ?? 0, completed.length);

  if (tier === "pro") {
    // Pro runs 4 waves:
    // Wave 1: discovery (1 section) -> 6..22%
    // Wave 2: outline (1 section) -> 22..38%
    // Wave 3: 4-5 parallel subfeatures batches -> 38..68%
    // Wave 4: architecture + database + requirements (3 sections) -> 68..95%
    // Optional Wave 5: review -> 93..98%
    const hasDiscovery = completed.includes("discovery") || count >= 1;
    const hasOutline = completed.includes("outline") || count >= 2;
    const subDone = completed.filter((s) => s === "subfeatures").length;
    const wave4Done = completed.filter((s) => s === "architecture" || s === "database" || s === "requirements").length;

    if (stage === "review" || wave4Done >= 3) {
      return { floor: 93, ceiling: 98, stageIndices: [8, 9], tauMs: 28_000 };
    }
    if (
      stage === "architecture" ||
      stage === "database" ||
      stage === "requirements" ||
      stage === "diagram" ||
      wave4Done > 0
    ) {
      const floor = Math.min(91, 68 + wave4Done * 8);
      const stageIndices =
        stage === "database" || stage === "diagram"
          ? [6, 7, 8, 9]
          : stage === "requirements"
            ? [7, 8, 9]
            : [5, 6, 7, 8, 9];
      return { floor, ceiling: 96, stageIndices, tauMs: 42_000 };
    }
    if (stage === "subfeatures" || hasOutline || subDone > 0) {
      const floor = Math.min(66, 38 + subDone * 6);
      return { floor, ceiling: 69, stageIndices: [3, 4], tauMs: 45_000 };
    }
    if (stage === "outline" || hasDiscovery) {
      return { floor: 22, ceiling: 39, stageIndices: [2, 4], tauMs: 36_000 };
    }
    return { floor: 6, ceiling: 23, stageIndices: [0, 1], tauMs: 32_000 };
  }

  // Free fast mode runs 2 parallel waves:
  // Wave 1: discovery + subfeatures (2 sections) -> 6..46%
  // Wave 2: architecture + database + requirements (3 sections) -> 46..96%
  const wave1Done = completed.filter((s) => s === "discovery" || s === "outline" || s === "subfeatures").length;
  const wave2Done = completed.filter((s) => s === "architecture" || s === "database" || s === "requirements").length;

  if (stage === "review" || wave2Done >= 3) {
    return { floor: 92, ceiling: 97, stageIndices: [8, 9], tauMs: 20_000 };
  }
  if (
    stage === "architecture" ||
    stage === "database" ||
    stage === "requirements" ||
    stage === "diagram" ||
    wave2Done > 0 ||
    count >= 2
  ) {
    const floor = Math.min(90, 48 + wave2Done * 14);
    const stageIndices =
      stage === "database" || stage === "diagram"
        ? [6, 7, 8, 9]
        : stage === "requirements"
          ? [7, 8, 9]
          : [5, 6, 7, 8, 9];
    return { floor, ceiling: 96, stageIndices, tauMs: 36_000 };
  }
  if (stage === "subfeatures" || wave1Done >= 1) {
    return { floor: 24, ceiling: 48, stageIndices: [2, 3, 4], tauMs: 28_000 };
  }
  return { floor: 6, ceiling: 45, stageIndices: [0, 1, 2, 3], tauMs: 30_000 };
}

/**
 * Asymptotically ease progress inside `[floor, ceiling]` so the bar never freezes
 * and never overshoots its active stage ceiling before real completion arrives.
 */
export function computeSmoothProgress(
  previousPct: number,
  window: ProgressWindow,
  stageElapsedMs: number,
): number {
  if (window.floor >= 100) return 100;
  const safeElapsed = Math.max(0, stageElapsedMs);
  const ratio = 1 - Math.exp(-safeElapsed / Math.max(1_000, window.tauMs));
  const raw = window.floor + (window.ceiling - window.floor) * ratio;
  const clamped = Math.min(window.ceiling, Math.max(window.floor, raw));
  return Math.max(previousPct, clamped);
}

/**
 * Derive the displayed stage index (0..totalStages-1) monotonically from the
 * smooth progress percentage so the carousel step ("1 of 10" .. "10 of 10")
 * stays synchronized with the progress bar and can NEVER move backward when
 * parallel backend workers finish out of order.
 */
export function resolveMonotonicStageIndex(
  previousStage: number,
  effectivePct: number,
  totalStages: number,
  done: boolean,
): number {
  if (totalStages <= 1) return 0;
  if (done) return totalStages - 1;
  const normalized = Math.max(0, Math.min(99.9, effectivePct));
  const candidate = Math.min(totalStages - 1, Math.max(0, Math.floor((normalized / 100) * totalStages)));
  return Math.max(Math.max(0, Math.min(totalStages - 1, previousStage)), candidate);
}

export function formatElapsedTime(elapsedMs: number): string {
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}
