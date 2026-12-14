import strings from "../i18n/en.json" with { type: "json" };
import type { KindItem, KindItemPart, PluginResponse } from "./types.ts";

export type BooksKind = "books" | "audiobooks";

export const AUDIOBOOK_TYPE = "application/audiobook+json";
const AUDIOBOOK_PROFILE =
  "https://readium.org/webpub-manifest/profiles/audiobook";
const ACQUISITION = "http://opds-spec.org/acquisition";

const FILE_TYPES: Record<string, string> = {
  epub: "application/epub+zip",
  pdf: "application/pdf",
  cbz: "application/vnd.comicbook+zip",
  mp3: "audio/mpeg",
  m4b: "audio/mp4",
};

export function available(item: KindItem): boolean {
  return item.playable && !item.unavailable;
}

function textField(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

function positive(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

function names(credits: unknown): string[] {
  if (!Array.isArray(credits)) return [];
  return credits.flatMap((credit) => {
    const name = textField(
      typeof credit === "object" && credit ? credit.name : credit,
    );
    return name ? [name] : [];
  });
}

export function authors(item: KindItem): string[] {
  return names(item.fields?.authors ?? item.hints?.authors);
}

function parts(item: KindItem): KindItemPart[] {
  return item.hints?.parts ?? [];
}

function duration(item: KindItem): number | undefined {
  const declared = parts(item);
  const times = declared.map((part) => positive(part.durationSec));
  if (times.length && times.every((time) => time !== undefined)) {
    return times.reduce<number>((sum, time) => sum + (time ?? 0), 0);
  }
  return positive(item.hints?.durationSec) ?? positive(item.fields?.duration);
}

function itemRef(kind: BooksKind, item: KindItem): string {
  return `pk:ether.books:${kind}:${item.id}`;
}

function itemUrl(base: string, kind: BooksKind, item: KindItem): string {
  return `${base}/items/${kind}/${encodeURIComponent(item.id)}`;
}

function metadata(kind: BooksKind, item: KindItem) {
  const authorNames = authors(item);
  const narratorNames = names(item.fields?.narrators ?? item.hints?.narrators);
  const audiobook = kind === "audiobooks";
  const released = new Date((item.released ?? 0) * 1000);
  const published =
    item.released && Number.isFinite(released.getTime())
      ? released.toISOString().slice(0, 10)
      : undefined;
  return {
    "@type": audiobook
      ? "https://schema.org/Audiobook"
      : "https://schema.org/Book",
    conformsTo: audiobook ? AUDIOBOOK_PROFILE : undefined,
    identifier: itemRef(kind, item),
    title: item.title,
    description: textField(item.summary),
    author: authorNames.length ? authorNames : undefined,
    narrator: narratorNames.length ? narratorNames : undefined,
    publisher: textField(item.fields?.publisher),
    published,
    duration: audiobook ? duration(item) : undefined,
    abridged:
      audiobook && typeof item.hints?.unabridged === "boolean"
        ? !item.hints.unabridged
        : undefined,
  };
}

function cover(item: KindItem) {
  return (
    item.art?.find((art) => art.role === "poster" && art.url) ??
    item.art?.find((art) => art.role === "thumb" && art.url)
  );
}

function coverLink(url: string, item: KindItem) {
  const art = cover(item);
  if (!art) return undefined;
  const extension = /\.(avif|gif|jxl|png|webp)(?:[?#]|$)/i.exec(art.url)?.[1];
  return {
    href: url + "/cover",
    type: extension ? `image/${extension.toLowerCase()}` : "image/jpeg",
    width: positive(art.width),
    height: positive(art.height),
  };
}

function formatType(item: KindItem, fallback: string): string {
  const format = textField(
    item.hints?.preferredFormat ?? item.fields?.format,
  )?.toLowerCase();
  return format && Object.prototype.hasOwnProperty.call(FILE_TYPES, format)
    ? FILE_TYPES[format]
    : fallback;
}

// The indices are the existing resolver's source IDs. Keep them stable even
// when a publication has several direct editions with different formats.
function ebookFiles(item: KindItem) {
  const direct = (item.hints?.directSources ?? []).filter(
    (source) => source.url,
  );
  return direct.length
    ? direct.map((source, index) => ({ type: source.mime, index }))
    : [{ type: formatType(item, FILE_TYPES.epub), index: undefined }];
}

function audioType(item: KindItem, part?: KindItemPart): string {
  return (
    part?.mime ||
    item.hints?.directSources?.find(
      (source) => source.url && source.mime.startsWith("audio/"),
    )?.mime ||
    formatType(item, FILE_TYPES.m4b)
  );
}

export function publication(base: string, kind: BooksKind, item: KindItem) {
  const url = itemUrl(base, kind, item);
  const image = coverLink(url, item);
  const links =
    kind === "books"
      ? ebookFiles(item).map(({ type, index }) => ({
          href: index === undefined ? url + "/file" : `${url}/file/${index}`,
          type,
          rel: ACQUISITION,
        }))
      : [
          {
            href: url + "/manifest.json",
            type: AUDIOBOOK_TYPE,
            rel: ACQUISITION,
          },
        ];
  const declared = parts(item);
  if (kind === "audiobooks" && declared.length <= 1) {
    links.push({
      href: declared.length ? url + "/part/0" : url + "/file",
      type: audioType(item, declared[0]),
      rel: ACQUISITION,
    });
  }
  return {
    metadata: metadata(kind, item),
    links,
    images: image ? [image] : undefined,
  };
}

export function audiobookManifest(base: string, item: KindItem) {
  const url = itemUrl(base, "audiobooks", item);
  const image = coverLink(url, item);
  const declared = parts(item);
  const readingOrder = declared.length
    ? declared.map((part, index) => ({
        href: `${url}/part/${index}`,
        type: audioType(item, part),
        title:
          textField(part.name) ??
          strings["opds.part"].replace("{number}", String(index + 1)),
        duration:
          positive(part.durationSec) ??
          (declared.length === 1 ? duration(item) : undefined),
      }))
    : [
        {
          href: url + "/file",
          type: audioType(item),
          title: item.title,
          duration: duration(item),
        },
      ];
  return {
    "@context": "http://readium.org/webpub-manifest/context.jsonld",
    metadata: metadata("audiobooks", item),
    links: [
      { href: url + "/manifest.json", type: AUDIOBOOK_TYPE, rel: "self" },
    ],
    readingOrder,
    resources: image ? [{ ...image, rel: "cover" }] : undefined,
  };
}

export function itemBytes(
  kind: BooksKind,
  item: KindItem,
  action: string,
  index: number | undefined,
): PluginResponse | undefined {
  const ref = itemRef(kind, item);
  if (action === "cover" && index === undefined) {
    const art = cover(item);
    if (art)
      return { status: 200, body: null, art: { itemRef: ref, role: art.role } };
  } else if (
    action === "part" &&
    kind === "audiobooks" &&
    index !== undefined &&
    parts(item)[index]
  ) {
    return {
      status: 200,
      body: null,
      media: { itemRef: ref, partIndex: index },
    };
  } else if (action === "file") {
    if (kind === "books") {
      if (!ebookFiles(item).some((file) => file.index === index))
        return undefined;
      const source =
        index === undefined ? undefined : `direct-${item.id}-${index}`;
      return { status: 200, body: null, media: { itemRef: ref, source } };
    }
    if (index === undefined && parts(item).length === 0) {
      return { status: 200, body: null, media: { itemRef: ref } };
    }
  }
  return undefined;
}
