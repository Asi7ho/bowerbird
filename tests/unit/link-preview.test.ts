// Unit tests for the link-preview parsers and the private-host
// gate (electron/link-preview.ts): the SSRF boundary, tested
// without launching the app. No DOM, no Electron, so these run
// in plain vitest on every push and PR.
import { describe, expect, it } from "vitest";
import {
  decodeEntities,
  fetchPublic,
  isPrivateHost,
  linkHref,
  metaContent,
  readCappedText,
  resolveHttpUrl,
  tagContent,
} from "../../electron/link-preview";

// The callers pass new URL(input).hostname, so the gate sees
// the hostname after WHATWG normalisation — test it that way
// for the forms a URL can smuggle in.
function hostOf(input: string): string {
  return new URL(input).hostname;
}

describe("isPrivateHost", () => {
  it.each([
    ["localhost", true],
    ["localhost.", true],
    ["127.0.0.1", true],
    ["127.0.0.2", true],
    ["10.0.0.1", true],
    ["10.255.255.255", true],
    ["172.16.0.1", true],
    ["172.31.255.255", true],
    ["172.32.0.1", false],
    ["192.168.0.1", true],
    ["192.168.1.1", true],
    ["169.254.1.1", true],
    ["0.0.0.0", true],
    ["0.1.2.3", true],
    ["100.64.0.1", true],
    ["100.127.255.255", true],
    ["100.128.0.1", false],
    ["app.localhost", true],
    ["localhost.localdomain", true],
    ["8.8.8.8", false],
    ["93.184.216.34", false],
    ["example.com", false],
    ["foo.local", true],
    ["", true],
  ])("%s -> %s", (host, expected) => {
    expect(isPrivateHost(host)).toBe(expected);
  });

  it("rejects IPv6 localhost and private ranges, bracketed or not", () => {
    for (const host of ["::1", "[::1]", "fe80::1", "[fe80::1]", "fc00::1", "fd12:3456::1"]) {
      expect(isPrivateHost(host)).toBe(true);
    }
    expect(isPrivateHost("2001:db8::1")).toBe(false);
    expect(isPrivateHost("[2001:db8::1]")).toBe(false);
  });

  it("decodes IPv4-mapped IPv6, where the embedded address is hex", () => {
    // WHATWG URL returns the mapped form as "::ffff:7f00:1" for
    // 127.0.0.1 — the dotted checks never see it.
    expect(isPrivateHost(hostOf("http://[::ffff:7f00:1]/"))).toBe(true);
    expect(isPrivateHost(hostOf("http://[::ffff:0a00:1]/"))).toBe(true);
    expect(isPrivateHost(hostOf("http://[::ffff:c0a8:101]/"))).toBe(true);
    expect(isPrivateHost(hostOf("http://[::ffff:808:808]/"))).toBe(false);
    expect(isPrivateHost(hostOf("http://[::ffff:6440:1]/"))).toBe(true);
    expect(isPrivateHost(hostOf("http://[::ffff:0:1]/"))).toBe(true);
  });

  it("catches hex, octal and decimal IPv4, which the URL parser normalises", () => {
    // The first three lines used to assert what new URL()
    // returns — the parser's normalisation, not the gate.
    // What matters here is the gate itself: each of these
    // smuggled forms lands on 127.0.0.1, which is private.
    for (const input of ["http://0x7f000001/", "http://0177.0.0.1/", "http://2130706433/"]) {
      expect(isPrivateHost(hostOf(input))).toBe(true);
    }
  });
});

describe("readCappedText", () => {
  it("reads a small body whole, and only a prefix past the cap", async () => {
    await expect(readCappedText(new Response("hello"), 300000)).resolves.toEqual({
      text: "hello",
      truncated: false,
    });
    const big = await readCappedText(new Response("x".repeat(100)), 10);
    expect(big.truncated).toBe(true);
    expect(big.text).toBe("x".repeat(10));
    await expect(readCappedText(new Response(""), 10)).resolves.toEqual({
      text: "",
      truncated: false,
    });
  });
});

describe("decodeEntities", () => {
  it("decodes named, decimal and hex entities", () => {
    expect(decodeEntities("a &amp; b &lt;c&gt; &quot;q&quot; &#39;s&#39; &nbsp;x")).toBe(
      "a & b <c> \"q\" 's'  x",
    );
    expect(decodeEntities("&#65;&#x42;")).toBe("AB");
    expect(decodeEntities("no entities")).toBe("no entities");
  });
});

describe("metaContent", () => {
  it("finds og/twitter/description content in either quote style", () => {
    const html = `<meta property="og:title" content="Hello &amp; bye"><meta name='description' content='plain'>`;
    expect(metaContent(html, "og:title")).toBe("Hello & bye");
    expect(metaContent(html, "description")).toBe("plain");
    expect(metaContent(html, "og:image")).toBeNull();
  });
});

describe("tagContent", () => {
  it("reads a tag's text, decoded", () => {
    expect(tagContent("<title>Fish &amp; Chips</title>", "title")).toBe("Fish & Chips");
    expect(tagContent("<title></title>", "title")).toBeNull();
    expect(tagContent("<p>no title here</p>", "title")).toBeNull();
  });
});

describe("linkHref", () => {
  it("finds icon and apple-touch-icon links, nothing else", () => {
    const html = `<link rel="stylesheet" href="/a.css"><link rel="icon" href="/favicon.ico"><link rel="apple-touch-icon" href="/touch.png">`;
    expect(linkHref(html, ["icon", "apple-touch-icon"])).toBe("/favicon.ico");
    expect(linkHref(html, ["apple-touch-icon"])).toBe("/touch.png");
    expect(linkHref(html, ["manifest"])).toBeNull();
  });
});

describe("resolveHttpUrl", () => {
  const page = "https://example.com/page";
  it("keeps a public image URL and resolves a relative one", () => {
    expect(resolveHttpUrl("https://cdn.example.com/i.png", page)).toBe("https://cdn.example.com/i.png");
    expect(resolveHttpUrl("/i.png", page)).toBe("https://example.com/i.png");
  });
  it("drops an image URL pointing at a private host", () => {
    expect(resolveHttpUrl("http://127.0.0.1:8080/i.png", page)).toBeNull();
    expect(resolveHttpUrl("http://localhost/i.png", page)).toBeNull();
    expect(resolveHttpUrl("http://169.254.169.254/latest/meta-data/", page)).toBeNull();
    expect(resolveHttpUrl("http://192.168.1.1/i.png", page)).toBeNull();
    expect(resolveHttpUrl("//10.0.0.5/i.png", page)).toBeNull();
  });
  it("drops non-http schemes and unparseable URLs", () => {
    expect(resolveHttpUrl("ftp://example.com/i.png", page)).toBeNull();
    expect(resolveHttpUrl("javascript:alert(1)", page)).toBeNull();
    expect(resolveHttpUrl("data:image/png;base64,AAA", page)).toBeNull();
    expect(resolveHttpUrl("http://[::1", page)).toBeNull();
    expect(resolveHttpUrl(null, page)).toBeNull();
  });
});

describe("fetchPublic", () => {
  // A stub fetch that answers from a script and records every
  // URL it was actually asked for — the proof that a refused
  // hop is never requested.
  function stub(responses: Array<{ status: number; location?: string; body?: string }>) {
    const calls: string[] = [];
    const impl = async (input: string, _init?: RequestInit): Promise<Response> => {
      calls.push(input);
      const next = responses.shift() ?? { status: 200, body: "" };
      return new Response(next.body ?? "", {
        status: next.status,
        headers: next.location ? { location: next.location } : {},
      });
    };
    return { impl, calls };
  }

  it("follows public redirects and returns the final response", async () => {
    const { impl, calls } = stub([
      { status: 301, location: "https://example.com/b" },
      { status: 302, location: "/c" },
      { status: 200, body: "done" },
    ]);
    const res = await fetchPublic("https://example.com/a", impl);
    expect(res.status).toBe(200);
    await expect(res.text()).resolves.toBe("done");
    expect(calls).toEqual(["https://example.com/a", "https://example.com/b", "https://example.com/c"]);
  });

  it("refuses a redirect to a private host without requesting it", async () => {
    const { impl, calls } = stub([{ status: 307, location: "http://127.0.0.1/secret" }]);
    await expect(fetchPublic("https://example.com/a", impl)).rejects.toThrow("redirected to a private address");
    expect(calls).toEqual(["https://example.com/a"]);
  });

  it("refuses a redirect to a non-http scheme", async () => {
    const { impl, calls } = stub([{ status: 302, location: "ftp://example.com/x" }]);
    await expect(fetchPublic("https://example.com/a", impl)).rejects.toThrow("redirected to a non-http address");
    expect(calls).toEqual(["https://example.com/a"]);
  });

  it("refuses a direct private URL without fetching", async () => {
    const { impl, calls } = stub([]);
    await expect(fetchPublic("http://192.168.1.1/", impl)).rejects.toThrow("not a public web address");
    expect(calls).toEqual([]);
  });

  it("refuses an unparseable URL", async () => {
    const { impl, calls } = stub([]);
    await expect(fetchPublic("http://[::1", impl)).rejects.toThrow("not a valid URL");
    expect(calls).toEqual([]);
  });

  it("stops after five redirects", async () => {
    const hops = Array.from({ length: 7 }, (_, i) => ({ status: 302, location: `https://example.com/${i + 1}` }));
    const { impl, calls } = stub(hops);
    await expect(fetchPublic("https://example.com/0", impl)).rejects.toThrow("redirected too many times");
    expect(calls).toHaveLength(6);
  });

  it("returns a redirect response with nowhere to go as-is", async () => {
    const { impl, calls } = stub([{ status: 302, body: "" }]);
    const res = await fetchPublic("https://example.com/a", impl);
    expect(res.status).toBe(302);
    expect(calls).toEqual(["https://example.com/a"]);
  });
});
