import { createClient } from "npm:@supabase/supabase-js@2";
import { encryptToken, verifyState } from "./crypto.ts";

// Сюда Google возвращает пользователя после согласия (verify_jwt = false: Google не шлёт наш токен).
// Доверие даёт подписанный state. Токен никуда не логируется и приложению не отдаётся.
const SCOPE = "https://www.googleapis.com/auth/youtube.readonly";

const back = (ok: boolean, reason = "") =>
  new Response(null, {
    status: 302,
    headers: { Location: `solara://auth?youtube=${ok ? "ok" : "error"}${reason ? `&reason=${reason}` : ""}` },
  });

Deno.serve(async (req) => {
  const q = new URL(req.url).searchParams;
  if (q.get("error")) return back(false, "denied");
  const code = q.get("code"), state = q.get("state");
  if (!code || !state) return back(false, "bad_request");
  const uid = await verifyState(state);
  if (!uid) return back(false, "bad_state");

  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: Deno.env.get("YT_OAUTH_CLIENT_ID")!,
      client_secret: Deno.env.get("YT_OAUTH_CLIENT_SECRET")!,
      redirect_uri: `${Deno.env.get("SUPABASE_URL")}/functions/v1/youtube-callback`,
      grant_type: "authorization_code",
    }),
  });
  if (!r.ok) {
    console.error("token exchange failed", r.status);
    return back(false, "exchange");
  }
  const t = await r.json();
  const token = t.refresh_token as string | undefined;
  if (!token) return back(false, "no_refresh");

  // Права шире запрошенных нам не нужны: если пришло не то, сразу отзываем
  if (!String(t.scope ?? "").split(" ").includes(SCOPE)) {
    await fetch("https://oauth2.googleapis.com/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token }),
    }).catch(() => {});
    return back(false, "scope");
  }

  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false },
  });
  const { error } = await db.from("youtube_links").upsert({
    user_id: uid,
    refresh_token_enc: await encryptToken(token),
    linked_at: new Date().toISOString(),
    last_checked_at: new Date().toISOString(),
  });
  if (error) {
    console.error("save failed", error.message);
    return back(false, "save");
  }
  return back(true);
});
