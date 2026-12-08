/**
 * Rolling per-provider step statistics: how long model calls take and how
 * fast tokens stream. Used to make slow providers legible ("step 12 · ~85s")
 * instead of looking hung. In-memory only — resets on restart, which is fine.
 */

interface StepSample {
  ms: number;
  inTok: number;
  outTok: number;
}

const MAX_SAMPLES = 30;
const stats = new Map<string, StepSample[]>();

export function recordStep(key: string, ms: number, inTok: number, outTok: number): void {
  if (!Number.isFinite(ms) || ms <= 0) return;
  const arr = stats.get(key) ?? [];
  arr.push({ ms, inTok: Math.max(0, inTok), outTok: Math.max(0, outTok) });
  if (arr.length > MAX_SAMPLES) arr.shift();
  stats.set(key, arr);
}

export interface StepEstimate {
  avgMs: number;
  avgTps: number;
  samples: number;
}

/** Average step duration and output tokens/sec for a provider key; null until we have data. */
export function stepEstimate(key: string): StepEstimate | null {
  const arr = stats.get(key);
  if (!arr?.length) return null;
  let ms = 0, tps = 0, n = 0;
  for (const s of arr) {
    ms += s.ms;
    if (s.ms > 500 && s.outTok > 0) { tps += s.outTok / (s.ms / 1000); n++; }
  }
  return { avgMs: ms / arr.length, avgTps: n ? tps / n : 0, samples: arr.length };
}
