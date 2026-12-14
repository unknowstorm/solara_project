import { createClient } from "npm:@supabase/supabase-js@2";

// Всё, что зависит от превращения ника в почту: вход и сброс пароля. Раньше приложение само спрашивало у базы
// «какая почта у этого ника» (RPC email_by_username), и любой мог узнать чужую почту. Теперь почта не покидает сервер.
//
// action = "login" (по умолчанию): { login, password } -> сессия или { error }
// action = "reset_start": { login } -> всегда { ok: true } (существует ник или нет, ответ одинаковый), код уходит на почту
// action = "reset_finish": { login, code, password } -> сессия или { error }
// Ожидаемые отказы возвращаются как HTTP 200 с полем error: приложению не нужно разбирать исключения.
// На неизвестный ник и на неверный пароль/код отвечаем одинаково. Попытки считаются (ник и усечённый хэш IP, хранятся до суток).

const NICK = /^[a-zA-Z0-9_]{3,20}$/;
const WINDOW_MS = 15 * 60_000;
const KEEP_MS = 24 * 3600_000;
// Сколько попыток за 15 минут [на один ник, на один IP]: l = вход, rs = запрос кода сброса, rf = ввод кода
const LIMITS: Record<string, [number, number]> = { l: [8, 30], rs: [5, 15], rf: [8, 30] };

const json = (b: unknown) =>
  new Response(JSON.stringify(b), { status: 200, headers: { "Content-Type": "application/json" } });

// Усечённый хэш: сам IP не храним
async function shortHash(s: string): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return Array.from(h.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
  const body = await req.json().catch(() => ({}));
  const action = String(body.action ?? "login");
  const kind = action === "login" ? "l" : action === "reset_start" ? "rs" : action === "reset_finish" ? "rf" : null;
  if (!kind) return json({ error: "bad_action" });

  const login = String(body.login ?? "").trim();
  const password = String(body.password ?? "");
  const code = String(body.code ?? "").trim();
  const invalid = () => json({ error: action === "login" ? "invalid_credentials" : "invalid_code" });

  // Ник не по правилам или абсурдные данные: отвечаем тем же, без обращения к базе
  if (!NICK.test(login)) return action === "reset_start" ? json({ ok: true }) : invalid();
  if (action !== "reset_start" && (password.length < 1 || password.length > 256)) return invalid();
  if (action === "reset_finish" && !/^\d{6,10}$/.test(code)) return invalid();

  const url = Deno.env.get("SUPABASE_URL")!;
  const admin = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
  const anon = createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "unknown";
  const keys = [`${kind}u:${login.toLowerCase()}`, `${kind}i:${await shortHash(ip)}`];

  // Защита от перебора и от рассылки писем: по нику и по IP
  const since = new Date(Date.now() - WINDOW_MS).toISOString();
  const count = async (key: string) => {
    const { count } = await admin.from("login_attempts").select("id", { count: "exact", head: true }).eq("key", key).gte("at", since);
    return count ?? 0;
  };
  const [byLogin, byIp] = await Promise.all([count(keys[0]), count(keys[1])]);
  if (byLogin >= LIMITS[kind][0] || byIp >= LIMITS[kind][1]) return json({ error: "too_many_attempts" });

  const record = async () => {
    await admin.from("login_attempts").insert(keys.map((key) => ({ key })));
    await admin.from("login_attempts").delete().lt("at", new Date(Date.now() - KEEP_MS).toISOString());
  };
  const fail = async () => {
    await record();
    return invalid();
  };

  const { data: email } = await admin.rpc("email_by_username", { p_username: login });

  if (action === "reset_start") {
    await record(); // каждый запрос считается, чтобы нельзя было засыпать чужую почту
    if (email) await anon.auth.resetPasswordForEmail(String(email));
    return json({ ok: true });
  }

  if (!email) return await fail();

  if (action === "login") {
    const { data, error } = await anon.auth.signInWithPassword({ email: String(email), password });
    if (error || !data.session) {
      // Почта не подтверждена: Supabase пишет это только после верного пароля, поэтому чужой аккаунт это не раскрывает
      if (error?.code === "email_not_confirmed") return json({ error: "email_not_confirmed" });
      return await fail();
    }
    await admin.from("login_attempts").delete().eq("key", keys[0]);
    const s = data.session;
    return json({ access_token: s.access_token, refresh_token: s.refresh_token, expires_in: s.expires_in, token_type: s.token_type });
  }

  // reset_finish: код из письма + новый пароль
  const { data, error } = await anon.auth.verifyOtp({ email: String(email), token: code, type: "recovery" });
  if (error || !data.session || !data.user) return await fail();
  const { error: upErr } = await admin.auth.admin.updateUserById(data.user.id, { password });
  if (upErr) return json({ error: "weak_password" });
  await admin.from("login_attempts").delete().eq("key", keys[0]);
  const s = data.session;
  return json({ access_token: s.access_token, refresh_token: s.refresh_token, expires_in: s.expires_in, token_type: s.token_type });
});
