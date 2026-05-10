// Question classifier — takes a customer's transcribed phone question
// and routes it to one of three response paths.
//
// We keep this dead simple on purpose: ONE Claude call, structured
// JSON output, three buckets. The complexity in the system lives
// upstream (voice transcription quality) and downstream (actually
// answering well). Don't fold all of that into the router.

import Anthropic from "@anthropic-ai/sdk";

export type QuestionType = "inventory" | "order_status" | "walkthrough";

export interface ClassifiedQuestion {
  type: QuestionType;
  /** For inventory: the product the customer asked about (substring OK). */
  productQuery?: string;
  /** For order_status: the order name they referenced (digits only). */
  orderNumber?: string;
  /** For walkthrough: the recipe key from questions.json. */
  recipeKey?: string;
  /** Free-text reasoning the LLM gave — useful for logs + debugging. */
  reasoning: string;
}

/** Recipe options the agent can pick from when type=walkthrough. */
export interface WalkthroughRecipe {
  key: string;
  /** Human-readable description used in the classifier prompt. */
  description: string;
  /** Phrases that should trigger this recipe (case-insensitive substrings). */
  phraseExamples: string[];
}

export interface ClassifyOptions {
  /** Customer's question, post-transcription. */
  transcript: string;
  /** Pre-built walkthrough recipes the store has on file. */
  recipes: ReadonlyArray<WalkthroughRecipe>;
  /** Anthropic API key. Falls back to ANTHROPIC_API_KEY env. */
  apiKey?: string;
}

const MODEL = "claude-sonnet-4-6";

const SYSTEM_PROMPT = `You are routing customer-service phone calls for a Shopify store. The customer just asked a question on the phone (transcribed). Your job: classify the question into ONE of three types and emit a structured response.

Types:

1. "inventory" — customer is asking whether a product is in stock, available, or shippable. Examples:
   • "Do you have the wooden ID tag in stock?"
   • "Is the medium-size collar available?"
   • "Can I still order the walnut tag this week?"
   → Extract productQuery: the product name or descriptor (e.g. "wooden ID tag", "walnut tag", "medium collar").

2. "order_status" — customer references an existing order and asks about its state, refund, return, shipping, etc.
   • "Where is order 1024?"
   • "Can I return my order from last week?"
   • "I want a refund for #2031."
   → Extract orderNumber: digits only (no '#').

3. "walkthrough" — customer is asking HOW to do something on the store. These require a video answer.
   • "How do I personalize the ID tag?"
   • "How do I add my dog's photo?"
   • "Can you show me the customization options?"
   → Match to one of the recipeKey options provided below.

If a question is genuinely ambiguous (e.g. "Hi, I had a question") classify as the closest type and explain in the reasoning field.

OUTPUT: a single JSON object, no other text. Schema:
{
  "type": "inventory" | "order_status" | "walkthrough",
  "productQuery": string?,     // only for inventory
  "orderNumber": string?,      // only for order_status (digits only)
  "recipeKey": string?,        // only for walkthrough — must match one provided
  "reasoning": string          // 1-2 sentences explaining your choice
}`;

export async function classifyQuestion(
  opts: ClassifyOptions,
): Promise<ClassifiedQuestion> {
  const apiKey = opts.apiKey ?? process.env["ANTHROPIC_API_KEY"];
  if (!apiKey) {
    throw new Error(
      "ANTHROPIC_API_KEY required for question classifier (set env var).",
    );
  }
  const client = new Anthropic({ apiKey });

  const recipeList = opts.recipes
    .map(
      (r) =>
        `  - "${r.key}": ${r.description} (triggered by phrases like: ${r.phraseExamples.map((p) => `"${p}"`).join(", ")})`,
    )
    .join("\n");

  const userText = `Available walkthrough recipes for this store:
${recipeList || "(none configured)"}

Customer question (transcribed from voice — may have minor stt errors):
"${opts.transcript}"

Classify and respond with the JSON object only.`;

  const response = await client.messages.create({
    model: MODEL,
    max_tokens: 400,
    temperature: 0,
    system: SYSTEM_PROMPT,
    messages: [{ role: "user", content: userText }],
  });

  const textBlock = response.content.find(
    (b): b is Anthropic.Messages.TextBlock => b.type === "text",
  );
  if (!textBlock) {
    throw new Error("Classifier: no text response from Claude.");
  }
  const raw = textBlock.text.trim();
  // Extract JSON — model is told to emit ONLY JSON, but be defensive about
  // surrounding chatter (code-fences, commentary).
  const jsonStart = raw.indexOf("{");
  const jsonEnd = raw.lastIndexOf("}");
  if (jsonStart < 0 || jsonEnd < 0) {
    throw new Error(`Classifier: response wasn't JSON: ${raw.slice(0, 200)}`);
  }
  const parsed = JSON.parse(raw.slice(jsonStart, jsonEnd + 1)) as Record<
    string,
    unknown
  >;

  const rawType = parsed["type"];
  if (
    rawType !== "inventory" &&
    rawType !== "order_status" &&
    rawType !== "walkthrough"
  ) {
    throw new Error(`Classifier: unknown type "${String(rawType)}"`);
  }
  const type: QuestionType = rawType;

  const result: ClassifiedQuestion = {
    type,
    reasoning: String(parsed["reasoning"] ?? ""),
  };
  if (type === "inventory" && typeof parsed["productQuery"] === "string") {
    result.productQuery = parsed["productQuery"];
  }
  if (type === "order_status" && typeof parsed["orderNumber"] === "string") {
    // Strip non-digits defensively.
    result.orderNumber = parsed["orderNumber"].replace(/\D/g, "");
  }
  if (type === "walkthrough" && typeof parsed["recipeKey"] === "string") {
    result.recipeKey = parsed["recipeKey"];
  }
  return result;
}
