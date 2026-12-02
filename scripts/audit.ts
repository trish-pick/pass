/**
 * Runs a PASS audit on a PDF from the command line, using a practice's seed
 * data instead of the database.
 *
 *   npm run audit -- <set.pdf> --stage "Building Documentation" --revision Rev03 \
 *     [--job FS25008] [--address "7-9 Leads Ave"] [--name "Hill Gunton"] [--out out/] \
 *     [--consultant engineering.pdf --consultant energy.pdf ...] \
 *     [--previous rev02.pdf --previous-revision Rev02] [--ai] \
 *     [--seed supabase/seed-data/forme-studio.json]
 */
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import { runAiChecks } from "@/lib/ai/run-ai-checks";
import { sheetReviewerFromEnv } from "@/lib/ai/review-sheet";
import { compareAudits, type AuditComparison } from "@/lib/audit/compare";
import { fromSeed, type PracticeSeed } from "@/lib/audit/local";
import { identifyFirm, readConsultantDocument } from "@/lib/consultants/extract";
import type { ConsultantDocument } from "@/lib/consultants/types";
import { copy } from "@/lib/copy";
import { appliesTo, runChecklist } from "@/lib/checks/engine";
import { getCheck } from "@/lib/checks/index";
import { buildCorrectionList, correctionListCsv, type ReviewerItem } from "@/lib/export/correction-list";
import { correctionListPdf } from "@/lib/export/correction-list-pdf";
import { markupPdf } from "@/lib/export/markup-pdf";
import { extractPages, renderPagePng } from "@/lib/pdf/extract";
import { parseSet } from "@/lib/pdf/parse-set";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    stage: { type: "string", default: "Building Documentation" },
    revision: { type: "string", default: "" },
    job: { type: "string" },
    address: { type: "string" },
    name: { type: "string" },
    out: { type: "string", default: "out" },
    seed: { type: "string", default: "supabase/seed-data/forme-studio.json" },
    consultant: { type: "string", multiple: true, default: [] },
    previous: { type: "string" },
    "previous-revision": { type: "string" },
    ai: { type: "boolean", default: false },
  },
});

const file = positionals[0];
if (!file) {
  console.error("Usage: npm run audit -- <set.pdf> --stage <stage> --revision <rev>");
  process.exit(1);
}

const seed = JSON.parse(fs.readFileSync(values.seed!, "utf8")) as PracticeSeed;
const { stage, checklist, items, standardNotes } = fromSeed(seed, values.stage!);

function readSet(pdf: string) {
  const pages = extractPages(fs.readFileSync(pdf), (done, total) => {
    process.stdout.write(`\r${copy.audit.progress(done, total)}   `);
  });
  process.stdout.write("\n");
  return parseSet(pages, seed.profile).sheets;
}

const sheets = readSet(file);

// Consultant documents to compare against, each read with its firm's profile.
const consultantDocs: ConsultantDocument[] = [];
for (const path_ of values.consultant ?? []) {
  const cPages = extractPages(fs.readFileSync(path_));
  const profile = identifyFirm(cPages, seed.consultants ?? []);
  if (!profile) {
    console.error(`No consultant profile recognises ${path_}; skipped. Add the firm to the seed data.`);
    continue;
  }
  const doc = readConsultantDocument(cPages, path.basename(path_), profile, seed.profile);
  consultantDocs.push(doc);
  console.log(`Read ${profile.firm} (${profile.discipline}): ${Object.entries(doc.fields).map(([k, v]) => `${k}=${v}`).join(", ")}`);
}
const project = {
  name: values.name ?? path.basename(file, ".pdf"),
  projectNumber: values.job ?? null,
  address: values.address ?? null,
};
const ctx = {
  project,
  drawingSet: { revision: values.revision!, stageId: stage, stageName: stage },
  sheets,
  profile: seed.profile,
  standardNotes,
  dictionary: seed.dictionary,
  consultantDocs,
};

const started = Date.now();
const { findings, errors } = await runChecklist(ctx, items, getCheck);
for (const e of errors) console.error(`Check ${e.checkType} could not run: ${e.error}`);

// AI visual checks: one request per sheet, for the items marked AI.
const MAX_IMAGE_EDGE = 2576;
const pdfBytes = new Uint8Array(fs.readFileSync(file));
const aiUnsure = new Map<string, string[]>();
const aiAsked = new Set<string>();
if (values.ai) {
  const review = sheetReviewerFromEnv();
  if (!review) {
    console.error("AI checks need ANTHROPIC_API_KEY in the environment; listing them for the reviewer instead.");
  } else {
    const ai = await runAiChecks({
      sheets,
      items,
      lookup: getCheck,
      review,
      image: (s) => renderPagePng(pdfBytes, s.pageIndex, (MAX_IMAGE_EDGE * 72) / Math.max(s.width, s.height)),
      onProgress: (done, total) => process.stdout.write(`\rAI review: sheet ${done} of ${total}   `),
    });
    process.stdout.write("\n");
    findings.push(...ai.findings);
    for (const e of ai.errors) console.error(e.error);
    ai.asked.forEach((id) => aiAsked.add(id));
    for (const u of ai.unsure) {
      const sheet = sheets.find((s) => s.id === u.sheetId);
      const list = aiUnsure.get(u.checklistItemId) ?? [];
      list.push(`${sheet?.sheetNumber ?? "?"}: ${u.note}`);
      aiUnsure.set(u.checklistItemId, list);
    }
  }
}

// Compare with the previous revision's audit: same checklist, same consultant reports.
let comparison: AuditComparison | undefined;
if (values.previous) {
  const previousRevision = values["previous-revision"] || path.basename(values.previous, ".pdf");
  console.log(`Auditing previous revision ${previousRevision} for comparison`);
  const prevSheets = readSet(values.previous);
  const prev = await runChecklist({ ...ctx, sheets: prevSheets, drawingSet: { ...ctx.drawingSet, revision: previousRevision } }, items, getCheck);
  comparison = compareAudits({ findings: prev.findings, sheets: prevSheets }, { findings, sheets }, previousRevision);
}

// Reviewer items (judgement calls, and visual checks until Phase 2) for the sheet types in this set.
// AI items the AI answered drop off the list; the ones it couldn't tell stay, with its note.
const reviewerItems = items
  .filter((i) => getCheck(i.checkType)?.mode === "reviewer")
  .filter((i) => !i.appliesTo?.length || sheets.some((s) => appliesTo(s.sheetType, i.appliesTo)))
  .filter((i) => !aiAsked.has(i.id) || aiUnsure.has(i.id))
  .map((i): ReviewerItem => ({
    label: i.label,
    appliesTo: i.appliesTo,
    aiLater: getCheck(i.checkType)?.source === "ai" && !aiAsked.has(i.id),
    note: aiUnsure.get(i.id)?.join("; "),
  }));

// Permit conditions become reviewer items, under the permit's own heading.
for (const doc of consultantDocs) {
  for (const c of doc.conditions ?? []) {
    const firstSentence = c.text.split(/(?<=\.)\s/)[0] ?? "";
    reviewerItems.push({
      label: `Condition ${c.number} ${c.title.charAt(0)}${c.title.slice(1).toLowerCase()}: ${firstSentence.length > 160 ? `${firstSentence.slice(0, 157)}...` : firstSentence}`,
      appliesTo: null,
      aiLater: false,
      group: `Planning permit ${doc.fields.permit_no ?? doc.fileName}: conditions`,
    });
  }
}

const list = buildCorrectionList({
  projectName: project.name,
  projectNumber: project.projectNumber,
  stageName: stage,
  revision: values.revision || null,
  checklistName: checklist.name,
  generatedAt: new Date(),
  sheets,
  findings,
  itemLabels: new Map(items.map((i) => [i.id, i.label])),
  reviewerItems,
  comparison,
});

fs.mkdirSync(values.out!, { recursive: true });
const base = path.join(values.out!, `${path.basename(file, ".pdf")} correction list`);
fs.writeFileSync(`${base}.csv`, correctionListCsv(list));
const listPdf = await correctionListPdf(list);
fs.writeFileSync(`${base}.pdf`, listPdf);
const markedUp = await markupPdf({ original: fs.readFileSync(file), sheets, findings, list, correctionListPdf: listPdf });
const markedUpPath = path.join(values.out!, `${path.basename(file, ".pdf")} marked up.pdf`);
fs.writeFileSync(markedUpPath, markedUp);

console.log(`${sheets.length} sheets, ${findings.length} items in ${Date.now() - started} ms`);
for (const group of list.groups) {
  console.log(`\n${group.heading}`);
  for (const row of group.rows) console.log(`  [${row.severity}]${row.change === "new" ? " NEW" : ""} ${row.message}  (${row.location})`);
}
if (list.comparison) {
  const c = list.comparison;
  console.log(`\nSince ${c.previousRevision}: ${c.fixed} fixed, ${c.outstanding} still outstanding, ${c.new} new`);
  for (const r of c.resolved) console.log(`  FIXED ${r.sheetNumber}${r.sheetTitle ? ` (${r.sheetTitle})` : ""}: ${r.message}${r.sheetRemoved ? " (no longer in the set)" : ""}`);
}
console.log(`\n${reviewerItems.length} reviewer checks listed for ticking off by eye.`);
console.log(`\nWrote ${base}.csv, ${base}.pdf and ${markedUpPath}`);
