import { describe, expect, it } from "vitest";

import type { EngineFinding } from "@/lib/checks/engine";
import type { ParsedSheet } from "@/lib/checks/types";

import { compareAudits } from "./compare";

const sheet = (id: string, sheetNumber: string | null, sheetTitle: string | null, pageIndex = 0): ParsedSheet =>
  ({ id, sheetNumber, sheetTitle, pageIndex }) as ParsedSheet;

const finding = (checklistItemId: string, sheetId: string | null, message: string): EngineFinding =>
  ({ checklistItemId, sheetId, message, severity: "major", source: "rule", bbox: null }) as unknown as EngineFinding;

describe("compareAudits", () => {
  it("sorts findings into still outstanding, new and fixed", () => {
    const prevSheets = [sheet("p1", "B02", "Site Plan"), sheet("p2", "B05", "Schedules")];
    const curSheets = [sheet("c1", "B02", "Site Plan"), sheet("c2", "B05", "Schedules")];
    const result = compareAudits(
      {
        sheets: prevSheets,
        findings: [
          finding("job", "p1", 'Job no is "TCP25008" here but "FS25008" on 14 other sheets.'),
          finding("spell", "p2", '"Dor" may be misspelt.'),
        ],
      },
      {
        sheets: curSheets,
        findings: [
          finding("job", "c1", 'Job no is "TCP25008" here but "FS25008" on 17 other sheets.'),
          finding("tags", "c2", "Window numbering skips 14."),
        ],
      },
      "Rev 02",
    );
    expect(result.changes).toEqual(["outstanding", "new"]);
    expect(result.resolved).toHaveLength(1);
    expect(result.resolved[0]).toMatchObject({ sheetNumber: "B05", sheetRemoved: false });
  });

  it("follows a renumbered sheet by its title", () => {
    const result = compareAudits(
      { sheets: [sheet("p", "B13", "Waterproofing Table")], findings: [finding("notes", "p", "Standard note DISCLAIMER is missing from B13.")] },
      { sheets: [sheet("c", "B101", "Waterproofing Table")], findings: [finding("notes", "c", "Standard note DISCLAIMER is missing from B101.")] },
      "Rev 02",
    );
    expect(result.changes).toEqual(["outstanding"]);
    expect(result.resolved).toEqual([]);
  });

  it("follows a finding to a new sheet when its old sheet number is gone", () => {
    const result = compareAudits(
      { sheets: [sheet("p", "B13", "Waterproofing Notes")], findings: [finding("spell", "p", '"conrete" may be misspelt.')] },
      {
        sheets: [sheet("c1", "B100", "Waterproofing Notes"), sheet("c2", "B101", "Waterproofing Table")],
        findings: [finding("spell", "c2", '"conrete" may be misspelt.')],
      },
      "Rev 02",
    );
    expect(result.changes).toEqual(["outstanding"]);
  });

  it("does not match on message alone when both sheets still exist", () => {
    const result = compareAudits(
      { sheets: [sheet("p1", "B06", "Elevations"), sheet("p2", "B08", "Roof")], findings: [finding("spell", "p1", '"centers" may be misspelt.')] },
      { sheets: [sheet("c1", "B06", "Elevations"), sheet("c2", "B08", "Roof")], findings: [finding("spell", "c2", '"centers" may be misspelt.')] },
      "Rev 02",
    );
    expect(result.changes).toEqual(["new"]);
    expect(result.resolved).toHaveLength(1);
  });

  it("collapses the same fix on several pages and notes pages that were removed", () => {
    const prevSheets = [sheet("p0", "B01", "Cover"), sheet("p1", null, null, 19), sheet("p2", null, null, 20), sheet("p3", null, null, 21)];
    const result = compareAudits(
      {
        sheets: prevSheets,
        findings: ["p1", "p2", "p3"].map((id, i) => finding("tb", id, `No title block found on page ${20 + i}.`)),
      },
      { sheets: [sheet("c0", "B01", "Cover")], findings: [] },
      "Rev 02",
    );
    expect(result.resolved).toHaveLength(1);
    expect(result.resolved[0]).toMatchObject({ sheetNumber: "3 sheets", sheetRemoved: true });
    expect(result.resolved[0]!.message).toContain("No title block found.");
  });
});
