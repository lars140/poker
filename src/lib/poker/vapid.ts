// Web Push without payload: the server only "knocks" (empty body, signed with VAPID, RFC 8292); the service worker then
// asks the API what to show. That avoids the encrypted-payload scheme (RFC 8291) and keeps tokens out of push services.

const encoder = new TextEncoder();
const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64url = (text: string) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

/** Hosts of the browser vendors' push services. Anything else is refused so the server cannot be pointed at arbitrary URLs. */
const PUSH_HOSTS = [/(^|\.)fcm\.googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)push\.apple\.com$/, /(^|\.)notify\.windows\.com$/, /(^|\.)push\.microsoft\.com$/];

export function isPushEndpoint(endpoint: unknown): endpoint is string {
  if (typeof endpoint !== "string" || endpoint.length > 1000) return false;
  try {
    const url = new URL(endpoint);
    return url.protocol === "https:" && !url.username && !url.password && PUSH_HOSTS.some((re) => re.test(url.hostname));
  } catch {
    return false;
  }
}

export interface VapidKeys {
  /** Private key as JWK (JSON string) — a Worker secret. */
  privateJwk: string;
  /** Public key, uncompressed point, base64url — given to browsers as applicationServerKey. */
  publicKey: string;
}

export async function generateVapidKeys(): Promise<VapidKeys> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const raw = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  return { privateJwk: JSON.stringify(jwk), publicKey: b64url(raw) };
}

/** Value of the Authorization header for a push request to `endpoint`. */
export async function vapidAuthorization(endpoint: string, keys: VapidKeys, subject: string, nowMs: number): Promise<string> {
  const header = b64url(encoder.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64url(encoder.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(nowMs / 1000) + 12 * 3600, sub: subject })));
  const key = await crypto.subtle.importKey("jwk", JSON.parse(keys.privateJwk), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, encoder.encode(`${header}.${claims}`)));
  return `vapid t=${header}.${claims}.${b64url(signature)}, k=${keys.publicKey}`;
}

/** Verifies a VAPID JWT (used by tests; push services do this themselves). */
export async function verifyVapidJwt(jwt: string, publicKey: string): Promise<boolean> {
  const [header, claims, signature] = jwt.split(".");
  const key = await crypto.subtle.importKey("raw", unb64url(publicKey), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, unb64url(signature), encoder.encode(`${header}.${claims}`));
}

export type PushResult = "sent" | "gone" | "failed";

/** Knocks on one subscription. "gone" means the subscription expired and should be forgotten. */
export async function sendPush(
  endpoint: string,
  keys: VapidKeys,
  subject: string,
  nowMs: number,
  doFetch: typeof fetch = fetch,
): Promise<PushResult> {
  if (!isPushEndpoint(endpoint)) return "gone";
  try {
    const res = await doFetch(endpoint, {
      method: "POST",
      redirect: "manual", // a push service never needs to redirect us; never follow one anywhere
      headers: { Authorization: await vapidAuthorization(endpoint, keys, subject, nowMs), TTL: "600", Urgency: "high", "Content-Length": "0" },
    });
    if (res.status === 404 || res.status === 410) return "gone";
    return res.ok ? "sent" : "failed";
  } catch {
    return "failed";
  }
}
