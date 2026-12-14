import { Backend } from "../../../src/server/backend";
import { D1Store, type D1Like } from "../../../src/server/d1-store";
import { handleTraining, type TrainingEnv } from "../../../src/server/training-api";

// Cloudflare Pages Function for /api/training/*. More specific than functions/api/[[path]].ts, so it wins for these paths.
// Live tables run in the separate "primepoker-training" Worker (see worker/), reached through the TRAINING service binding.

interface Env extends TrainingEnv {
  DB: D1Like;
}

export const onRequest: PagesFunction<Env> = ({ request, env }) =>
  handleTraining(
    request,
    env,
    {
      async whoami(token) {
        if (!token) return null;
        const res = await new Backend(new D1Store(env.DB)).handle({ method: "GET", path: "/api/whoami", token });
        const user = res.status === 200 ? (res.body as { id: string; username: string; displayName?: string }) : null;
        return user ? { id: user.id, name: user.displayName || user.username } : null;
      },
      async lookup(token, username) {
        if (!token) return null;
        const res = await new Backend(new D1Store(env.DB)).handle({ method: "POST", path: "/api/lookup", token, body: { username } });
        const user = res.status === 200 ? (res.body as { id: string; username: string; displayName?: string }) : null;
        return user ? { id: user.id, name: user.displayName || user.username } : null;
      },
    },
    Date.now(),
    (caches as unknown as { default: Cache }).default,
  );
