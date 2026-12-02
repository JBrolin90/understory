import { promises as fs } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KnowledgeBase } from "@understory/core";
import { buildApp } from "../../src/app.js";
import { singleMemoryHost } from "../../src/host.js";

/** One chat-completions answer in the OpenAI wire shape the provider reads. */
const answer = (message: object, finish: "stop" | "tool_calls") => ({
  id: "chatcmpl-1",
  object: "chat.completion",
  created: 0,
  model: "m",
  choices: [{ index: 0, finish_reason: finish, message }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});

const writeAnswer = answer(
  {
    role: "assistant",
    content: null,
    tool_calls: [
      {
        id: "call_1",
        type: "function",
        function: {
          name: "write_concept",
          arguments: JSON.stringify({
            path: "/facts/deploy.md",
            frontmatter: { type: "Fact", title: "Deploy day" },
            body: "We deploy on Fridays.",
            log_summary: "Added deploy day.",
          }),
        },
      },
    ],
  },
  "tool_calls"
);
const doneAnswer = answer({ role: "assistant", content: "Recorded." }, "stop");

const close = (server?: http.Server) =>
  server ? new Promise<void>((resolve) => server.close(() => resolve())) : Promise.resolve();

let root: string;
let llm: http.Server | undefined;
let app: http.Server | undefined;
let client: Client | undefined;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "ustory-add-http-"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await client?.close();
  app?.closeAllConnections();
  llm?.closeAllConnections();
  await Promise.all([close(app), close(llm)]);
  llm = app = client = undefined;
  delete process.env.LLM_API_BASE_URL;
  delete process.env.LLM_API_KEY;
  delete process.env.LLM_MODEL;
  await fs.rm(root, { recursive: true, force: true });
});

describe("memory_add over streamable HTTP", () => {
  it("writes the knowledge after the HTTP reply has gone out", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    // The model holds its first answer until the test releases it, so the write
    // is still pending when the memory_add reply comes back.
    let releaseFirstAnswer!: () => void;
    const firstAnswerHeld = new Promise<void>((resolve) => (releaseFirstAnswer = resolve));
    let modelCalls = 0;
    llm = http.createServer(async (req, res) => {
      req.resume();
      await new Promise((resolve) => req.on("end", resolve));
      if (++modelCalls === 1) await firstAnswerHeld;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(modelCalls === 1 ? writeAnswer : doneAnswer));
    });
    await new Promise<void>((resolve) => llm!.listen(0, "127.0.0.1", resolve));
    process.env.LLM_API_BASE_URL = `http://127.0.0.1:${(llm.address() as AddressInfo).port}`;
    process.env.LLM_API_KEY = "test";
    process.env.LLM_MODEL = "m";

    app = buildApp(singleMemoryHost(new KnowledgeBase(root), undefined)).listen(0);
    client = new Client({ name: "memory-add-http-test", version: "0.0.1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(app.address() as AddressInfo).port}/mcp`))
    );

    const reply = await client.callTool({ name: "memory_add", arguments: { content: "We deploy on Fridays." } });

    expect(reply.isError).toBeFalsy();
    await expect(fs.access(path.join(root, "facts", "deploy.md"))).rejects.toThrow();

    // Give the HTTP response time to close, then let the model answer.
    await new Promise((resolve) => setTimeout(resolve, 50));
    releaseFirstAnswer();

    await vi.waitFor(
      async () => expect(await fs.readFile(path.join(root, "facts", "deploy.md"), "utf-8")).toContain("We deploy on Fridays."),
      { timeout: 10_000 }
    );
    await vi.waitFor(
      () => expect(errors).toHaveBeenCalledWith(expect.stringContaining("memory_add recorded: /facts/deploy.md")),
      { timeout: 10_000 }
    );
  }, 20_000);
});
