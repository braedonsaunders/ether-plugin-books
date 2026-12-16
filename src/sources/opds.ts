import { catalogURL, type Connection, type RemoteLibrary, sourceRequest } from "./connection.ts";
import { hash, mediaType, names, short, type Publication, type SourcePage } from "./model.ts";

interface Link {
  href?: string;
  rel?: string | string[];
  type?: string;
  title?: string;
  duration?: number;
}

interface Metadata {
  identifier?: string;
  title?: string;
  author?: string | { name: string } | (string | { name: string })[];
  narrator?: string | { name: string } | (string | { name: string })[];
  description?: string;
  published?: string;
  duration?: number;
}

interface Entry {
  metadata?: Metadata;
  links?: Link[];
  images?: Link[];
  readingOrder?: Link[];
}

interface Feed extends Entry {
  publications?: Entry[];
  navigation?: Link[];
  groups?: Feed[];
}

function relations(link: Link): string[] {
  return Array.isArray(link.rel) ? link.rel : (link.rel || "").split(/\s+/);
}

function xmlText(input: string): string {
  const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", apos: "'", quot: '"' };
  return input.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|apos|quot);/gi, (match, entity: string) => {
    if (Object.prototype.hasOwnProperty.call(entities, entity)) return entities[entity];
    if (!entity.startsWith("#")) return match;
    const hex = entity[1].toLowerCase() === "x";
    const point = parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
    return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : match;
  });
}

interface Element {
  name: string;
  text: string;
  attrs: Record<string, string>;
  children: Element[];
}

function parseAtom(body: string): Feed {
  const root: Element = { name: "", text: "", attrs: {}, children: [] };
  const stack = [root];
  const tokens = /<!--[^]*?-->|<!\[CDATA\[([^]*?)\]\]>|<\?[^]*?\?>|<\/?[\w:.-]+(?:[^<>"']|"[^"]*"|'[^']*')*>|[^<]+/g;
  for (const token of body.matchAll(tokens)) {
    const value = token[0];
    const parent = stack[stack.length - 1];
    if (token[1] !== undefined) {
      parent.text += token[1];
    } else if (value.startsWith("</")) {
      if (stack.length > 1) stack.pop();
    } else if (/^<[\w:]/.test(value)) {
      const name = /^<([\w:.-]+)/.exec(value)![1].split(":").pop()!;
      const attrs: Record<string, string> = {};
      for (const match of value.matchAll(/\s([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
        if (["href", "rel", "type", "title"].includes(match[1])) {
          attrs[match[1]] = xmlText(match[2] ?? match[3]);
        }
      }
      const element = { name, text: "", attrs, children: [] };
      parent.children.push(element);
      if (!value.endsWith("/>")) {
        if (stack.length >= 40) throw new Error("The feed has too many nested sections");
        stack.push(element);
      }
    } else if (!value.startsWith("<")) {
      parent.text += xmlText(value);
    }
  }
  const feed = root.children.find((node) => node.name === "feed");
  if (!feed) throw new Error("The address does not contain a book feed");
  const links = (node: Element) => node.children.filter((child) => child.name === "link").map((child) => child.attrs);
  const value = (node: Element, name: string) => node.children.find((child) => child.name === name)?.text;
  const publications: Entry[] = [];
  const navigation: Link[] = [];
  for (const entry of feed.children.filter((child) => child.name === "entry")) {
    const entryLinks = links(entry);
    const title = value(entry, "title");
    const acquisition = entryLinks.some(isAcquisition);
    if (acquisition) {
      publications.push({
        metadata: {
          identifier: value(entry, "id"),
          title,
          author: entry.children.filter((child) => child.name === "author")
            .map((child) => value(child, "name") || ""),
          description: value(entry, "summary") || value(entry, "content"),
          published: value(entry, "published") || value(entry, "issued"),
        },
        links: entryLinks,
        images: entryLinks.filter((link) => relations(link).some((rel) =>
          /(?:\/image(?:\/thumbnail)?|\/cover|\/thumbnail)$/.test(rel))),
      });
    } else {
      navigation.push(...entryLinks.filter((link) => link.type?.includes("opds-catalog"))
        .map((link) => ({ ...link, title: link.title || title })));
    }
  }
  return { links: links(feed), publications, navigation };
}

function isAcquisition(link: Link): boolean {
  return relations(link).some((rel) =>
    /^(?:https?:\/\/opds-spec\.org\/)?acquisition(?:\/open-access)?$/.test(rel));
}

function readFeed(conn: Connection, url: string): Feed {
  const body = sourceRequest(conn, url).body;
  return body.trimStart().startsWith("<") ? parseAtom(body) : JSON.parse(body) as Feed;
}

export interface FeedLibrary extends RemoteLibrary {
  href: string;
  group?: number;
}

export function libraries(conn: Connection): FeedLibrary[] {
  const feed = readFeed(conn, conn.address);
  const options: FeedLibrary[] = [];
  if (feed.publications?.length || feed.readingOrder?.length || !feed.navigation?.length && !feed.groups?.length) {
    options.push({ value: "feed", label: short(feed.metadata?.title) || "OPDS", href: conn.address });
  }
  const addNavigation = (navigation: Link[] = []) => {
    for (const link of navigation) {
      const href = catalogURL(conn, conn.address, link.href);
      const label = short(link.title);
      if (href && label) options.push({ value: hash(href), label, href });
    }
  };
  addNavigation(feed.navigation);
  feed.groups?.forEach((group, index) => {
    addNavigation(group.navigation);
    if (!group.publications?.length) return;
    const self = group.links?.find((link) => relations(link).includes("self"));
    const href = catalogURL(conn, conn.address, self?.href);
    const label = short(group.metadata?.title || self?.title) || "OPDS";
    options.push({ value: hash(href || "group:" + label + ":" + index), label,
      href: href || conn.address, group: href ? undefined : index });
  });
  return [...new Map(options.map((option) => [option.value, option])).values()];
}

function publication(conn: Connection, url: string, entry: Entry): Publication | undefined {
  const metadata = entry.metadata;
  const title = short(metadata?.title);
  if (!title) return;
  const links = entry.readingOrder || (entry.links || []).filter(isAcquisition);
  if (links.length > 200) throw new Error("A book contains too many files");
  const files = links.flatMap((link) => {
    const target = catalogURL(conn, url, link.href);
    if (!target) return [];
    const name = short(target.split("?")[0].split("/").pop()) || title;
    const mime = mediaType(name, link.type);
    return mime ? [{ url: target, name: short(link.title) || name, mime, durationSec: link.duration }] : [];
  });
  if (!files.length) return;
  const people = (values: Metadata["author"]) =>
    names(Array.isArray(values) ? values : values ? [values] : []);
  return {
    id: hash(short(metadata?.identifier) || files[0].url),
    title, files, audioSequence: Boolean(entry.readingOrder),
    authors: people(metadata?.author),
    narrators: people(metadata?.narrator),
    summary: short(metadata?.description, 4000),
    year: Number(metadata?.published?.slice(0, 4)) || undefined,
    durationSec: metadata?.duration,
    cover: (entry.images || []).map((link) => catalogURL(conn, url, link.href)).find(Boolean),
  };
}

export interface OpdsPage extends SourcePage {
  sections: string[];
  manifests: string[];
}

export function page(conn: Connection, url: string, group?: number): OpdsPage {
  const root = readFeed(conn, url);
  const feed = (group === undefined ? root : root.groups?.[group]) || {};
  const entries = feed.metadata && feed.readingOrder ? [feed] : [
    ...(feed.publications || []),
    ...(group === undefined ? (feed.groups || []).flatMap((section) => section.publications || []) : []),
  ];
  const sections = [...(feed.navigation || []), ...(feed.groups || []).flatMap((g) => g.navigation || [])]
    .flatMap((link) => catalogURL(conn, url, link.href) || []);
  const manifests = entries.flatMap((entry) => (entry.links || [])
    .filter((link) => isAcquisition(link) && link.type?.split(";")[0] === "application/audiobook+json")
    .flatMap((link) => catalogURL(conn, url, link.href) || []));
  const next = feed.links?.find((link) => relations(link).includes("next"));
  return {
    next: catalogURL(conn, url, next?.href),
    publications: entries.flatMap((entry) => publication(conn, url, entry) || []),
    sections, manifests,
  };
}
