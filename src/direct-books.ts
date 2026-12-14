import { buildUserAgent, cacheGet, cachePut } from "./cache.ts";
import { decodeXmlEntities, fnv1aHex, rethrowIfHostFault, safeHttpsUrl } from "./text.ts";
import type { BookDirectSource, EtherHttpResponse, KindItem, PlayableSource, PluginSettings } from "./types.ts";

const STANDARD_EBOOKS = "https://standardebooks.org";
const VERIFIED_TTL_SEC = 6 * 3600;
const PROBE_BYTES = 4096;

export function directBookFiles(item: KindItem) {
  return (item.hints?.directSources ?? [])
    .filter((source) => source.url)
    .map((source, index) => ({ source, index, id: `direct-${item.id}-${index}` }));
}

function header(resp: EtherHttpResponse, name: string): string {
  return Object.entries(resp.headers ?? {}).find(([key]) => key.toLowerCase() === name)?.[1] ?? "";
}

function isHtml(type: string): boolean {
  return /^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/i.test(type.trim());
}

function acceptsPrefix(source: BookDirectSource, body: string, base64?: string, mime = ""): boolean {
  if (isHtml(source.mime) || isHtml(mime) || /<(?:!doctype\s+html\b|html[\s>])/i.test(body.slice(0, PROBE_BYTES))) {
    return false;
  }
  if (
    source.format === "epub" || source.format === "cbz" ||
    /(?:\+zip|\/zip|\/x-cbz)(?:\s*;|$)/i.test(source.mime) ||
    /(?:\+zip|\/zip|\/x-cbz)(?:\s*;|$)/i.test(mime)
  ) {
    // The sixth base64 digit includes bits from the fifth byte, if present.
    return base64 ? /^UEsDB[A-P]/.test(base64) : body.startsWith("PK\x03\x04");
  }
  if (source.format === "pdf") {
    return base64 ? /^JVBERi[0-3]/.test(base64) : body.startsWith("%PDF-");
  }
  return Boolean(base64 || body);
}

function standardEbooksContinuation(url: string, markup: string): string | undefined {
  const path = /^https:\/\/standardebooks\.org(\/ebooks\/[\w/-]+\/downloads\/[\w.-]+\.epub)(?:\?[^#]*)?$/i.exec(url)?.[1];
  if (!path) return undefined;
  for (const [tag] of markup.matchAll(/<meta\b[^>]*>/gi)) {
    if (!/\bhttp-equiv\s*=\s*["']refresh["']/i.test(tag)) continue;
    const content = /\bcontent\s*=\s*(["'])(.*?)\1/i.exec(tag)?.[2];
    const target = /^\s*0\s*;\s*url\s*=\s*(\S+)\s*$/i.exec(decodeXmlEntities(content ?? ""))?.[1];
    const relative = target?.startsWith(STANDARD_EBOOKS + "/") ? target.slice(STANDARD_EBOOKS.length) : target;
    const prefix = path + "?download-token=";
    if (relative?.startsWith(prefix) && /^\d{1,12}\.[a-f0-9]{64}$/.test(relative.slice(prefix.length))) {
      return STANDARD_EBOOKS + relative;
    }
  }
  return undefined;
}

function startsAtZero(resp: EtherHttpResponse): boolean {
  return resp.status === 200 ||
    (resp.status === 206 && /^bytes 0-\d+\//i.test(header(resp, "content-range")));
}

function probe(url: string, headers: Record<string, string>): EtherHttpResponse {
  return ether.http.fetch({
    url,
    headers: { ...headers, Range: `bytes=0-${PROBE_BYTES - 1}` },
    timeoutMs: 1500,
  });
}

interface VerifiedBook {
  url: string;
  blobRef: string;
  size?: number;
}

function verifiedBook(
  source: BookDirectSource,
  libraryKey: string,
  name: string,
  settings: PluginSettings,
): VerifiedBook | undefined {
  const url = safeHttpsUrl(source.url);
  if (!url || isHtml(source.mime)) return undefined;
  const cacheKey = `book-download:${fnv1aHex(url)}:${source.format}:${source.mime}`;
  const cached = cacheGet<VerifiedBook>(cacheKey);
  if (cached?.url === url) {
    try {
      // The blob is content-addressed. A short read also checks for eviction.
      ether.cache.read(cached.blobRef, { offset: 0, length: 1 });
      return cached;
    } catch (err) {
      rethrowIfHostFault(err);
    }
  }

  const headers = { "User-Agent": buildUserAgent(settings), Accept: source.mime };
  try {
    let downloadUrl = url;
    let response = probe(url, headers);
    if (!startsAtZero(response)) return undefined;
    const continuation = standardEbooksContinuation(url, response.body);
    if (continuation) {
      downloadUrl = continuation;
      response = probe(downloadUrl, headers);
    }
    const mime = header(response, "content-type");
    if (!startsAtZero(response) || !acceptsPrefix(source, response.body, response.bodyBase64, mime)) {
      return undefined;
    }

    let book: VerifiedBook;
    if (response.status === 200) {
      const { ref } = ether.cache.put(libraryKey, name, {
        body: response.body,
        bodyBase64: response.bodyBase64,
      });
      book = { url, blobRef: ref };
    } else {
      // Serve the immutable copy, after checking that the full download still
      // starts with the expected bytes.
      const stored = ether.http.fetchToCache({ url: downloadUrl, headers, libraryKey, name });
      if (stored.status !== 200) return undefined;
      const prefix = ether.cache.read(stored.blob, { offset: 0, length: 5 });
      if (!acceptsPrefix(source, "", prefix.bodyBase64, mime)) return undefined;
      book = { url, blobRef: stored.blob, size: stored.size };
    }
    cachePut(cacheKey, book, VERIFIED_TTL_SEC);
    return book;
  } catch (err) {
    if ((err as { code?: string })?.code !== "forbidden") rethrowIfHostFault(err);
    return undefined;
  }
}

export function resolveDirectBooks(
  item: KindItem,
  settings: PluginSettings,
  libraryKey: string,
  requestedSource?: string,
): PlayableSource[] {
  return directBookFiles(item).flatMap(({ source, id }) => {
    if (requestedSource && requestedSource !== id) return [];
    const book = verifiedBook(source, libraryKey, `${id}.${source.format}`, settings);
    if (!book) return [];
    return [{
      id,
      label: source.label || `${source.format.toUpperCase()} edition`,
      pattern: "download",
      mime: source.mime,
      blobRef: book.blobRef,
      size: book.size,
    }];
  });
}
