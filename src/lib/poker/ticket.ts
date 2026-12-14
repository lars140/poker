// Short-lived signed tickets. The Pages Function (which knows the session) signs who the user is, the training
// Worker (which knows nothing about sessions) verifies the signature with the shared TRAINING_SECRET.
// A ticket is bound to one room (or "*" for lobby calls) and expires after TICKET_TTL_MS.

export interface Ticket {
  uid: string;
  name: string;
  /** Room the ticket is valid for, or "*" for lobby requests. */
  room: string;
  exp: number;
}

export const TICKET_TTL_MS = 60_000;

const encoder = new TextEncoder();
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64 = (text: string) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

const key = (secret: string, usage: "sign" | "verify") =>
  crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [usage]);

export async function signTicket(ticket: Ticket, secret: string): Promise<string> {
  const body = b64(encoder.encode(JSON.stringify(ticket)));
  const mac = await crypto.subtle.sign("HMAC", await key(secret, "sign"), encoder.encode(body));
  return `${body}.${b64(new Uint8Array(mac))}`;
}

/** Returns the ticket if the signature is valid, it has not expired and it matches `room`; otherwise null. */
export async function verifyTicket(token: string | null | undefined, secret: string, room: string, now: number): Promise<Ticket | null> {
  if (!token || !secret) return null;
  const [body, mac, extra] = token.split(".");
  if (!body || !mac || extra !== undefined) return null;
  try {
    const ok = await crypto.subtle.verify("HMAC", await key(secret, "verify"), unb64(mac), encoder.encode(body));
    if (!ok) return null;
    const ticket = JSON.parse(new TextDecoder().decode(unb64(body))) as Ticket;
    if (typeof ticket.uid !== "string" || typeof ticket.name !== "string" || typeof ticket.exp !== "number") return null;
    if (ticket.exp < now) return null;
    if (ticket.room !== "*" && ticket.room !== room) return null;
    return ticket;
  } catch {
    return null;
  }
}
