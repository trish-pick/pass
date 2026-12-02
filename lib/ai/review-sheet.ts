
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";

// Server only: never import this from a client component.
/**
 * Asks Claude to look at one rendered sheet and answer each visual checklist
 * item about it. Server only: the API key never reaches the browser.
 *
 * One request per sheet, covering every AI item that applies to that sheet,
 * so the image is sent once.
 */

export const REGIONS = [
  "top left", "top centre", "top right",
  "middle left", "centre", "middle right",
  "bottom left", "bottom centre", "bottom right",
] as const;
export type Region = (typeof REGIONS)[number];

export type AiQuestion = {
  /** Checklist item id, echoed back in the answer. */
  id: string;
  /** A yes/no question where "yes" means the sheet is as the practice wants it. */
  question: string;
};

export type AiAnswer = {
  id: string;
  verdict: "yes" | "no" | "unsure";
  /** One sentence, written for the drafter. */
  note: string;
  region: Region | null;
};

export type SheetForReview = {
  sheetNumber: string | null;
  sheetTitle: string | null;
  /** PNG of the whole sheet. */
  image: Uint8Array;
  /** The sheet's text layer, to help read small text the image can't show clearly. */
  text: string;
};

export type SheetReviewer = (sheet: SheetForReview, questions: AiQuestion[]) => Promise<AiAnswer[]>;

const AnswerSchema = z.object({
  answers: z.array(
    z.object({
      id: z.string(),
      verdict: z.enum(["yes", "no", "unsure"]),
      note: z.string(),
      region: z.enum(REGIONS).nullable(),
    }),
  ),
});

const SYSTEM = `You review architectural drawing sheets for a building design practice before they are issued. For each question, look at the sheet image (the text layer is provided to help with small text) and answer:
- "yes" if the sheet clearly shows what the question asks for,
- "no" if it clearly does not,
- "unsure" if you cannot tell from the image (for example line weights, pen numbers, transparency settings or other details too fine to judge).
Only answer "no" when you are confident; a drafter will act on it.
The note is one short sentence in Australian English, written to the drafter. For "no", say what is missing or wrong and where. For "unsure", say what you could not tell.
Give the region of the sheet the note refers to, or null if it concerns the whole sheet or something that is absent.
You check against the practice's own drafting requirements only. Do not comment on building code or standards matters, and never use the words compliant, compliance, certified or approved.`;

/** Builds the reviewer from the environment. Returns null when no API key is set. */
export function sheetReviewerFromEnv(): SheetReviewer | null {
  if (!process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) return null;
  const client = new Anthropic();
  const model = process.env.ANTHROPIC_MODEL || "claude-opus-5-5";
  return (sheet, questions) => reviewSheet(client, model, sheet, questions);
}

const MAX_TEXT_CHARS = 20_000;

export async function reviewSheet(
  client: Anthropic,
  model: string,
  sheet: SheetForReview,
  questions: AiQuestion[],
): Promise<AiAnswer[]> {
  if (questions.length === 0) return [];
  const name = [sheet.sheetNumber, sheet.sheetTitle].filter(Boolean).join(" ") || "Unnumbered sheet";
  const text = sheet.text.length > MAX_TEXT_CHARS ? `${sheet.text.slice(0, MAX_TEXT_CHARS)}\n[text truncated]` : sheet.text;

  const response = await client.beta.messages.parse({
    model,
    max_tokens: 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "medium", format: betaZodOutputFormat(AnswerSchema) },
    system: SYSTEM,
    messages: [
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: "image/png", data: Buffer.from(sheet.image).toString("base64") } },
          {
            type: "text",
            text: `Sheet: ${name}\n\n<text_layer>\n${text}\n</text_layer>\n\nQuestions:\n${questions.map((q) => `- id ${q.id}: ${q.question}`).join("\n")}`,
          },
        ],
      },
    ],
  });

  if (response.stop_reason === "refusal" || !response.parsed_output) {
    return questions.map((q) => ({ id: q.id, verdict: "unsure", note: "The AI review didn't give an answer for this sheet.", region: null }));
  }
  const byId = new Map(response.parsed_output.answers.map((a) => [a.id, a]));
  return questions.map(
    (q) => byId.get(q.id) ?? { id: q.id, verdict: "unsure", note: "The AI review didn't answer this item.", region: null },
  );
}
