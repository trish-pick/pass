import { appliesTo, type ChecklistItemInput, type EngineFinding, type ItemError } from "@/lib/checks/engine";
import type { BBox, Check, ParsedSheet } from "@/lib/checks/types";

import type { AiAnswer, AiQuestion, Region, SheetReviewer } from "./review-sheet";

export type AiUnsure = { checklistItemId: string; sheetId: string; note: string };

/** Turns an AI checklist item into a yes/no question, or null if it isn't an AI item. */
export function questionFor(item: ChecklistItemInput, check: Check | undefined): string | null {
  if (check?.source !== "ai") return null;
  const p = item.params;
  if (check.type === "visual_element_present" && typeof p.element === "string" && p.element.trim()) {
    return `Does the sheet show this, as described: "${p.element.trim()}"?`;
  }
  if (check.type === "ai_review_note" && typeof p.prompt === "string" && p.prompt.trim()) {
    return p.prompt.trim();
  }
  return null;
}

/** The ninth of the sheet a region names, for pointing a cloud at it. */
export function regionBBox(sheet: Pick<ParsedSheet, "width" | "height">, region: Region): BBox {
  const [row, col] = (() => {
    const [v, h] = region === "centre" ? ["middle", "centre"] : region.split(" ");
    return [["top", "middle", "bottom"].indexOf(v!), ["left", "centre", "right"].indexOf(h!)];
  })();
  const w = sheet.width / 3;
  const h = sheet.height / 3;
  return { x: col * w, y: row * h, width: w, height: h };
}

/**
 * Runs the AI checklist items: one request per sheet with every item that
 * applies to it. "No" answers become findings (source "ai", to be verified),
 * "unsure" answers go back to the reviewer list with the AI's note.
 */
export async function runAiChecks(opts: {
  sheets: ParsedSheet[];
  items: ChecklistItemInput[];
  lookup: (type: string) => Check | undefined;
  review: SheetReviewer;
  image: (sheet: ParsedSheet) => Uint8Array;
  concurrency?: number;
  onProgress?: (done: number, total: number) => void;
}): Promise<{ findings: EngineFinding[]; unsure: AiUnsure[]; errors: ItemError[]; asked: Set<string> }> {
  const questioned = opts.items
    .map((item) => ({ item, check: opts.lookup(item.checkType) }))
    .map(({ item, check }) => ({ item, check, question: questionFor(item, check) }))
    .filter((q): q is { item: ChecklistItemInput; check: Check; question: string } => q.question !== null);

  const jobs = opts.sheets
    .map((sheet) => ({ sheet, qs: questioned.filter((q) => appliesTo(sheet.sheetType, q.item.appliesTo)) }))
    .filter((j) => j.qs.length > 0);

  const findings: EngineFinding[] = [];
  const unsure: AiUnsure[] = [];
  const errors: ItemError[] = [];
  const asked = new Set(questioned.map((q) => q.item.id));
  let done = 0;

  const runJob = async ({ sheet, qs }: (typeof jobs)[number]) => {
    const questions: AiQuestion[] = qs.map((q) => ({ id: q.item.id, question: q.question }));
    let answers: AiAnswer[];
    try {
      answers = await opts.review(
        {
          sheetNumber: sheet.sheetNumber,
          sheetTitle: sheet.sheetTitle,
          image: opts.image(sheet),
          text: sheet.textBlocks.map((b) => b.text).join("\n"),
        },
        questions,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      for (const q of qs) {
        errors.push({ checklistItemId: q.item.id, checkType: q.check.type, error: `AI review of ${sheet.sheetNumber ?? "a sheet"} failed: ${message}` });
        unsure.push({ checklistItemId: q.item.id, sheetId: sheet.id, note: "AI review didn't run" });
      }
      return;
    }
    for (const a of answers) {
      const q = qs.find((x) => x.item.id === a.id);
      if (!q) continue;
      if (a.verdict === "no") {
        findings.push({
          sheetId: sheet.id,
          message: a.note,
          bbox: a.region ? regionBBox(sheet, a.region) : null,
          checklistItemId: q.item.id,
          checkType: q.check.type,
          severity: q.item.severity,
          source: "ai",
        });
      } else if (a.verdict === "unsure") {
        unsure.push({ checklistItemId: q.item.id, sheetId: sheet.id, note: a.note });
      }
    }
  };

  const queue = [...jobs];
  const workers = Array.from({ length: Math.min(opts.concurrency ?? 4, queue.length) }, async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      await runJob(job);
      opts.onProgress?.(++done, jobs.length);
    }
  });
  await Promise.all(workers);

  // Keep findings in sheet order, whatever order the requests finished in.
  const order = new Map(opts.sheets.map((s, i) => [s.id, i]));
  findings.sort((a, b) => (order.get(a.sheetId!) ?? 0) - (order.get(b.sheetId!) ?? 0));
  return { findings, unsure, errors, asked };
}
