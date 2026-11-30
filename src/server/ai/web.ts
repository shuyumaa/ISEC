import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { readDoc, transaction } from "../db";
import { actor } from "../actor";
import { FormError, text } from "../forms";
import { open, seal } from "../secret";

/*
 * The assistant's way onto the internet: read a page, download a picture,
 * search. Every request is checked at connect time against the address the
 * name really resolves to, so the assistant can never be pointed at this
 * server, the local network or cloud metadata (no SSRF), even through
 * redirects or DNS tricks.
 */

/** Test-only escape hatch (never set in production): allow private addresses. */
const allowPrivate = process.env.ISEC_FETCH_ALLOW_PRIVATE === "1";

function privateV4(ip: string) {
  const [a, b] = ip.split(".").map(Number) as [number, number];
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
}
export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 4) return privateV4(ip);
  const v = ip.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v);
  if (mapped) return privateV4(mapped[1]!);
  return v === "::" || v === "::1" || v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe8") || v.startsWith("fe9") || v.startsWith("fea") || v.startsWith("feb") || v.startsWith("ff") || v.startsWith("64:ff9b") || v.startsWith("2001:db8");
}

/** DNS lookup that refuses names pointing at private/internal addresses. */
const guardedLookup: NonNullable<http.RequestOptions["lookup"]> = (hostname, options, cb) => {
  dnsLookup(hostname, { ...(options as object), all: true }, (err, addresses) => {
    if (err) return (cb as (e: Error | null, a?: LookupAddress[] | string, f?: number) => void)(err);
    const list = addresses as LookupAddress[];
    const bad = list.find((a) => isPrivateAddress(a.address));
    if (bad && !allowPrivate) return (cb as (e: Error) => void)(new FormError(`${hostname} points to a private network address; the assistant can only open public websites.`));
    if ((options as { all?: boolean }).all) (cb as (e: null, a: LookupAddress[]) => void)(null, list);
    else (cb as (e: null, a: string, f: number) => void)(null, list[0]!.address, list[0]!.family);
  });
};

export interface Fetched {
  url: string;
  status: number;
  type: string;
  body: Buffer;
}

/** GET a public http(s) URL: 5 redirects, 12 s, `maxBytes` at most. */
export async function safeGet(raw: string, maxBytes = 3 * 1024 * 1024, accept = "*/*"): Promise<Fetched> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new FormError("That isn't a full web address (https://…).");
  }
  for (let hop = 0; hop <= 5; hop++) {
    if (!/^https?:$/.test(url.protocol)) throw new FormError("Only http:// and https:// addresses can be opened.");
    if (url.username || url.password) throw new FormError("Addresses with a username or password can't be opened.");
    if (url.port && !["80", "443", "8080", "8443"].includes(url.port) && !allowPrivate) throw new FormError("That port isn't allowed.");
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (isIP(host) && isPrivateAddress(host) && !allowPrivate) throw new FormError("Private network addresses can't be opened.");
    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const mod = url.protocol === "https:" ? https : http;
      const req = mod.get(url, { lookup: guardedLookup, timeout: 12_000, headers: { "User-Agent": "Mozilla/5.0 (compatible; ISEC-assistant/1.0)", Accept: accept, "Accept-Language": "en,zh;q=0.8" } }, resolve);
      req.on("timeout", () => req.destroy(new FormError("The website took too long to answer.")));
      req.on("error", reject);
    });
    const loc = res.headers.location;
    if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && loc) {
      res.resume();
      url = new URL(loc, url);
      continue;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of res) {
      size += (c as Buffer).length;
      if (size > maxBytes) {
        res.destroy();
        throw new FormError(`That file is larger than ${Math.round(maxBytes / 1024 / 1024)} MB.`);
      }
      chunks.push(c as Buffer);
    }
    return { url: url.toString(), status: res.statusCode ?? 0, type: String(res.headers["content-type"] ?? ""), body: Buffer.concat(chunks) };
  }
  throw new FormError("Too many redirects.");
}

const ENT: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };
const decode = (s: string) =>
  s.replace(/&(#x?[0-9a-f]+|[a-z]+|#39);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1]?.toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return ENT[e.toLowerCase()] ?? m;
  });

/** Readable text of an HTML page, plus its pictures (for logos and photos). */
export function pageText(html: string, base: string) {
  const title = decode(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.trim() ?? "");
  const meta = (name: string) => decode(new RegExp(`<meta[^>]+(?:name|property)=["']${name}["'][^>]*content=["']([^"']*)["']`, "i").exec(html)?.[1] ?? "");
  const images: { url: string; alt: string }[] = [];
  const og = meta("og:image");
  const abs = (u: string) => {
    try {
      return new URL(decode(u), base).toString();
    } catch {
      return "";
    }
  };
  if (og) images.push({ url: abs(og), alt: "og:image" });
  for (const m of html.matchAll(/<img\b[^>]*>/gi)) {
    const src = /\bsrc=["']([^"']+)["']/i.exec(m[0])?.[1];
    if (!src || src.startsWith("data:")) continue;
    images.push({ url: abs(src), alt: decode(/\balt=["']([^"']*)["']/i.exec(m[0])?.[1] ?? "").slice(0, 80) });
    if (images.length >= 25) break;
  }
  const body = html
    .replace(/<(script|style|noscript|svg|template|iframe)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article|\/header|\/footer)\b[^>]*>/gi, "\n")
    .replace(/<(td|th)\b[^>]*>/gi, "\t")
    .replace(/<[^>]+>/g, " ");
  const textOut = decode(body)
    .split("\n")
    .map((l) => l.replace(/[ \t\f\v ]+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
  return { title, description: meta("description") || meta("og:description"), text: textOut, images: images.filter((i) => i.url) };
}

/* -------------------------------- Search -------------------------------- */

export const SEARCH_PROVIDERS = {
  tavily: { label: "Tavily", hint: "Free tier at tavily.com. Works with every AI provider." },
  brave: { label: "Brave Search", hint: "Key from api-dashboard.search.brave.com. Works with every AI provider." },
} as const;
export type SearchProvider = keyof typeof SEARCH_PROVIDERS;
export interface SearchConfig {
  provider: SearchProvider;
  keySealed: string;
  keyHint: string;
  updatedAt: string;
}
export const getSearchConfig = () => readDoc<SearchConfig>("ai", "search");

export function saveSearchConfig(form: FormData) {
  const provider = text(form, "searchProvider", { required: true, label: "Search provider" });
  if (!(provider in SEARCH_PROVIDERS)) throw new FormError("Choose a search provider.", "searchProvider");
  const key = String(form.get("searchKey") ?? "").trim();
  const before = getSearchConfig();
  if (key && (key.length < 8 || key.length > 300 || /\s/.test(key))) throw new FormError("That doesn't look like an API key.", "searchKey");
  if (!key && before?.provider !== provider) throw new FormError("Paste the API key for this search provider.", "searchKey");
  const cfg: SearchConfig = { provider: provider as SearchProvider, keySealed: key ? seal(key) : before!.keySealed, keyHint: key ? key.slice(-4) : before!.keyHint, updatedAt: new Date().toISOString() };
  transaction((tx) => tx.put("ai", "search", cfg), actor(), "set web search provider");
}
export const clearSearchConfig = () => transaction((tx) => tx.remove("ai", "search"), actor(), "remove web search provider");

export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
}

export async function webSearch(query: string, max = 8): Promise<SearchHit[]> {
  const c = getSearchConfig();
  if (!c) throw new FormError("No search provider is set up (AI settings → Web search).");
  const key = open(c.keySealed);
  if (!key) throw new FormError("The saved search key can't be read any more. Paste it again in AI settings.");
  if (c.provider === "tavily") {
    const r = await fetch("https://api.tavily.com/search", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({ query, max_results: max, search_depth: "basic" }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) throw new FormError(`Tavily refused the search (HTTP ${r.status}).`);
    const j = (await r.json()) as { results?: { title: string; url: string; content: string }[] };
    return (j.results ?? []).map((x) => ({ title: x.title, url: x.url, snippet: x.content.slice(0, 500) }));
  }
  const r = await fetch(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${max}`, {
    headers: { Accept: "application/json", "X-Subscription-Token": key },
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) throw new FormError(`Brave Search refused the search (HTTP ${r.status}).`);
  const j = (await r.json()) as { web?: { results?: { title: string; url: string; description: string }[] } };
  return (j.web?.results ?? []).map((x) => ({ title: x.title, url: x.url, snippet: decode(x.description.replace(/<[^>]+>/g, "")).slice(0, 500) }));
}
