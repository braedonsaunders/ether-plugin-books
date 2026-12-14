import { buildUserAgent, cacheGet, cachePut } from "./cache.ts";
import {
  decodeXmlEntities,
  fnv1aHex,
  rethrowIfHostFault,
  safeHttpsUrl,
} from "./text.ts";
import type {
  BookDirectSource,
  EtherHttpRequest,
  EtherHttpResponse,
  KindItem,
  PlayableSource,
  PluginSettings,
} from "./types.ts";

const STANDARD_EBOOKS = "https://standardebooks.org";
const VERIFIED_TTL_SEC = 6 * 3600;
const PROBE_BYTES = 4096;

export function directBookFiles(item: KindItem) {
  return (item.hints?.directSources ?? [])
    .filter((source) => source.url)
    .map((source, index) => ({
      source,
      index,
      id: `direct-${item.id}-${index}`,
    }));
}

function header(resp: EtherHttpResponse, name: string): string {
  return (
    Object.entries(resp.headers ?? {}).find(
      ([key]) => key.toLowerCase() === name,
    )?.[1] ?? ""
  );
}

function isHtml(type: string): boolean {
  return /^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/i.test(type.trim());
}

function acceptsPrefix(
  source: BookDirectSource,
  body: string,
  base64?: string,
  mime = "",
): boolean {
  if (isHtml(source.mime) || isHtml(mime)) return false;
  if (
    source.format === "epub" ||
    source.format === "cbz" ||
    /(?:\+zip|\/zip|\/x-cbz)(?:\s*;|$)/i.test(source.mime) ||
    /(?:\+zip|\/zip|\/x-cbz)(?:\s*;|$)/i.test(mime)
  ) {
    // The sixth base64 digit includes bits from the fifth byte, if present.
    return base64 ? /^UEsDB[A-P]/.test(base64) : body.startsWith("PK\x03\x04");
  }
  if (source.format === "pdf") {
    return base64 ? /^JVBERi[0-3]/.test(base64) : body.startsWith("%PDF-");
  }
  return (
    Boolean(base64 || body) &&
    !/<(?:!doctype\s+html\b|html[\s>])/i.test(body.slice(0, PROBE_BYTES))
  );
}

function standardEbooksContinuation(
  url: string,
  markup: string,
): string | undefined {
  const path =
    /^https:\/\/standardebooks\.org(\/ebooks\/[\w/-]+\/downloads\/[\w.-]+\.epub)(?:\?[^#]*)?$/i.exec(
      url,
    )?.[1];
  if (!path) return undefined;
  for (const [tag] of markup.matchAll(/<meta\b[^>]*>/gi)) {
    if (!/\bhttp-equiv\s*=\s*["']refresh["']/i.test(tag)) continue;
    const content = /\bcontent\s*=\s*(["'])(.*?)\1/i.exec(tag)?.[2];
    const target = /^\s*0\s*;\s*url\s*=\s*(\S+)\s*$/i.exec(
      decodeXmlEntities(content ?? ""),
    )?.[1];
    const relative = target?.startsWith(STANDARD_EBOOKS + "/")
      ? target.slice(STANDARD_EBOOKS.length)
      : target;
    const prefix = path + "?download-token=";
    if (
      relative?.startsWith(prefix) &&
      /^\d{1,12}\.[a-f0-9]{64}$/.test(relative.slice(prefix.length))
    ) {
      return STANDARD_EBOOKS + relative;
    }
  }
  return undefined;
}

function startsAtZero(resp: EtherHttpResponse): boolean {
  return (
    resp.status === 200 ||
    (resp.status === 206 &&
      /^bytes 0-\d+\//i.test(header(resp, "content-range")))
  );
}

function probeRequest(
  url: string,
  headers: Record<string, string>,
): EtherHttpRequest {
  return {
    url,
    headers: {
      ...headers,
      "Cache-Control": "no-cache",
      Range: `bytes=0-${PROBE_BYTES - 1}`,
    },
    timeoutMs: 1500,
  };
}

function probeBook(
  url: string,
  headers: Record<string, string>,
): EtherHttpResponse | undefined {
  try {
    return ether.http.fetch(probeRequest(url, headers));
  } catch (err) {
    // Some hosts ignore Range and return a file larger than the host can
    // buffer. The streaming cache can still download and verify that file.
    if (/response larger than/i.test(String(err))) return undefined;
    throw err;
  }
}

function sourceHeaders(
  source: BookDirectSource,
  settings: PluginSettings,
): Record<string, string> {
  return { "User-Agent": buildUserAgent(settings), Accept: source.mime };
}

function availabilityKey(source: BookDirectSource): string {
  return `book-available:${fnv1aHex(`${source.url}\n${source.format}\n${source.mime}`)}`;
}

function recordAvailability(
  source: BookDirectSource,
  available: boolean,
): void {
  cachePut(
    availabilityKey(source),
    { url: source.url, available },
    available ? 600 : 60,
  );
}

export function availableBookFiles(
  items: KindItem[],
  settings: PluginSettings,
): Set<string> {
  const available = new Set<string>();
  const probes = items.flatMap(directBookFiles).flatMap(({ id, source }) => {
    const url = safeHttpsUrl(source.url);
    if (!url || isHtml(source.mime)) return [];
    const cached = cacheGet<{ url: string; available: boolean }>(
      availabilityKey(source),
    );
    if (cached?.url === source.url) {
      if (cached.available) available.add(id);
      return [];
    }
    return [
      {
        id,
        source,
        url,
        request: probeRequest(url, sourceHeaders(source, settings)),
      },
    ];
  });
  for (let offset = 0; offset < probes.length; offset += 64) {
    const batch = probes.slice(offset, offset + 64);
    const responses = ether.http.fetchMany(batch.map(({ request }) => request));
    for (const [index, { id, source, url }] of batch.entries()) {
      const response = responses[index];
      if (!response || "error" in response) continue;
      // Standard Ebooks issues this public continuation only after locating
      // the file. The resolver checks the actual ZIP bytes on acquisition.
      const found =
        startsAtZero(response) &&
        (Boolean(standardEbooksContinuation(url, response.body)) ||
          acceptsPrefix(
            source,
            response.body,
            response.bodyBase64,
            header(response, "content-type"),
          ));
      recordAvailability(source, found);
      if (found) available.add(id);
    }
  }
  return available;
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

  const headers = sourceHeaders(source, settings);
  try {
    let downloadUrl = url;
    let response = probeBook(url, headers);
    if (response && !startsAtZero(response)) return undefined;
    const continuation =
      response && standardEbooksContinuation(url, response.body);
    if (continuation) {
      downloadUrl = continuation;
      response = probeBook(downloadUrl, headers);
    }
    const metadata =
      response ??
      ether.http.fetch({
        url: downloadUrl,
        method: "HEAD",
        headers,
        timeoutMs: 1500,
      });
    const mime = header(metadata, "content-type");
    if (
      !startsAtZero(metadata) ||
      isHtml(mime) ||
      (response &&
        !acceptsPrefix(source, response.body, response.bodyBase64, mime))
    ) {
      return undefined;
    }

    let book: VerifiedBook;
    if (response?.status === 200) {
      const { ref } = ether.cache.put(libraryKey, name, {
        body: response.body,
        bodyBase64: response.bodyBase64,
      });
      book = { url, blobRef: ref };
    } else {
      // Serve the immutable copy, after checking that the full download still
      // starts with the expected bytes.
      const stored = ether.http.fetchToCache({
        url: downloadUrl,
        headers,
        libraryKey,
        name,
      });
      if (stored.status !== 200) return undefined;
      const prefix = ether.cache.read(stored.blob, { offset: 0, length: 5 });
      if (!acceptsPrefix(source, "", prefix.bodyBase64, mime)) return undefined;
      book = { url, blobRef: stored.blob, size: stored.size };
    }
    cachePut(cacheKey, book, VERIFIED_TTL_SEC);
    return book;
  } catch (err) {
    if ((err as { code?: string })?.code !== "forbidden")
      rethrowIfHostFault(err);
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
    const book = verifiedBook(
      source,
      libraryKey,
      `${id}.${source.format}`,
      settings,
    );
    recordAvailability(source, Boolean(book));
    if (!book) return [];
    return [
      {
        id,
        label: source.label || `${source.format.toUpperCase()} edition`,
        pattern: "download",
        mime: source.mime,
        blobRef: book.blobRef,
        size: book.size,
      },
    ];
  });
}
