// AI key allowlist, main process only.
//
// The AI key only ever goes to make AI calls: the AI plugin's
// provider bases, or a local model server. The bridge is
// caller-blind — any renderer code, any plugin, can invoke
// ai-chat with any base — so the main process checks the
// destination before the key leaves, on the first request
// and on every redirect hop after it.
//
// Pure functions — no electron imports — so the boundary can
// be unit-tested without launching the app. main.ts imports
// them; the ai-chat handler there does the I/O.
import { isPrivateHost } from "./link-preview";

// The provider bases the AI plugin offers, in
// plugins/ai/settings.ts (PROVIDERS). Keep the two in sync —
// tests/unit/ai-allowlist.test.ts checks it.
export const AI_PROVIDER_BASES: readonly string[] = [
  "https://api.openai.com/v1",
  "https://ollama.com/v1",
  "https://generativelanguage.googleapis.com/v1beta/openai",
  "https://api.x.ai/v1",
  "https://api.deepseek.com/v1",
  "https://api.mistral.ai/v1",
  "https://openrouter.ai/api/v1",
];

// A local model server, as the ai-chat handler allows it:
// localhost by name, loopback by address, IPv6 or IPv4.
export function isLocalAiHost(hostname: string): boolean {
  const h = hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;
  return h === "localhost" || h === "127.0.0.1" || h === "::1";
}

function stripTrailingSlashes(s: string): string {
  return s.replace(/\/+$/, "");
}

// Is this base one of the provider bases (trailing-slash
// insensitive) or a local model server? Identity only — the
// handler checks protocol, credentials and private hosts
// separately, with their own errors, before calling this.
export function isAllowedAiBase(base: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(base);
  } catch {
    return false;
  }
  if (isLocalAiHost(parsed.hostname)) return true;
  return AI_PROVIDER_BASES.includes(stripTrailingSlashes(parsed.href));
}

// Is this redirect target a host the key may go to? The full
// gate, self-contained: a redirect may change the path, so
// the check is on the origin, not the exact base — but the
// host must still be a provider's host or a local server.
// Localhost is checked first: isPrivateHost counts it
// private, but a local model server is an AI destination.
export function isAllowedAiRedirectTarget(target: URL): boolean {
  if (target.username || target.password) return false;
  if (target.protocol !== "http:" && target.protocol !== "https:") return false;
  if (isLocalAiHost(target.hostname)) return true;
  if (target.protocol !== "https:") return false;
  if (isPrivateHost(target.hostname)) return false;
  return AI_PROVIDER_BASES.some((b) => new URL(b).origin === target.origin);
}
