import { NextRequest, NextResponse } from 'next/server';
import { sendEmail } from '@/lib/email';
import { cleanLabel, guard, isEmail, limited, readJson, tooMany } from '@/lib/guard';

export const runtime = 'edge';
export const dynamic = 'force-dynamic';

const HOSTS = ['welcome.gershon.ai', 'form.gershoncrm.com'];

// Rebuilds the resume link from its session id only, so nothing else can be carried by it.
function resumeLink(v: unknown): string | null {
  try {
    const u = new URL(String(v ?? ''));
    const s = u.searchParams.get('s') || '';
    return HOSTS.includes(u.host) && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(s) ? `https://${u.host}/?s=${s}` : null;
  } catch {
    return null;
  }
}

// Emails the address typed in the form, so it is the tightest route: fixed wording,
// cleaned name/company, few sends per connection and per recipient.
export async function POST(req: NextRequest) {
  const refused = await guard(req, 'save-progress', {
    ip: [{ max: 3, seconds: 3600 }],
    overall: [{ max: 30, seconds: 3600 }],
  });
  if (refused) return refused;
  const { body, error } = await readJson(req, 4_000);
  if (error) return error;

  const email = String(body.email ?? '').trim().toLowerCase();
  const link = resumeLink(body.resumeUrl);
  if (!isEmail(email) || !link) {
    return NextResponse.json({ error: 'A valid email and resume link are required.' }, { status: 400 });
  }
  const wait = await limited('save-progress', `to:${email}`, [{ max: 2, seconds: 86400 }]);
  if (wait) return tooMany(wait);

  const name = cleanLabel(body.firstName, 'there', 40);
  const company = cleanLabel(body.companyName, 'your project').replace(/&/g, '&amp;');
  const subject = `Resume your Gershon Welcome intake — ${company.replace(/&amp;/g, '&')}`;
  const html = `<p>Hello ${name.replace(/&/g, '&amp;')},</p>
<p>Your progress has been saved. When you're ready to continue, open the link below and we'll pick up right where you left off:</p>
<p><a href="${link}">${link}</a></p>
<p>This link is unique to your session. Bookmark it or keep this email handy — the form will not lose your answers as long as you return through this link.</p>
<p>We're here if you need anything.</p>
<p>Best regards,<br/>— Gershon Consulting</p>`;

  try {
    await sendEmail({ to: email, subject, html });
    return NextResponse.json({ success: true });
  } catch (e: any) {
    console.error('[save-progress] send failed', e?.message || e);
    return NextResponse.json({ error: 'email send failed' }, { status: 500 });
  }
}
