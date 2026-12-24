// Browser side of lib/guard.ts: sends the signed form token with every POST, renews it
// when it is old or refused, and turns refusals into a message the client can read.

let cached: { token: string; at: number } | null = null;
const RENEW_MS = 90 * 60 * 1000; // server accepts 2 hours

async function formToken(fresh = false): Promise<string> {
  if (!fresh && cached && Date.now() - cached.at < RENEW_MS) return cached.token;
  const res = await fetch("/api/form-token", { cache: "no-store" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.token) throw new FormError(data.error || "We hit a connection issue. Please try again.");
  cached = { token: data.token, at: Date.now() };
  return data.token;
}

/** Its message is written for the client and can be shown as is. */
export class FormError extends Error {}

export async function postForm(path: string, body: unknown, opts: { tokenOptional?: boolean } = {}): Promise<any> {
  const json = JSON.stringify(body);
  const send = async (fresh: boolean) => {
    let token = "";
    try {
      token = await formToken(fresh);
    } catch (e) {
      if (!opts.tokenOptional) throw e;
    }
    return fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { "x-form-token": token } : {}) },
      body: json,
    });
  };
  let res = await send(false);
  if (res.status === 401) res = await send(true);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new FormError(data.error || "We hit a connection issue. Please try again.");
  return data;
}
