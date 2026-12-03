# Agent notes for understory

Monorepo (pnpm): `packages/core` (OKF bundle layer, agent, semantic search, dreaming), `packages/server` (Express, MCP, profiles, dreamer), `packages/web` (Vite UI).

## Commands

- Install: `npx pnpm@10.15.0 install --frozen-lockfile` (pnpm is not on PATH here)
- Build: `pnpm -r build`
- Test: `pnpm test` (core and server suites)

## Design references

- `README.md`: user-facing setup and features.
- `semantic-search.md`: hybrid search design, index format, and rollout phases.

## TODO

- **Dream: embedding-based duplicate signal** (`semantic-search.md`, phase 4). Replace or complement the token-set duplicate detection in `packages/core/src/agent/dream.ts` with section-vector similarity from the semantic index. Needs a threshold chosen against real bundles and a dreaming trial run.
- **Semantic search evaluation** (`semantic-search.md`, phase 0). Build a gold set of question-to-concept pairs and record recall@5 and MRR for keyword, semantic and hybrid search. Nothing has been measured on a real bundle yet.
- **Semantic search: backoff after embedding failures.** A hanging endpoint can delay every search by up to the 60 s request timeout while the bundle has changed.
