import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KnowledgeBase, type MutationOutcome } from "@understory/core";
import { buildMcpServer } from "../../src/mcp/server.js";

const { runMutation } = vi.hoisted(() => ({ runMutation: vi.fn() }));

vi.mock("@understory/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@understory/core")>()),
  runMutation,
}));

let root: string;
let kb: KnowledgeBase;
let server: McpServer;
let client: Client;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "ustory-add-"));
  kb = new KnowledgeBase(root);
  runMutation.mockReset();
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  server = await buildMcpServer(kb);
  await server.connect(serverSide);
  client = new Client({ name: "memory-add-test", version: "0.0.1" });
  await client.connect(clientSide);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await client.close();
  await server.close();
  await fs.rm(root, { recursive: true, force: true });
});

const add = (content: string) => client.callTool({ name: "memory_add", arguments: { content } });

/** Resolves on the next tools/list_changed notification, which is how the seed refresh shows up. */
function nextSeedRefresh(): Promise<void> {
  return new Promise((resolve) => client.setNotificationHandler(ToolListChangedNotificationSchema, () => resolve()));
}

describe("memory_add", () => {
  it("answers before the write finishes, then refreshes the seed once it does", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let finishWrite!: (outcome: MutationOutcome) => void;
    runMutation.mockReturnValueOnce(new Promise<MutationOutcome>((resolve) => (finishWrite = resolve)));
    const refreshed = nextSeedRefresh();

    const reply = await add("We deploy on Fridays.");

    expect(reply.isError).toBeFalsy();
    expect(reply).toMatchObject({ content: [{ type: "text", text: expect.stringContaining("background") }] });
    // Called with no request or transport signal, so the write outlives this call.
    expect(runMutation).toHaveBeenCalledTimes(1);
    expect(runMutation).toHaveBeenCalledWith(kb, expect.stringContaining("We deploy on Fridays."));

    finishWrite({ ok: true, result: { summary: "Recorded.", filesChanged: ["/facts/deploy.md"], steps: 1, traceId: "t1" } });
    await refreshed;
  });

  it("logs a write that fails in the background instead of returning an error", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    runMutation.mockResolvedValueOnce({ ok: false, status: "failed", error: "model unreachable" });
    const refreshed = nextSeedRefresh();

    const reply = await add("We deploy on Fridays.");

    expect(reply.isError).toBeFalsy();
    await refreshed;
    expect(errors).toHaveBeenCalledWith(expect.stringContaining("model unreachable"));
  });

  it("logs a background run that throws instead of losing it silently", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    runMutation.mockRejectedValueOnce(new Error("bundle unreadable"));

    const reply = await add("We deploy on Fridays.");

    expect(reply.isError).toBeFalsy();
    await vi.waitFor(() => expect(errors).toHaveBeenCalledWith(expect.stringContaining("bundle unreadable")));
  });
});
