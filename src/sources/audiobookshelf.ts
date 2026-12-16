import { type Connection, type RemoteFile, type RemoteLibrary, sourceJSON } from "./connection.ts";
import { mediaType, names, short, type Publication } from "./model.ts";

interface FileInfo {
  ino?: string;
  index?: number;
  exclude?: boolean;
  isInvalid?: boolean;
  duration?: number;
  metadata?: { filename?: string; size?: number };
}

interface Book {
  id: string;
  userMediaProgress?: { currentTime?: number; progress?: number; isFinished?: boolean };
  media: {
    metadata: {
      title?: string;
      authors?: { name?: string }[];
      narrators?: string[];
      series?: { name?: string; sequence?: string }[];
      genres?: string[];
      description?: string;
      publishedYear?: string;
      publisher?: string;
      language?: string;
      isbn?: string;
    };
    coverPath?: string;
    duration?: number;
    audioFiles?: FileInfo[];
    ebookFile?: FileInfo;
    chapters?: { title: string; start: number; end: number }[];
  };
}

export function libraries(conn: Connection): RemoteLibrary[] {
  const payload = sourceJSON<{ libraries: { id: string; name: string; mediaType: string }[] }>(
    conn, "/api/libraries",
  );
  return payload.libraries.filter((lib) => lib.mediaType === "book")
    .map((lib) => ({ value: lib.id, label: short(lib.name) }));
}

export function list(conn: Connection, library: string, page: number, limit: number) {
  return sourceJSON<{ results: { id: string }[]; total?: number }>(
    conn, "/api/libraries/" + encodeURIComponent(library) + "/items?minified=1&sort=addedAt&limit=" +
      limit + "&page=" + page,
  );
}

export function detail(conn: Connection, id: string): Publication | undefined {
  const path = "/api/items/" + encodeURIComponent(id);
  const { media, userMediaProgress } = sourceJSON<Book>(conn, path + "?expanded=1&include=progress");
  const title = short(media?.metadata?.title);
  if (!title) return;
  const files: RemoteFile[] = [];
  const trackFiles = (media.audioFiles || []).filter((file) => !file.exclude && !file.isInvalid)
    .sort((a, b) => (a.index || 0) - (b.index || 0));
  for (const file of [...trackFiles, ...(media.ebookFile ? [media.ebookFile] : [])]) {
    const name = short(file.metadata?.filename);
    const mime = mediaType(name);
    if (!mime || !file.ino) continue;
    const endpoint = mime.startsWith("audio/") ? "/file/" : "/ebook/";
    files.push({
      url: conn.address + path + endpoint + encodeURIComponent(file.ino),
      name,
      mime,
      size: file.metadata?.size,
      durationSec: file.duration,
    });
  }
  const meta = media.metadata;
  const progress = userMediaProgress ? {
    unit: "seconds" as const,
    position: userMediaProgress.currentTime,
    fraction: userMediaProgress.progress,
    finished: userMediaProgress.isFinished,
  } : undefined;
  return {
    id, title, files, progress, audioSequence: true,
    authors: names(meta.authors),
    narrators: names(meta.narrators),
    genres: names(meta.genres),
    summary: short(meta.description, 4000),
    series: short(meta.series?.[0]?.name),
    seriesNumber: short(meta.series?.[0]?.sequence),
    year: Number(meta.publishedYear) || undefined,
    publisher: short(meta.publisher),
    language: short(meta.language),
    isbn: short(meta.isbn),
    durationSec: media.duration,
    chapters: media.chapters,
    cover: media.coverPath ? conn.address + path + "/cover" : undefined,
  };
}
