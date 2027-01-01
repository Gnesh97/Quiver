import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import type { ModelCatalog, ModelSelection, SetupInput, SetupProposal, Task, TaskRun } from "@acp/shared";
import { daemonApi, type DaemonConnection } from "./api";

const connection: DaemonConnection = {
  baseUrl: "http://127.0.0.1:4321",
  wsUrl: "ws://127.0.0.1:4321/ws",
  token: "test",
  outdated: false
};

afterEach(() => vi.unstubAllGlobals());

describe("renderer model API", () => {
  it("reads the daemon's model catalog", async () => {
    const catalog: ModelCatalog = [{
      accountId: "primary", adapter: "codex-cli", models: [{ model: "gpt-5.5", efforts: ["low"] }], backupAccountIds: []
    }];
    const fetch = vi.fn().mockResolvedValue(Response.json(catalog));
    vi.stubGlobal("fetch", fetch);

    expect(await daemonApi.getModelCatalog(connection)).toEqual(catalog);
    expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:4321/api/model-catalog", expect.objectContaining({
      headers: expect.objectContaining({ Authorization: "Bearer test" })
    }));
  });

  it("sends an explicit Auto on a note and omits an inherited choice", async () => {
    const fetch = vi.fn()
      .mockImplementation(() => Promise.resolve(Response.json({ ok: true, runId: "run-1" })));
    vi.stubGlobal("fetch", fetch);
    const skills = [{ scope: "project", name: "review" }] as const;
    const selection: ModelSelection = { mode: "auto" };

    await daemonApi.steerTask(connection, "task/one", "Keep going", [...skills], selection);
    await daemonApi.steerTask(connection, "task/one", "Keep going", [...skills]);

    expect(fetch).toHaveBeenNthCalledWith(1, "http://127.0.0.1:4321/api/tasks/task%2Fone/steer", expect.objectContaining({
      method: "POST", body: '{"instruction":"Keep going","skills":[{"scope":"project","name":"review"}],"selection":{"mode":"auto"}}'
    }));
    expect(fetch).toHaveBeenNthCalledWith(2, "http://127.0.0.1:4321/api/tasks/task%2Fone/steer", expect.objectContaining({
      method: "POST", body: '{"instruction":"Keep going","skills":[{"scope":"project","name":"review"}]}'
    }));
  });

  it("stores, removes and sends a message that waits for the Lead", async () => {
    const fetch = vi.fn().mockImplementation(() => Promise.resolve(Response.json({ session: {}, removed: null })));
    vi.stubGlobal("fetch", fetch);

    await daemonApi.queueChatMessage(connection, "chat/one", "next", [{ scope: "global", name: "tdd" }]);
    await daemonApi.dropQueuedChatMessage(connection, "chat/one");
    await daemonApi.sendQueuedChatMessage(connection, "chat/one");

    const url = "http://127.0.0.1:4321/api/chats/chat%2Fone/queued";
    expect(fetch).toHaveBeenNthCalledWith(1, url, expect.objectContaining({
      method: "PUT", body: '{"content":"next","skills":[{"scope":"global","name":"tdd"}]}'
    }));
    expect(fetch).toHaveBeenNthCalledWith(2, url, expect.objectContaining({ method: "DELETE" }));
    expect(fetch).toHaveBeenNthCalledWith(3, `${url}/send`, expect.objectContaining({ method: "POST" }));
  });

  it("allows a rewind to create a queued or paused task without a run", () => {
    expectTypeOf<Awaited<ReturnType<typeof daemonApi.rewind>>>().toEqualTypeOf<{ task: Task; run: TaskRun | null }>();
  });

  it("continues a task through its quota inbox item with the explicit choice", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({}));
    vi.stubGlobal("fetch", fetch);

    await daemonApi.resolveInboxItem(connection, "pause/1", "approved", undefined, { mode: "auto" });

    expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:4321/api/inbox/pause%2F1/resolve", expect.objectContaining({ method: "POST" }));
    expect(JSON.parse(fetch.mock.calls[0]?.[1].body)).toEqual({ decision: "approved", selection: { mode: "auto" } });
  });

  it.each(["chat", "spec"] as const)("continues a %s with its exact pause and revision", async (kind) => {
    const fetch = vi.fn().mockResolvedValue(Response.json({}));
    vi.stubGlobal("fetch", fetch);
    const choice = { pauseId: "pause-1", revision: 3, selection: { mode: "auto" } } as const;

    const continueModel = kind === "chat" ? daemonApi.continueChat : daemonApi.continueSpec;
    await continueModel(connection, "item/1", choice);

    expect(fetch).toHaveBeenCalledWith(`http://127.0.0.1:4321/api/${kind}s/item%2F1/continue`, expect.objectContaining({ method: "POST" }));
    expect(JSON.parse(fetch.mock.calls[0]?.[1].body)).toEqual(choice);
  });
});

describe("renderer workspace setup API", () => {
  const setup: SetupProposal["setup"] = {
    version: 1,
    bootstrap: { link: [], copy: [], prepareCommands: [], cleanupCommands: [] },
    env: { template: ".env.example", target: ".env", overrides: {}, denyPaths: [".env"] },
    verify: { build: [], lint: [], test: [] }
  };

  it("reads the setup proposal for an encoded workspace ID with Bearer auth", async () => {
    const proposal: SetupProposal = { exists: false, stacks: ["node"], setup };
    const fetch = vi.fn().mockResolvedValue(Response.json(proposal));
    vi.stubGlobal("fetch", fetch);

    expect(await daemonApi.getWorkspaceSetup(connection, "team/project")).toEqual(proposal);
    expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:4321/api/workspaces/team%2Fproject/setup", expect.objectContaining({
      headers: expect.objectContaining({ Authorization: "Bearer test" })
    }));
    expect(fetch.mock.calls[0]?.[1].method ?? "GET").toBe("GET");
  });

  it("posts setup and approval as JSON for an encoded workspace ID", async () => {
    const body: SetupInput = { setup, approve: true };
    const fetch = vi.fn().mockResolvedValue(Response.json({}));
    vi.stubGlobal("fetch", fetch);

    await daemonApi.saveWorkspaceSetup(connection, "team/project", body);

    expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:4321/api/workspaces/team%2Fproject/setup", expect.objectContaining({ method: "POST" }));
    expect(JSON.parse(fetch.mock.calls[0]?.[1].body)).toEqual(body);
  });
});
