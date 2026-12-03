/** Semantic search settings. Null when SEMANTIC_SEARCH is off. */
export interface SemanticConfig {
  /** OpenAI-compatible base URL; `/embeddings` is appended. */
  baseURL: string;
  apiKey?: string;
  model: string;
  /** Per-chunk token budget (approximated as 4 characters per token). */
  chunkTokens: number;
  /** Cosine floor for semantic-only hits. */
  minScore: number;
  /** Reciprocal Rank Fusion constant. */
  rrfK: number;
}

export const DEFAULT_CHUNK_TOKENS = 512;
export const DEFAULT_MIN_SCORE = 0.35;
export const DEFAULT_RRF_K = 60;

const TRUTHY = new Set(["1", "true", "yes", "on"]);

function number(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`${name}="${raw}" is not a number`);
  return n;
}

/**
 * Reads the SEMANTIC_* / EMBEDDING_* variables. Returns null when semantic
 * search is off. Throws on an enabled but incomplete configuration, so a
 * misconfigured server fails at startup instead of silently searching by keyword.
 */
export function resolveSemanticConfig(env: NodeJS.ProcessEnv = process.env): SemanticConfig | null {
  if (!TRUTHY.has((env.SEMANTIC_SEARCH ?? "").trim().toLowerCase())) return null;
  const baseURL = env.EMBEDDING_API_BASE_URL?.trim();
  const model = env.EMBEDDING_MODEL?.trim();
  if (!baseURL) throw new Error("SEMANTIC_SEARCH is on but EMBEDDING_API_BASE_URL is not set");
  if (!model) throw new Error("SEMANTIC_SEARCH is on but EMBEDDING_MODEL is not set");
  const chunkTokens = number(env.EMBEDDING_CHUNK_TOKENS, DEFAULT_CHUNK_TOKENS, "EMBEDDING_CHUNK_TOKENS");
  if (chunkTokens < 32) throw new Error("EMBEDDING_CHUNK_TOKENS must be at least 32");
  return {
    baseURL: baseURL.replace(/\/+$/, ""),
    apiKey: env.EMBEDDING_API_KEY?.trim() || undefined,
    model,
    chunkTokens,
    minScore: number(env.SEMANTIC_MIN_SCORE, DEFAULT_MIN_SCORE, "SEMANTIC_MIN_SCORE"),
    rrfK: number(env.SEMANTIC_RRF_K, DEFAULT_RRF_K, "SEMANTIC_RRF_K"),
  };
}
