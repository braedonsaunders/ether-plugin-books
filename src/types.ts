// Core TypeScript declarations for Ether's hosted QuickJS plugin runtime and
// the ether.books catalog/resolver domain model.

export interface EtherHttpRequest {
  method?: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}

export interface EtherHttpResponse {
  status: number;
  headers?: Record<string, string>;
  body: string;
  bodyBase64?: string;
}

export interface ReleaseFile {
  index: number;
  path: string;
  size: number;
}

export interface UsenetCheckResult {
  available: boolean;
  checked: number;
  missing: number;
  cached?: boolean;
  playbackFailed?: boolean;
  reason?: string;
  checkedAt?: number;
}

export interface SourceCandidate {
  infoHash?: string;
  magnet?: string;
  nzbUrl?: string;
  fileIndex?: number;
  title?: string;
  size?: number;
  seeders?: number;
  cached?: boolean;
  indexer?: string;
  indexerId?: string;
  score?: number;
  resolution?: number;
  source?: string;
  codec?: string;
  files?: ReleaseFile[];
  usenetCheck?: UsenetCheckResult;
}

export interface SourceQuery {
  kind: "indexers" | "debrid" | "indexer_search" | "debrid_check" | "release_files" | "usenet_check";
  query?: string;
  category?: string;
  profile?: string;
  infoHashes?: string[];
  infoHash?: string;
  magnet?: string;
  nzbUrl?: string;
  candidate?: SourceCandidate;
  timeoutMs?: number;
}

export interface SourceResult {
  candidates?: SourceCandidate[];
  indexers?: Array<{ indexerId: string }>;
  enabled?: boolean;
}

export interface EtherHost {
  log: (...args: unknown[]) => void;
  abort: (msg?: string) => never;
  runtime: {
    limits: () => Record<string, unknown>;
  };
  kv: {
    get: (key: string) => string | null;
    put: (key: string, value: string) => void;
    delete: (key: string) => void;
    list: (prefix?: string) => string[];
    usage: () => {
      bytes: number;
      keys: number;
      quotaBytes: number;
      quotaKeys: number;
    };
  };
  settings: {
    get: () => Record<string, unknown>;
  };
  secret: {
    get: (name: string) => string | null;
  };
  http: {
    fetch: (req: EtherHttpRequest) => EtherHttpResponse;
    fetchMany: (reqs: EtherHttpRequest[]) => Array<EtherHttpResponse | { error: { code: string } }>;
    fetchToCache: (req: EtherHttpRequest & { libraryKey: string; name: string }) => {
      blob: string;
      size: number;
      status: number;
    };
  };
  cache: {
    put: (libraryKey: string, name: string, data: { body: string; bodyBase64?: string }) => { ref: string };
    read: (ref: string, range: { offset: number; length: number }) => { bodyBase64: string };
  };
  sources: {
    resolve: (q: SourceQuery) => SourceResult;
  };
  kinds: {
    upsert: (kind: string, items: KindItem[]) => { accepted: number };
    delete: (kind: string, ids: string[]) => void;
    items: (kind: string, cursor?: string, limit?: number) => KindPage;
    browse: (kind: string, query: KindBrowseRequest) => KindPage;
    get: (kind: string, ids: string[]) => KindItem[];
  };
  frontend: {
    quickConnect: {
      initiate: (device: FrontendPairingDevice) => {
        code: string;
        secret: string;
        expiresAt: string;
      };
      poll: (secret: string) => { status: "pending" | "expired" | "approved"; token?: string };
    };
    exchangeCode: (code: string) => { token: string };
  };
}

export interface FrontendPairingDevice {
  deviceId: string;
  deviceName?: string;
  client?: string;
  version?: string;
}

declare global {
  // eslint-disable-next-line no-var
  var ether: EtherHost;
}

export interface PluginRequest {
  method: string;
  path: string;
  query?: Record<string, string[]>;
  headers?: Record<string, string>;
  body?: string;
}

export interface PluginResponse {
  status: number;
  headers?: Record<string, string>;
  body: unknown;
  media?: { itemRef: string; partIndex?: number; source?: string };
  art?: { itemRef: string; role?: string };
}

export interface KindArtRef {
  role: "poster" | "thumb" | "backdrop" | "logo" | string;
  url: string;
  width?: number;
  height?: number;
}

export interface PersonCredit {
  name: string;
  role?: string;
  thumb?: string;
}

export interface KindItemPart {
  name: string;
  mime?: string;
  size?: number;
  durationSec?: number;
}

export interface BookDirectSource {
  url: string;
  mime: string;
  format: "epub" | "pdf" | "cbz" | "m4b" | "mp3";
  label?: string;
  size?: number;
  durationSec?: number;
}

export interface ItemHints {
  kind: "books" | "audiobooks";
  source: BookSource | AudiobookSource;
  sourceId: string;
  title: string;
  authors: string[];
  narrators?: string[];
  series?: string;
  seriesNumber?: string;
  year?: number;
  isbn?: string;
  isbn13?: string;
  asin?: string;
  durationSec?: number;
  unabridged?: boolean;
  language?: string;
  preferredFormat?: string;
  directSources?: BookDirectSource[];
  parts?: KindItemPart[];
  partUrls?: string[];
}

export interface KindItem {
  id: string;
  level: "book" | "audiobook";
  parentId?: string;
  index?: number;
  title: string;
  sortTitle?: string;
  summary?: string;
  year?: number;
  released?: number;
  rating?: number;
  playable: boolean;
  unavailable?: { code: string; detail?: string };
  art?: KindArtRef[];
  fields: Record<string, unknown>;
  hints: ItemHints;
  etag?: string;
}

export interface KindPage {
  items: KindItem[];
  nextCursor?: string;
  total?: number;
}

export interface KindBrowseRequest {
  parentId?: string;
  level?: string;
  cursor?: string;
  limit?: number;
  sort?: string;
  desc?: boolean;
  facets?: Record<string, string[]>;
  query?: string;
  total?: "none" | "cheap" | "exact";
}

export interface KindExpandRequest {
  facet: string;
  value: string;
  valueId?: number;
  cursor?: string;
}

export interface KindExpandResponse {
  items: KindItem[];
  cursor?: string;
}

export interface KindChangePage {
  upserts?: KindItem[];
  deletes?: string[];
  nextCursor?: string;
  complete: boolean;
}

export interface ReleaseHint {
  fileIndex?: number;
  nzbUrl?: string;
  magnet?: string;
  infoHash?: string;
  candidate?: SourceCandidate;
  file?: string;
  fileHint?: string;
}

export interface PlayableSource {
  id: string;
  label?: string;
  pattern: "range" | "download" | "direct" | "release";
  mime: string;
  size?: number;
  durationSec?: number;
  url?: string;
  blobRef?: string;
  headers?: Record<string, string>;
  release?: ReleaseHint;
}

export interface KindResolveRequest {
  libraryKey?: string;
  item: KindItem;
  partIndex?: number;
  source?: string;
  client?: Record<string, unknown>;
}

export interface KindResolveResponse {
  pending?: boolean;
  retryInMs?: number;
  job?: string;
  sources: PlayableSource[];
  ttlSec?: number;
}

export interface KindMatchRequest {
  item: KindItem;
  candidates: SourceCandidate[];
  settings?: Record<string, unknown>;
}

export interface KindMatchScore {
  candidateRef: string;
  score: number;
  reasons?: string[];
}

export interface KindMatchResponse {
  pending?: boolean;
  retryInMs?: number;
  job?: string;
  matches: KindMatchScore[];
}

export type BookSource = "hardcover" | "openlibrary" | "standard-ebooks" | "gutenberg";
export type AudiobookSource = "hardcover" | "audible" | "librivox" | "openlibrary";
export type LengthBucket = "Under 6 hours" | "6 to 12 hours" | "12 to 20 hours" | "Over 20 hours";

export interface NormalizedEntry {
  kind: "books" | "audiobooks";
  source: BookSource | AudiobookSource;
  sourceId: string;
  title: string;
  subtitle?: string;
  summary?: string;
  year?: number;
  released?: number;
  releaseDate?: string;
  rating?: number; // 0..10 scale
  authors: PersonCredit[];
  narrators?: PersonCredit[];
  series?: string;
  seriesIndex?: number;
  seriesNumber?: string;
  genres: string[];
  awards?: string[];
  curated: string[];
  publisher?: string;
  isbn?: string;
  isbn13?: string;
  asin?: string;
  pages?: number;
  durationSec?: number;
  unabridged?: boolean;
  format?: "epub" | "pdf" | "cbz" | "m4b" | "mp3";
  language?: string;
  coverUrl?: string;
  backdropUrl?: string;
  directSources?: BookDirectSource[];
  parts?: KindItemPart[];
  partUrls?: string[];
}

export interface PluginSettings {
  hardcoverToken: string;
  enableOpenLibrary: boolean;
  enableAudibleMetadata: boolean;
  enableStandardEbooks: boolean;
  enableLibriVox: boolean;
  enableGutenberg: boolean;
  language: "en" | "any";
  catalogSize: "compact" | "standard" | "large";
  ebookCategories: string;
  audiobookCategories: string;
  preferUnabridged: boolean;
  preferCached: boolean;
  contactEmail: string;
}
