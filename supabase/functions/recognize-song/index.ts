// recognize-song: accepts a short audio clip, returns the recognized track.
// Input: JSON {audio: <base64>, mime?: string}  (or a raw audio body).
// Provider is isolated in recognize() so it can be swapped (AudD -> ACRCloud) without app changes.
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const DAILY_LIMIT = 20;
const MAX_BYTES = 1_500_000;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

function userId(req: Request): string | null {
  try {
    const t = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    const p = JSON.parse(atob(t.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    return typeof p.sub === "string" ? p.sub : null;
  } catch {
    return null;
  }
}

async function underLimit(uid: string): Promise<boolean> {
  const url = Deno.env.get("SUPABASE_URL")!;
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const r = await fetch(`${url}/rest/v1/rpc/bump_recognize`, {
    method: "POST",
    headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ uid, lim: DAILY_LIMIT }),
  });
  if (!r.ok) return false;
  return (await r.json()) === true;
}

type Found = {
  found: true; title: string; artist: string; album?: string;
  links: { spotify?: string; deezer?: string; apple?: string; page?: string };
};

type Err = { error: string; detail?: string };

const hex = (b: Uint8Array) => Array.from(b).map((x) => x.toString(16).padStart(2, "0")).join(" ");

/** What the bytes really are: the declared mime is not trusted. */
function fileKind(buf: Uint8Array, mime: string): { ext: string; type: string } {
  const tag = (o: number, n = 4) => String.fromCharCode(...buf.slice(o, o + n));
  if (tag(0) === "RIFF" && tag(8) === "WAVE") return { ext: "wav", type: "audio/wav" };
  if (tag(4) === "ftyp") return { ext: "m4a", type: "audio/mp4" };
  if (tag(0) === "OggS") return { ext: "ogg", type: "audio/ogg" };
  if (tag(0) === "fLaC") return { ext: "flac", type: "audio/flac" };
  if (tag(0, 3) === "ID3" || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)) return { ext: "mp3", type: "audio/mpeg" };
  const m = mime.toLowerCase();
  if (m.includes("mp4") || m.includes("aac") || m.includes("m4a")) return { ext: "m4a", type: "audio/mp4" };
  if (m.includes("mpeg") || m.includes("mp3")) return { ext: "mp3", type: "audio/mpeg" };
  return { ext: "bin", type: mime };
}

/** WAV: describes the header and the loudness for the logs, and fills in the data size if the recorder left it empty. */
function inspectWav(buf: Uint8Array): string {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const tag = (o: number) => String.fromCharCode(buf[o], buf[o + 1], buf[o + 2], buf[o + 3]);
  let o = 12, fmt = "no-fmt", dataOff = -1, declared = 0;
  while (o + 8 <= buf.length) {
    const id = tag(o), len = dv.getUint32(o + 4, true);
    if (id === "fmt " && o + 24 <= buf.length) {
      fmt = `format=${dv.getUint16(o + 8, true)} ch=${dv.getUint16(o + 10, true)} rate=${dv.getUint32(o + 12, true)} bits=${dv.getUint16(o + 22, true)}`;
    }
    if (id === "data") { dataOff = o + 8; declared = len; break; }
    o += 8 + len + (len & 1);
  }
  if (dataOff < 0) return `wav ${fmt} NO-DATA-CHUNK`;
  const actual = buf.length - dataOff;
  let note = "";
  if (declared === 0 || declared > actual) {
    dv.setUint32(dataOff - 4, actual, true);
    dv.setUint32(4, buf.length - 8, true);
    note = ` patched(declared=${declared})`;
  }
  const n = (declared === 0 || declared > actual ? actual : declared) >> 1;
  let peak = 0, sum = 0;
  for (let i = 0; i < n; i++) {
    const v = dv.getInt16(dataOff + i * 2, true);
    const a = v < 0 ? -v : v;
    if (a > peak) peak = a;
    sum += v * v;
  }
  return `wav ${fmt} bytes=${actual} peak=${peak} rms=${(n ? Math.sqrt(sum / n) : 0).toFixed(0)}${note}`;
}

async function recognize(audio: Uint8Array, mime: string): Promise<Found | { found: false } | Err> {
  const token = Deno.env.get("AUDD_API_TOKEN");
  if (!token) return { error: "not_configured" };
  const kind = fileKind(audio, mime);
  const info = kind.ext === "wav" ? inspectWav(audio) : `${kind.ext} bytes=${audio.length} head=${hex(audio.slice(0, 12))}`;
  console.log("clip", mime, info);
  const fd = new FormData();
  fd.append("api_token", token);
  fd.append("return", "spotify,deezer,apple_music");
  fd.append("file", new Blob([audio], { type: kind.type }), "clip." + kind.ext);
  const r = await fetch("https://api.audd.io/", { method: "POST", body: fd });
  const text = await r.text();
  let j: any = null;
  try { j = JSON.parse(text); } catch { /* not json */ }
  if (!j) {
    console.log("audd non-json", r.status, text.slice(0, 300));
    return { error: "upstream_" + r.status, detail: text.slice(0, 200) };
  }
  if (j.status !== "success") {
    const code = j?.error?.error_code;
    const msg = String(j?.error?.error_message ?? "").slice(0, 200);
    console.log("audd error", r.status, code, msg);
    // 901 = limit reached, 900 = bad token
    return { error: code === 901 || code === 900 ? "quota" : "upstream", detail: `audd ${code}: ${msg}` };
  }
  const x = j.result;
  if (!x) return { found: false };
  return {
    found: true,
    title: String(x.title ?? ""),
    artist: String(x.artist ?? ""),
    album: x.album ? String(x.album) : undefined,
    links: {
      spotify: x.spotify?.external_urls?.spotify,
      deezer: x.deezer?.link,
      apple: x.apple_music?.url,
      page: x.song_link,
    },
  };
}

function fromBase64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  const uid = userId(req);
  if (!uid) return json({ error: "auth" }, 401);

  let buf: Uint8Array;
  let mime = "audio/mp4";
  const ct = req.headers.get("content-type") ?? "";
  try {
    const raw = new Uint8Array(await req.arrayBuffer());
    // The app sends JSON {audio, mime}, but the content-type header does not always say so: the first byte decides
    let i = 0;
    while (i < raw.length && (raw[i] === 0x20 || raw[i] === 0x09 || raw[i] === 0x0a || raw[i] === 0x0d)) i++;
    const isJson = raw[i] === 0x7b;
    console.log("request", ct, raw.length, isJson ? "json" : "raw");
    if (isJson) {
      const b = JSON.parse(new TextDecoder().decode(raw));
      if (typeof b?.audio !== "string" || b.audio.length > MAX_BYTES * 1.4) return json({ error: "bad_input" }, 400);
      buf = fromBase64(b.audio);
      if (typeof b.mime === "string" && b.mime.startsWith("audio/")) mime = b.mime;
    } else {
      buf = raw;
      if (ct.startsWith("audio/")) mime = ct;
    }
  } catch {
    return json({ error: "bad_input" }, 400);
  }
  if (buf.length < 2000) return json({ error: "too_short" }, 400);
  if (buf.length > MAX_BYTES) return json({ error: "too_large" }, 413);

  if (!(await underLimit(uid))) return json({ error: "rate_limit", limit: DAILY_LIMIT }, 429);

  try {
    const res = await recognize(buf, mime);
    if ("error" in res) return json(res, res.error === "quota" ? 503 : 502);
    return json(res);
  } catch (e) {
    console.log("recognize exception", String(e));
    return json({ error: "upstream", detail: "exception: " + String(e).slice(0, 200) }, 502);
  }
});
