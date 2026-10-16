/**
 * Anchors pin a comment to file content rather than to a diff position, so a
 * thread follows its line while the unstaged diff changes underneath it and
 * survives the change being committed.
 */

export type Side = 'new' | 'old';

export interface Anchor {
  /** "new" anchors against the working tree, "old" against HEAD (comments on deleted lines). */
  side: Side;
  /** 1-based line number at the time of the last relocation. */
  line: number;
  text: string;
  before: string[];
  after: string[];
}

export interface Location {
  line: number | null;
  /** True when the anchored line text no longer exists as written. */
  outdated: boolean;
}

const CONTEXT = 3;

// A short line like "}" or "" matches all over a file; only trust such a match
// when at least one surrounding line agrees too.
const MIN_SELF_IDENTIFYING_LENGTH = 8;

/** Capture an anchor for a 1-based line of a file, or throw when the line is out of range. */
export function captureAnchor(lines: string[], line: number, side: Side): Anchor {
  if (line < 1 || line > lines.length) {
    throw new Error(`line ${line} is out of range (file has ${lines.length} lines)`);
  }
  const i = line - 1;
  return {
    side,
    line,
    text: lines[i],
    before: lines.slice(Math.max(0, i - CONTEXT), i),
    after: lines.slice(i + 1, i + 1 + CONTEXT),
  };
}

/**
 * Find where an anchor sits in the current file. Prefers an exact text match
 * with the most agreeing context, nearest the last known line on ties. When the
 * line itself was edited, falls back to the spot whose context still matches and
 * flags it outdated, the way GitHub shows an outdated comment in place.
 */
export function relocate(anchor: Anchor, lines: string[] | null): Location {
  if (!lines) return { line: null, outdated: true };

  if (lines[anchor.line - 1] === anchor.text && contextScore(anchor, lines, anchor.line - 1) > 0) {
    return { line: anchor.line, outdated: false };
  }

  const exact = bestPosition(anchor, lines, (i) => lines[i] === anchor.text);
  if (exact && (exact.score > 0 || anchor.text.trim().length >= MIN_SELF_IDENTIFYING_LENGTH)) {
    return { line: exact.index + 1, outdated: false };
  }

  const total = anchor.before.length + anchor.after.length;
  const byContext = bestPosition(anchor, lines, () => true);
  if (byContext && byContext.score >= 2 && byContext.score >= Math.ceil(total / 2)) {
    return { line: byContext.index + 1, outdated: true };
  }

  // A file with only the anchored line and no context (a one-line file) has
  // nothing to score, so the exact match is the best evidence available.
  if (exact && total === 0) return { line: exact.index + 1, outdated: false };
  return { line: null, outdated: true };
}

function bestPosition(
  anchor: Anchor,
  lines: string[],
  eligible: (i: number) => boolean,
): { index: number; score: number } | null {
  let best: { index: number; score: number } | null = null;
  for (let i = 0; i < lines.length; i++) {
    if (!eligible(i)) continue;
    const score = contextScore(anchor, lines, i);
    const closer = best && Math.abs(i - (anchor.line - 1)) < Math.abs(best.index - (anchor.line - 1));
    if (!best || score > best.score || (score === best.score && closer)) best = { index: i, score };
  }
  return best;
}

function contextScore(anchor: Anchor, lines: string[], i: number): number {
  let score = 0;
  anchor.before.forEach((text, k) => {
    if (lines[i - anchor.before.length + k] === text) score++;
  });
  anchor.after.forEach((text, k) => {
    if (lines[i + 1 + k] === text) score++;
  });
  return score;
}
