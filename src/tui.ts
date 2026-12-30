/**
 * Minimal bordered-panel TUI helpers — zero dependencies, pure box-drawing
 * characters + ANSI colors. Panels render like:
 *
 *   ┌──────────────────────────────┐
 *   │  Title                       │
 *   │  body line                   │
 *   └──────────────────────────────┘
 *
 * On non-TTY output (pipes, NO_COLOR, --json) colors drop out and the
 * box still renders, so scripts keep readable plain text.
 */

const PLAIN = !process.stdout.isTTY || Boolean(process.env.NO_COLOR);
const paint = (code: string, s: string) => (PLAIN ? s : `\x1b[${code}m${s}\x1b[0m`);

/** Visible width of a string, ignoring ANSI escape sequences. */
export function visibleWidth(s: string): number {
  return s.replace(/\x1b\[[0-9;]*m/g, "").length;
}

function padEnd(s: string, w: number): string {
  const gap = w - visibleWidth(s);
  return gap > 0 ? s + " ".repeat(gap) : s;
}

/** Greedy word-wrap at a visible width; preserves explicit newlines. */
export function wrapText(text: string, width: number): string[] {
  const out: string[] = [];
  for (const raw of text.split("\n")) {
    const words = raw.split(/\s+/).filter(Boolean);
    if (!words.length) { out.push(""); continue; }
    let line = "";
    for (const w of words) {
      if (line && visibleWidth(line) + 1 + w.length > width) { out.push(line); line = w; }
      else line = line ? `${line} ${w}` : w;
    }
    if (line) out.push(line);
  }
  return out;
}

export interface PanelOptions {
  /** Title drawn centered on the top border. */
  title?: string;
  /** Fixed inner width (default: widest line). Capped by terminal width. */
  width?: number;
  /** Border color: "magenta" (wizard), "cyan" (session), "green", "dim". */
  color?: "magenta" | "cyan" | "green" | "yellow" | "dim";
  /** "single" (┌─┐) or "double" (╔═╗). */
  style?: "single" | "double";
}

const COLOR_CODES: Record<NonNullable<PanelOptions["color"]>, string> = {
  magenta: "35", cyan: "36", green: "32", yellow: "33", dim: "2",
};
const BORDERS = {
  single: { tl: "┌", tr: "┐", bl: "└", br: "┘", h: "─", v: "│" },
  double: { tl: "╔", tr: "╗", bl: "╚", br: "╝", h: "═", v: "║" },
} as const;

/**
 * Render a bordered panel. `lines` may contain ANSI colors; they are
 * preserved and the padding accounts for escape sequences.
 */
export function panel(lines: string[], opts: PanelOptions = {}): string {
  const b = BORDERS[opts.style ?? "single"];
  const color = opts.color ? COLOR_CODES[opts.color] : undefined;
  const wrap = (s: string) => (color ? paint(color, s) : s);
  const termW = process.stdout.columns && process.stdout.columns > 20 ? process.stdout.columns : 80;
  const maxInner = Math.max(10, Math.min(opts.width ?? 72, termW - 4));
  const body: string[] = [];
  for (const l of lines) {
    if (l === "") body.push("");
    // Lines with intentional internal spacing (kvCard columns) must not be
    // reflowed — wrapText would collapse the padding. Only wrap when the
    // line overflows the inner width and has no multi-space runs.
    else if (visibleWidth(l) > maxInner && !/  /.test(l)) body.push(...wrapText(l, maxInner));
    else body.push(l);
  }
  const inner = Math.max(1, ...body.map(visibleWidth));
  const h = b.h.repeat(inner + 2);
  let top = `${b.tl}${h}${b.tr}`;
  if (opts.title) {
    const t = ` ${opts.title} `;
    if (visibleWidth(t) < inner + 2) {
      const left = Math.floor((inner + 2 - visibleWidth(t)) / 2);
      const right = inner + 2 - visibleWidth(t) - left;
      top = `${b.tl}${b.h.repeat(left)}${t}${b.h.repeat(right)}${b.tr}`;
    }
  }
  const rows = body.map((l) => `${b.v} ${padEnd(l, inner)} ${b.v}`);
  return [top, ...rows, `${b.bl}${h}${b.br}`].map(wrap).join("\n");
}

/** A horizontal rule, optionally with a centered label. */
export function rule(label?: string, width?: number): string {
  const w = Math.max(10, Math.min(width ?? 60, (process.stdout.columns || 80) - 2));
  if (!label) return "─".repeat(w);
  const t = ` ${label} `;
  if (visibleWidth(t) >= w - 2) return "─".repeat(w);
  const left = Math.floor((w - visibleWidth(t)) / 2);
  return "─".repeat(left) + t + "─".repeat(w - visibleWidth(t) - left);
}

/** Boxed key/value card — one `  key  value` row per entry. */
export function kvCard(title: string, rows: [string, string][], opts: Omit<PanelOptions, "title"> = {}): string {
  const keyW = Math.max(...rows.map(([k]) => visibleWidth(k)));
  const lines = rows.map(([k, v]) => `  ${padEnd(k, keyW)}  ${v}`);
  return panel(lines, { ...opts, title });
}
