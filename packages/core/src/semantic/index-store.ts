import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { Bundle } from "../okf/bundle.js";
import { CHUNKER_VERSION, chunkConcept, type Chunk } from "./chunker.js";
import type { SemanticConfig } from "./config.js";
import type { Embedder } from "./embedder.js";

const FORMAT_VERSION = 1;
const EMBED_BATCH = 32;
const INDEX_DIR = ".index";
const INDEX_FILE = "embeddings.bin";

/** Chunk metadata kept in the index. The embedded text itself is not stored. */
export type StoredChunk = Omit<Chunk, "embedText">;

/** Header of the index file. The vector matrix follows it, row-major, one row per chunk. */
interface IndexHeader {
  format: number;
  model: string;
  chunkTokens: number;
  chunkerVersion: number;
  dimension: number;
  /** Fingerprint of the concept files this index was built from. */
  fingerprint: string;
  chunks: StoredChunk[];
}

interface LoadedIndex {
  header: IndexHeader | null;
  vectors: Float32Array;
}

export interface SemanticMatch {
  chunk: StoredChunk;
  /** Cosine similarity of the best chunk of the concept. */
  score: number;
}

export interface SemanticFilter {
  type?: string;
  tags?: string[];
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const keyOf = (c: { path: string; hash: string }) => `${c.path}\u0000${c.hash}`;

function normalized(v: ArrayLike<number>): Float32Array {
  const out = Float32Array.from(v);
  let norm = 0;
  for (const x of out) norm += x * x;
  norm = Math.sqrt(norm);
  if (norm > 0) for (let i = 0; i < out.length; i++) out[i] /= norm;
  return out;
}

/**
 * Derived vector index over a bundle's concept sections. It is a cache: it can
 * be deleted at any time and is rebuilt from the markdown. Refreshes are
 * serialized, and only chunks whose text changed are re-embedded.
 */
export class EmbeddingIndex {
  private readonly dir: string;
  private readonly file: string;
  private loaded: LoadedIndex | null = null;
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly bundle: Bundle,
    private readonly config: SemanticConfig,
    private readonly embedder: Embedder
  ) {
    this.dir = path.join(bundle.root, INDEX_DIR);
    this.file = path.join(this.dir, INDEX_FILE);
  }

  /** Brings the index up to date with the bundle. A no-op when nothing changed. */
  refresh(): Promise<void> {
    const next = this.chain.then(() => this.rebuildIfStale());
    this.chain = next.catch(() => {});
    return next;
  }

  /** Background refresh after a write. Failures are logged, never thrown. */
  scheduleRefresh(): void {
    this.refresh().catch((err: unknown) => {
      console.error(`[understory] semantic index refresh failed: ${(err as Error).message}`);
    });
  }

  /** Embeds the query and returns the best concepts by cosine similarity. */
  async query(text: string, filter: SemanticFilter, limit: number): Promise<SemanticMatch[]> {
    await this.refresh();
    const [vector] = await this.embedder.embed([text]);
    if (!vector) return [];
    const loaded = await this.load();
    const header = loaded.header;
    if (!header || header.dimension !== vector.length) return [];

    const q = normalized(vector);
    const dim = header.dimension;
    const wantType = filter.type?.toLowerCase();
    const wantTags = (filter.tags ?? []).map((t) => t.toLowerCase());
    const best = new Map<string, SemanticMatch>();

    header.chunks.forEach((chunk, row) => {
      if (wantType && chunk.type.toLowerCase() !== wantType) return;
      if (wantTags.length) {
        const have = chunk.tags.map((t) => t.toLowerCase());
        if (!wantTags.every((t) => have.includes(t))) return;
      }
      const offset = row * dim;
      let score = 0;
      for (let i = 0; i < dim; i++) score += q[i] * loaded.vectors[offset + i];
      if (score < this.config.minScore) return;
      const current = best.get(chunk.path);
      if (!current || score > current.score) best.set(chunk.path, { chunk, score });
    });

    return [...best.values()].sort((a, b) => b.score - a.score).slice(0, limit);
  }

  private async rebuildIfStale(): Promise<void> {
    const loaded = await this.load();
    const fingerprint = await this.fingerprint();
    if (loaded.header && loaded.header.fingerprint === fingerprint) return;

    const chunks = await this.collectChunks();
    const previous = loaded.header;
    const dim = previous?.dimension ?? 0;

    // Reuse vectors of unchanged chunks; embed the rest.
    const rows: (Float32Array | null)[] = chunks.map((c) => null);
    const reusable = new Map<string, number>();
    previous?.chunks.forEach((c, row) => reusable.set(keyOf(c), row));
    const missing: number[] = [];
    chunks.forEach((c, i) => {
      const row = reusable.get(keyOf(c));
      if (row === undefined) {
        missing.push(i);
      } else {
        rows[i] = loaded.vectors.subarray(row * dim, (row + 1) * dim);
      }
    });

    let dimension = dim;
    for (let b = 0; b < missing.length; b += EMBED_BATCH) {
      const batch = missing.slice(b, b + EMBED_BATCH);
      const vectors = await this.embedder.embed(batch.map((i) => chunks[i].embedText));
      if (vectors.length !== batch.length) {
        throw new Error(`embedder returned ${vectors.length} vectors for ${batch.length} chunks`);
      }
      vectors.forEach((v, k) => {
        if (dimension === 0) dimension = v.length;
        if (v.length !== dimension) {
          throw new Error(`embedding dimension changed from ${dimension} to ${v.length}`);
        }
        rows[batch[k]] = normalized(v);
      });
    }

    const matrix = new Float32Array(chunks.length * dimension);
    rows.forEach((row, i) => {
      if (row) matrix.set(row, i * dimension);
    });
    const header: IndexHeader = {
      format: FORMAT_VERSION,
      model: this.config.model,
      chunkTokens: this.config.chunkTokens,
      chunkerVersion: CHUNKER_VERSION,
      dimension,
      fingerprint,
      chunks: chunks.map(({ embedText: _omit, ...stored }) => stored),
    };
    await this.save(header, matrix);
    this.loaded = { header, vectors: matrix };
  }

  /** Content fingerprint: path, mtime and size of every concept file. */
  private async fingerprint(): Promise<string> {
    const paths = await this.bundle.listConceptPaths();
    const parts = await Promise.all(
      paths.map(async (p) => {
        try {
          const st = await fs.stat(this.bundle.resolve(p));
          return `${p}:${st.mtimeMs}:${st.size}`;
        } catch {
          return `${p}:gone`;
        }
      })
    );
    return sha256(parts.join("\n"));
  }

  private async collectChunks(): Promise<Chunk[]> {
    const out: Chunk[] = [];
    for (const p of await this.bundle.listConceptPaths()) {
      try {
        const concept = await this.bundle.readConcept(p);
        out.push(...chunkConcept(concept, this.config.chunkTokens));
      } catch {
        // Permissive, like keyword search: skip unreadable concepts.
      }
    }
    return out;
  }

  /**
   * Integrity check run on a schedule (the dream). Brings the index up to date,
   * then compares the file on disk with the index in memory. If the file is
   * missing, unreadable or out of date, it is rewritten from memory. Nothing is
   * re-embedded, so the check costs only the file write when it repairs.
   */
  async verify(): Promise<"ok" | "repaired"> {
    // Was the file usable before the refresh? A refresh that rebuilds the index
    // also rewrites the file, so this has to be read first.
    const usable = (await this.readFromDisk()) !== null;
    await this.refresh();
    const memory = await this.load();
    if (!memory.header) return "ok"; // nothing indexed (cannot happen after refresh)
    const disk = await this.readFromDisk();
    if (
      disk?.header &&
      disk.header.fingerprint === memory.header.fingerprint &&
      disk.header.chunks.length === memory.header.chunks.length
    ) {
      return usable ? "ok" : "repaired";
    }
    await this.save(memory.header, memory.vectors);
    return "repaired";
  }

  private async load(): Promise<LoadedIndex> {
    if (this.loaded) return this.loaded;
    const loaded = (await this.readFromDisk()) ?? { header: null, vectors: new Float32Array(0) };
    this.loaded = loaded;
    return loaded;
  }

  /** Reads and validates the index file. Null when it is missing, unreadable, or built for another model or chunking. */
  private async readFromDisk(): Promise<LoadedIndex | null> {
    try {
      const buf = await fs.readFile(this.file);
      const headerLength = buf.readUInt32LE(0);
      const header = JSON.parse(buf.subarray(4, 4 + headerLength).toString("utf8")) as IndexHeader;
      const data = buf.subarray(4 + headerLength);
      const compatible =
        header.format === FORMAT_VERSION &&
        header.model === this.config.model &&
        header.chunkTokens === this.config.chunkTokens &&
        header.chunkerVersion === CHUNKER_VERSION &&
        data.byteLength === header.chunks.length * header.dimension * 4;
      if (!compatible) return null; // a rebuild from scratch follows
      // Copy into a fresh buffer: the Float32Array needs an aligned offset.
      const copy = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
      return { header, vectors: new Float32Array(copy) };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        console.error(`[understory] semantic index unreadable, rebuilding: ${(err as Error).message}`);
      }
      return null;
    }
  }

  /** Writes header + matrix to a temp file and renames it into place, so readers never see a partial index. */
  private async save(header: IndexHeader, matrix: Float32Array): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true });
    await this.ensureGitignored();
    const headerBytes = Buffer.from(JSON.stringify(header), "utf8");
    const length = Buffer.alloc(4);
    length.writeUInt32LE(headerBytes.length, 0);
    const body = Buffer.from(matrix.buffer, matrix.byteOffset, matrix.byteLength);
    const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, Buffer.concat([length, headerBytes, body]));
    await fs.rename(tmp, this.file);
  }

  /** The index is derived data and must never be committed by autocommit. */
  private async ensureGitignored(): Promise<void> {
    const file = path.join(this.bundle.root, ".gitignore");
    let text = "";
    try {
      text = await fs.readFile(file, "utf8");
    } catch {
      // No .gitignore yet.
    }
    if (text.split("\n").some((l) => l.trim() === ".index/" || l.trim() === ".index")) return;
    const prefix = text && !text.endsWith("\n") ? `${text}\n` : text;
    await fs.writeFile(file, `${prefix}${INDEX_DIR}/\n`);
  }
}
