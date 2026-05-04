import { z } from "zod";

// DSL schema — single source of truth for both extension (writer) and CLI (reader).
// See DESIGN.md and the eng-review test plan for the full action vocabulary.

export const ViewportSchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});

const SelectorSchema = z.string().min(1);
const CaptionSchema = z.string().optional();
const DelaySchema = z.number().int().nonnegative().optional(); // ms since previous step

const GotoStep = z.object({
  action: z.literal("goto"),
  url: z.string().url(),
  caption: CaptionSchema,
  delay: DelaySchema,
});

const ClickStep = z.object({
  action: z.literal("click"),
  selector: SelectorSchema,
  caption: CaptionSchema,
  delay: DelaySchema,
});

const TypeStep = z.object({
  action: z.literal("type"),
  selector: SelectorSchema,
  value: z.string(),
  caption: CaptionSchema,
  delay: DelaySchema,
});

const ScrollStep = z.object({
  action: z.literal("scroll"),
  direction: z.enum(["up", "down", "left", "right"]),
  amount: z.number().int().positive(),
  caption: CaptionSchema,
  delay: DelaySchema,
});

const WaitStep = z.object({
  action: z.literal("wait"),
  ms: z.number().int().positive(),
  caption: CaptionSchema,
});

const HoverStep = z.object({
  action: z.literal("hover"),
  selector: SelectorSchema,
  caption: CaptionSchema,
  delay: DelaySchema,
});

const SelectStep = z.object({
  action: z.literal("select"),
  selector: SelectorSchema,
  value: z.string(),
  caption: CaptionSchema,
  delay: DelaySchema,
});

const KeypressStep = z.object({
  action: z.literal("keypress"),
  key: z.string().min(1),
  selector: SelectorSchema.optional(),
  caption: CaptionSchema,
  delay: DelaySchema,
});

export const StepSchema = z.discriminatedUnion("action", [
  GotoStep,
  ClickStep,
  TypeStep,
  ScrollStep,
  WaitStep,
  HoverStep,
  SelectStep,
  KeypressStep,
]);

export const RecordingSchema = z.object({
  version: z.literal(1),
  name: z.string().min(1),
  baseUrl: z.string().url(),
  viewport: ViewportSchema,
  steps: z.array(StepSchema).min(1),
  meta: z
    .object({
      createdAt: z.string().datetime(),
      extensionVersion: z.string(),
    })
    .optional(),
});

export type Recording = z.infer<typeof RecordingSchema>;
export type Step = z.infer<typeof StepSchema>;
export type Viewport = z.infer<typeof ViewportSchema>;
