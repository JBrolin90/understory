import path from "node:path";
import { simpleGit, type SimpleGit } from "simple-git";
import { Bundle } from "./bundle.js";
import { pruneEmptyDirs, regenerateIndexChain } from "./indexer.js";
import { appendLog, readLog } from "./logger.js";
import { searchBundle, listTypes, type SearchOptions } from "./search.js";
import { validateBundle } from "./validate.js";
import { EmbeddingIndex, fuseRankings, openAIEmbedder, type Embedder, type SemanticConfig } from "../semantic/index.js";
import { lintBundle, type LintReport } from "./lint.js";
import { buildGraph, type GraphData } from "./graph.js";
import type {
  Concept,
  ConceptFrontmatter,
  ConformanceReport,
  LogAction,
  LogEntry,
  SearchHit,
  TreeNode,
} from "./types.js";

export interface KnowledgeBaseOptions {
  /** Commit after each mutation. Requires the bundle to be inside a git repo. */
  gitAutocommit?: boolean;
  /** Enables hybrid (keyword + embedding) search. Omit for keyword-only search. */
  semantic?: SemanticConfig;
  /** Overrides the embedder built from `semantic` (tests, alternative backends). */
  embedder?: Embedder;
}

/** How a search was answered. `semanticError` is set when hybrid search fell back to keywords. */
export interface SearchOutcome {
  hits: SearchHit[];
  mode: "hybrid" | "lexical";
  semanticError?: string;
}

/** Candidates taken from each ranking before fusion. */
const FUSION_DEPTH = 50;
const DEFAULT_LIMIT = 20;

/**
 * The one write-path into the bundle. Spec conformance (index.md, log.md,
 * frontmatter validation, timestamps) is enforced HERE, deterministically —
 * never delegated to the LLM. Mutations are serialized through a queue.
 */
export class KnowledgeBase {
  readonly bundle: Bundle;
  private readonly git: SimpleGit | null;
  private readonly semanticIndex: EmbeddingIndex | null;
  private mutationQueue: Promise<unknown> = Promise.resolve();

  constructor(bundleRoot: string, private readonly options: KnowledgeBaseOptions = {}) {
    this.bundle = new Bundle(bundleRoot);
    this.git = options.gitAutocommit ? simpleGit(this.bundle.root) : null;
    this.semanticIndex = options.semantic
      ? new EmbeddingIndex(this.bundle, options.semantic, options.embedder ?? openAIEmbedder(options.semantic))
      : null;
  }

  /** Whether hybrid search is configured for this memory. */
  get semanticEnabled(): boolean {
    return this.semanticIndex !== null;
  }

  /** Brings the embedding index up to date now (tests, CLI). No-op without semantic search. */
  refreshSemanticIndex(): Promise<void> {
    return this.semanticIndex ? this.semanticIndex.refresh() : Promise.resolve();
  }

  /**
   * Refreshes the embedding index and checks its file on disk (used by the dream).
   * Never throws: a failing embedding endpoint is reported, not fatal.
   */
  async verifySemanticIndex(): Promise<{ status: "disabled" | "ok" | "repaired" | "failed"; error?: string }> {
    if (!this.semanticIndex) return { status: "disabled" };
    try {
      return { status: await this.semanticIndex.verify() };
    } catch (err) {
      return { status: "failed", error: (err as Error).message };
    }
  }

  /**
   * Verify autocommit can actually work (issue #21: a missing git binary made
   * GIT_AUTOCOMMIT=true silently commit nothing). Call at startup and fail
   * loudly on the result. A bundle that isn't a repo yet is initialized with
   * a first commit of the current state — that's what the operator asked for.
   */
  async ensureGitReady(): Promise<{ ok: boolean; reason?: string }> {
    if (!this.git) return { ok: true }; // autocommit not requested
    const version = await this.git.version().catch(() => ({ installed: false }));
    if (!version.installed) {
      return {
        ok: false,
        reason:
          "git binary not found in PATH — autocommit cannot work (the official Docker image ships git as of this fix; rebuild/re-pull, or install git)",
      };
    }
    try {
      const isRepo = await this.git.checkIsRepo();
      if (!isRepo) await this.git.init();
      // Environments without a global committer identity (fresh containers,
      // CI) get a repo-local fallback — same identity the Docker image sets
      // at system scope.
      const email = await this.git.raw(["config", "--get", "user.email"]).catch(() => "");
      if (!email.trim()) {
        await this.git.addConfig("user.name", "understory");
        await this.git.addConfig("user.email", "understory@localhost");
      }
      if (!isRepo) {
        // --allow-empty: always produces the commit and proves committing
        // works, independent of staging quirks; the first real mutation's
        // add+commit captures the existing content.
        await this.git.raw(["commit", "--allow-empty", "-m", "chore: initialize memory history"]);
      }
      // Surface identity/ownership problems now, not on the first mutation.
      await this.git.raw(["rev-parse", "--git-dir"]);
      return { ok: true };
    } catch (err) {
      return { ok: false, reason: (err as Error).message };
    }
  }

  // ── Reads (no queue) ────────────────────────────────────────────────

  readConcept(conceptPath: string): Promise<Concept> {
    return this.bundle.readConcept(conceptPath);
  }

  listTree(): Promise<TreeNode> {
    return this.bundle.listTree();
  }

  /** Ranked concept hits. Hybrid when semantic search is configured, keyword-only otherwise. */
  async search(query: string, options: SearchOptions = {}): Promise<SearchHit[]> {
    return (await this.searchDetailed(query, options)).hits;
  }

  /**
   * Like `search`, but also reports how the ranking was produced. An embedding
   * failure never fails the search: it degrades to keyword results and says why.
   */
  async searchDetailed(query: string, options: SearchOptions = {}): Promise<SearchOutcome> {
    const limit = options.limit ?? DEFAULT_LIMIT;
    // Browse mode (no query text) has nothing to embed.
    if (!this.semanticIndex || query.trim() === "") {
      return { hits: await searchBundle(this.bundle, query, options), mode: "lexical" };
    }
    const depth = Math.max(limit, FUSION_DEPTH);
    const lexical = await searchBundle(this.bundle, query, { ...options, limit: depth });
    try {
      const semantic = await this.semanticIndex.query(
        query,
        { type: options.type, tags: options.tags },
        depth
      );
      return {
        hits: fuseRankings(lexical, semantic, this.options.semantic!.rrfK, limit),
        mode: "hybrid",
      };
    } catch (err) {
      const semanticError = (err as Error).message;
      console.error(`[understory] semantic search unavailable, using keywords only: ${semanticError}`);
      return { hits: lexical.slice(0, limit), mode: "lexical", semanticError };
    }
  }

  listTypes(): Promise<string[]> {
    return listTypes(this.bundle);
  }

  readLog(): Promise<LogEntry[]> {
    return readLog(this.bundle);
  }

  validate(): Promise<ConformanceReport> {
    return validateBundle(this.bundle);
  }

  /** Graph health: orphaned concepts + broken links (deterministic, no LLM). */
  lint(): Promise<LintReport> {
    return lintBundle(this.bundle);
  }

  /** Inter-concept link graph (nodes + edges) for visualization. */
  graph(): Promise<GraphData> {
    return buildGraph(this.bundle);
  }

  // ── Mutations (serialized; auto index + log + optional commit) ──────

  writeConcept(
    conceptPath: string,
    frontmatter: ConceptFrontmatter,
    body: string,
    logSummary: string
  ): Promise<Concept> {
    return this.enqueue(async () => {
      const existed = await this.bundle.exists(conceptPath);
      const concept = await this.bundle.writeConcept(conceptPath, frontmatter, body);
      await this.afterMutation(concept.path, existed ? "Update" : "Creation", logSummary);
      return concept;
    });
  }

  patchConcept(
    conceptPath: string,
    changes: Parameters<Bundle["patchConcept"]>[1],
    logSummary: string
  ): Promise<Concept> {
    return this.enqueue(async () => {
      const concept = await this.bundle.patchConcept(conceptPath, changes);
      await this.afterMutation(concept.path, "Update", logSummary);
      return concept;
    });
  }

  deleteConcept(conceptPath: string, logSummary: string): Promise<void> {
    return this.enqueue(async () => {
      const canonical = this.bundle.toBundlePath(conceptPath);
      await this.bundle.deleteConcept(canonical);
      await this.afterMutation(canonical, "Deletion", logSummary);
    });
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.mutationQueue.then(fn, fn);
    this.mutationQueue = next.catch(() => {});
    return next;
  }

  private async afterMutation(
    conceptPath: string,
    action: LogAction,
    logSummary: string
  ): Promise<void> {
    // Sweep husks first (dirs holding only their auto-generated index.md) so
    // the reindex below never resurrects a pruned directory. Whole-bundle:
    // cheap at this scale, and it also heals husks from before this feature.
    await pruneEmptyDirs(this.bundle);
    await regenerateIndexChain(this.bundle, path.posix.dirname(conceptPath));
    const linked = `[${conceptPath.split("/").pop()}](${conceptPath})`;
    await appendLog(this.bundle, action, logSummary || `${action} of ${linked}.`);
    // Re-embed the changed sections in the background; searches refresh on demand too.
    this.semanticIndex?.scheduleRefresh();
    if (this.git) {
      try {
        await this.git.add(".");
        await this.git.commit(`${action.toLowerCase()}: ${logSummary || conceptPath}`);
      } catch (err) {
        // Autocommit is best-effort; the KB write itself already succeeded.
        console.error(`[understory] git autocommit failed: ${(err as Error).message}`);
      }
    }
  }
}
