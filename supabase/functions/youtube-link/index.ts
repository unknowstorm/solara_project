import { createClient } from "npm:@supabase/supabase-js@2";
import { decryptToken, signState } from "./crypto.ts";

// Всё, что приложение делает с аккаунтом YouTube: status, start, overview, playlist, disconnect.
// sweep: раз в сутки (pg_cron) проверяет, не отозван ли доступ в настройках Google. Доступ по заголовку x-sweep-key
// (секрет лежит в Vault) или по service role.
// Данные YouTube отдаются клиенту и нигде не сохраняются; на сервере живёт только зашифрованный токен.

const API = "https://www.googleapis.com/youtube/v3";
const SCOPE = "https://www.googleapis.com/auth/youtube.readonly";
const TOKEN_URL = "https://oauth2.googleapis.com/token";

class Revoked extends Error {}
class Quota extends Error {}

const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json" } });

const db = () =>
  createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

// Сравнение секретов без утечки по времени: сравниваем хэши
async function sameSecret(a: string, b: string): Promise<boolean> {
  const h = async (s: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  const [x, y] = await Promise.all([h(a), h(b)]);
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}

async function accessToken(refresh: string): Promise<string> {
  const r = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      refresh_token: refresh,
      client_id: Deno.env.get("YT_OAUTH_CLIENT_ID")!,
      client_secret: Deno.env.get("YT_OAUTH_CLIENT_SECRET")!,
      grant_type: "refresh_token",
    }),
  });
  if (!r.ok) {
    const e = await r.json().catch(() => ({}));
    if (e.error === "invalid_grant") throw new Revoked();
    throw new Error(`token_${r.status}`);
  }
  return (await r.json()).access_token;
}

async function yt(path: string, params: Record<string, string | number>, token: string) {
  const url = new URL(`${API}/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
  const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) {
    const text = await r.text().catch(() => "");
    if (text.includes("quotaExceeded") || text.includes("dailyLimitExceeded")) throw new Quota();
    throw new Error(`youtube_${path}_${r.status}`);
  }
  return await r.json();
}

function parseDuration(iso?: string): number {
  const m = iso ? /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(iso) : null;
  if (!m) return 0;
  const n = (x?: string) => (x ? parseInt(x, 10) : 0);
  return (((n(m[1]) * 24 + n(m[2])) * 60 + n(m[3])) * 60 + n(m[4])) * 1000;
}

// Только встраиваемые видео, не «для детей», публичные или по ссылке (приватные во встроенном плеере не играют)
// deno-lint-ignore no-explicit-any
function toVideos(items: any[]) {
  return (items ?? [])
    .filter((v) => {
      const s = v.status;
      return s?.embeddable !== false && s?.madeForKids !== true &&
        ["public", "unlisted"].includes(s?.privacyStatus ?? "public");
    })
    .map((v) => {
      const t = v.snippet?.thumbnails;
      return {
        id: v.id as string,
        title: v.snippet?.title ?? "",
        channel: v.snippet?.channelTitle ?? "",
        thumbnailUrl: t?.medium?.url ?? t?.high?.url ?? t?.default?.url ?? null,
        durationMs: parseDuration(v.contentDetails?.duration),
      };
    });
}

// Название канала для карточки «Подключено как …». Хватает youtube.readonly, новых прав не нужно.
// Не кэшируется (правила YouTube: показывать актуальные данные), стоит 1 единицу квоты. При любой ошибке null.
async function channelTitle(token: string): Promise<string | null> {
  try {
    const d = await yt("channels", { part: "snippet", mine: "true", maxResults: 1 }, token);
    return d.items?.[0]?.snippet?.title ?? null;
  } catch {
    return null;
  }
}

Deno.serve(async (req) => {
  const body = await req.json().catch(() => ({}));
  const action = String(body.action ?? "");
  const authHeader = req.headers.get("Authorization") ?? "";
  const admin = db();

  if (action === "sweep") {
    const key = req.headers.get("x-sweep-key") ?? "";
    const { data: expected } = await admin.rpc("get_sweep_key");
    const byKey = key !== "" && !!expected && await sameSecret(key, String(expected));
    const byService = authHeader === `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}`;
    if (!byKey && !byService) return json({ error: "forbidden" }, 403);
    const { data: rows } = await admin.from("youtube_links").select("user_id, refresh_token_enc").limit(500);
    let ok = 0, removed = 0, failed = 0;
    for (const row of rows ?? []) {
      try {
        await accessToken(await decryptToken(row.refresh_token_enc));
        await admin.from("youtube_links").update({ last_checked_at: new Date().toISOString() }).eq("user_id", row.user_id);
        ok++;
      } catch (e) {
        if (e instanceof Revoked) {
          await admin.from("youtube_links").delete().eq("user_id", row.user_id);
          removed++;
        } else {
          failed++;
        }
      }
    }
    return json({ checked: ok, removed, failed });
  }

  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    global: { headers: { Authorization: authHeader } },
  });
  const { data: u } = await sb.auth.getUser();
  if (!u.user) return json({ error: "unauthorized" }, 401);
  const uid = u.user.id;

  const savedToken = async (): Promise<string | null> => {
    const { data } = await admin.from("youtube_links").select("refresh_token_enc").eq("user_id", uid).maybeSingle();
    return data ? await decryptToken(data.refresh_token_enc) : null;
  };

  try {
    if (action === "status") {
      // Токен проверяется при каждом запросе статуса (правила YouTube требуют периодической проверки)
      try {
        const refresh = await savedToken();
        if (!refresh) return json({ linked: false });
        const token = await accessToken(refresh);
        await admin.from("youtube_links").update({ last_checked_at: new Date().toISOString() }).eq("user_id", uid);
        return json({ linked: true, account: await channelTitle(token) });
      } catch (e) {
        if (e instanceof Revoked) {
          // Доступ отозван в настройках Google: строку удаляем, аккаунт больше не подключён
          await admin.from("youtube_links").delete().eq("user_id", uid);
          return json({ linked: false });
        }
        // Google не ответил или другая временная ошибка: связь осталась, просто имени пока нет
        console.error("youtube-link status", e instanceof Error ? e.message : String(e));
        return json({ linked: true, account: null });
      }
    }

    if (action === "start") {
      const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      url.searchParams.set("client_id", Deno.env.get("YT_OAUTH_CLIENT_ID")!);
      url.searchParams.set("redirect_uri", `${Deno.env.get("SUPABASE_URL")}/functions/v1/youtube-callback`);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("scope", SCOPE); // только чтение, ничего про запас
      url.searchParams.set("access_type", "offline");
      url.searchParams.set("prompt", "consent");
      url.searchParams.set("state", await signState(uid));
      return json({ url: url.toString() });
    }

    if (action === "overview" || action === "playlist") {
      const refresh = await savedToken();
      if (!refresh) return json({ error: "not_linked" });
      const token = await accessToken(refresh);
      await admin.from("youtube_links").update({ last_checked_at: new Date().toISOString() }).eq("user_id", uid);

      if (action === "overview") {
        const [pl, liked] = await Promise.all([
          yt("playlists", { part: "snippet,contentDetails", mine: "true", maxResults: 25 }, token),
          yt("videos", { part: "snippet,contentDetails,status", myRating: "like", maxResults: 50 }, token),
        ]);
        return json({
          // deno-lint-ignore no-explicit-any
          playlists: (pl.items ?? []).map((p: any) => ({
            id: p.id, title: p.snippet?.title ?? "", count: p.contentDetails?.itemCount ?? 0,
          })),
          liked: toVideos(liked.items),
        });
      }

      const id = String(body.id ?? "");
      if (!/^[\w-]{10,64}$/.test(id)) return json({ error: "bad_request" }, 400);
      const items = await yt("playlistItems", { part: "contentDetails", playlistId: id, maxResults: 50 }, token);
      // deno-lint-ignore no-explicit-any
      const ids: string[] = (items.items ?? []).map((i: any) => i.contentDetails?.videoId).filter(Boolean);
      if (!ids.length) return json({ videos: [] });
      const details = await yt("videos", { part: "snippet,contentDetails,status", id: ids.join(",") }, token);
      return json({ videos: toVideos(details.items).sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id)) });
    }

    if (action === "disconnect") {
      const refresh = await savedToken().catch(() => null);
      let revoked = false;
      if (refresh) {
        const r = await fetch("https://oauth2.googleapis.com/revoke", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ token: refresh }),
        }).catch(() => null);
        revoked = !!r?.ok;
      }
      // Строку удаляем в любом случае: даже если Google не ответил, у нас токена больше нет
      const { error } = await admin.from("youtube_links").delete().eq("user_id", uid);
      if (error) throw error;
      return json({ ok: true, revoked });
    }

    return json({ error: "bad_action" }, 400);
  } catch (e) {
    if (e instanceof Revoked) {
      await admin.from("youtube_links").delete().eq("user_id", uid);
      return json({ error: "revoked" });
    }
    if (e instanceof Quota) return json({ error: "quota" });
    console.error("youtube-link failed", action, e instanceof Error ? e.message : String(e));
    return json({ error: "failed" }, 502);
  }
});
