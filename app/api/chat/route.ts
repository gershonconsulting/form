import { NextRequest, NextResponse } from "next/server";
import {
  callAnthropic,
  extractJsonObject,
  extractText,
} from "@/lib/anthropic";
import { buildSystemPrompt } from "@/lib/prompts";
import { fail, guard, readJson } from "@/lib/guard";

export const runtime = "edge";

// A complete intake is about 40 questions; these caps leave plenty of room for it.
const MAX_MESSAGES = 300;
const KEEP_MESSAGES = 100; // older turns are dropped: their answers are in `captured`
const MAX_MESSAGE_CHARS = 10_000;
const MAX_HISTORY_CHARS = 200_000;
const size = (v: unknown) => (v == null ? 0 : JSON.stringify(v).length);

export async function POST(req: NextRequest) {
  const refused = await guard(req, "chat", {
    ip: [{ max: 60, seconds: 600 }, { max: 300, seconds: 86400 }],
    token: [{ max: 120, seconds: 7200 }],
    overall: [{ max: 600, seconds: 3600 }],
  });
  if (refused) return refused;
  const { body: payload, error } = await readJson(req, 1_500_000);
  if (error) return error;

  const { history, captured, sectionsDone, researchSource } = payload;

  if (!Array.isArray(history)) {
    return NextResponse.json(
      { error: "history must be an array" },
      { status: 400 },
    );
  }
  if (!history.every((m: any) => (m?.role === "user" || m?.role === "assistant") && typeof m.content === "string" && m.content)) {
    return fail(400, "invalid", "invalid message in history");
  }
  const messages = history.slice(-KEEP_MESSAGES).map((m: any) => ({ role: m.role, content: m.content }));
  if (
    history.length > MAX_MESSAGES ||
    messages.some((m) => m.content.length > MAX_MESSAGE_CHARS) ||
    size(messages) > MAX_HISTORY_CHARS ||
    size(captured) > 60_000 ||
    size(sectionsDone) > 2_000 ||
    size(researchSource) > 10_000
  ) {
    return fail(413, "too_large", "That message is too long. Please shorten it, or continue in the review form.");
  }

  try {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      return NextResponse.json(
        { error: "ANTHROPIC_API_KEY not configured" },
        { status: 500 },
      );
    }

    const response = await callAnthropic(
      {
        max_tokens: 1500,
        system: buildSystemPrompt(
          captured || {},
          sectionsDone || [],
          researchSource || "",
        ),
        tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 3 }],
        messages:
          messages.length === 0
            ? [{ role: "user", content: "Please begin the onboarding." }]
            : messages,
      },
      apiKey,
    );

    const text = extractText(response);
    const parsed = extractJsonObject<{
      message: string;
      options?: string[];
      capture?: Record<string, string>;
      currentSection?: string;
      sectionComplete?: boolean;
      readyForReview?: boolean;
    }>(text) ?? {
      message: text,
      options: [],
      capture: {},
      sectionComplete: false,
      readyForReview: false,
    };

    // Defensive cleanup: if the model accidentally put step instructions into the
    // options array for confirmation-only fields (Q28 LinkedIn admin, Q34 Sales Nav,
    // Facebook/Google admin variants), strip them down to just the
    // Confirmed / Not-done-yet buttons. We detect this by:
    //   (a) any option > 60 chars (step text is long, real options are short)
    //   (b) any option that starts with "Click ", "Go to ", "Search for ", "Select ",
    //       "Complete ", "Set " — common imperative step verbs.
    if (Array.isArray(parsed.options) && parsed.options.length > 0) {
      const looksLikeStep = (s: string) =>
        s.length > 60 ||
        /^(Click|Go to|Search for|Select|Complete|Set |Open |Visit |Navigate)\b/i.test(s);
      const stepCount = parsed.options.filter(looksLikeStep).length;
      if (stepCount >= 2) {
        // Most options look like steps — collapse to a Confirmed button.
        parsed.options = ["Confirmed", "Not done yet"];
      }
    }

    return NextResponse.json(parsed);
  } catch (e: any) {
    console.error("Chat error:", e?.message || e);
    return NextResponse.json(
      {
        message: "Sorry, we hit a connection issue. Please try again.",
        capture: {},
        sectionComplete: false,
        readyForReview: false,
      },
      { status: 200 },
    );
  }
}
