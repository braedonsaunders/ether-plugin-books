import strings from "../i18n/en.json" with { type: "json" };
import { readSettings } from "./cache.ts";
import { availableBookFiles, directBookFiles } from "./direct-books.ts";
import {
  AUDIOBOOK_TYPE,
  audioType,
  audiobookManifest,
  authors,
  available,
  itemBytes,
  publication,
  type BooksKind,
} from "./opds-publication.ts";
import {
  directAudiobookAvailable,
  opdsRelease,
  opdsSourcePolicy,
} from "./resolver.ts";
import type { KindItem, PluginRequest, PluginResponse } from "./types.ts";

export const OPDS_ROUTE = "/ether/v1/frontend/opds";
const OPDS_TYPE = "application/opds+json";
const PAGE_SIZE = 24;
const SEARCH_LIMIT = 200;
const KINDS: BooksKind[] = ["books", "audiobooks"];
const RELEASE_LOOKUP_BUDGET_MS = 4500;
const DIRECT_PROVIDERS: Record<BooksKind, string[]> = {
  books: ["Standard Ebooks", "Project Gutenberg"],
  audiobooks: ["LibriVox"],
};
const KIND_TITLES: Record<BooksKind, string> = {
  books: strings["kind.books.label"],
  audiobooks: strings["kind.audiobooks.label"],
};

function json(
  status: number,
  body: unknown,
  type = "application/json",
): PluginResponse {
  return {
    status,
    headers: { "Content-Type": type, "Cache-Control": "private, no-store" },
    body,
  };
}

function error(status: number, code: string, message: string): PluginResponse {
  return json(status, { error: { code, message } });
}

function pairing(req: PluginRequest, path: string): PluginResponse {
  if (req.method !== "POST")
    return error(404, "not_found", strings["opds.not_found"]);
  const body: unknown = req.body;
  const fields =
    body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const read = (key: string) =>
    typeof fields[key] === "string" ? fields[key].trim() : "";
  switch (path) {
    case "/.pairing/auth/device": {
      const deviceId = read("deviceId");
      if (!deviceId) {
        return error(
          400,
          "invalid_request",
          strings["opds.device_id_required"],
        );
      }
      return json(
        200,
        ether.frontend.quickConnect.initiate({
          deviceId,
          deviceName: read("deviceName") || undefined,
          client: read("client") || undefined,
          version: read("version") || undefined,
        }),
      );
    }
    case "/.pairing/auth/token": {
      const secret = read("secret");
      if (!secret)
        return error(400, "invalid_request", strings["opds.secret_required"]);
      return json(200, ether.frontend.quickConnect.poll(secret));
    }
    case "/.pairing/auth/exchange": {
      const code = read("code");
      if (!code)
        return error(400, "invalid_request", strings["opds.code_required"]);
      try {
        return json(200, ether.frontend.exchangeCode(code));
      } catch (err) {
        if (
          !(err instanceof Error) ||
          !("code" in err) ||
          err.code !== "forbidden"
        ) {
          throw err;
        }
        return error(401, "code_unavailable", strings["opds.code_unavailable"]);
      }
    }
    default:
      return error(404, "not_found", strings["opds.not_found"]);
  }
}

function navigation(href: string, title: string) {
  return { href, title, type: OPDS_TYPE };
}

function isKind(kind: string): kind is BooksKind {
  return kind === "books" || kind === "audiobooks";
}

function visibleKinds(): BooksKind[] {
  return KINDS.filter(
    (kind) =>
      ether.kinds.browse(kind, { limit: 1, total: "none" }).items.length > 0,
  );
}

function acquisitionLookup() {
  const settings = readSettings();
  const policy = opdsSourcePolicy();
  let deadline: number | undefined;
  const release = (item: KindItem, index?: number) =>
    opdsRelease(
      item,
      settings,
      policy,
      (deadline ??= Date.now() + RELEASE_LOOKUP_BUDGET_MS),
      index,
    );
  const audioTypes = (item: KindItem): string[] | undefined => {
    const indices = item.hints?.parts?.length
      ? item.hints.parts.map((_, index) => index)
      : [undefined];
    if (directAudiobookAvailable(item, settings)) {
      return indices.map((index) =>
        audioType(
          item,
          index === undefined ? undefined : item.hints.parts?.[index],
        ),
      );
    }
    const types = indices.map((index) => release(item, index)?.mime);
    return types.every((type): type is string => Boolean(type))
      ? types
      : undefined;
  };
  return {
    facets: (kind: BooksKind): Record<string, string[]> =>
      policy.indexers || policy.debrid
        ? {}
        : { source: DIRECT_PROVIDERS[kind] },
    audioTypes,
    publications(base: string, kind: BooksKind, items: KindItem[]) {
      const published = items.filter(available);
      const direct =
        kind === "books"
          ? availableBookFiles(published, settings)
          : new Set<string>();
      return published.flatMap((item) => {
        if (kind === "audiobooks") {
          const audio = audioTypes(item);
          return audio
            ? [{ item, document: publication(base, kind, item, { audio }) }]
            : [];
        }
        const ebooks = directBookFiles(item)
          .filter(({ id }) => direct.has(id))
          .map(({ source, index }) => ({ type: source.mime, index }));
        if (ebooks.length) {
          return [
            { item, document: publication(base, kind, item, { ebooks }) },
          ];
        }
        const source = release(item);
        return source
          ? [
              {
                item,
                document: publication(base, kind, item, {
                  ebooks: [{ type: source.mime }],
                }),
              },
            ]
          : [];
      });
    },
  };
}

function queryUrl(
  url: string,
  params: Record<string, string | undefined>,
): string {
  const query = Object.entries(params)
    .flatMap(([key, value]) =>
      value ? [`${key}=${encodeURIComponent(value)}`] : [],
    )
    .join("&");
  return query ? `${url}?${query}` : url;
}

function feed(
  base: string,
  self: string,
  title: string,
  contents:
    | { publications: ReturnType<typeof publication>[] }
    | { navigation: ReturnType<typeof navigation>[] },
  page?: {
    current: number;
    size?: number;
    first: string;
    next?: string;
    previous?: string;
  },
): PluginResponse {
  const links = [
    { href: self, type: OPDS_TYPE, rel: "self" },
    { href: base, type: OPDS_TYPE, rel: "start" },
    {
      ...navigation(base + "/search{?query}", strings["opds.search"]),
      rel: "search",
      templated: true,
    },
  ];
  if (page) {
    links.push({ href: page.first, type: OPDS_TYPE, rel: "first" });
    if (page.next)
      links.push({ href: page.next, type: OPDS_TYPE, rel: "next" });
    if (page.previous)
      links.push({ href: page.previous, type: OPDS_TYPE, rel: "previous" });
  }
  const count =
    "publications" in contents
      ? contents.publications.length
      : contents.navigation.length;
  return json(
    200,
    {
      metadata: { title, currentPage: page?.current, itemsPerPage: page?.size },
      links,
      ...(count
        ? contents
        : { navigation: [navigation(base, strings["opds.title"])] }),
    },
    OPDS_TYPE,
  );
}

function catalogRoot(base: string): PluginResponse {
  const kinds = visibleKinds();
  return feed(base, base, strings["opds.title"], {
    navigation: [
      ...kinds.map((kind) => navigation(`${base}/${kind}`, KIND_TITLES[kind])),
      ...(kinds.length
        ? [
            navigation(base + "/new", strings["opds.new"]),
            navigation(base + "/authors", strings["tab.authors"]),
          ]
        : []),
    ],
  });
}

function catalogList(
  req: PluginRequest,
  base: string,
  kind: BooksKind,
  mode: "titles" | "new" | "authors" | "author",
  path: string,
): PluginResponse {
  const cursor = req.query?.cursor?.[0];
  const page = Number(req.query?.page?.[0] ?? 1);
  const author = req.query?.author?.[0]?.trim();
  if (
    !Number.isSafeInteger(page) ||
    page < 1 ||
    page >= Number.MAX_SAFE_INTEGER ||
    (cursor && cursor.length > 4096) ||
    (mode === "author" && (!author || author.length > 500))
  ) {
    return error(400, "invalid_page", strings["opds.invalid_page"]);
  }
  const params = { author: mode === "author" ? author : undefined };
  const url = base + path;
  const first = queryUrl(url, params);
  const self = cursor
    ? queryUrl(url, { ...params, cursor, page: String(page) })
    : first;
  const lookup = acquisitionLookup();
  let result;
  try {
    result = ether.kinds.browse(kind, {
      cursor,
      limit: PAGE_SIZE,
      total: "none",
      sort: mode === "new" ? "added" : "title",
      desc: mode === "new",
      facets: {
        ...lookup.facets(kind),
        ...(mode === "author" && author ? { authors: [author] } : {}),
      },
    });
  } catch (err) {
    if (cursor && String(err).includes("invalid cursor")) {
      return error(400, "invalid_page", strings["opds.invalid_page"]);
    }
    throw err;
  }
  const items = lookup.publications(base, kind, result.items);
  const pagination = {
    current: page,
    size: mode === "authors" ? undefined : PAGE_SIZE,
    first,
    next: result.nextCursor
      ? queryUrl(url, {
          ...params,
          cursor: result.nextCursor,
          page: String(page + 1),
        })
      : undefined,
  };
  if (mode === "authors") {
    const names = [...new Set(items.flatMap(({ item }) => authors(item)))].sort(
      (a, b) => a.localeCompare(b),
    );
    return feed(
      base,
      self,
      strings["tab.authors"],
      {
        navigation: names.map((name) =>
          navigation(
            queryUrl(`${base}/author/${kind}`, { author: name }),
            name,
          ),
        ),
      },
      pagination,
    );
  }
  const title =
    mode === "new" ? strings["opds.new"] : (params.author ?? KIND_TITLES[kind]);
  return feed(
    base,
    self,
    title,
    {
      publications: items.map(({ document }) => document),
    },
    pagination,
  );
}

function search(req: PluginRequest, base: string): PluginResponse {
  const query = req.query?.query?.[0]?.trim();
  if (!query) {
    return feed(base, base + "/search", strings["opds.search"], {
      publications: [],
    });
  }
  if (query.length > 500) {
    return error(400, "invalid_query", strings["opds.search_too_long"]);
  }
  const page = Number(req.query?.page?.[0] ?? 1);
  const offset = (page - 1) * PAGE_SIZE;
  if (!Number.isSafeInteger(page) || offset < 0 || offset >= SEARCH_LIMIT) {
    return error(400, "invalid_page", strings["opds.invalid_page"]);
  }
  const end = offset + PAGE_SIZE;
  const lookup = acquisitionLookup();
  let hasMore = false;
  const publications = KINDS.flatMap((kind) => {
    // Host search returns a ranked window with no cursor. Ask for one
    // extra result to tell whether another page fits in that window.
    const { items } = ether.kinds.browse(kind, {
      query,
      total: "none",
      facets: lookup.facets(kind),
      limit: Math.min(end + 1, SEARCH_LIMIT),
    });
    if (items.length > end) hasMore = true;
    return lookup
      .publications(base, kind, items.slice(offset, end))
      .map(({ document }) => document);
  });
  const pageUrl = (number: number) =>
    queryUrl(base + "/search", {
      query,
      page: number > 1 ? String(number) : undefined,
    });
  return feed(
    base,
    pageUrl(page),
    strings["opds.search"],
    { publications },
    {
      current: page,
      size: PAGE_SIZE * KINDS.length,
      first: pageUrl(1),
      next: hasMore ? pageUrl(page + 1) : undefined,
      previous: page > 1 ? pageUrl(page - 1) : undefined,
    },
  );
}

function itemResponse(
  req: PluginRequest,
  base: string,
  kind: BooksKind,
  id: string,
  action: string,
  rawIndex?: string,
): PluginResponse {
  const missing = () => error(404, "not_found", strings["opds.not_found"]);
  if (!/^[a-z0-9][a-z0-9._~-]{0,127}$/i.test(id) || req.query?.part)
    return missing();
  const index = rawIndex === undefined ? undefined : Number(rawIndex);
  if (
    rawIndex !== undefined &&
    (!/^\d+$/.test(rawIndex) || !Number.isSafeInteger(index))
  ) {
    return missing();
  }
  const [item] = ether.kinds.get(kind, [id]);
  if (!item || !available(item)) return missing();
  if (
    kind === "audiobooks" &&
    action === "manifest.json" &&
    index === undefined
  ) {
    const types = acquisitionLookup().audioTypes(item);
    return types
      ? json(200, audiobookManifest(base, item, types), AUDIOBOOK_TYPE)
      : missing();
  }
  return itemBytes(kind, item, action, index) ?? missing();
}

export function handleOpds(req: PluginRequest, path: string): PluginResponse {
  if (path.startsWith("/.pairing/")) return pairing(req, path);
  const missing = () => error(404, "not_found", strings["opds.not_found"]);
  if (req.method !== "GET" && req.method !== "HEAD") return missing();
  const origin = req.headers?.["X-Ether-Origin"]?.replace(/\/$/, "") ?? "";
  const base = origin + "/opds";
  path = path.replace(/\/$/, "") || "/";
  if (path === "/") return catalogRoot(base);
  if (path === "/search") return search(req, base);
  if (path === "/new" || path === "/authors") {
    const title =
      path === "/new" ? strings["opds.new"] : strings["tab.authors"];
    return feed(base, base + path, title, {
      navigation: visibleKinds().map((kind) =>
        navigation(`${base}${path}/${kind}`, KIND_TITLES[kind]),
      ),
    });
  }
  const [, route, kind, id, action, index, ...extra] = path.split("/");
  if (isKind(route) && kind === undefined)
    return catalogList(req, base, route, "titles", path);
  if (!isKind(kind)) return missing();
  if (
    id === undefined &&
    (route === "new" || route === "authors" || route === "author")
  ) {
    return catalogList(req, base, kind, route, path);
  }
  if (route === "items" && id && action && extra.length === 0) {
    return itemResponse(req, base, kind, id, action, index);
  }
  return missing();
}
