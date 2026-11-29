// Link previews and the private-host gate, main process only.
//
// Pure functions — no electron imports — so the SSRF boundary
// they enforce can be unit-tested without launching the app.
// main.ts imports them; the fetch handlers there do the I/O.

// Read a fetch body as text, stopping at maxBytes: a server
// must not be able to OOM the main process with a multi-GB
// body the caller only slices afterwards. The meta tags a
// preview needs sit at the top of the document, so a prefix
// is enough for fetchPreview; callers that need the whole
// body check `truncated`.
export async function readCappedText(
  res: Response,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  if (!res.body) return { text: "", truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    for (; ;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        // Keep only up to the cap, then stop reading.
        chunks.push(value.subarray(0, maxBytes - total));
        total = maxBytes;
        truncated = true;
        await reader.cancel();
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    buf.set(c, off);
    off += c.byteLength;
  }
  return { text: new TextDecoder().decode(buf), truncated };
}

// ---------------------------------------------------------------- link preview

export function decodeEntities(s: string): string {
  let out = s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ");
  out = out.replace(/&#(x[0-9a-fA-F]+|\d+);/g, (_m, num) => {
    const code = num.startsWith("x") ? parseInt(num.slice(1), 16) : parseInt(num, 10);
    return Number.isNaN(code) ? _m : String.fromCodePoint(code);
  });
  return out;
}

export function metaContent(html: string, property: string): string | null {
  const re = /<meta[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const tag = m[0];
    if (tag.includes(`property="${property}"`) || tag.includes(`property='${property}'`) || tag.includes(`name="${property}"`) || tag.includes(`name='${property}'`)) {
      const cm = /content=(?:"([^"]*)"|'([^']*)')/.exec(tag);
      if (cm) {
        const value = decodeEntities((cm[1] ?? cm[2] ?? "").trim());
        if (value) return value;
      }
    }
  }
  return null;
}

export function tagContent(html: string, tag: string): string | null {
  const m = new RegExp(`<${tag}>([^<]*)</${tag}>`, "i").exec(html);
  if (!m) return null;
  const value = decodeEntities(m[1].trim());
  return value || null;
}

// Href of the first <link> whose rel matches one of the wanted kinds
// (e.g. "icon", "apple-touch-icon"), or null.
export function linkHref(html: string, kinds: string[]): string | null {
  const re = /<link[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const tag = m[0];
    const rel = /rel=(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    const href = /href=(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    if (!rel || !href) continue;
    const relLower = (rel[1] ?? rel[2] ?? "").toLowerCase();
    const hrefValue = decodeEntities((href[1] ?? href[2] ?? "").trim());
    if (hrefValue && kinds.some((k) => relLower.includes(k))) return hrefValue;
  }
  return null;
}

export function isPrivateHost(host: string): boolean {
  let h = String(host || "").toLowerCase().replace(/\.$/, "");
  // WHATWG URL returns IPv6 hostnames bracketed ("[::1]"), so
  // strip the brackets or the IPv6 checks below never match.
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  // Loopback by name: *.localhost resolves to 127.0.0.1 on
  // macOS and systemd, and localhost.localdomain sits in
  // /etc/hosts on many Linux systems.
  if (!h || h === "localhost" || h.endsWith(".localhost") || h === "localhost.localdomain" || h.endsWith(".local") || h === "0.0.0.0") return true;
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 0) return true;
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 127 || (a === 169 && b === 254)) return true;
    // CGNAT 100.64.0.0/10 — not RFC 1918, but the ISP's
    // internal network, not a public web address.
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (h === "::1" || h.startsWith("fe80:")) return true;
  // Unique-local addresses are fc00::/7, so the first hextet
  // runs fc00–fdff — a literal "fd00:" prefix check misses
  // fd12:: and the rest of the range.
  const firstHextet = Number.parseInt(h.split(":")[0] || "", 16);
  if (!Number.isNaN(firstHextet) && firstHextet >= 0xfc00 && firstHextet <= 0xfdff) return true;
  // IPv4-mapped IPv6: WHATWG URL returns the embedded address
  // in hex ("::ffff:7f00:1" for 127.0.0.1), so the dotted
  // ::ffff: checks never see it. Decode the first hextet:
  // 0000-00ff is 0.x, 7f00-7fff is 127.x, 0a00-0aff is 10.x,
  // ac10-ac1f is 172.16-31, 6440-647f is 100.64-127, c0a8 is
  // 192.168, a9fe is 169.254.
  if (h.startsWith("::ffff:")) {
    const rest = h.slice("::ffff:".length);
    if (rest.includes(".")) {
      const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(rest);
      if (!m) return false;
      const [a, b] = [Number(m[1]), Number(m[2])];
      if (a === 0) return true;
      if (a === 10) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 192 && b === 168) return true;
      if (a === 127 || (a === 169 && b === 254)) return true;
      if (a === 100 && b >= 64 && b <= 127) return true;
      return false;
    }
    const first = Number.parseInt(rest.split(":")[0] || "", 16);
    if (Number.isNaN(first)) return false;
    if (first >= 0x0000 && first <= 0x00ff) return true;
    if (first >= 0x7f00 && first <= 0x7fff) return true;
    if (first >= 0x0a00 && first <= 0x0aff) return true;
    if (first >= 0xac10 && first <= 0xac1f) return true;
    if (first >= 0x6440 && first <= 0x647f) return true;
    if (first === 0xc0a8) return true;
    if (first === 0xa9fe) return true;
    return false;
  }
  return false;
}

// Fetch a URL, following redirects only to public http(s)
// addresses. Every hop is validated BEFORE the request goes
// out: fetch's built-in redirect following only reports where
// it landed afterwards, so a 307/308 to a private host would
// already have delivered the request by the time the check
// runs. The fetch implementation is a parameter so the hop
// validation is unit-testable without the network.
export async function fetchPublic(
  startUrl: string,
  fetchImpl: (input: string, init?: RequestInit) => Promise<Response>,
  opts: { maxRedirects?: number; timeoutMs?: number; headers?: Record<string, string> } = {},
): Promise<Response> {
  const maxRedirects = opts.maxRedirects ?? 5;
  let current = startUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    let parsed: URL;
    try {
      parsed = new URL(current);
    } catch {
      throw new Error("preview URL is not a valid URL");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(hop === 0 ? "preview URL is not a public web address" : "preview URL redirected to a non-http address");
    }
    if (isPrivateHost(parsed.hostname)) {
      throw new Error(hop === 0 ? "preview URL is not a public web address" : "preview URL redirected to a private address");
    }
    const res = await fetchImpl(current, {
      headers: opts.headers,
      signal: opts.timeoutMs ? AbortSignal.timeout(opts.timeoutMs) : undefined,
      redirect: "manual",
    });
    if (res.status !== 301 && res.status !== 302 && res.status !== 303 && res.status !== 307 && res.status !== 308) return res;
    const location = res.headers.get("location");
    if (!location) return res;
    // A refused hop must not leave its body unread: cancel it
    // so the socket does not linger.
    try { await res.body?.cancel(); } catch { /* already gone */ }
    if (hop === maxRedirects) throw new Error("preview URL redirected too many times");
    try {
      current = new URL(location, current).href;
    } catch {
      throw new Error("preview URL is not a valid URL");
    }
  }
  throw new Error("preview URL redirected too many times");
}

// Resolve a possibly-relative image/icon URL against the page
// URL, and only ever hand the renderer an http(s) URL to a
// public host: a public page can point og:image at a localhost
// or link-local address, and the renderer fetches it on every
// card render. The page URL itself was already gated; the
// image host was not.
export function resolveHttpUrl(href: string | null, base: string): string | null {
  if (!href) return null;
  try {
    const u = new URL(href, base);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (isPrivateHost(u.hostname)) return null;
    return u.href;
  } catch {
    return null;
  }
}
