import type { EtherHttpResponse, PlayableSource } from "../types.ts";

export const sourceTypes = ["kavita", "audiobookshelf", "opds"] as const;
export type SourceType = (typeof sourceTypes)[number];

export interface Connection {
  type: SourceType;
  address: string;
  origin: string;
  libraries: string[];
}

export interface RemoteLibrary {
  value: string;
  label: string;
}

export function connections(): Connection[] {
  const settings = ether.settings.get() || {};
  return sourceTypes.flatMap((type) => {
    const raw = settings[type + "_address"];
    if (typeof raw !== "string") return [];
    const address = sourceAddress(type, raw);
    if (!address) return [];
    const origin = originOf(address);
    const selected = settings[type + "_libraries"];
    return [{
      type,
      address,
      origin,
      libraries: Array.isArray(selected)
        ? [...new Set(selected.filter((value): value is string => typeof value === "string"))].slice(0, 100)
        : [],
    }];
  });
}

function sourceAddress(type: SourceType, input: string): string {
  const address = type === "opds" ? input.trim() : input.trim().replace(/\/+$/, "");
  if (!originOf(address) || !safeURL(address) || (type !== "opds" && address.includes("?"))) return "";
  return address;
}

export function validateSourceAddresses(settings: Record<string, unknown>): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const type of sourceTypes) {
    const key = type + "_address";
    const address = settings[key];
    if (typeof address === "string" && address.trim() && !sourceAddress(type, address)) {
      errors[key] = "$t:sources.address_without_sign_in";
    }
  }
  return errors;
}

function originOf(url: string): string {
  return /^https?:\/\/(?:\[[a-f0-9:]+\]|[a-z0-9.-]+)(?::\d+)?(?=\/|\?|$)/i.exec(url)?.[0] || "";
}

function safeURL(url: string): boolean {
  if (url.length > 2048 || /[\s\\#{}<>]/.test(url)) return false;
  try {
    const path = decodeURIComponent(url.split("?")[0]);
    if (/\/api\/opds\/[^/]+(?:\/|$)/i.test(path)) return false;
    const query = url.slice(url.indexOf("?") + 1);
    return !url.includes("?") || query.split("&").every((part) =>
      !/(?:token|auth|key|pass|secret|signature|credential|session)/i.test(decodeURIComponent(part.split("=")[0])));
  } catch {
    return false;
  }
}

// QuickJS has no browser URL API. Catalog links may be relative to the
// current page, but the server's credentials are only for its own origin.
export function catalogURL(conn: Connection, base: string, href: unknown): string | undefined {
  if (typeof href !== "string" || !href || !safeURL(href)) return;
  const url = href.startsWith("//") ? conn.origin.split(":")[0] + ":" + href
    : /^[a-z][a-z\d+.-]*:/i.test(href) ? href
    : href.startsWith("/") ? conn.origin + href
    : href.startsWith("?") ? base.split("?")[0] + href
    : conn.origin + (base.slice(conn.origin.length).split("?")[0].replace(/[^/]*$/, "") || "/") + href;
  if (originOf(url).toLowerCase() !== conn.origin.toLowerCase()) return;
  const [path, query] = url.slice(conn.origin.length).split(/\?(.*)/s);
  const segments: string[] = [];
  for (const segment of path.split("/").slice(1)) {
    if (segment === "..") segments.pop();
    else if (segment !== ".") segments.push(segment);
  }
  return conn.origin + "/" + segments.join("/") + (query === undefined ? "" : "?" + query);
}

function secret(name: string): string {
  try {
    return ether.secret.get(name) || "";
  } catch (error) {
    if ((error as { code?: string }).code === "unavailable" || /secret .* is not saved/.test(String(error))) return "";
    throw error;
  }
}

function base64(text: string): string {
  const bytes = encodeURIComponent(text).replace(/%([\da-f]{2})/gi, (_, hex: string) =>
    String.fromCharCode(parseInt(hex, 16)));
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let result = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes.charCodeAt(i);
    const b = bytes.charCodeAt(i + 1);
    const c = bytes.charCodeAt(i + 2);
    result += alphabet[a >> 2] + alphabet[((a & 3) << 4) | (b >> 4)];
    result += i + 1 < bytes.length ? alphabet[((b & 15) << 2) | (c >> 6)] : "=";
    result += i + 2 < bytes.length ? alphabet[c & 63] : "=";
  }
  return result;
}

interface Authorization {
  header: string;
  value: string;
  reference: string;
}

function namedAuth(header: string, name: string, prefix = ""): Authorization | undefined {
  const value = secret(name);
  return value ? { header, value: prefix + value, reference: prefix + "{secret:" + name + "}" } : undefined;
}

const sessionName = "kavita_session";
const opdsBasicName = "opds_basic";

function authorization(conn: Connection, forPlayback = false): Authorization | undefined {
  if (conn.type === "audiobookshelf") return namedAuth("Authorization", "audiobookshelf_token", "Bearer ");
  if (conn.type === "opds") {
    const user = secret("opds_username");
    if (!user) return;
    const value = base64(user + ":" + secret("opds_password"));
    if (forPlayback && secret(opdsBasicName) !== value) ether.secret.set(opdsBasicName, value, 3600);
    return { header: "Authorization", value: "Basic " + value, reference: "Basic {secret:" + opdsBasicName + "}" };
  }
  const key = namedAuth("X-Api-Key", "kavita_key");
  if (key) return key;

  const user = secret("kavita_username");
  const password = secret("kavita_password");
  if (!user || !password) return;
  const session = namedAuth("Authorization", sessionName, "Bearer ");
  if (session) return session;
  const response = request(conn.address + "/api/Account/login", {}, { username: user, password });
  const login = JSON.parse(response.body) as { token?: string };
  if (!login.token) throw new Error("Sign-in failed");
  ether.secret.set(sessionName, login.token, 600);
  return { header: "Authorization", value: "Bearer " + login.token, reference: "Bearer {secret:" + sessionName + "}" };
}

export function clearSourceSessions(): void {
  for (const name of [sessionName, opdsBasicName]) {
    try {
      ether.secret.delete?.(name);
    } catch {
      // A disabled secrets permission already prevents using this session.
    }
  }
}

function request(url: string, headers: Record<string, string>, body?: unknown): EtherHttpResponse {
  let result: EtherHttpResponse;
  try {
    result = ether.http.fetch({
      url,
      method: body === undefined ? "GET" : "POST",
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: {
        Accept: "application/json, application/atom+xml, application/xml",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...headers,
      },
      timeoutMs: 4000,
    });
  } catch {
    throw new Error("The source could not be reached");
  }
  if (result.status < 200 || result.status >= 300) throw new Error("The source could not be opened");
  return result;
}

export function sourceRequest(conn: Connection, url: string, body?: unknown): EtherHttpResponse {
  if (!catalogURL(conn, conn.address, url)) throw new Error("Invalid source address");
  const auth = authorization(conn);
  if (!auth && conn.type !== "opds") throw new Error("Sign-in is required");
  return request(url, auth ? { [auth.header]: auth.value } : {}, body);
}

export function sourceJSON<T>(conn: Connection, path: string, body?: unknown): T {
  return JSON.parse(sourceRequest(conn, conn.address + path, body).body) as T;
}

export interface RemoteFile {
  url: string;
  name: string;
  mime: string;
  size?: number;
  durationSec?: number;
}

export function rangeSource(conn: Connection, file: RemoteFile): PlayableSource | undefined {
  if (!catalogURL(conn, conn.address, file.url)) return;
  const auth = authorization(conn, true);
  if (!auth && conn.type !== "opds") return;
  return {
    id: conn.type,
    pattern: "range",
    url: file.url,
    mime: file.mime,
    size: file.size,
    durationSec: file.durationSec,
    headers: auth ? { [auth.header]: auth.reference } : undefined,
  };
}
