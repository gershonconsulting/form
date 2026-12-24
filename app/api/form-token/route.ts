import { NextRequest, NextResponse } from "next/server";
import { CONTACT, clientIp, fail, isSameOrigin, issueToken, limited, tooMany, TOKEN_TTL_S } from "@/lib/guard";

export const runtime = "edge";
export const dynamic = "force-dynamic";

// Short-lived signed token that the page must send back (x-form-token) — see lib/guard.ts.
export async function GET(req: NextRequest) {
  // Browsers send no Origin on a same-origin GET, so a missing one is accepted here only.
  if (!isSameOrigin(req, false)) return fail(403, "origin", "Please use the form at welcome.gershon.ai.");
  const wait = await limited("token", `ip:${clientIp(req)}`, [{ max: 60, seconds: 3600 }]);
  if (wait) return tooMany(wait);
  const token = await issueToken();
  if (!token) return fail(503, "unavailable", `The form is temporarily unavailable. Please email ${CONTACT}.`);
  return NextResponse.json({ token, expiresIn: TOKEN_TTL_S }, { headers: { "Cache-Control": "no-store" } });
}
