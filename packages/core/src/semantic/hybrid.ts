import type { SearchHit } from "../okf/types.js";
import type { SemanticMatch } from "./index-store.js";

/**
 * Reciprocal Rank Fusion of the keyword and the semantic rankings. Only ranks
 * are used, so the two incomparable score scales never meet. A concept near
 * the top of either list ranks high; one near the top of both ranks highest.
 */
export function fuseRankings(
  lexical: SearchHit[],
  semantic: SemanticMatch[],
  rrfK: number,
  limit: number
): SearchHit[] {
  const entries = new Map<string, { hit: SearchHit; score: number; sources: Set<"lexical" | "semantic"> }>();

  const add = (hit: SearchHit, rank: number, source: "lexical" | "semantic") => {
    const contribution = 1 / (rrfK + rank);
    const existing = entries.get(hit.path);
    if (existing) {
      existing.score += contribution;
      existing.sources.add(source);
      existing.hit.snippet ??= hit.snippet;
    } else {
      entries.set(hit.path, { hit: { ...hit }, score: contribution, sources: new Set([source]) });
    }
  };

  lexical.forEach((hit, i) => add(hit, i + 1, "lexical"));
  semantic.forEach((m, i) => {
    const c = m.chunk;
    add(
      {
        path: c.path,
        type: c.type,
        title: c.title,
        description: c.description,
        snippet: c.snippet || undefined,
        score: 0,
      },
      i + 1,
      "semantic"
    );
  });

  return [...entries.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ hit, score, sources }) => ({ ...hit, score, sources: [...sources].sort() }));
}
