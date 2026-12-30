/** Lightweight markdown -> ANSI renderer for terminal output. Streams line-by-line. */

/** Characters models emit that render as boxes/control pictures on terminals
 *  without full Unicode font coverage (non-breaking hyphens, zero-width
 *  spaces, smart quotes that some fonts lack glyphs for). Normalize to ASCII
 *  lookalikes before display — never applied to file/tool data, only the
 *  agent's streamed reply text. */
const TERM_FIX: Record<string, string> = {
  "‐": "-", "‑": "-", "‒": "-", "–": "-", "—": "-", "―": "-",
  "‘": "'", "’": "'", "‚": "'", "‛": "'",
  "“": '"', "”": '"', "„": '"', "‟": '"',
  "…": "...", " ": " ", " ": " ",
  "­": "", "​": "", "‌": "", "‍": "", "⁠": "", "﻿": "",
  "￼": "", "�": "",
};
const TERM_FIX_RE = new RegExp(`[${Object.keys(TERM_FIX).join("")}]`, "g");
function normalizeTerm(s: string): string {
  return s.includes("‐") || /[\u2010-\u2015\u2018-\u201D\u2026\u00A0\u00AD\u200B-\u200D\u2060\uFEFF\uFFFC\uFFFD]/.test(s)
    ? s.replace(TERM_FIX_RE, (c) => TERM_FIX[c] ?? c)
    : s;
}

const A = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  italic: "\x1b[3m",
  cyan: "\x1b[36m",
  yellow: "\x1b[33m",
  green: "\x1b[32m",
};

function renderInline(line: string): string {
  // Split out inline code first so the markdown rules can't touch its
  // contents. (No NUL-byte placeholders: rendered text can end up in
  // provider prompts, and some backends reject NUL bytes outright.)
  const parts = line.split(/(`[^`\n]+`)/g);
  return parts.map((part, i) => {
    if (i % 2 === 1) return `${A.cyan}\`${part.slice(1, -1)}\`${A.reset}`;
    return part
      .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, `${A.dim}[img: $1] ($2)${A.reset}`)
      .replace(/\*\*([^*\n]+)\*\*/g, `${A.bold}$1${A.reset}`)
      .replace(/__([^_\n]+)__/g, `${A.bold}$1${A.reset}`)
      .replace(/(^|\W)\*([^*\n]+)\*/g, `$1${A.italic}$2${A.reset}`)
      .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, `$1 ${A.dim}($2)${A.reset}`)
      .replace(/~~([^~\n]+)~~/g, `${A.dim}$1${A.reset}`);
  }).join("");
}

function renderLine(line: string): string {
  const t = line.trim();
  if (!t) return "";
  if (/^#{1,6}\s/.test(t)) {
    const level = t.match(/^#+/)![0].length;
    const text = t.replace(/^#{1,6}\s*/, "");
    const color = level <= 2 ? A.cyan : level === 3 ? A.green : A.dim;
    return `${A.bold}${color}${text}${A.reset}`;
  }
  if (/^[-*_]{3,}\s*$/.test(t)) return `${A.dim}${"─".repeat(Math.min(60, line.length))}${A.reset}`;
  if (/^>\s?/.test(t)) return `${A.dim}${t}${A.reset}`;
  if (/^\s*\|.*\|\s*$/.test(t)) {
    // table row: dim the separator rows, keep cells readable
    if (/^\s*\|[\s\-:|]+\|\s*$/.test(t)) return `${A.dim}${line}${A.reset}`;
    return renderInline(line);
  }
  if (/^\s*[-*+]\s/.test(t)) return renderInline(line.replace(/^(\s*[-*+])\s/, `$1 ${A.dim}•${A.reset} `));
  if (/^\s*\d+[.)]\s/.test(t)) return renderInline(line);
  return renderInline(line);
}

export class MarkdownRenderer {
  private pending = "";
  private inFence = false;
  private fenceBuf: string[] = [];
  private tableBuffer: string[] = [];
  private inTable = false;

  /** Feed a text delta; returns ANSI text safe to print now. */
  push(delta: string): string {
    this.pending += normalizeTerm(delta);
    return this.drain(false);
  }

  /** Flush remaining buffered text at end of turn. */
  flush(): string {
    // Ensure any pending table is flushed
    if (this.inTable) {
      const tbl = this.flushTable();
      this.inTable = false;
      return tbl + this.drain(true);
    }
    return this.drain(true);
  }

  private drain(final: boolean): string {
    let out = "";
    for (;;) {
      const nl = this.pending.indexOf("\n");
      if (nl < 0) break;
      const line = this.pending.slice(0, nl);
      this.pending = this.pending.slice(nl + 1);
      out += this.emitLine(line) + "\n";
    }
    if (final && this.pending) {
      // If the pending text contains a table, flush it first
      if (this.inTable) {
        out += this.flushTable();
        this.inTable = false;
      }
      out += this.emitLine(this.pending) + (this.pending.endsWith("\n") ? "" : "\n");
      this.pending = "";
    }
    return out;
  }

  private emitLine(line: string): string {
    // Handle code fences
    if (line.trimStart().startsWith("```")) {
      if (!this.inFence) {
        this.inFence = true;
        const lang = line.trim().slice(3).trim();
        return `${A.dim}\`\`\`${lang}${A.reset}`;
      }
      this.inFence = false;
      return `${A.dim}\`\`\`${A.reset}`;
    }
    if (this.inFence) return line; // code content verbatim

    // Detect table rows: leading pipe required; trailing pipe optional
    // (models often emit `| a | b` without the closing pipe).
    const trimmed = line.trim();
    const isTableRow = trimmed.startsWith("|");
    if (isTableRow) {
      this.tableBuffer.push(line);
      this.inTable = true;
      return ""; // suppress output until table closed
    }
    // Flush any pending table before normal rendering
    if (this.inTable) {
      const tbl = this.flushTable();
      this.inTable = false;
      return tbl + renderLine(line);
    }
    return renderLine(line);
  }

  /** Render accumulated table buffer into a formatted ASCII table */
  private flushTable(): string {
    if (!this.tableBuffer.length) return "";
    const rows = this.tableBuffer.map((r) => {
      // split on |, drop the empty edge cells from outer pipes (either may be missing)
      const cells = r.split("|").map((c) => c.trim());
      if (cells[0] === "") cells.shift();
      if (cells[cells.length - 1] === "") cells.pop();
      return cells;
    });
    const widths: number[] = [];
    for (let c = 0; c < rows[0].length; c++) {
      let max = 0;
      for (const r of rows) {
        const w = r[c]?.length ?? 0;
        if (w > max) max = w;
      }
      widths.push(max);
    }
    const formatRow = (row: string[]) => {
      let out = "|";
      for (let i = 0; i < row.length; i++) {
        const cell = row[i] ?? "";
        out += " " + cell.padEnd(widths[i]) + " |";
      }
      return out;
    };
    let out = "";
    for (let i = 0; i < rows.length; i++) {
      // header separator row special handling
      const isSep = rows[i].every((c) => /^:?-+:?$/.test(c));
      if (isSep) {
        out += "|";
        for (let j = 0; j < widths.length; j++) {
          out += " " + '-'.repeat(widths[j]) + " |";
        }
        out += "\n";
      } else {
        out += formatRow(rows[i]) + "\n";
      }
    }
    this.tableBuffer = [];
    return out;
  }
}
