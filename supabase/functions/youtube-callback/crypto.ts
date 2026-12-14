// Шифрование токена (AES-GCM, ключ YT_TOKEN_KEY, 64 hex-символа) и подпись параметра state (HMAC, ключ YT_STATE_KEY).
const enc = new TextEncoder();
const dec = new TextDecoder();
const fromHex = (h: string) => Uint8Array.from(h.match(/../g)!.map((b) => parseInt(b, 16)));
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const b64url = (u: Uint8Array) => b64(u).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64url = (s: string) => unb64(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));

const aesKey = () =>
  crypto.subtle.importKey("raw", fromHex(Deno.env.get("YT_TOKEN_KEY")!), "AES-GCM", false, ["encrypt", "decrypt"]);
const hmacKey = () =>
  crypto.subtle.importKey("raw", enc.encode(Deno.env.get("YT_STATE_KEY")!), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);

export async function encryptToken(plain: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(), enc.encode(plain)));
  return `${b64(iv)}.${b64(ct)}`;
}

export async function decryptToken(stored: string): Promise<string> {
  const [iv, ct] = stored.split(".");
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv) }, await aesKey(), unb64(ct));
  return dec.decode(plain);
}

/** state = userId.expiresAtMs.подпись; живёт 10 минут. */
export async function signState(userId: string): Promise<string> {
  const payload = `${userId}.${Date.now() + 10 * 60_000}`;
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(), enc.encode(payload)));
  return `${payload}.${b64url(sig)}`;
}

/** Возвращает id пользователя, если подпись верна и срок не вышел. */
export async function verifyState(state: string): Promise<string | null> {
  const parts = state.split(".");
  if (parts.length !== 3) return null;
  const [uid, exp, sig] = parts;
  try {
    const ok = await crypto.subtle.verify("HMAC", await hmacKey(), unb64url(sig), enc.encode(`${uid}.${exp}`));
    return ok && Number(exp) > Date.now() ? uid : null;
  } catch {
    return null;
  }
}
