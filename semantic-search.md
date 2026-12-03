# Semantic search for understory

Status: implemented (branch `semantic-search`), phases 1–3. Phase 0 (gold-set evaluation) and phase 4 (dreamer duplicate signal) are not done yet.

Implementation notes that differ from the proposal below:

- The index is a single file, `<bundle>/.index/embeddings.bin` (length-prefixed JSON header, then the float32 matrix), written atomically. One file means vectors and chunk records can never disagree after a crash.
- Each refresh rewrites the whole file. Unchanged chunks keep their vectors, so only the embedding calls are incremental; the dead-row compaction in 4.3 is unnecessary.
- `.index/` is appended to the bundle's `.gitignore` on first write.
- Code: `packages/core/src/semantic/` (config, chunker, embedder, index-store, hybrid).

## 1. Problem

Today every search goes through `searchBundle()` in `packages/core/src/okf/search.ts`. It is a literal scan: it lowercases the query, splits it into terms, and scores concepts by substring matches in title, path, description, tags and body.

That fails in predictable ways:

- **Synonyms and paraphrase miss.** "deploy freeze" does not find a concept titled "Release blackout windows".
- **Questions miss.** "why do we never ship on Mondays?" is mostly stop words; the useful term is "Mondays", and the concept may say "Monday".
- **The agent compensates badly.** When `search_knowledge` returns nothing, the tool result tells the model to retry with synonyms and read the layout by hand. That costs steps (see `AGENT_MAX_STEPS`) and still misses concepts whose wording the model cannot guess.

The goal is to find concepts by **meaning** while keeping what already works: exact names, paths and identifiers must still rank first when the user types them.

## 2. Goals and non-goals

**Goals**

1. Hybrid retrieval: lexical and vector results fused into one ranking.
2. Local-first and optional. With no embedding endpoint configured, behaviour is byte-for-byte what it is today.
3. The index is derived data. Markdown stays the single source of truth; the index can be deleted and rebuilt at any time.
4. No ML model inside the Docker image. The image is deliberately slim (see the Alpine build in `Dockerfile`).
5. Works per profile with no extra code, because each profile is already its own bundle.
6. Honest failure: if the embedding endpoint is down, search degrades to lexical and says so in the trace and the log.

**Non-goals (for now)**

- Replacing the agent's reasoning. Semantic search gives the agent better candidates; the agent still reads and decides.
- A vector database. At the scale understory targets (low thousands of concepts) a flat in-memory matrix is faster to build, simpler to debug and easier to back up than any server.
- Re-ranking with a cross-encoder. Possible later; see section 10.

## 3. Where it fits

```mermaid
flowchart LR
    subgraph Clients
        MCP[MCP tools<br/>memory_query / memory_add]
        UI[Web UI search]
        CLI[agent CLI]
    end

    subgraph core
        AG[Agent tool loop<br/>search_knowledge]
        KB[KnowledgeBase.search]
        LEX[searchBundle<br/>lexical, existing]
        SEM[semanticSearch<br/>new]
        FUSE[RRF fusion<br/>new]
        IDX[EmbeddingIndex<br/>new, derived data]
        EMB[EmbeddingClient<br/>new, OpenAI-compatible /embeddings]
    end

    BUNDLE[(OKF bundle<br/>markdown + git)]
    ENDPOINT[(Embedding endpoint<br/>llama.cpp / remote API)]

    MCP --> AG
    UI --> KB
    CLI --> AG
    AG --> KB
    KB --> LEX
    KB --> SEM
    SEM --> IDX
    SEM --> EMB
    LEX --> FUSE
    SEM --> FUSE
    IDX --> BUNDLE
    EMB --> ENDPOINT
```

The change is contained: `KnowledgeBase.search` keeps its signature, and the lexical scorer becomes one of two inputs to fusion. Callers do not change.

## 4. Design

### 4.1 What gets embedded

One **chunk** per concept section, not one vector per file:

- Each concept is split at its headings. The chunk text is `title + description + tags + heading path + section body`, so a chunk carries enough context to stand alone.
- Concepts with no headings yield one chunk.
- Very long sections are split at paragraph boundaries to a size the embedding model handles well (a token budget, configurable).

Why sections: a long concept covering three topics would otherwise average into a vague vector that matches none of them. Sections keep "what we do about Mondays" matchable even when the concept is mostly about something else.

Results are aggregated back to the concept: the best chunk score wins, and the matching heading is returned as the snippet. The `SearchHit` shape stays the same.

### 4.2 Index format and location

```
<bundle>/.index/
  embeddings.meta.json   # model id, dimension, chunker version, created/updated
  embeddings.bin         # Float32 matrix, rows = chunks, row-normalized
  chunks.json            # per chunk: concept path, heading, content hash, row number
```

- Vectors are row-normalized, so cosine similarity is a dot product.
- A full scan of 10 000 chunks at 768 dimensions is about 7.7M multiply-adds, which is a few milliseconds in Node. No ANN index is needed at this scale. If it is ever needed, the `EmbeddingIndex` interface is the only thing that changes.
- `.index/` is **derived** and must be listed in `.gitignore` so that `GIT_AUTOCOMMIT` never commits vectors.

### 4.3 Keeping the index fresh

Three triggers, cheapest first:

| Trigger | What it does | Cost |
|---|---|---|
| Lazy reconcile on search | Compare the bundle fingerprint (already computed by `query-cache.ts`) with the index's recorded fingerprint. If different, re-embed only chunks whose content hash changed. | Free when nothing changed |
| Post-write hook | After a successful mutation, schedule a background reconcile for the touched concepts. Uses the same per-bundle queue as writes. | One embedding call per changed chunk |
| Full rebuild | Triggered when the model id, dimension or chunker version differs from `embeddings.meta.json`, or on demand via a CLI command. | One embedding call per chunk |

Content hashes make reconcile incremental: an edit to one section re-embeds one chunk, not the bundle. Deleted concepts drop their rows. Rows are compacted when the file has more than about 30% dead rows.

### 4.4 Query path: hybrid with RRF

```mermaid
sequenceDiagram
    autonumber
    participant A as Agent (search_knowledge)
    participant KB as KnowledgeBase.search
    participant L as Lexical scorer
    participant E as EmbeddingClient
    participant I as EmbeddingIndex
    participant F as RRF fusion

    A->>KB: search(query, {type, tags})
    KB->>I: reconcile() if fingerprint changed
    par lexical
        KB->>L: searchBundle(query, filters)
        L-->>KB: ranked concept list
    and semantic
        KB->>E: embed(query)
        E-->>KB: vector (or error)
        KB->>I: topChunks(vector, filters, k=50)
        I-->>KB: ranked chunks, aggregated to concepts
    end
    alt embedding failed
        KB->>F: lexical list only
        Note over KB,F: trace + log record "semantic unavailable"
    else
        KB->>F: lexical list + semantic list
    end
    F-->>KB: fused ranking (top limit)
    KB-->>A: SearchHit[] (same shape as today)
```

**Why Reciprocal Rank Fusion** rather than summing raw scores: lexical scores (10/6/5/2 points) and cosine similarities live on different scales and are not comparable. RRF uses only ranks:

```
score(d) = Σ over lists  1 / (k + rank_list(d))     with k = 60
```

A concept that is top-3 in both lists wins. A concept that only the lexical scorer finds (an exact identifier) still ranks high, which keeps today's precision. A concept that only the vector scorer finds (a paraphrase) appears near the top of the list, which is the gain we want.

A minimum cosine threshold drops semantic-only hits that are noise, so an unrelated query does not return twenty random concepts.

### 4.5 Filters

`type` and `tags` filters apply **before** ranking in both lists, so a filtered search never returns a hit that the filter would reject. This matches today's behaviour.

### 4.6 Agent integration

- `search_knowledge` keeps its parameters. Its results now come from hybrid search when configured.
- The "No keyword matches — but this search is literal" hint must change once semantic search is on. The new hint: "No matches, even by meaning. Read the layout and any concept whose name or description could relate to the question." This removes the wasted synonym retries.
- Query traces record which list contributed each hit (`lexical`, `semantic`, or both), so the graph replay in the web UI can show why a concept was found.

### 4.7 Dreamer tie-in

`dream.ts` already flags "likely duplicates" with a deterministic signal. Once embeddings exist, the same index can flag near-duplicate concepts by vector similarity (for example cosine ≥ 0.92 between section chunks of different concepts). This is a signal, not a decision: the dreamer still asks the agent to merge or link, as it does today.

## 5. Configuration

Embeddings use a separate endpoint from the chat model. Many chat providers (Anthropic, for one) offer no embeddings API, and a dedicated embedding model is usually smaller and faster to keep loaded.

```bash
# off unless set
SEMANTIC_SEARCH=true
EMBEDDING_API_BASE_URL=http://host.docker.internal:8081/v1   # OpenAI-compatible /embeddings
EMBEDDING_API_KEY=
EMBEDDING_MODEL=nomic-embed-text-v1.5
EMBEDDING_CHUNK_TOKENS=512           # per-chunk budget
SEMANTIC_MIN_SCORE=0.35              # cosine floor for semantic-only hits
SEMANTIC_RRF_K=60                    # advanced; leave at default
```

Rules:

- `SEMANTIC_SEARCH` unset or false: lexical only, no index files are created.
- Endpoint configured but unreachable: lexical only for that query, one warning in the server log, and a `semantic: unavailable` note in the trace. Search never fails because of embeddings.
- Changing `EMBEDDING_MODEL` triggers a full rebuild on the next search. The old index is kept until the new one is complete, so a failed rebuild leaves search working.

On the Docker host the natural choice is a second llama.cpp instance started with `--embedding` on another port, next to the chat model. It can run on the same box as the chat model because embedding models are small.

## 6. Evaluation

Ship semantic search only if it wins on a measured set, not on impressions.

1. **Gold set.** Build 40–60 pairs of (question, expected concept path) from `sample-bundle` and from a real bundle. Include paraphrases, questions, exact identifiers and deliberately ambiguous queries.
2. **Metrics.** Recall@5 and MRR for three configurations: lexical only (baseline), semantic only, hybrid.
3. **Regression guard.** Exact-identifier queries must not get worse than the baseline. This is the main risk of any hybrid design.
4. **Cost check.** Index build time and size per 1 000 concepts, and p95 query latency with the index warm.

Place the gold set and the script under `packages/core/test/fixtures/` and `packages/core/scripts/`, so it can run in CI against the chosen embedding model on a fixed sample.

Tests to add alongside the implementation:

- chunker: headings, frontmatter-free bodies, oversize sections, empty concepts
- reconcile: an edit re-embeds one chunk; a delete removes rows; a model change forces a rebuild
- RRF: exact-match concept stays top-ranked; filters apply before fusion
- degradation: a failing embedding client returns lexical results and records the reason
- sandboxing: the index writer never writes outside `<bundle>/.index/`

## 7. Security and privacy

- Concept text is sent to the embedding endpoint. If that endpoint is remote, this is a data-egress decision the user makes explicitly by setting `EMBEDDING_API_BASE_URL`. The default is no endpoint. The README must say so.
- Query text is also sent to the endpoint. Apply the same rule.
- The index contains no more than the markdown already contains, but it is still a second copy. Keep it out of git and out of any sync the user did not intend.
- The index path goes through the same sandbox as concept paths in `bundle.ts`.

## 8. Failure modes

| Failure | Behaviour |
|---|---|
| Embedding endpoint down | Lexical results, warning in log and trace, search still succeeds |
| Index file corrupt | Detected by a checksum in `embeddings.meta.json`; rebuild from markdown, lexical search meanwhile |
| Model changed | Rebuild on next search; old index kept until the new one completes |
| Huge bundle (>50k chunks) | Log a warning; consider an ANN library. Not expected in the near term |
| Two processes write the index | Single writer through the per-bundle queue; readers take the last complete snapshot via atomic rename |
| Concurrent profiles | Each profile has its own `.index/`; nothing is shared |

## 9. Rollout

```mermaid
flowchart LR
    P0[Phase 0<br/>eval harness + gold set] --> P1[Phase 1<br/>chunker + index + reconcile<br/>no query-path change]
    P1 --> P2[Phase 2<br/>hybrid search behind<br/>SEMANTIC_SEARCH flag]
    P2 --> P3[Phase 3<br/>agent hint + traces<br/>+ web UI badge]
    P3 --> P4[Phase 4<br/>dreamer duplicate signal]
```

| Phase | Deliverable | Exit criterion |
|---|---|---|
| 0 | Gold set and metric script | Baseline numbers recorded in this file |
| 1 | `EmbeddingClient`, chunker, `EmbeddingIndex` with atomic writes and reconcile; `.index/` ignored by git | Index rebuilds from scratch and incrementally in tests |
| 2 | `semanticSearch` and RRF in `KnowledgeBase.search`, flag-gated | Hybrid beats baseline on recall@5 and does not regress exact-identifier queries |
| 3 | Updated tool hint, trace source labels, README section, web UI indicator of search mode | Manual check on sample bundle; docs match behaviour |
| 4 | Near-duplicate signal in dreamer | Fewer duplicate concepts created in a dreaming trial run |

Each phase is mergeable on its own. Phase 1 changes no behaviour, so it carries no risk to existing bundles.

## 10. Open questions and later options

1. **Chunk size.** 512 tokens is a guess. Tune it with the Phase 0 harness.
2. **Re-ranking.** A small cross-encoder or a chat-model re-rank of the top 10 would improve precision. It costs latency on local hardware, so it stays out of Phase 2.
3. **Query expansion.** Let the agent generate two paraphrases and search with each. Cheap with a local model, but it multiplies embedding calls; measure before adopting.
4. **Storage upgrade.** If bundles grow past tens of thousands of chunks, move from the flat file to SQLite with an ANN extension. The `EmbeddingIndex` interface keeps this a local change.
5. **Multilingual bundles.** The chosen model must suit the languages in the memory. Check this in Phase 0 for each target bundle.
