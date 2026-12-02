import { describe, expect, it } from "vitest";

import type { ChecklistItemInput } from "@/lib/checks/engine";
import { getCheck } from "@/lib/checks/index";
import type { ParsedSheet } from "@/lib/checks/types";

import type { SheetReviewer } from "./review-sheet";
import { questionFor, regionBBox, runAiChecks } from "./run-ai-checks";

const sheet = (id: string, sheetNumber: string, sheetType: string): ParsedSheet =>
  ({ id, sheetNumber, sheetTitle: null, sheetType, pageIndex: 0, width: 1200, height: 900, titleBlock: {}, textBlocks: [], imagePath: null }) as ParsedSheet;

const item = (id: string, checkType: string, params: Record<string, unknown>, appliesTo: string[] | null = null): ChecklistItemInput => ({
  id, checkType, params, severity: "major", appliesTo,
});

describe("runAiChecks", () => {
  const sheets = [sheet("s1", "B02", "site"), sheet("s2", "B03", "floor")];
  const items = [
    item("north", "visual_element_present", { element: "North point" }, ["site", "floor"]),
    item("smoke", "ai_review_note", { prompt: "Are smoke alarms shown near every bedroom?" }, ["floor"]),
    item("rule", "spelling", {}),
  ];

  it("asks once per sheet with the items that apply, and sorts the answers", async () => {
    const calls: string[][] = [];
    const review: SheetReviewer = async (s, qs) => {
      calls.push(qs.map((q) => q.id));
      return qs.map((q) =>
        s.sheetNumber === "B03" && q.id === "smoke"
          ? { id: q.id, verdict: "no", note: "No smoke alarm near bedroom 2.", region: "top right" }
          : s.sheetNumber === "B02"
            ? { id: q.id, verdict: "unsure", note: "Can't see a north point clearly.", region: null }
            : { id: q.id, verdict: "yes", note: "", region: null },
      );
    };
    const out = await runAiChecks({ sheets, items, lookup: getCheck, review, image: () => new Uint8Array() });
    expect(calls.sort()).toEqual([["north"], ["north", "smoke"]]);
    expect(out.findings).toHaveLength(1);
    expect(out.findings[0]).toMatchObject({ sheetId: "s2", source: "ai", checklistItemId: "smoke", bbox: { x: 800, y: 0, width: 400, height: 300 } });
    expect(out.unsure).toEqual([{ checklistItemId: "north", sheetId: "s1", note: "Can't see a north point clearly." }]);
    expect([...out.asked].sort()).toEqual(["north", "smoke"]);
  });

  it("reports a failed request as an error and leaves the items for the reviewer", async () => {
    const review: SheetReviewer = async () => {
      throw new Error("rate limited");
    };
    const out = await runAiChecks({ sheets: [sheets[0]!], items, lookup: getCheck, review, image: () => new Uint8Array() });
    expect(out.findings).toEqual([]);
    expect(out.errors[0]!.error).toContain("rate limited");
    expect(out.unsure).toHaveLength(1);
  });
});

describe("questionFor", () => {
  it("only turns AI items into questions", () => {
    expect(questionFor(item("a", "visual_element_present", { element: "Scale bar" }), getCheck("visual_element_present"))).toContain("Scale bar");
    expect(questionFor(item("b", "spelling", {}), getCheck("spelling"))).toBeNull();
  });
});

describe("regionBBox", () => {
  it("maps a region to its ninth of the sheet", () => {
    expect(regionBBox({ width: 900, height: 600 }, "centre")).toEqual({ x: 300, y: 200, width: 300, height: 200 });
    expect(regionBBox({ width: 900, height: 600 }, "bottom left")).toEqual({ x: 0, y: 400, width: 300, height: 200 });
  });
});
