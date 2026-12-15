// Recognises an exact-item reference typed into search: an ISBN, an upstream
// catalogue id, a provider page link, or one of this plugin's own item ids.
// Pure parsing only; curated.ts resolves the reference against the providers.

export type BookRef =
  | { type: "isbn"; isbn: string }
  | { type: "ol-work"; id: string }
  | { type: "ol-edition"; id: string }
  | { type: "asin"; asin: string }
  | { type: "hardcover-slug"; slug: string }
  | { type: "librivox-id"; id: string }
  | { type: "librivox-slug"; slug: string }
  | { type: "standard-ebooks"; slug: string }
  | { type: "gutenberg"; id: string }
  | { type: "item"; id: string; kind: "books" | "audiobooks" };

export interface ParsedBookQuery {
  ref: BookRef;
  // True when the query was a page link (never worth a free-text search as typed).
  isLink: boolean;
  // Words taken from a link slug, searched as text when the exact lookup misses.
  fallbackText?: string;
}

export function isValidIsbn(raw: string): boolean {
  const s = raw.toUpperCase();
  if (/^\d{9}[\dX]$/.test(s)) {
    let sum = 0;
    for (let i = 0; i < 10; i++) {
      const v = s[i] === "X" ? 10 : s.charCodeAt(i) - 48;
      sum += v * (10 - i);
    }
    return sum % 11 === 0;
  }
  if (/^\d{13}$/.test(s)) {
    if (!s.startsWith("978") && !s.startsWith("979")) return false;
    let sum = 0;
    for (let i = 0; i < 13; i++) {
      sum += (s.charCodeAt(i) - 48) * (i % 2 === 0 ? 1 : 3);
    }
    return sum % 10 === 0;
  }
  return false;
}

function slugWords(slug: string): string | undefined {
  const words = slug
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return words.length >= 3 ? words : undefined;
}

const LIBRIVOX_RESERVED = new Set([
  "api",
  "search",
  "author",
  "reader",
  "group",
  "pages",
  "category",
  "categories",
  "forum",
  "wp-content",
  "wp-admin",
  "collections",
  "rss",
  "feed",
  "uploads",
]);

function parseLink(host: string, path: string, query: string): ParsedBookQuery | null {
  const h = host.toLowerCase().replace(/^(?:www|m)\./, "");

  if (h === "openlibrary.org") {
    let m = /^\/works\/(OL\d+W)\b/i.exec(path);
    if (m) return { ref: { type: "ol-work", id: m[1].toUpperCase() }, isLink: true };
    m = /^\/books\/(OL\d+M)\b/i.exec(path);
    if (m) return { ref: { type: "ol-edition", id: m[1].toUpperCase() }, isLink: true };
    m = /^\/isbn\/([\dXx-]+)/.exec(path);
    if (m) {
      const isbn = m[1].replace(/-/g, "").toUpperCase();
      if (isValidIsbn(isbn)) return { ref: { type: "isbn", isbn }, isLink: true };
    }
    return null;
  }

  if (/^audible\.[a-z.]+$/.test(h)) {
    const segs = path.split("/").filter(Boolean);
    const at = segs.findIndex((s) => s === "pd" || s === "ac");
    const asinParam = /(?:^|&)asin=([A-Za-z0-9]{10})(?:&|$)/.exec(query);
    let asin: string | undefined;
    let titleSlug: string | undefined;
    if (at >= 0) {
      const rest = segs.slice(at + 1);
      for (let i = rest.length - 1; i >= 0; i--) {
        if (/^[A-Za-z0-9]{10}$/.test(rest[i]) && /\d/.test(rest[i])) {
          asin = rest[i].toUpperCase();
          titleSlug = rest.slice(0, i).join("-") || undefined;
          break;
        }
      }
    }
    if (!asin && asinParam) asin = asinParam[1].toUpperCase();
    if (!asin) return null;
    const fallbackText = titleSlug
      ? slugWords(decodeURIComponentSafe(titleSlug).replace(/-(?:audiobook|podcast)$/i, ""))
      : undefined;
    return { ref: { type: "asin", asin }, isLink: true, fallbackText };
  }

  if (h === "hardcover.app") {
    const m = /^\/books\/([a-z0-9][a-z0-9-]{0,200})(?:\/|$)/i.exec(path);
    if (!m) return null;
    const slug = m[1].toLowerCase();
    return { ref: { type: "hardcover-slug", slug }, isLink: true, fallbackText: slugWords(slug) };
  }

  if (h === "librivox.org") {
    const idParam = /(?:^|&)id=(\d+)(?:&|$)/.exec(query);
    if (path.startsWith("/api/") && idParam) {
      return { ref: { type: "librivox-id", id: idParam[1] }, isLink: true };
    }
    const m = /^\/([a-z0-9][a-z0-9-]{2,200})\/?$/i.exec(path);
    if (!m || LIBRIVOX_RESERVED.has(m[1].toLowerCase())) return null;
    const slug = m[1].toLowerCase();
    const titlePart = slug.split("-by-")[0].replace(/-(?:v|version)-?\d+$/, "");
    return { ref: { type: "librivox-slug", slug }, isLink: true, fallbackText: slugWords(titlePart) };
  }

  if (h === "standardebooks.org") {
    const m = /^\/ebooks\/([a-z0-9][a-z0-9-]*)\/([a-z0-9][a-z0-9-]*)(?:\/([a-z0-9][a-z0-9_-]*))?(?:\/|$)/i.exec(path);
    if (!m) return null;
    const parts = [m[1], m[2]];
    if (m[3] && m[3] !== "downloads" && m[3] !== "text") parts.push(m[3]);
    const slug = parts.join("/").toLowerCase();
    return { ref: { type: "standard-ebooks", slug }, isLink: true, fallbackText: slugWords(m[2]) };
  }

  if (h === "gutenberg.org" || h === "gutenberg.net") {
    const m = /^\/(?:ebooks|cache\/epub|files)\/(\d+)(?:[/.-]|$)/i.exec(path);
    if (!m) return null;
    return { ref: { type: "gutenberg", id: m[1] }, isLink: true };
  }

  return null;
}

function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

const OWN_ID_RE =
  /^(?:(ol-OL\d+W)|(hc-\d+)|(hca-\d+)|(aud-[A-Z0-9]{10})|(lv-\d+)|(gutenberg-\d+)|(se-[a-z0-9]+(?:[-_][a-z0-9]+){2,}))$/;

export function parseBookQuery(input: string): ParsedBookQuery | null {
  const q = (input || "").trim().replace(/^[<"'(]+|[>"')]+$/g, "").trim();
  if (!q || q.length > 400) return null;

  // Page links, with or without scheme.
  const link = /^(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})(\/[^?#\s]*)?(?:\?([^#\s]*))?(?:#\S*)?$/i.exec(q);
  if (link && (link[2] || /^https?:\/\//i.test(q))) {
    return parseLink(link[1], link[2] || "/", link[3] || "");
  }

  const own = OWN_ID_RE.exec(q);
  if (own) {
    const audio = Boolean(own[3] || own[4] || own[5]);
    return { ref: { type: "item", id: q, kind: audio ? "audiobooks" : "books" }, isLink: false };
  }

  let m = /^(OL\d+)([WM])$/i.exec(q);
  if (m) {
    const id = `${m[1].toUpperCase()}${m[2].toUpperCase()}`;
    return {
      ref: m[2].toUpperCase() === "W" ? { type: "ol-work", id } : { type: "ol-edition", id },
      isLink: false,
    };
  }

  const isbnText = q.replace(/^isbn(?:-1[03])?\s*:?\s*/i, "");
  if (/^[\dXx][\dXx\s-]{8,20}$/.test(isbnText)) {
    const isbn = isbnText.replace(/[\s-]/g, "").toUpperCase();
    if (isValidIsbn(isbn)) return { ref: { type: "isbn", isbn }, isLink: false };
  }

  m = /^(B0[A-Z0-9]{8})$/i.exec(q);
  if (m && /\d/.test(q.slice(2))) {
    return { ref: { type: "asin", asin: m[1].toUpperCase() }, isLink: false };
  }

  return null;
}

// Which media kind a reference can produce an item for. "both" means the
// provider serves either kind (Hardcover, ISBNs).
export function refKind(ref: BookRef): "books" | "audiobooks" | "both" {
  switch (ref.type) {
    case "ol-work":
    case "ol-edition":
    case "standard-ebooks":
    case "gutenberg":
      return "books";
    case "asin":
    case "librivox-id":
    case "librivox-slug":
      return "audiobooks";
    case "item":
      return ref.kind;
    default:
      return "both";
  }
}
