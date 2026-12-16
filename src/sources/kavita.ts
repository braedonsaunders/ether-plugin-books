import { type Connection, type RemoteLibrary, sourceJSON } from "./connection.ts";
import { mediaType, names, short, type Publication } from "./model.ts";

export interface Series {
  id: number;
  libraryId: number;
  name: string;
  format: number;
}

interface Chapter {
  id: number;
  title?: string;
  titleName?: string;
  range?: string;
  isSpecial?: boolean;
  pages?: number;
  pagesRead?: number;
  summary?: string;
  writers?: { name: string }[];
  releaseDate?: string;
  isbn?: string;
  files?: { filePath?: string; format?: number }[];
}

export function libraries(conn: Connection): RemoteLibrary[] {
  const payload = sourceJSON<{ id: number; name: string }[]>(conn, "/api/Library/libraries");
  return payload.map((library) => ({ value: String(library.id), label: short(library.name) }));
}

export function list(conn: Connection, library: string, page: number, limit: number): Series[] {
  return sourceJSON<Series[]>(conn,
    "/api/Series/all-v2?libraryId=" + encodeURIComponent(library) + "&PageNumber=" +
      (page + 1) + "&PageSize=" + limit,
    { libraryId: Number(library), statements: [], sortOptions: { sortField: 1, isAscending: true } },
  );
}

export function detail(conn: Connection, series: Series): Publication[] {
  const seriesId = encodeURIComponent(String(series.id));
  const volumes = sourceJSON<{ chapters: Chapter[] }[]>(conn, "/api/Series/volumes?seriesId=" + seriesId);
  return volumes.flatMap((volume) => volume.chapters).flatMap((chapter) => {
    const id = encodeURIComponent(String(chapter.id));
    const chapterName = short(chapter.titleName || chapter.title || chapter.range);
    const seriesName = short(series.name);
    if (!seriesName) return [];
    const title = short(chapterName && chapterName !== seriesName && chapterName !== "0"
      ? seriesName + " · " + chapterName : seriesName);
    const originalName = chapter.files?.length === 1 ? chapter.files[0].filePath?.split(/[\\/]/).pop() || "" : "";
    const mime = series.format === 4 ? "application/pdf"
      : series.format === 3 ? "application/epub+zip"
      : mediaType(originalName) || "application/vnd.comicbook+zip";
    const ext = mime === "application/pdf" ? "pdf" : mime === "application/epub+zip" ? "epub"
      : mime === "application/vnd.comicbook-rar" ? "cbr" : "cbz";
    const endpoint = ext === "pdf" ? "/api/Reader/pdf" : "/api/Download/chapter";
    return [{
      id, title, series: seriesName, seriesNumber: short(chapter.range),
      summary: short(chapter.summary, 4000), authors: names(chapter.writers),
      isbn: short(chapter.isbn), pages: chapter.pages,
      year: Number(chapter.releaseDate?.slice(0, 4)) || undefined,
      files: [{ url: conn.address + endpoint + "?chapterId=" + id, name: title + "." + ext, mime }],
      cover: conn.address + "/api/Image/chapter-cover?chapterId=" + id,
      progress: chapter.pagesRead !== undefined ? {
        unit: "pages" as const,
        position: chapter.pagesRead,
        finished: chapter.pages ? chapter.pagesRead >= chapter.pages : undefined,
      } : undefined,
    }];
  });
}
