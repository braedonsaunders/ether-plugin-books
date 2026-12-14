import strings from "../i18n/en.json";
import type { PluginRequest, PluginResponse } from "./types.ts";

export const OPDS_ROUTE = "/ether/v1/frontend/opds";
const OPDS_TYPE = "application/opds+json";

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
      } catch {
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

export function handleOpds(req: PluginRequest, path: string): PluginResponse {
  if (path.startsWith("/.pairing/")) return pairing(req, path);
  if ((req.method !== "GET" && req.method !== "HEAD") || path !== "/") {
    return error(404, "not_found", strings["opds.not_found"]);
  }
  const origin = req.headers?.["X-Ether-Origin"]?.replace(/\/$/, "") ?? "";
  const base = origin + "/opds";
  return json(
    200,
    {
      metadata: { title: strings["opds.title"] },
      links: [
        { href: base, type: OPDS_TYPE, rel: "self" },
        {
          ...navigation(base + "/search{?query}", strings["opds.search"]),
          rel: "search",
          templated: true,
        },
      ],
      navigation: [
        navigation(base + "/books", strings["kind.books.label"]),
        navigation(base + "/audiobooks", strings["kind.audiobooks.label"]),
        navigation(base + "/new", strings["opds.new"]),
        navigation(base + "/authors", strings["tab.authors"]),
      ],
    },
    OPDS_TYPE,
  );
}
