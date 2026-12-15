// Public-domain EPUB catalog providers:
// 1. Standard Ebooks (https://standardebooks.org/feeds/atom/new-releases)
// 2. Optional Gutendex / Project Gutenberg (https://gutendex.com/books/)

import { fetchJson, fetchText } from "../cache.ts";
import {
  canonicalizeGenres,
  clampSummary,
  decodeXmlEntities,
  dedupeStrings,
  extractYear,
  normalizeLanguage,
  normalizeText,
  parseIsoDateToUnix,
  safeHttpsUrl,
  stableExternalId,
} from "../text.ts";
import type { BookDirectSource, NormalizedEntry, PersonCredit, PluginSettings } from "../types.ts";

const SE_FEED_URL = "https://standardebooks.org/feeds/atom/new-releases";
const GUTENDEX_BASE = "https://gutendex.com/books/";

function extractTagContent(block: string, tag: string): string {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i");
  const m = re.exec(block);
  return m ? decodeXmlEntities(m[1].trim()) : "";
}

function extractAllTags(block: string, tag: string): string[] {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "gi");
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(block)) !== null) {
    out.push(m[1]);
  }
  return out;
}

function parseAttributes(tagStr: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tagStr)) !== null) {
    attrs[m[1].toLowerCase()] = decodeXmlEntities(m[2] ?? m[3] ?? "");
  }
  return attrs;
}

export function parseStandardEbooksAtom(xml: string, limit = 60): NormalizedEntry[] {
  if (!xml) return [];
  const entries: NormalizedEntry[] = [];
  const entryRe = /<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi;
  let match: RegExpExecArray | null;
  let rank = 0;

  while ((match = entryRe.exec(xml)) !== null && entries.length < limit) {
    const block = match[1];
    const rawId = extractTagContent(block, "id");
    const title = extractTagContent(block, "title");
    if (!title || !rawId) continue;

    // Extract authors from <author><name>...</name></author>
    const authorBlocks = extractAllTags(block, "author");
    const authors: PersonCredit[] = [];
    for (const ab of authorBlocks) {
      const name = extractTagContent(ab, "name");
      if (name) authors.push({ name, role: "Author" });
    }

    const summaryRaw = extractTagContent(block, "content") || extractTagContent(block, "summary");
    const summary = clampSummary(summaryRaw);
    const published = extractTagContent(block, "published") || extractTagContent(block, "updated");
    const issued = extractTagContent(block, "dc:issued") || extractTagContent(block, "dcterms:issued");
    const rawIssuedYear = extractYear(issued);
    // Standard Ebooks <published>/<updated> is the ebook release timestamp (2026), not original publication year.
    const year = rawIssuedYear && rawIssuedYear < 2000 ? rawIssuedYear : undefined;
    const released = year ? Math.floor(Date.UTC(year, 0, 1) / 1000) : undefined;
    const langRaw = extractTagContent(block, "dc:language") || "en";

    // Extract categories
    const rawCats: string[] = ["Classics"];
    const catRe = /<category\s+([^>]+?)\/?>/gi;
    let cm: RegExpExecArray | null;
    while ((cm = catRe.exec(block)) !== null) {
      const a = parseAttributes(cm[1]);
      if (a["label"]) rawCats.push(a["label"]);
      else if (a["term"]) rawCats.push(a["term"]);
    }
    const genres = dedupeStrings(["Classics", ...canonicalizeGenres(rawCats, 5)], 6);

    // Extract cover image & EPUB acquisition links
    let coverUrl: string | undefined;
    let thumbUrl: string | undefined;
    let epubUrl: string | undefined;
    let advancedEpubUrl: string | undefined;

    const linkRe = /<link\s+([^>]+?)\/?>/gi;
    let lm: RegExpExecArray | null;
    while ((lm = linkRe.exec(block)) !== null) {
      const a = parseAttributes(lm[1]);
      const rel = (a["rel"] || "").toLowerCase();
      const type = (a["type"] || "").toLowerCase();
      const href = safeHttpsUrl(a["href"]);
      if (!href) continue;

      if (rel === "http://opds-spec.org/image" || rel === "image") {
        coverUrl = href;
      } else if (rel === "http://opds-spec.org/image/thumbnail" || rel === "thumbnail") {
        thumbUrl = href;
      } else if (
        type.includes("application/epub+zip") &&
        (rel.includes("acquisition") || rel === "enclosure" || href.endsWith(".epub"))
      ) {
        if (href.includes("_advanced.epub") || href.includes("kepub")) {
          if (!advancedEpubUrl) advancedEpubUrl = href;
        } else if (!epubUrl) {
          epubUrl = href;
        }
      }
    }

    const bestEpub = epubUrl || advancedEpubUrl;
    const directSources: BookDirectSource[] = [];
    if (bestEpub) {
      directSources.push({
        url: bestEpub,
        mime: "application/epub+zip",
        format: "epub",
        label: "Standard Ebooks EPUB",
      });
    }

    const slugPart = rawId.replace(/^https?:\/\/standardebooks\.org\/ebooks\//i, "").replace(/\/+$/, "");
    const curated = ["Free classics"];
    rank++;

    entries.push({
      kind: "books",
      source: "standard-ebooks",
      sourceId: stableExternalId("se", slugPart || title),
      title,
      summary,
      year,
      released,
      releaseDate: year ? String(year) : undefined,
      rating: 8.5,
      authors: authors.length > 0 ? authors : [{ name: "Various authors", role: "Author" }],
      genres,
      curated,
      publisher: "Standard Ebooks",
      format: "epub",
      language: normalizeLanguage(langRaw) || "English",
      coverUrl: coverUrl || thumbUrl,
      directSources: directSources.length > 0 ? directSources : undefined,
    });
  }

  return entries;
}

export function fetchStandardEbooks(settings: PluginSettings, limit = 45): NormalizedEntry[] {
  if (!settings.enableStandardEbooks) return [];
  const resp = fetchText(SE_FEED_URL, {
    provider: "standardebooks",
    settings,
    headers: { Accept: "application/atom+xml, application/xml, text/xml" },
  });
  if (!resp || resp.status < 200 || resp.status >= 300 || !resp.body) {
    return [];
  }
  return parseStandardEbooksAtom(resp.body, limit);
}

export function searchStandardEbooks(
  query: string,
  settings: PluginSettings,
  limit = 12,
): NormalizedEntry[] {
  const all = fetchStandardEbooks(settings, 60);
  const q = normalizeText(query);
  if (!q) return all.slice(0, limit);
  const terms = q.split(/\s+/).filter(Boolean);
  return all
    .filter((item) => {
      const hay = normalizeText(
        `${item.title} ${item.authors.map((a) => a.name).join(" ")} ${item.genres.join(" ")}`,
      );
      return terms.every((t) => hay.includes(t));
    })
    .slice(0, limit);
}

interface GutendexAuthor {
  name?: string;
}

interface GutendexBook {
  id: number;
  title?: string;
  authors?: GutendexAuthor[];
  subjects?: string[];
  bookshelves?: string[];
  languages?: string[];
  formats?: Record<string, string>;
  download_count?: number;
}

interface GutendexResponse {
  results?: GutendexBook[];
}

function flipLastFirst(name: string): string {
  const parts = name.split(",").map((s) => s.trim()).filter(Boolean);
  if (parts.length === 2) return `${parts[1]} ${parts[0]}`;
  return name.trim();
}

function mapGutendexBook(b: GutendexBook): NormalizedEntry | null {
  if (!b?.id || !b.title) return null;
  const formats = b.formats || {};
  const epubUrl =
    safeHttpsUrl(formats["application/epub+zip"]) ||
    safeHttpsUrl(
      Object.entries(formats).find(([k]) => k.toLowerCase().includes("epub"))?.[1],
    );
  const coverUrl = safeHttpsUrl(formats["image/jpeg"]);
  const authors: PersonCredit[] = (b.authors || [])
    .map((a) => (a.name ? flipLastFirst(a.name) : ""))
    .filter(Boolean)
    .map((name) => ({ name, role: "Author" }));
  const rawSubjects = [...(b.subjects || []), ...(b.bookshelves || []), "Classics"];
  const genres = dedupeStrings(["Classics", ...canonicalizeGenres(rawSubjects, 5)], 6);
  const directSources: BookDirectSource[] = epubUrl
    ? [{ url: epubUrl, mime: "application/epub+zip", format: "epub", label: "Project Gutenberg EPUB" }]
    : [];
  return {
    kind: "books",
    source: "gutenberg",
    sourceId: stableExternalId("gutenberg", String(b.id)),
    title: b.title.trim(),
    rating: b.download_count && b.download_count > 5000 ? 8.2 : 7.8,
    authors: authors.length > 0 ? authors : [{ name: "Various authors", role: "Author" }],
    genres,
    curated: ["Free classics"],
    publisher: "Project Gutenberg",
    format: "epub",
    language: normalizeLanguage(b.languages?.[0] || "en") || "English",
    coverUrl,
    directSources: directSources.length > 0 ? directSources : undefined,
  };
}

export function fetchGutendexBooks(
  settings: PluginSettings,
  query = "",
  limit = 20,
): NormalizedEntry[] {
  if (!settings.enableGutenberg) return [];
  const params: string[] = ["mime_type=application%2Fepub%2Bzip"];
  if (settings.language === "en") params.push("languages=en");
  if (query.trim()) params.push(`search=${encodeURIComponent(query.trim())}`);
  const url = `${GUTENDEX_BASE}?${params.join("&")}`;
  const data = fetchJson<GutendexResponse>(url, {
    provider: "gutendex",
    settings,
    cacheKey: `gdx:${settings.language}:${query.trim().toLowerCase()}`,
    cacheTtlSec: 6 * 3600,
  });
  if (!data?.results) return [];

  const out: NormalizedEntry[] = [];
  for (const b of data.results) {
    if (out.length >= limit) break;
    const mapped = mapGutendexBook(b);
    if (mapped) out.push(mapped);
  }
  return out;
}

// Loads one Project Gutenberg book by its ebook number (gutenberg.org/ebooks/<n>).
export function fetchGutendexById(idOrNum: string, settings: PluginSettings): NormalizedEntry | null {
  if (!settings.enableGutenberg) return null;
  const num = idOrNum.replace(/^gutenberg-/, "");
  if (!/^\d{1,7}$/.test(num)) return null;
  const data = fetchJson<GutendexResponse>(`${GUTENDEX_BASE}?ids=${num}`, {
    provider: "gutendex",
    settings,
    cacheKey: `gdx:id:${num}`,
    cacheTtlSec: 24 * 3600,
  });
  const book = data?.results?.find((b) => String(b.id) === num);
  return book ? mapGutendexBook(book) : null;
}

function metaContent(html: string, property: string): string {
  const re = new RegExp(`<meta\\s+[^>]*property="${property}"[^>]*>`, "i");
  const tag = re.exec(html)?.[0];
  if (!tag) return "";
  return decodeXmlEntities(/content="([^"]*)"/i.exec(tag)?.[1] || "").trim();
}

// Builds a Standard Ebooks entry from the book's own page
// (standardebooks.org/ebooks/<author>/<title>[/<translator>]). The public feed
// only lists new releases, and the full feeds need a Patrons Circle login, so
// the page is the one public by-slug source. The id matches the feed's.
export function parseStandardEbookPage(html: string, slug: string): NormalizedEntry | null {
  if (!html) return null;
  const titleRaw = /<h1[^>]*property="schema:name"[^>]*>([\s\S]*?)<\/h1>/i.exec(html)?.[1] || "";
  const title = decodeXmlEntities(titleRaw.replace(/<[^>]+>/g, "")).trim();
  if (!title) return null;
  const authors: PersonCredit[] = [];
  const authorRe = /property="schema:author"[^>]*>\s*<span[^>]*property="schema:name"[^>]*>([^<]+)<\/span>/gi;
  let am: RegExpExecArray | null;
  while ((am = authorRe.exec(html)) !== null) {
    const name = decodeXmlEntities(am[1]).trim();
    if (name && !authors.some((a) => a.name === name)) authors.push({ name, role: "Author" });
  }
  const descBlock = /<div[^>]*property="schema:description"[^>]*>([\s\S]*?)<\/div>/i.exec(html)?.[1];
  const summary = clampSummary(descBlock || metaContent(html, "schema:abstract"));
  const subjects: string[] = ["Classics"];
  const subjRe = /<a href="\/subjects\/[^"]+">([^<]+)<\/a>/gi;
  let sm: RegExpExecArray | null;
  while ((sm = subjRe.exec(html)) !== null) subjects.push(decodeXmlEntities(sm[1]));
  const genres = dedupeStrings(["Classics", ...canonicalizeGenres(subjects, 5)], 6);
  const base = `https://standardebooks.org/ebooks/${slug}`;
  const coverUrl = safeHttpsUrl(metaContent(html, "schema:image")) || safeHttpsUrl(metaContent(html, "og:image"));
  const epubs: string[] = [];
  const epubRe = /href="([^"]+\.epub)"/gi;
  let em: RegExpExecArray | null;
  while ((em = epubRe.exec(html)) !== null) {
    const href = em[1].startsWith("/") ? `https://standardebooks.org${em[1]}` : em[1];
    const safe = safeHttpsUrl(href);
    if (safe && safe.startsWith(`${base}/downloads/`)) epubs.push(safe);
  }
  const epub =
    epubs.find((u) => !u.includes("_advanced.epub") && !u.endsWith(".kepub.epub")) || epubs[0];
  return {
    kind: "books",
    source: "standard-ebooks",
    sourceId: stableExternalId("se", slug),
    title,
    summary,
    rating: 8.5,
    authors: authors.length > 0 ? authors : [{ name: "Various authors", role: "Author" }],
    genres,
    curated: ["Free classics"],
    publisher: "Standard Ebooks",
    format: "epub",
    language: normalizeLanguage((metaContent(html, "schema:inLanguage") || "en").slice(0, 2)) || "English",
    coverUrl,
    directSources: epub
      ? [{ url: epub, mime: "application/epub+zip", format: "epub", label: "Standard Ebooks EPUB" }]
      : undefined,
  };
}

export function fetchStandardEbookBySlug(slug: string, settings: PluginSettings): NormalizedEntry | null {
  if (!settings.enableStandardEbooks) return null;
  const clean = slug.toLowerCase().replace(/^\/+|\/+$/g, "");
  if (!/^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9_-]*)?$/.test(clean)) return null;
  const resp = fetchText(`https://standardebooks.org/ebooks/${clean}`, {
    provider: "standardebooks",
    settings,
    headers: { Accept: "text/html, application/xhtml+xml" },
  });
  if (!resp || resp.status < 200 || resp.status >= 300 || !resp.body) return null;
  return parseStandardEbookPage(resp.body, clean);
}
