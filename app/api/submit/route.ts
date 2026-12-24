import { NextRequest, NextResponse } from "next/server";
import {
  createSubmission,
  toAirtableFields,
  uploadAttachment,
} from "@/lib/airtable";
import {
  hasEmailKey,
  isTestCompany,
  sendClientWelcome,
  sendIntakeNotification,
} from "@/lib/email";
import {
  checkToken,
  clientIp,
  CONTACT,
  fail,
  isEmail,
  isSameOrigin,
  limited,
  readJson,
  tooMany,
} from "@/lib/guard";
import { generateOnboardingPDF, toBase64 } from "@/lib/pdf";

export const runtime = "edge";

const MAX_BODY = 23_000_000; // a 15 MB quote file is about 20 MB once encoded
const MAX_ANSWER_CHARS = 20_000;

// Signed submission handler.
//  1. Save the row in Airtable (Gershon Onboarding › Submissions) + quote file.
//  2. Build the signed-intake PDF.
//  3. Email: client welcome (PDF), report@ copy (PDF).
// A submission is never lost: if Airtable fails, the report@ email carries the
// full answers and is flagged "NOT SAVED IN AIRTABLE". The request only fails
// when neither Airtable nor the report@ email worked.
//
// Abuse rules (lib/guard.ts): a call without a valid form token (a page opened before
// this check existed, or the token route being down) is still recorded, under a tighter
// limit, but never emails the address typed in the form.
export async function POST(req: NextRequest) {
  if (!isSameOrigin(req)) return fail(403, "origin", "Please use the form at welcome.gershon.ai.");
  const trusted = !!(await checkToken(req.headers.get("x-form-token")));
  const wait = await limited(trusted ? "submit" : "submit-no-token", `ip:${clientIp(req)}`, [{ max: trusted ? 10 : 3, seconds: 3600 }]);
  if (wait) return tooMany(wait);
  const { body: payload, error: badBody } = await readJson(req, MAX_BODY);
  if (badBody) return badBody;

  const {
    responses,
    acknowledgments,
    termsAccepted,
    signature,
    conversationTranscript,
    sessionId,
    quoteFile, // optional: { base64, filename, contentType }
    companyFax, // hidden field: people never see it, bots fill it in
    elapsedMs, // time since the page was opened
  } = payload;

  if (companyFax || (typeof elapsedMs === "number" && elapsedMs < 5000)) {
    return fail(400, "check", `We could not verify this submission. Please try again in a few seconds, or email ${CONTACT}.`);
  }

  if (
    !responses ||
    typeof responses !== "object" ||
    !acknowledgments ||
    typeof acknowledgments !== "object" ||
    typeof termsAccepted !== "boolean" ||
    !signature?.name ||
    !signature?.date
  ) {
    return NextResponse.json(
      { error: "incomplete submission payload" },
      { status: 400 },
    );
  }

  const answers = Object.values(responses);
  if (
    answers.length > 150 ||
    answers.some((v) => v != null && (typeof v === "string" ? v : JSON.stringify(v)).length > MAX_ANSWER_CHARS) ||
    Object.keys(acknowledgments).length > 50 ||
    String(signature.name).length > 200 ||
    String(signature.date).length > 40
  ) {
    return fail(413, "too_large", `One of your answers is too long. Please shorten it, or email it to ${CONTACT}.`);
  }

  const ip =
    req.headers.get("cf-connecting-ip") ||
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    "";
  const userAgent = req.headers.get("user-agent") || "";
  const receivedOn = new Date().toISOString().slice(0, 10);

  // ---- 1. Airtable
  let receiptId = `GW-${Date.now().toString(36).toUpperCase()}`;
  let savedToAirtable = false;
  let airtableError: string | undefined;
  try {
    const created = await createSubmission(
      toAirtableFields({
        responses,
        acknowledgments,
        termsAccepted,
        signature,
        sessionId,
        ip,
        userAgent,
        conversationTranscript,
      }),
    );
    receiptId = created.id;
    savedToAirtable = true;

    if (quoteFile && typeof quoteFile.base64 === "string" && quoteFile.filename) {
      try {
        await uploadAttachment({
          recordId: created.id,
          filename: String(quoteFile.filename).slice(0, 120),
          contentType: quoteFile.contentType || "application/octet-stream",
          fileBase64: quoteFile.base64,
        });
      } catch (e: any) {
        console.error("Quote attachment failed (non-blocking):", e?.message || e);
      }
    }
  } catch (e: any) {
    airtableError = e?.message || String(e);
    console.error("Airtable save failed:", airtableError);
  }

  // ---- 2. PDF
  let pdf: { filename: string; content: string } | undefined;
  try {
    const bytes = await generateOnboardingPDF(responses, {
      signature,
      acknowledgments,
      termsAccepted,
      receiptId,
      receivedOn,
    });
    const slug = String(responses.companyName || "client")
      .replace(/[^a-z0-9]+/gi, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 60) || "client";
    pdf = { filename: `Gershon-Onboarding-${slug}.pdf`, content: toBase64(bytes) };
  } catch (e: any) {
    console.error("PDF generation failed (non-blocking):", e?.message || e);
  }

  // ---- 3. Emails
  const args = {
    receiptId,
    responses,
    acknowledgments,
    termsAccepted,
    signature,
    receivedOn,
    pdf,
    savedToAirtable,
    airtableError,
    test: isTestCompany(responses.companyName),
  };
  const emailed = { report: false, client: false };
  const emailErrors: string[] = [];
  if (hasEmailKey()) {
    const to = String(responses.email || "").trim().toLowerCase();
    const mayEmailClient =
      trusted && isEmail(to) && !(await limited("submit", `to:${to}`, [{ max: 3, seconds: 86400 }]));
    if (!mayEmailClient) console.warn("Client welcome email skipped (no form token, bad address or daily limit).");
    const [rep, cli] = await Promise.allSettled([
      sendIntakeNotification(args),
      mayEmailClient ? sendClientWelcome(args) : Promise.resolve(false),
    ]);
    emailed.report = rep.status === "fulfilled";
    emailed.client = cli.status === "fulfilled" && cli.value === true;
    for (const r of [rep, cli]) {
      if (r.status === "rejected") emailErrors.push(String(r.reason?.message || r.reason));
    }
    if (emailErrors.length) console.error("Email errors:", emailErrors);
  } else {
    emailErrors.push("RESEND_API_KEY not set");
    console.error("RESEND_API_KEY not set — no emails sent.");
  }

  if (!savedToAirtable && !emailed.report) {
    return NextResponse.json(
      {
        error:
          "We could not record your submission. Please try again in a minute, or email olivier@gershonconsulting.com.",
      },
      { status: 500 },
    );
  }

  return NextResponse.json({
    success: true,
    receiptId,
    receivedOn,
    saved: savedToAirtable,
    emailed,
    pdf: !!pdf,
  });
}
