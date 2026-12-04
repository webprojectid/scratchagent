"use client";

import { memo, useEffect, useState } from "react";
import { BaseEdge, Handle, Position, getBezierPath, type EdgeProps } from "@xyflow/react";
import { uiText as ui, useUiLanguage } from "@/lib/ui-text";
import type { Feature, Task } from "@/lib/types";
import { getProjectIdentity } from "@/lib/project-identity";
import { projectStockIcons } from "@/lib/phase-icons";
import { PhaseIcon, StockIcon } from "./stock-icon";
import styles from "./plan-map.module.css";

const SKELETON_WIDTHS = ["78%", "64%", "72%"] as const;

export type MapNodeData = {
  kind: "root" | "feature" | "sub-features" | "tasks";
  label: string;
  feature?: Feature;
  items?: { label: string; status?: Task["status"]; ref?: string }[];
  onTaskSelect?: (ref: string) => void;
  onOpen?: () => void;
  total?: number;
  phase?: number;
  done?: number;
  generating?: boolean;
  generatingState?: "active" | "queued" | "ready";
};

function TaskListNode({ data, selected, target }: { data: MapNodeData; selected?: boolean; target: React.ReactNode }) {
  const language = useUiLanguage();
  const items = data.items?.slice(0, 3) ?? [];
  const total = data.total ?? items.length;
  // Mount with all rows visible for already-populated plans; start at 0 when waiting on live generation
  // so arriving tasks glide in smoothly one by one instead of snapping in all at once.
  const [revealedCount, setRevealedCount] = useState<number>(() => (items.length > 0 ? items.length : 0));
  const [animatedArrival, setAnimatedArrival] = useState(false);

  useEffect(() => {
    if (items.length <= revealedCount) return;
    const delay = revealedCount === 0 ? 120 : 280;
    const timer = window.setTimeout(() => {
      setAnimatedArrival(true);
      setRevealedCount((prev) => Math.min(items.length, prev + 1));
    }, delay);
    return () => window.clearTimeout(timer);
  }, [items.length, revealedCount]);

  const shownCount = Math.min(revealedCount, items.length);
  const visibleItems = items.slice(0, shownCount);
  const isWaiting = items.length === 0 && Boolean(data.generating);
  const isRevealing = shownCount < items.length;
  const skeletonSlots = isWaiting ? 3 : isRevealing ? Math.max(0, items.length - shownCount) : 0;
  const isActiveGen = data.generatingState === "active";
  const isQueuedGen = data.generatingState === "queued";
  const displayedTotal = isRevealing ? shownCount : total;
  const selectedClass = selected ? styles.selected : "";
  const stateClass = isWaiting
    ? isActiveGen
      ? styles.cardGenerating
      : isQueuedGen
        ? styles.cardQueued
        : ""
    : "";

  return (
    <div className={`${styles.card} ${styles.list} ${stateClass} ${selectedClass}`} data-map-kind="tasks" data-generating-state={data.generatingState ?? "ready"}>
      {target}
      <div className={styles.listHeader}>
        <span className={styles.listLabel}><StockIcon name="list-check" size={11} />Tasks</span>
        {isWaiting ? (
          <span className={isActiveGen ? styles.liveBadge : styles.queuedBadge}>
            {isActiveGen && <span className={styles.livePulseDot} aria-hidden="true" />}
            {isActiveGen
              ? language === "en" ? "Generating…" : "Menyusun…"
              : language === "en" ? "Waiting…" : "Menunggu…"}
          </span>
        ) : (
          <span className={styles.counts}>{data.done ?? 0}/{displayedTotal}</span>
        )}
      </div>
      <div className={styles.items}>
        {visibleItems.map((item, index) => (
          <button
            type="button"
            key={`${item.ref ?? item.label}-${index}`}
            title={item.label}
            className={`${styles.item} ${animatedArrival ? styles.itemArriving : ""}`}
            onClick={(event) => {
              event.stopPropagation();
              if (item.ref) data.onTaskSelect?.(item.ref);
            }}
          >
            {item.status === "done" ? <StockIcon name="check" size={10} className="text-[#74FA6A]" /> : <span className={`${styles.statusDot} ${item.status === "in_progress" ? styles.activeDot : ""}`} />}
            <span className={`${styles.itemText} ${item.status === "done" ? styles.done : ""}`}>{item.label}</span>
          </button>
        ))}
        {Array.from({ length: skeletonSlots }, (_, idx) => {
          const slotIndex = visibleItems.length + idx;
          return (
            <div
              key={`skeleton-${slotIndex}`}
              aria-hidden="true"
              className={`${styles.skeletonRow} ${isActiveGen || isRevealing ? styles.skeletonRowActive : ""}`}
              style={{ animationDelay: `${idx * 180}ms` }}
            >
              <span className={styles.skeletonDot} />
              <span className={styles.skeletonBar} style={{ width: SKELETON_WIDTHS[slotIndex % SKELETON_WIDTHS.length] }} />
            </div>
          );
        })}
        {!visibleItems.length && !skeletonSlots && (
          <p className={styles.empty}>{language === "en" ? "No items yet" : "Belum ada item"}</p>
        )}
      </div>
      {isWaiting ? (
        <span className={styles.viewAllMuted}>
          {isActiveGen
            ? language === "en" ? "Building tasks…" : "Menyusun task…"
            : language === "en" ? "Queued next" : "Antre berikutnya"}
        </span>
      ) : (
        <button type="button" className={styles.viewAll} onClick={event => { event.stopPropagation(); data.onOpen?.(); }}>{ui("Lihat semua (")}{displayedTotal})</button>
      )}
    </div>
  );
}

function RoadmapNode({ data, selected }: { data: MapNodeData; selected?: boolean }) {
  const language = useUiLanguage();
  const target = <Handle type="target" position={Position.Left} className={styles.handle} />;
  const source = <Handle type="source" position={Position.Right} className={`${styles.handle} ${data.kind === "root" ? styles.rootHandle : ""}`} />;
  const selectedClass = selected ? styles.selected : "";

  if (data.kind === "root") return <div className={`${styles.card} ${styles.root}`} data-map-kind="root">
    {source}
    <div className={styles.titleRow}>
      <StockIcon name={projectStockIcons[getProjectIdentity({ id: data.label, title: data.label }).icon]} size={20} />
      <strong className={styles.title} title={data.label}>{data.label}</strong>
    </div>
    <p className={styles.caption}>{ui("Perencanaan")}</p>
  </div>;

  if (data.kind === "feature") {
    const status = data.feature?.status ?? "direncanakan";
    return <div className={`${styles.card} ${styles.phase} ${selectedClass}`} data-map-kind="feature" data-phase={data.phase}>
      {target}{source}
      <span className={styles.phaseLabel}>{ui("Fase")} {String(data.phase ?? 0).padStart(2, "0")}</span>
      <div className={styles.titleRow}>
        <PhaseIcon phase={data.feature ?? { title: data.label }} size={18} />
        <strong className={styles.title} title={data.label}>{data.label}</strong>
      </div>
      <div className={styles.phaseMeta}>
        <span className={styles.status}><span className={`${styles.statusDot} ${status !== "direncanakan" ? styles.activeDot : ""}`} />{ui({ direncanakan: "Planned", berjalan: "In progress", selesai: "Done" }[status])}</span>
        <span className={styles.counts}>{data.done ?? 0}/{data.total ?? 0}</span>
      </div>
    </div>;
  }

  if (data.kind === "tasks") {
    return <TaskListNode data={data} selected={selected} target={target} />;
  }

  const items = data.items?.slice(0, 3) ?? [];
  return <div className={`${styles.card} ${styles.list} ${selectedClass}`} data-map-kind={data.kind}>
    {target}{source}
    <div className={styles.listHeader}>
      <span className={styles.listLabel}><StockIcon name="sitemap" size={11} />{ui("Sub fitur")}</span>
      <span className={styles.counts}>{data.done ?? 0}/{data.total ?? 0}</span>
    </div>
    <div className={styles.items}>
      {items.map((item, index) => <button type="button" key={`${item.ref ?? item.label}-${index}`} title={item.label} className={styles.item}>
        {item.status === "done" ? <StockIcon name="check" size={10} className="text-[#74FA6A]" /> : <span className={`${styles.statusDot} ${item.status === "in_progress" ? styles.activeDot : ""}`} />}
        <span className={`${styles.itemText} ${item.status === "done" ? styles.done : ""}`}>{item.label}</span>
      </button>)}
      {!items.length && <p className={styles.empty}>{language === "en" ? "No items yet" : "Belum ada item"}</p>}
    </div>
    <button type="button" className={styles.viewAll} onClick={event => { event.stopPropagation(); data.onOpen?.(); }}>{ui("Lihat semua (")}{data.total ?? 0})</button>
  </div>;
}

const RoadmapEdge = memo(function RoadmapEdge({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, style }: EdgeProps) {
  const [path] = getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, curvature: 0.35 });
  return <BaseEdge path={path} style={{ ...style, strokeWidth: 1.25 }} interactionWidth={12} />;
});

export const roadmapNodeTypes = { mapNode: RoadmapNode };
export const roadmapEdgeTypes = { flow: RoadmapEdge };
