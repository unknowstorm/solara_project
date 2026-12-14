import { createClient } from "npm:@supabase/supabase-js@2";

// Раз в сутки (сразу после сброса квоты YouTube, полночь по Pacific Time = 10:00 по Киеву)
// забирает подборки и кладёт их в public.yt_cache. Клиенты читают таблицу и сами квоту не тратят.
// Идемпотентна: если за текущий квотный день данные уже есть, YouTube не вызывается.

const BASE = "https://www.googleapis.com/youtube/v3";
const REGION = "UA";
const GENRE_QUERIES = ["jazz music", "pop music", "rock music", "hip hop music", "electronic music", "lofi"];
const RETRY_AFTER_MS = 15 * 60 * 1000;

type Video = { id: string; title: string; channel: string; thumbnailUrl: string | null; durationMs: number };

class QuotaError extends Error {}

/** Номер календарного дня по Pacific Time (дней с 1970-01-01): так же считает клиент (TextStore.quotaDay). */
function quotaDay(now = new Date()): number {
  const iso = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  const [y, m, d] = iso.split("-").map(Number);
  return Date.UTC(y, m - 1, d) / 86_400_000;
}

function parseDuration(iso?: string): number {
  if (!iso) return 0;
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(iso);
  if (!m) return 0;
  const n = (x?: string) => (x ? parseInt(x, 10) : 0);
  return (((n(m[1]) * 24 + n(m[2])) * 60 + n(m[3])) * 60 + n(m[4])) * 1000;
}

async function yt(path: string, params: Record<string, string | number>, apiKey: string) {
  const url = new URL(`${BASE}/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
  url.searchParams.set("key", apiKey);
  const res = await fetch(url);
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    if (text.includes("quotaExceeded") || text.includes("dailyLimitExceeded")) throw new QuotaError("quota exceeded");
    // В сообщение не кладём URL: в нём ключ
    throw new Error(`YouTube ${path} ${res.status}: ${text.slice(0, 200)}`);
  }
  return await res.json();
}

// Только публичные, встраиваемые видео, не «для детей» (как и в приложении)
// deno-lint-ignore no-explicit-any
function toVideos(items: any[]): Video[] {
  return (items ?? [])
    .filter((v) => {
      const s = v.status;
      return s?.embeddable !== false && s?.madeForKids !== true && (s?.privacyStatus ?? "public") === "public";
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

/** Популярная музыка: videos.list, 1 единица квоты. */
async function popular(apiKey: string): Promise<Video[]> {
  const r = await yt("videos", {
    part: "snippet,contentDetails,status",
    chart: "mostPopular",
    videoCategoryId: "10",
    regionCode: REGION,
    maxResults: 25,
  }, apiKey);
  return toVideos(r.items);
}

/** Поиск музыкальных встраиваемых видео: 100 единиц квоты + 1 на детали. */
async function search(q: string, apiKey: string): Promise<Video[]> {
  const found = await yt("search", {
    part: "id",
    type: "video",
    videoCategoryId: "10",
    videoEmbeddable: "true",
    videoSyndicated: "true",
    maxResults: 20,
    q,
  }, apiKey);
  // deno-lint-ignore no-explicit-any
  const ids: string[] = (found.items ?? []).map((i: any) => i.id?.videoId).filter(Boolean);
  if (ids.length === 0) return [];
  const details = await yt("videos", { part: "snippet,contentDetails,status", id: ids.join(",") }, apiKey);
  return toVideos(details.items).sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

Deno.serve(async () => {
  const apiKey = Deno.env.get("YOUTUBE_API_KEY");
  if (!apiKey) return json({ ok: false, error: "Secret YOUTUBE_API_KEY is not set" }, 500);

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: { persistSession: false } },
  );

  const today = quotaDay();
  const { data: rows, error } = await supabase.from("yt_cache").select("key, quota_day, attempted_at");
  if (error) return json({ ok: false, error: error.message }, 500);
  const byKey = new Map((rows ?? []).map((r) => [r.key as string, r]));

  const targets: { key: string; load: () => Promise<Video[]> }[] = [
    { key: `popular:${REGION}`, load: () => popular(apiKey) },
    ...GENRE_QUERIES.map((q) => ({ key: `search:${q}`, load: () => search(q, apiKey) })),
  ];

  const result = {
    today,
    refreshed: [] as string[],
    fresh: [] as string[],
    skipped: [] as string[],
    errors: [] as string[],
  };

  for (const t of targets) {
    const row = byKey.get(t.key);
    if (row && Number(row.quota_day) === today) { result.fresh.push(t.key); continue; }
    // Недавняя неудачная попытка: не долбим YouTube повторно
    if (row?.attempted_at && Date.now() - new Date(row.attempted_at as string).getTime() < RETRY_AFTER_MS) {
      result.skipped.push(t.key);
      continue;
    }
    await supabase.from("yt_cache").upsert({ key: t.key, attempted_at: new Date().toISOString() });
    try {
      const videos = await t.load();
      if (videos.length === 0) { result.errors.push(`${t.key}: пустой ответ`); continue; }
      const { error: e } = await supabase.from("yt_cache").upsert({
        key: t.key,
        videos,
        quota_day: today,
        updated_at: new Date().toISOString(),
      });
      if (e) throw new Error(e.message);
      result.refreshed.push(t.key);
    } catch (e) {
      result.errors.push(`${t.key}: ${e instanceof Error ? e.message : String(e)}`);
      if (e instanceof QuotaError) break;
    }
  }

  return json({ ok: result.errors.length === 0, ...result });
});
