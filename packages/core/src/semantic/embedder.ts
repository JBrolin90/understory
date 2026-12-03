import type { SemanticConfig } from "./config.js";

/** Turns texts into vectors. Implementations must return one vector per input, in order. */
export interface Embedder {
  embed(texts: string[]): Promise<number[][]>;
}

const REQUEST_TIMEOUT_MS = 60_000;

/** Embedder for any OpenAI-compatible `/embeddings` endpoint (llama.cpp, OpenAI, ...). */
export function openAIEmbedder(config: SemanticConfig): Embedder {
  return {
    async embed(texts) {
      if (texts.length === 0) return [];
      const res = await fetch(`${config.baseURL}/embeddings`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
        },
        body: JSON.stringify({ model: config.model, input: texts }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) {
        const detail = (await res.text().catch(() => "")).slice(0, 200);
        throw new Error(`embedding endpoint answered ${res.status}: ${detail}`);
      }
      const body = (await res.json()) as { data?: { index: number; embedding: number[] }[] };
      const data = body.data ?? [];
      if (data.length !== texts.length) {
        throw new Error(`embedding endpoint returned ${data.length} vectors for ${texts.length} inputs`);
      }
      return [...data].sort((a, b) => a.index - b.index).map((d) => d.embedding);
    },
  };
}
