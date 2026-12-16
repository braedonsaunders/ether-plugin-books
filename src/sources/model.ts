import type { ItemHints, KindItem } from "../types.ts";
import type { Connection, RemoteFile } from "./connection.ts";

export const sourceLabels = { kavita: "Kavita", audiobookshelf: "Audiobookshelf", opds: "OPDS" } as const;

export type BookKind = "books" | "audiobooks";

export interface ReadingProgress {
  position?: number;
  fraction?: number;
  finished?: boolean;
  unit: "seconds" | "pages";
}

export interface Publication {
  id: string;
  title: string;
  files: RemoteFile[];
  audioSequence?: boolean;
  authors?: string[];
  narrators?: string[];
  genres?: string[];
  summary?: string;
  series?: string;
  seriesNumber?: string;
  year?: number;
  publisher?: string;
  language?: string;
  isbn?: string;
  durationSec?: number;
  pages?: number;
  cover?: string;
  chapters?: { title: string; start: number; end: number }[];
  progress?: ReadingProgress;
}

export interface SourcePage {
  publications: Publication[];
  next?: string;
}

export function hash(value: string): string {
  let first = 2166136261;
  let second = 5381;
  for (let i = 0; i < value.length; i++) {
    first = Math.imul(first ^ value.charCodeAt(i), 16777619);
    second = Math.imul(second, 33) ^ value.charCodeAt(i);
  }
  return (first >>> 0).toString(36) + "-" + (second >>> 0).toString(36);
}

export function short(value: unknown, limit = 500): string {
  return typeof value === "string" ? value.trim().slice(0, limit) : "";
}

export function names(values: (string | { name?: string })[] = []): string[] {
  return values.slice(0, 32).map((v) => short(typeof v === "string" ? v : v?.name, 120)).filter(Boolean);
}

const byExtension: Record<string, string> = {
  epub: "application/epub+zip",
  pdf: "application/pdf",
  cbz: "application/vnd.comicbook+zip",
  cbr: "application/vnd.comicbook-rar",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  m4b: "audio/mp4",
  aac: "audio/aac",
  flac: "audio/flac",
  ogg: "audio/ogg",
  opus: "audio/ogg",
  wav: "audio/wav",
};

export function mediaType(name: string, declared = ""): string | undefined {
  const mime = declared.split(";")[0].trim().toLowerCase();
  const extension = /\.([a-z0-9]+)$/i.exec(name.split("?")[0])?.[1].toLowerCase();
  if (extension && Object.prototype.hasOwnProperty.call(byExtension, extension)) return byExtension[extension];
  if (Object.values(byExtension).includes(mime)) return mime;
  if (mime === "application/x-cbz") return byExtension.cbz;
  if (mime === "application/x-cbr") return byExtension.cbr;
}

export function itemFor(
  conn: Connection,
  publication: Publication,
  files: RemoteFile[],
  kind: BookKind,
  library: string,
): KindItem {
  const authors = names(publication.authors);
  const narrators = names(publication.narrators);
  const extension = /\.([a-z0-9]+)$/i.exec(files[0].name)?.[1]?.toLowerCase();
  const knownExtension = extension && Object.prototype.hasOwnProperty.call(byExtension, extension) && byExtension[extension] === files[0].mime;
  const format = knownExtension ? extension.toUpperCase()
    : Object.entries(byExtension).find(([, mime]) => mime === files[0].mime)?.[0].toUpperCase();
  const sourceId = hash(conn.address + "\n" + library + "\n" + publication.id);
  const hints: ItemHints = {
    kind,
    source: conn.type,
    sourceId,
    title: publication.title,
    authors,
    ...(narrators.length ? { narrators } : {}),
    ...(files.length > 1 ? {
      parts: files.map(({ name, mime, size, durationSec }) => ({ name: short(name, 80), mime, size, durationSec })),
    } : {}),
    ...(kind === "audiobooks" ? { chapters: publication.chapters?.slice(0, 100).map((chapter) => ({
      title: short(chapter.title, 80), start: chapter.start, end: chapter.end,
    })) } : {}),
    importedProgress: publication.progress,
  };
  const hintsBytes = () => encodeURIComponent(JSON.stringify(hints)).replace(/%[\da-f]{2}/gi, "_").length;
  if (hints.parts && hintsBytes() > 16000) {
    // The resolver still has the original name, MIME, size and duration for every file.
    hints.parts = hints.parts.map(({ name, durationSec }, index) => ({
      name: short(name, 24) || String(index + 1), durationSec,
    }));
  }
  while (hintsBytes() > 16000 && hints.chapters?.length) hints.chapters.pop();
  if (hintsBytes() > 16000) throw new Error("A book contains too many files");
  const item: KindItem = {
    id: "remote-" + conn.type + "-" + kind + "-" + sourceId,
    level: kind === "books" ? "book" : "audiobook",
    title: publication.title,
    summary: publication.summary,
    year: publication.year,
    playable: true,
    art: publication.cover ? [{ role: "poster", url: publication.cover }] : undefined,
    fields: {
      authors: authors.map((name) => ({ name })),
      ...(kind === "audiobooks" ? {
        duration: publication.durationSec,
        narrators: narrators.map((name) => ({ name })),
      } : { pages: publication.pages }),
      genres: publication.genres,
      series: publication.series,
      series_number: publication.seriesNumber,
      format,
      source: sourceLabels[conn.type],
      publisher: publication.publisher,
      language: publication.language,
      isbn: publication.isbn,
    },
    hints,
  };
  item.etag = hash(JSON.stringify([item, files]));
  return item;
}
