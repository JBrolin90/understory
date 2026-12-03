import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  KnowledgeBase,
  chunkConcept,
  fuseRankings,
  resolveSemanticConfig,
  type Embedder,
  type SemanticConfig,
} from "../src/index.js";
import type { Concept, SearchHit } from "../src/okf/types.js";

/** Deterministic stand-in for an embedding model: each word stem lights up one of three axes. */
const AXES: [string, number][] = [
  ["deploy", 0], ["release", 0], ["ship", 0], ["rollout", 0],
  ["monday", 1], ["friday", 1], ["weekday", 1],
  ["invoice", 2], ["billing", 2], ["payment", 2],
];

function fakeEmbedder() {
  const calls: string[][] = [];
  const state = { fail: false };
  const embedder: Embedder = {
    async embed(texts) {
      calls.push(texts);
      if (state.fail) throw new Error("embedding endpoint answered 503");
      return texts.map((t) => {
        const v = [0, 0, 0];
        for (const word of t.toLowerCase().match(/[a-z]+/g) ?? []) {
          for (const [stem, axis] of AXES) if (word.startsWith(stem)) v[axis] += 1;
        }
        return v;
      });
    },
  };
  return { embedder, calls, state, embedded: () => calls.reduce((n, c) => n + c.length, 0) };
}

const config: SemanticConfig = {
  baseURL: "http://fake",
  model: "fake-embed",
  chunkTokens: 512,
  minScore: 0.35,
  rrfK: 60,
};

let root: string;
let fake: ReturnType<typeof fakeEmbedder>;
let kb: KnowledgeBase;

function makeKb(cfg: SemanticConfig = config) {
  return new KnowledgeBase(root, { semantic: cfg, embedder: fake.embedder });
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "semantic-test-"));
  fake = fakeEmbedder();
  kb = makeKb();
});

afterEach(async () => {
  await kb.refreshSemanticIndex();
  await fs.rm(root, { recursive: true, force: true });
});

const concept = (p: string, body: string, extra: Partial<Concept["frontmatter"]> = {}): Concept => ({
  path: p,
  frontmatter: { type: "Policy", ...extra },
  body,
  raw: "",
});

describe("chunker", () => {
  it("splits by heading and keeps the heading trail", () => {
    const chunks = chunkConcept(
      concept("/a.md", "Intro text.\n\n# Top\nTop body.\n\n## Sub\nSub body.", { title: "A" }),
      512
    );
    expect(chunks.map((c) => c.heading)).toEqual(["", "Top", "Top > Sub"]);
    expect(chunks[2].embedText).toContain("Section: Top > Sub");
    expect(chunks[2].embedText).toContain("Concept: A");
    expect(chunks[2].snippet).toBe("Sub body.");
  });

  it("ignores headings inside code fences", () => {
    const chunks = chunkConcept(concept("/a.md", "# Real\n```\n# not a heading\n```"), 512);
    expect(chunks.map((c) => c.heading)).toEqual(["Real"]);
  });

  it("splits oversize sections and gives empty concepts one chunk", () => {
    const para = "word ".repeat(100).trim(); // 499 chars
    const big = chunkConcept(concept("/a.md", `${para}\n\n${para}\n\n${para}`), 32); // 128 chars per chunk
    expect(big.length).toBeGreaterThan(1);
    expect(big.every((c) => c.heading === "")).toBe(true);
    const empty = chunkConcept(concept("/e.md", ""), 512);
    expect(empty).toHaveLength(1);
    expect(empty[0].embedText).toContain("Path: /e.md");
  });
});

describe("hybrid search", () => {
  it("finds a concept by meaning when no keyword matches", async () => {
    await kb.writeConcept("/policy/release-freeze.md", { type: "Policy", title: "Release freeze" }, "Changes do not go live on Fridays.", "Added freeze");
    await kb.writeConcept("/finance/invoices.md", { type: "Policy", title: "Invoices" }, "Billing invoice payment terms.", "Added invoices");
    await kb.refreshSemanticIndex();

    const outcome = await kb.searchDetailed("ship during a weekday");
    expect(outcome.mode).toBe("hybrid");
    expect(outcome.hits[0].path).toBe("/policy/release-freeze.md");
    expect(outcome.hits[0].sources).toEqual(["semantic"]); // no keyword overlap with the body
    expect(outcome.hits.map((h) => h.path)).not.toContain("/finance/invoices.md");
  });

  it("keyword matches carry both sources", async () => {
    await kb.writeConcept("/ops/deploy.md", { type: "Runbook", title: "Deploy steps" }, "How we deploy the billing service.", "Added deploy");
    await kb.refreshSemanticIndex();
    const hits = await kb.search("deploy");
    expect(hits[0].path).toBe("/ops/deploy.md");
    expect(hits[0].sources).toEqual(["lexical", "semantic"]);
  });

  it("applies type filters to the semantic ranking too", async () => {
    await kb.writeConcept("/p/a.md", { type: "Policy", title: "A" }, "Release on fridays is banned.", "a");
    await kb.writeConcept("/r/b.md", { type: "Runbook", title: "B" }, "Release on fridays is banned too.", "b");
    await kb.refreshSemanticIndex();
    const hits = await kb.search("weekday release", { type: "Runbook" });
    expect(hits.map((h) => h.path)).toEqual(["/r/b.md"]);
  });

  it("falls back to keyword results when the embedder fails", async () => {
    await kb.writeConcept("/x/deploy.md", { type: "Runbook", title: "Deploy" }, "Deploy notes.", "x");
    await kb.refreshSemanticIndex();
    fake.state.fail = true;
    const outcome = await kb.searchDetailed("deploy");
    expect(outcome.mode).toBe("lexical");
    expect(outcome.semanticError).toContain("503");
    expect(outcome.hits[0].path).toBe("/x/deploy.md");
    expect(outcome.hits[0].sources).toBeUndefined();
  });

  it("browse mode (no query text) stays keyword-only and never embeds", async () => {
    await kb.writeConcept("/x/a.md", { type: "Runbook", title: "A" }, "a", "a");
    await kb.refreshSemanticIndex();
    const before = fake.embedded();
    const outcome = await kb.searchDetailed("", { type: "Runbook" });
    expect(outcome.mode).toBe("lexical");
    expect(outcome.hits.map((h) => h.path)).toEqual(["/x/a.md"]);
    expect(fake.embedded()).toBe(before);
  });

  it("without semantic config, search is exactly the keyword search", async () => {
    const plain = new KnowledgeBase(root);
    await plain.writeConcept("/x/deploy.md", { type: "Runbook", title: "Deploy" }, "Deploy notes.", "x");
    const outcome = await plain.searchDetailed("ship");
    expect(plain.semanticEnabled).toBe(false);
    expect(outcome).toEqual({ hits: [], mode: "lexical" });
    expect(fake.calls).toHaveLength(0);
  });
});

describe("index maintenance", () => {
  it("re-embeds only the changed section", async () => {
    await kb.writeConcept("/a.md", { type: "Policy", title: "A" }, "# One\nrelease text\n\n# Two\nbilling text", "a");
    await kb.writeConcept("/b.md", { type: "Policy", title: "B" }, "monday text", "b");
    await kb.refreshSemanticIndex();
    fake.calls.length = 0;

    await kb.writeConcept("/a.md", { type: "Policy", title: "A" }, "# One\nrelease text\n\n# Two\nchanged billing text", "a2");
    await kb.refreshSemanticIndex();
    const embedded = fake.calls.flat();
    expect(embedded).toHaveLength(1);
    expect(embedded[0]).toContain("changed billing text");
  });

  it("does nothing when the bundle has not changed", async () => {
    await kb.writeConcept("/a.md", { type: "Policy", title: "A" }, "release", "a");
    await kb.refreshSemanticIndex();
    fake.calls.length = 0;
    await kb.refreshSemanticIndex();
    expect(fake.calls).toHaveLength(0);
  });

  it("drops deleted concepts from results", async () => {
    await kb.writeConcept("/a.md", { type: "Policy", title: "A" }, "release on friday", "a");
    await kb.refreshSemanticIndex();
    expect((await kb.search("weekday release")).map((h) => h.path)).toContain("/a.md");
    await kb.deleteConcept("/a.md", "gone");
    await kb.refreshSemanticIndex();
    expect((await kb.search("weekday release")).map((h) => h.path)).not.toContain("/a.md");
  });

  it("rebuilds from scratch when the model changes", async () => {
    await kb.writeConcept("/a.md", { type: "Policy", title: "A" }, "release", "a");
    await kb.refreshSemanticIndex();
    const other = makeKb({ ...config, model: "other-model" });
    fake.calls.length = 0;
    await other.refreshSemanticIndex();
    expect(fake.embedded()).toBe(1);
  });

  it("keeps the index out of git via .gitignore", async () => {
    await kb.writeConcept("/a.md", { type: "Policy", title: "A" }, "release", "a");
    await kb.refreshSemanticIndex();
    const gitignore = await fs.readFile(path.join(root, ".gitignore"), "utf8");
    expect(gitignore.split("\n")).toContain(".index/");
    await expect(fs.stat(path.join(root, ".index", "embeddings.bin"))).resolves.toBeDefined();
    // Index files are never listed as concepts.
    expect((await kb.bundle.listConceptPaths()).some((p) => p.includes(".index"))).toBe(false);
  });
});

describe("integrity check (dream)", () => {
  it("leaves an intact index alone", async () => {
    await kb.writeConcept("/a.md", { type: "Policy", title: "A" }, "release", "a");
    await kb.refreshSemanticIndex();
    fake.calls.length = 0;
    expect((await kb.verifySemanticIndex()).status).toBe("ok");
    expect(fake.calls).toHaveLength(0);
  });

  it("rewrites a missing index file from memory without re-embedding", async () => {
    await kb.writeConcept("/a.md", { type: "Policy", title: "A" }, "release", "a");
    await kb.refreshSemanticIndex();
    const file = path.join(root, ".index", "embeddings.bin");
    await fs.rm(file);
    fake.calls.length = 0;
    expect((await kb.verifySemanticIndex()).status).toBe("repaired");
    expect(fake.calls).toHaveLength(0);
    await expect(fs.stat(file)).resolves.toBeDefined();
    // The rewritten file is usable by a fresh process.
    const fresh = makeKb();
    const outcome = await fresh.searchDetailed("weekday release");
    expect(outcome.hits.map((h) => h.path)).toContain("/a.md");
  });

  it("rewrites a corrupt index file", async () => {
    await kb.writeConcept("/a.md", { type: "Policy", title: "A" }, "release", "a");
    await kb.refreshSemanticIndex();
    await fs.writeFile(path.join(root, ".index", "embeddings.bin"), "garbage");
    expect((await makeKb().verifySemanticIndex()).status).toBe("repaired");
  });

  it("reports a failing endpoint instead of throwing", async () => {
    await kb.writeConcept("/a.md", { type: "Policy", title: "A" }, "release", "a");
    await kb.refreshSemanticIndex();
    fake.state.fail = true; // set before the write, so its background refresh cannot embed /b.md first
    await kb.writeConcept("/b.md", { type: "Policy", title: "B" }, "monday", "b");
    const result = await kb.verifySemanticIndex();
    fake.state.fail = false; // let the afterEach refresh succeed
    expect(result.status).toBe("failed");
    expect(result.error).toContain("503");
  });

  it("is disabled without semantic search", async () => {
    expect((await new KnowledgeBase(root).verifySemanticIndex()).status).toBe("disabled");
  });
});

describe("fuseRankings", () => {
  const hit = (p: string): SearchHit => ({ path: p, type: "t", score: 0 });
  const sem = (p: string) => ({
    chunk: { path: p, heading: "", hash: "", type: "t", tags: [], snippet: "s" },
    score: 0.9,
  });

  it("rewards agreement between the two rankings", () => {
    const fused = fuseRankings([hit("/a.md"), hit("/b.md")], [sem("/b.md"), sem("/c.md")], 60, 10);
    expect(fused.map((h) => h.path)).toEqual(["/b.md", "/a.md", "/c.md"]);
    expect(fused[0].sources).toEqual(["lexical", "semantic"]);
  });

  it("respects the limit", () => {
    expect(fuseRankings([hit("/a.md")], [sem("/b.md")], 60, 1)).toHaveLength(1);
  });
});

describe("resolveSemanticConfig", () => {
  it("is off unless SEMANTIC_SEARCH is set", () => {
    expect(resolveSemanticConfig({})).toBeNull();
    expect(resolveSemanticConfig({ SEMANTIC_SEARCH: "false" })).toBeNull();
  });

  it("reads and normalizes the settings", () => {
    const cfg = resolveSemanticConfig({
      SEMANTIC_SEARCH: "true",
      EMBEDDING_API_BASE_URL: "http://emb:8081/v1/",
      EMBEDDING_MODEL: "nomic",
      EMBEDDING_CHUNK_TOKENS: "256",
      SEMANTIC_MIN_SCORE: "0.5",
    });
    expect(cfg).toMatchObject({ baseURL: "http://emb:8081/v1", model: "nomic", chunkTokens: 256, minScore: 0.5, rrfK: 60 });
  });

  it("fails loudly when enabled but incomplete", () => {
    expect(() => resolveSemanticConfig({ SEMANTIC_SEARCH: "true", EMBEDDING_MODEL: "m" })).toThrow(/EMBEDDING_API_BASE_URL/);
    expect(() => resolveSemanticConfig({ SEMANTIC_SEARCH: "true", EMBEDDING_API_BASE_URL: "http://x" })).toThrow(/EMBEDDING_MODEL/);
  });
});
