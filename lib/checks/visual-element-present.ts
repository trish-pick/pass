import type { Check } from "./types";

/**
 * An AI vision check that a visual element (north point, scale bar, legend,
 * hatching...) is on the sheet. It is answered by lib/ai/run-ai-checks.ts,
 * one request per sheet, when AI checks are on; otherwise the item is listed
 * for the reviewer to check by eye.
 */
export const check: Check = {
  type: "visual_element_present",
  label: "Visual element is shown",
  description:
    "Checks a sheet shows a visual element such as a north point, scale bar, hatching or line style. Checked by AI when AI checks are on; otherwise listed for the reviewer to check by eye.",
  source: "ai",
  mode: "reviewer",
  params: [{ key: "element", label: "What should be shown", kind: "textarea", required: true }],
  run: async () => [],
};
