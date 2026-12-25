/**
 * BingX API keys of subscribers (and the owner's REAL key) at rest: AES-256-GCM with a key derived from
 * SUBSCRIBER_KEYS_SECRET (a Replit Secret, never in code). A stored value is "v1:<iv>:<tag>:<ciphertext>"
 * in base64url. Also the read-only check that a key cannot move money.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";

const VERSION = "v1";

function masterKey(secret = process.env.SUBSCRIBER_KEYS_SECRET): Buffer {
  if (typeof secret !== "string" || secret.length < 32) {
    throw new Error("SUBSCRIBER_KEYS_SECRET must be set (at least 32 characters)");
  }
  return createHash("sha256").update(`cab-subscriber-keys:${secret}`).digest();
}

export function subscriberKeysConfigured(secret = process.env.SUBSCRIBER_KEYS_SECRET): boolean {
  return typeof secret === "string" && secret.length >= 32;
}

export function encryptSecret(plain: string, secret?: string): string {
  if (typeof plain !== "string" || plain.length === 0) throw new TypeError("nothing to encrypt");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", masterKey(secret), iv);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return [VERSION, iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), body.toString("base64url")].join(":");
}

export function decryptSecret(stored: string, secret?: string): string {
  const parts = typeof stored === "string" ? stored.split(":") : [];
  if (parts.length !== 4 || parts[0] !== VERSION) throw new Error("unsupported encrypted secret");
  const decipher = createDecipheriv("aes-256-gcm", masterKey(secret), Buffer.from(parts[1]!, "base64url"));
  decipher.setAuthTag(Buffer.from(parts[2]!, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(parts[3]!, "base64url")), decipher.final()]).toString("utf8");
}

/** BingX keys are long alphanumeric strings; reject anything else early. */
export function plausibleBingXKey(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9]{16,128}$/.test(value.trim());
}

// BingX key permission codes (GET /openApi/v1/account/apiPermissions):
// 1 spot trading, 2 read, 3 perpetual futures trading, 4 universal transfer,
// 5 withdraw, 7 sub-account transfer. Any money-moving right is refused.
export const FORBIDDEN_KEY_PERMISSIONS: readonly number[] = Object.freeze([4, 5, 7]);

type Fetch = typeof fetch;

/** Read-only, signed request for the key's own permissions on BingX mainnet; throws with a readable message. */
export async function readBingXKeyPermissions(
  { key, secret }: { key: string; secret: string },
  { fetchImpl = fetch, now = Date.now }: { fetchImpl?: Fetch; now?: () => number } = {},
): Promise<{ permissions: number[]; raw: unknown }> {
  const query = `timestamp=${now()}`;
  const signature = createHmac("sha256", secret).update(query).digest("hex");
  const response = await fetchImpl(
    `https://open-api.bingx.com/openApi/v1/account/apiPermissions?${query}&signature=${signature}`,
    { method: "GET", headers: { "X-BX-APIKEY": key }, signal: AbortSignal.timeout(10_000) },
  );
  const text = await response.text().catch(() => "");
  let body: any = null;
  try { body = JSON.parse(text); } catch { /* not JSON */ }
  // Some BingX account endpoints answer without the {code, data} wrapper.
  const data = body && typeof body === "object" && "data" in body ? body.data : body;
  const raw = Array.isArray(data) ? data : data?.permissions ?? data?.permission ?? data?.apiPermissions ?? null;
  const failed = !response.ok || (body && body.code !== undefined && Number(body.code) !== 0);
  if (failed || raw === null) {
    // Diagnosable without exposing anything: code, message, field names; long letter/digit runs are masked.
    const mask = (value: unknown) => String(value).replace(/[A-Za-z0-9]{16,}/g, "***").slice(0, 160);
    const detail = body && typeof body === "object"
      ? `code ${mask(body.code ?? "—")}${body.msg ? `, ${mask(body.msg)}` : ""}, поля: ${Object.keys(body).join(",")}` +
        (data && typeof data === "object" && data !== body ? `, data: ${Object.keys(data).join(",")}` : "")
      : `ответ не JSON: ${mask(text) || "пусто"}`;
    throw new Error(`проверка прав ключа: HTTP ${response.status}, ${detail}`);
  }
  const list: unknown[] | null = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : null;
  if (!list) throw new Error("проверка прав ключа: BingX не вернул список прав");
  return { permissions: list.map((value) => Number(String(value).trim())).filter(Number.isFinite), raw };
}

export function forbiddenPermissions(permissions: number[]): number[] {
  return permissions.filter((code) => FORBIDDEN_KEY_PERMISSIONS.includes(code));
}
