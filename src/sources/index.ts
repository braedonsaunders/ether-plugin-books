import type { KindItem, KindPage, KindResolveRequest, KindResolveResponse } from "../types.ts";
import * as abs from "./audiobookshelf.ts";
import { connections, rangeSource, sourceRequest, sourceTypes, type Connection, type RemoteFile, type SourceType } from "./connection.ts";
import * as kavita from "./kavita.ts";
import { hash, itemFor, type BookKind, type Publication } from "./model.ts";
import * as opds from "./opds.ts";

const pageSize = 20;
const catalogLimit = 2000;
const maxSteps = 5000;
const refreshMs = 60 * 60 * 1000;
const prefix = "remote:";

interface IndexedItem {
  item: KindItem;
  files: RemoteFile[];
  library: string;
}

interface Snapshot {
  generation: string;
  pages: number;
  count: number;
  doneAt: number;
  settings: string;
}

interface OpdsTask {
  href: string;
  group?: number;
  follow?: boolean;
}

interface Work {
  settings: string;
  generation: string;
  library: number;
  page: number;
  count: number;
  pages: number;
  steps: number;
  ids?: (string | kavita.Series)[];
  pending?: { chunk: number; offset: number; count: number; library: string };
  queue?: OpdsTask[];
}

type SourceLibrary = opds.FeedLibrary | { value: string; label: string; href?: undefined };

function read<T>(key: string): T | undefined {
  const raw = ether.kv.get(prefix + key);
  return raw ? JSON.parse(raw) as T : undefined;
}

function write(key: string, value: unknown): void {
  ether.kv.put(prefix + key, JSON.stringify(value));
}

function settingsKey(conn: Connection): string {
  return hash(JSON.stringify([conn.address, conn.libraries.slice().sort()]));
}

function sourceKey(conn: Connection): string {
  return conn.type + ":" + hash(conn.address);
}

function snapshot(conn: Connection): Snapshot | undefined {
  return read<Snapshot>("latest:" + sourceKey(conn));
}

function keepCover(conn: Connection, url: string, kind: BookKind): string | undefined {
  try {
    const image = sourceRequest(conn, url);
    const mime = Object.entries(image.headers || {}).find(([name]) =>
      name.toLowerCase() === "content-type")?.[1].split(";")[0].toLowerCase();
    const ext = mime === "image/jpeg" ? "jpg" : mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : "";
    if (!ext || !image.bodyBase64 || image.bodyBase64.length > 700000) return conn.type === "opds" ? url : undefined;
    return ether.cache.put("pk-ether-books-" + kind, "cover." + ext, { bodyBase64: image.bodyBase64 }).blob;
  } catch {
    // Catalog sync can run before a library exists or while the image is unavailable.
    return conn.type === "opds" ? url : undefined;
  }
}

function rows(conn: Connection, input: Publication[], library: string): IndexedItem[] {
  return input.flatMap((publication) => {
    const audio = publication.files.filter((file) => file.mime.startsWith("audio/"));
    const text = publication.files.filter((file) => !file.mime.startsWith("audio/")).slice(0, 12);
    const variants: [BookKind, RemoteFile[]][] = [["books", text], ["audiobooks", audio]];
    return variants.filter(([, files]) => files.length).map(([kind, files]) => ({
      library, files,
      item: itemFor(conn, {
        ...publication,
        cover: publication.cover && keepCover(conn, publication.cover, kind),
      }, kind === "audiobooks" && publication.audioSequence ? files : files.slice(0, 1), kind, library),
    }));
  });
}

function recordPage(work: Work, entries: IndexedItem[]): void {
  for (const row of entries) {
    const key = work.generation + ":item:" + row.item.id;
    if (read<IndexedItem>(key)) continue;
    if (work.count >= catalogLimit) throw new Error("This source has too many books for one import");
    write(key, row);
    const page = Math.floor(work.count / pageSize);
    const keyPage = work.generation + ":page:" + page;
    const ids = work.count % pageSize ? read<string[]>(keyPage) || [] : [];
    write(keyPage, [...ids, row.item.id]);
    work.count++;
    work.pages = page + 1;
  }
}

interface Choices {
  libraries: SourceLibrary[];
  updated: number;
}

function discovered(conn: Connection): Choices | undefined {
  return read<Choices>("choices:" + sourceKey(conn));
}

export function libraryOptions(type: SourceType): { value: string; label: string }[] {
  const conn = connections().find((candidate) => candidate.type === type);
  return conn ? (discovered(conn)?.libraries || []).map(({ value, label }) => ({ value, label })) : [];
}

export function sourceStatus(type: SourceType) {
  const conn = connections().find((candidate) => candidate.type === type);
  if (!conn) return { job: undefined, count: undefined, state: "$t:sources.enter_address" };
  const latest = snapshot(conn);
  const error = read<number>("error:" + sourceKey(conn)) || 0;
  const choices = discovered(conn);
  const stale = !latest || latest.settings !== settingsKey(conn) || Date.now() - latest.doneAt > refreshMs;
  const discoveryDue = !choices || Date.now() - choices.updated > refreshMs;
  const job = (discoveryDue || (conn.libraries.length > 0 && stale)) && Date.now() - error > 60000
    ? "/ether/job/refresh-book-sources" : undefined;
  return {
    state: error > (latest?.doneAt || 0) && !job ? "$t:sources.cannot_open"
      : !choices ? "$t:sources.finding_libraries"
      : !conn.libraries.length ? "$t:sources.pick_libraries"
      : stale ? "$t:sources.importing" : "$t:sources.ready",
    job, count: latest?.count,
  };
}

function remoteStep(conn: Connection, work: Work, library: SourceLibrary): Publication[] {
  if (conn.type === "opds") {
    work.queue ??= [{ href: library.href!, group: (library as opds.FeedLibrary).group, follow: true }];
    const task = work.queue.shift();
    if (!task) {
      nextLibrary(work);
      return [];
    }
    const visited = work.generation + ":feed:" + work.library + ":" + hash(task.href + ":" + task.group);
    if (read(visited)) return [];
    const page = opds.page(conn, task.href, task.group);
    const queue = [
      ...work.queue,
      ...page.manifests.map((href) => ({ href, follow: false })),
      ...(task.follow ? page.sections.map((href) => ({ href, follow: true })) : []),
      ...(task.follow && page.next ? [{ href: page.next, follow: true }] : []),
    ];
    if (queue.length > 200) throw new Error("This feed has too many sections");
    work.queue = queue;
    write(visited, true);
    return page.publications;
  }

  if (work.ids?.length) {
    const id = work.ids.shift()!;
    if (typeof id !== "string") return kavita.detail(conn, id);
    const publication = abs.detail(conn, id);
    return publication ? [publication] : [];
  }

  if (conn.type === "kavita") {
    const series = kavita.list(conn, library.value, work.page, pageSize);
    if (series.length > pageSize) throw new Error("The server returned too many books at once");
    work.ids = series.filter((entry) => String(entry.libraryId) === library.value);
    if (!series.length) nextLibrary(work);
    else work.page++;
  } else {
    const result = abs.list(conn, library.value, work.page, pageSize);
    if (result.results.length > pageSize) throw new Error("The server returned too many books at once");
    work.ids = result.results.map(({ id }) => id);
    if (!work.ids.length) nextLibrary(work);
    else work.page++;
  }
  return [];
}

function nextLibrary(work: Work): void {
  work.library++;
  work.page = 0;
  work.ids = undefined;
  work.queue = undefined;
}

function sourceJob(type: SourceType, previous?: Work) {
  const conn = connections().find((candidate) => candidate.type === type);
  if (!conn || previous && previous.settings !== settingsKey(conn)) return { done: true };
  const lastError = read<number>("error:" + sourceKey(conn)) || 0;
  if (!previous && Date.now() - lastError < 60000) return { done: true };
  const key = sourceKey(conn);
  const latest = snapshot(conn);
  try {
    if (!previous) {
      const choices = discovered(conn);
      if (choices && Date.now() - choices.updated < refreshMs &&
          (!conn.libraries.length || latest?.settings === settingsKey(conn) && Date.now() - latest.doneAt < refreshMs)) {
        return { done: true };
      }
      const obsolete = ether.kv.list(prefix + type + ":").filter((entry) =>
        !latest || !entry.startsWith(prefix + latest.generation + ":"));
      if (obsolete.length) {
        for (const entry of obsolete.slice(0, 20)) ether.kv.delete(entry);
        return { continueInMs: 100, continuation: null };
      }
      const libraries = conn.type === "kavita" ? kavita.libraries(conn)
        : conn.type === "audiobookshelf" ? abs.libraries(conn) : opds.libraries(conn);
      if (libraries.length > 200) throw new Error("The server returned too many libraries");
      write("choices:" + key, { libraries, updated: Date.now() });
      write("error:" + key, 0);
      if (!conn.libraries.length) return { done: true };
    }
    const libraries = (discovered(conn)?.libraries || []).filter((library) => conn.libraries.includes(library.value));
    // A transient permissions change must not replace the catalogue with an empty one.
    if (libraries.length !== conn.libraries.length) throw new Error("Choose libraries again");
    const work: Work = previous || {
      generation: key + ":" + Date.now(), settings: settingsKey(conn),
      library: 0, page: 0, pages: 0, count: 0, steps: 0,
    };
    if (++work.steps > maxSteps) throw new Error("This source has too many pages");
    const library = libraries[work.library];
    if (library) {
      const publications = remoteStep(conn, work, library);
      if (publications.length > catalogLimit - work.count) throw new Error("This source has too many books for one import");
      if (publications.length) {
        const chunks: Publication[][] = [[]];
        let bytes = 0;
        for (const publication of publications) {
          const size = JSON.stringify(publication).length * 3;
          if (size > 150000) throw new Error("A book contains too many files");
          if (bytes + size > 150000) {
            chunks.push([]);
            bytes = 0;
          }
          chunks[chunks.length - 1].push(publication);
          bytes += size + 1;
        }
        for (const [index, chunk] of chunks.entries()) write(work.generation + ":pending:" + index, chunk);
        work.pending = { library: library.value, count: chunks.length, chunk: 0, offset: 0 };
      }
    }
    return {
      continueInMs: 100,
      continuation: work,
      progress: String(work.count),
    };
  } catch {
    write("error:" + key, Date.now());
    return { failed: "$t:sources.cannot_open" };
  }
}

function advanceSourceJob(type: SourceType, work?: Work) {
  const conn = connections().find((candidate) => candidate.type === type);
  if (!work || !conn || work.settings !== settingsKey(conn)) return sourceJob(type, work);
  try {
    if (work.pending) {
      const pending = work.pending;
      const key = work.generation + ":pending:" + pending.chunk;
      const chunk = read<Publication[]>(key);
      if (!chunk?.[pending.offset]) throw new Error("The import was interrupted");
      recordPage(work, rows(conn, [chunk[pending.offset++]], pending.library));
      if (pending.offset === chunk.length) {
        ether.kv.delete(prefix + key);
        pending.chunk++;
        pending.offset = 0;
        if (pending.chunk === pending.count) work.pending = undefined;
      }
      return { continueInMs: 100, continuation: work, progress: String(work.count) };
    }
    if (work.library >= conn.libraries.length) {
      const updated = { generation: work.generation, settings: work.settings,
        pages: work.pages, count: work.count, doneAt: Date.now() };
      write("latest:" + sourceKey(conn), updated);
      return { done: true };
    }
    return sourceJob(type, work);
  } catch {
    write("error:" + sourceKey(conn), Date.now());
    return { failed: "$t:sources.cannot_open" };
  }
}

function rowAt(generation: string, id: string): IndexedItem | undefined {
  return read<IndexedItem>(generation + ":item:" + id);
}

export function activeSnapshots() {
  return connections().flatMap((conn) => {
    const latest = snapshot(conn);
    return conn.libraries.length && latest ? [{ conn, latest }] : [];
  });
}

function kindOf(item: KindItem): BookKind {
  return item.level === "audiobook" ? "audiobooks" : "books";
}

export function remoteRow(id: string, kind: BookKind): { conn: Connection; row: IndexedItem } | undefined {
  for (const { conn, latest } of activeSnapshots()) {
    if (!id.startsWith("remote-" + conn.type + "-")) continue;
    const row = rowAt(latest.generation, id);
    if (row && kindOf(row.item) === kind && conn.libraries.includes(row.library)) return { conn, row };
  }
}

export function resolveRemote(body: KindResolveRequest, kind: BookKind): KindResolveResponse {
  const hit = remoteRow(body.item.id, kind);
  if (!hit) return { sources: [] };
  const { conn, row } = hit;
  const files = row.item.hints.parts?.length ? [row.files[body.partIndex ?? 0]]
    : body.partIndex === undefined || body.partIndex === 0 ? row.files : [];
  try {
    return {
      sources: files.flatMap((file, index) => {
        const source = file && rangeSource(conn, file);
        return source ? [{ ...source, id: source.id + "-" + index }] : [];
      }),
      ttlSec: 300,
    };
  } catch {
    return { sources: [] };
  }
}

export const remoteId = (id: string) => /^remote-(kavita|audiobookshelf|opds)-/.test(id);

export function feedVersion(): string {
  return hash(JSON.stringify(activeSnapshots().map(({ conn, latest }) =>
    [settingsKey(conn), latest.generation])));
}

export function remotePage(kind: BookKind, cursor: string, limit: number): KindPage {
  const [sourceRaw, pageRaw, offsetRaw] = cursor.split(":");
  let source = Number(sourceRaw) || 0;
  let page = Number(pageRaw) || 0;
  let offset = Number(offsetRaw) || 0;
  const active = activeSnapshots();
  const items: KindItem[] = [];
  let visitedPages = 0;
  // Bound host KV calls even if all source pages belong to the other kind.
  while (source < active.length && items.length < limit && visitedPages < 5) {
    const { conn, latest } = active[source];
    if (page >= latest.pages) {
      source++;
      page = offset = 0;
      continue;
    }
    const ids = read<string[]>(latest.generation + ":page:" + page) || [];
    while (offset < ids.length && items.length < limit) {
      const row = rowAt(latest.generation, ids[offset++]);
      if (row && kindOf(row.item) === kind && conn.libraries.includes(row.library)) items.push(row.item);
    }
    if (offset >= ids.length) {
      page++;
      offset = 0;
    }
    visitedPages++;
  }
  return { items, nextCursor: source < active.length ? [source, page, offset].join(":") : undefined };
}

export function remoteDeletes(kind: BookKind, cursor: string) {
  const page = ether.kinds.items(kind, cursor || "remote-", pageSize);
  const remote = page.items.filter((item) => remoteId(item.id));
  return {
    deletes: remote.filter((item) => !remoteRow(item.id, kind)).map((item) => item.id),
    nextCursor: remote.length === page.items.length ? page.nextCursor : undefined,
  };
}

interface RefreshCursor {
  source: number;
  work?: Work;
}

export function refreshSources(cursor: RefreshCursor = { source: 0 }) {
  const type = sourceTypes[cursor.source];
  if (!type) return { done: true };
  const step = advanceSourceJob(type, cursor.work);
  if (step.continueInMs) {
    return {
      ...step,
      continuation: { source: cursor.source, work: step.continuation || undefined },
    };
  }
  return { continueInMs: 100, continuation: { source: cursor.source + 1 } };
}

export function sourceType(value: string): SourceType | undefined {
  return sourceTypes.find((type) => type === value);
}
