"use client";

import type { CSSProperties } from "react";
import dynamic from "next/dynamic";
import { usePathname } from "next/navigation";
import styles from "./site-background.module.css";

const ChromeArcs = dynamic(
  () => import("@/components/ui/chrome-arcs").then((mod) => mod.ChromeArcs),
  { ssr: false },
);

const arcsStyle: CSSProperties = {
  position: "fixed",
  inset: 0,
  zIndex: 0,
  pointerEvents: "none",
  background: "transparent",
  opacity: 0.68,
};

/** Persistent ChromeArcs canvas for the planning and generation routes. Renders an
 *  instant zero-JS CSS backdrop on first paint while lazy-loading WebGL off the
 *  critical hydration path, and stays mounted across /new -> /generate transitions. */
export function SiteBackground() {
  const pathname = usePathname();
  const active = pathname === "/new" || pathname.startsWith("/new/") || pathname === "/generate" || pathname.startsWith("/generate/");
  if (!active) return null;

  return (
    <>
      <div className={styles.instantBackdrop} aria-hidden="true" />
      <ChromeArcs
        aria-hidden="true"
        interactive={false}
        speed={0.2}
        intensity={0.45}
        style={arcsStyle}
      />
      <div className={styles.scrim} aria-hidden="true" />
    </>
  );
}
