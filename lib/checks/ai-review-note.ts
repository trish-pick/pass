import type { Check } from "./types";

/**
 * An open yes/no question for the AI to answer on each applicable sheet
 * (lib/ai/run-ai-checks.ts). Without AI checks, listed for the reviewer.
 */
export const check: Check = {
  type: "ai_review_note",
  label: "AI review (open question)",
  description:
    "An open question for the AI to review on each applicable sheet, e.g. \"Are smoke alarms shown near every bedroom?\". Asked of the AI when AI checks are on; otherwise listed for the reviewer to check by eye.",
  source: "ai",
  mode: "reviewer",
  params: [{ key: "prompt", label: "Question to review", kind: "textarea", required: true }],
  run: async () => [],
};
