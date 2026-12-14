// Generates a VAPID key pair for Web Push (invitations when the app is closed).
//   npm run vapid
// Prints the private key (a Worker secret) and the public key (a plain variable). Run it once and keep the private key secret.
import { webcrypto as crypto } from "node:crypto";

const b64url = (bytes) => Buffer.from(bytes).toString("base64url");
const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const privateJwk = JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey));
const publicKey = b64url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));

console.log(`VAPID_PUBLIC_KEY=${publicKey}`);
console.log(`VAPID_PRIVATE_JWK=${privateJwk}`);
console.log(`
Production:
  1. Put VAPID_PUBLIC_KEY = "${publicKey}" under [vars] in worker/wrangler.toml
  2. Store the private key as a secret (paste the JSON when asked):
       npx wrangler secret put VAPID_PRIVATE_JWK --config worker/wrangler.toml
Local testing: put both lines above into worker/.dev.vars (git-ignored).`);
