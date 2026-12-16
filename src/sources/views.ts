import type { SourceType } from "./connection.ts";
import { sourceStatus } from "./index.ts";

export function bookSourceView(type: SourceType) {
  const { state, count, job } = sourceStatus(type);
  const title = "$t:sources." + type;
  return {
    title,
    job,
    nextRefreshSec: job ? 5 : undefined,
    spec: {
      specVersion: 1,
      layout: "detail",
      header: [{ kind: "page-header", title, description: "$t:sources.setup_help" }],
      body: [
        { kind: "text", content: state },
        ...(count === undefined ? [] : [
          { kind: "stat-tile", iconKey: "book", label: "$t:sources.book_count", value: { $: "count" } },
        ]),
      ],
    },
    data: { count: count === undefined ? "" : String(count) },
  };
}
