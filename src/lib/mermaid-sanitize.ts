/**
 * Defense-in-depth SVG sanitizer for Mermaid diagram output before injecting
 * into DOM via dangerouslySetInnerHTML. Protects browser and admin sessions
 * even if upstream Mermaid/DOMPurify has an unpatched bypass.
 */
export function sanitizeMermaidSvg(rawSvg: string): string {
  if (typeof rawSvg !== "string") return "";
  const trimmed = rawSvg.trim();
  if (!trimmed || !/<svg[\s>]/i.test(trimmed)) return "";

  let safe = trimmed;

  // 1. Remove active/executable elements and their subtrees.
  safe = safe.replace(
    /<\s*(script|iframe|object|embed|applet|meta|base|link|form|audio|video)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi,
    "",
  );
  safe = safe.replace(
    /<\s*(script|iframe|object|embed|applet|meta|base|link|form|input|textarea|button)\b[^>]*\/?\s*>/gi,
    "",
  );

  // 2. Strip inline DOM event handlers (onload, onerror, onclick, onmouseover, etc.).
  safe = safe.replace(/\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)/gi, "");

  // 3. Neutralize dangerous URI schemes inside href, xlink:href, src, action, formaction.
  safe = safe.replace(
    /\s+(href|xlink:href|src|action|formaction)\s*=\s*(?:"\s*(?:javascript|vbscript|data\s*:\s*text\/html|data\s*:\s*image\/svg\+xml)[^"]*"|'\s*(?:javascript|vbscript|data\s*:\s*text\/html|data\s*:\s*image\/svg\+xml)[^']*'|(?:\s*(?:javascript|vbscript|data:text\/html|data:image\/svg\+xml)[^\s>]*))/gi,
    "",
  );

  // 4. Neutralize CSS @import and javascript: inside url(...).
  safe = safe.replace(/@import\b[^;{}]*;?/gi, "");
  safe = safe.replace(/url\s*\(\s*['"]?\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^)]*\)/gi, "none");

  return safe;
}
