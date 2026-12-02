import type { EngineFinding } from "@/lib/checks/engine";
import type { ParsedSheet, Severity } from "@/lib/checks/types";

export type Change = "new" | "outstanding";

export type ResolvedItem = {
  sheetNumber: string;
  sheetTitle: string;
  severity: Severity;
  message: string;
  /** The sheet itself is no longer in the set. */
  sheetRemoved: boolean;
};

export type AuditComparison = {
  previousRevision: string;
  /**
   * For each current finding (same order): new since the previous audit, or
   * still outstanding. Undefined for AI findings, which aren't compared (the
   * previous audit may not have had them).
   */
  changes: (Change | undefined)[];
  resolved: ResolvedItem[];
};

type Run = { findings: EngineFinding[]; sheets: ParsedSheet[] };

function normaliseMessage(message: string): string {
  return message
    .replace(/\b(?:rev(?:ision)?\.?\s*[0-9A-Z]{1,3})\b/gi, "REV")
    .replace(/\b\d{1,2}[./-]\d{1,2}[./-]\d{2,4}\b/g, "DATE")
    .replace(/\bon \d+ other sheets?\b/g, "on N other sheets")
    .replace(/\bappears on \d+ sheets \([^)]*\)/g, "appears on N sheets")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * A finding's identity across revisions: the checklist item, where it is, and
 * its message with details that change between revisions removed (revision
 * names, dates, sheet counts). `by` picks how the sheet is identified: by
 * number first, then by title for sheets that were renumbered. The sheet's
 * own number is taken out of the message too, so a renumbered sheet's
 * finding still matches. "message" ignores the sheet altogether; it is only
 * used for sheets whose number has gone from the set (split or merged).
 */
export function findingKey(
  f: EngineFinding,
  sheets: ParsedSheet[],
  by: "number" | "title" | "message" = "number",
): string | null {
  const sheet = f.sheetId ? sheets.find((s) => s.id === f.sheetId) : undefined;
  if (!sheet) return by === "number" ? `${f.checklistItemId}|set|${normaliseMessage(f.message)}` : null;
  const where = by === "number" ? sheet.sheetNumber : by === "title" ? sheet.sheetTitle?.trim().toLowerCase() : "any";
  if (!where) return null;
  let message = f.message;
  if (sheet.sheetNumber) message = message.split(sheet.sheetNumber).join("SHEET");
  return `${f.checklistItemId}|${by}:${where}|${normaliseMessage(message)}`;
}

/** Compares this audit with the previous revision's: what's new, still outstanding, and fixed. */
export function compareAudits(previous: Run, current: Run, previousRevision: string): AuditComparison {
  const changes: (Change | undefined)[] = current.findings.map((f) => (f.source === "ai" ? undefined : "new"));
  const prevRule = previous.findings.map((f, i) => ({ f, i })).filter(({ f }) => f.source !== "ai");
  const unmatched = new Set(prevRule.map(({ i }) => i));

  const currentNumbers = new Set(current.sheets.map((s) => s.sheetNumber).filter(Boolean));
  const previousNumbers = new Set(previous.sheets.map((s) => s.sheetNumber).filter(Boolean));
  const sheetOf = (f: EngineFinding, sheets: ParsedSheet[]) => (f.sheetId ? sheets.find((s) => s.id === f.sheetId) : undefined);

  for (const by of ["number", "title", "message"] as const) {
    const pool = new Map<string, number[]>();
    for (const i of unmatched) {
      if (by === "message") {
        const n = sheetOf(previous.findings[i]!, previous.sheets)?.sheetNumber;
        if (!n || currentNumbers.has(n)) continue;
      }
      const k = findingKey(previous.findings[i]!, previous.sheets, by);
      if (k) pool.set(k, [...(pool.get(k) ?? []), i]);
    }
    current.findings.forEach((f, i) => {
      if (changes[i] !== "new") return;
      if (by === "message") {
        const n = sheetOf(f, current.sheets)?.sheetNumber;
        if (!n || previousNumbers.has(n)) return;
      }
      const k = findingKey(f, current.sheets, by);
      const list = k ? pool.get(k) : undefined;
      const match = list?.shift();
      if (match === undefined) return;
      changes[i] = "outstanding";
      unmatched.delete(match);
    });
  }

  const currentTitles = new Set(current.sheets.map((s) => s.sheetTitle?.trim().toLowerCase()).filter(Boolean));

  // Collapse the same fix across several sheets into one line.
  const grouped = new Map<string, { f: EngineFinding; sheets: ParsedSheet[] }>();
  for (const i of [...unmatched].sort((a, b) => a - b)) {
    const f = previous.findings[i]!;
    const sheet = f.sheetId ? previous.sheets.find((s) => s.id === f.sheetId) : undefined;
    let message = f.message;
    if (sheet) message = message.split(sheet.sheetNumber ?? `page ${sheet.pageIndex + 1}`).join("SHEET");
    const k = `${f.checklistItemId}|${normaliseMessage(message)}`;
    const g = grouped.get(k);
    if (g && sheet) g.sheets.push(sheet);
    else grouped.set(sheet ? k : `${k}|${i}`, { f, sheets: sheet ? [sheet] : [] });
  }

  const label = (s: ParsedSheet) => s.sheetNumber ?? `Page ${s.pageIndex + 1}`;
  // An unnumbered page can't be followed between revisions; when the new set has none, it has gone.
  const currentHasUnnumbered = current.sheets.some((s) => !s.sheetNumber);
  const removed = (s: ParsedSheet) =>
    s.sheetNumber ? !currentNumbers.has(s.sheetNumber) && !currentTitles.has(s.sheetTitle?.trim().toLowerCase()) : !currentHasUnnumbered;

  const resolved: ResolvedItem[] = [...grouped.values()].map(({ f, sheets }) => {
    if (sheets.length === 0) {
      return { sheetNumber: "Whole set", sheetTitle: "", severity: f.severity, message: f.message, sheetRemoved: false };
    }
    if (sheets.length === 1) {
      const s = sheets[0]!;
      return { sheetNumber: label(s), sheetTitle: s.sheetTitle ?? "", severity: f.severity, message: f.message, sheetRemoved: removed(s) };
    }
    const first = sheets[0]!;
    const message = f.message
      .split(first.sheetNumber ?? `page ${first.pageIndex + 1}`)
      .join("each")
      .replace(/ on each\b/, "");
    const names = sheets.map(label);
    return {
      sheetNumber: `${sheets.length} sheets`,
      sheetTitle: names.length <= 6 ? names.join(", ") : `${names.slice(0, 5).join(", ")} and ${names.length - 5} more`,
      severity: f.severity,
      message,
      sheetRemoved: sheets.every(removed),
    };
  });

  return { previousRevision, changes, resolved };
}
