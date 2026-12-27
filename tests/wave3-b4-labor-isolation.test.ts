import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { upsertApiKeyProvider } from "../src/account-gateway/apiKeyProviders";
import { startGateway } from "../src/account-gateway/server";
import * as isolation from "../src/kernel/agent/pureLaborIsolation";
import { closeAndReviewPureLaborWorkspace, finishPureLaborReview } from "../src/kernel/agent/pureLaborSession";
import { createPureLaborWorkspace } from "../src/kernel/agent/pureLaborWorkspace";
import { createSessionRpc, startLennySessionProxy } from "../src/kernel/agent/sessionLifecycle";
import type { Session } from "../src/kernel/agent/types";
import { handle as handleConversations } from "../src/kernel/modules/conversations";
import { readRequestLedger } from "../src/kernel/usage/requestLedger";
import type { ThreadRecord } from "../src/shared/protocol";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const workerModel = "lenny/apikey/pure-labor/gpt-6-astra";
const token = "fixture-ephemeral-worker-token";
const fakeHostCredential = "fixture-owner-credential";
const localTool = { type: "function", name: "report_result", parameters: { type: "object" } };

function makeWorkspaceFixture(includeKnowledgeBase = false) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "syn-w3b4-labor-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "project");
  const runtime = join(root, "runtime");
  const outside = join(root, "host-fixtures");
  const kbDir = join(repo, "docs", "custom-material");
  const externalFiles = ["knowledge/private.md", "store/orders.json", "accounts/paid.json", "browser/session.json"];
  const trackedProtected = [
    ".ssh/id_ed25519", ".codex/auth.json", ".env.production", ".mcp.json", "private/signing.pem",
    "production/orders.json", "docs/embedded-private-key.md",
  ];
  const write = (base: string, rel: string, content: string) => {
    const file = join(base, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, { mode: 0o600 });
  };
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: repo,
    env: {
      PATH: process.env.PATH, HOME: root, LANG: "C", SystemRoot: process.env.SystemRoot,
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });

  for (const file of externalFiles) write(outside, file, fakeHostCredential);
  for (const file of trackedProtected) write(repo, file, fakeHostCredential);
  write(repo, "docs/embedded-private-key.md", "Fixture only\n-----BEGIN PRIVATE KEY-----\nSYNTHETIC INVALID KEY\n-----END PRIVATE KEY-----\n");
  write(repo, "src/feature.txt", "committed feature\n");
  write(repo, "README.md", "committed README\n");
  if (includeKnowledgeBase) write(kbDir, "research.md", "fixture internal note with ordinary text\n");
  symlinkSync(join(outside, "store/orders.json"), join(repo, "host-store-link"));
  git("init", "--quiet", "--template=");
  git("add", "--all");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--quiet", "-m", "Synthetic baseline");
  write(repo, "README.md", "dirty README\n");
  write(repo, "local-untracked.txt", "untracked fixture\n");
  return { repo, runtime, outside, externalFiles, trackedProtected, kbDir };
}

async function listenForResponses(jsonResponse?: object) {
  const requests: Array<{ url: string | undefined; headers: IncomingHttpHeaders; body: Record<string, unknown> }> = [];
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ url: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
    if (jsonResponse) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(jsonResponse));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream", "set-cookie": "fixture-owner=synthetic" });
    res.end('event: response.completed\ndata: {"type":"response.completed","response":{"id":"fixture-response"}}\n\n');
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  cleanups.push(() => new Promise<void>((resolve, reject) => {
    upstream.close(error => error ? reject(error) : resolve());
    upstream.closeAllConnections();
  }));
  return { requests, origin: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}` };
}

function send(origin: string, bearer: string, route = "/v1/responses") {
  return fetch(origin + route, {
    method: "POST",
    headers: {
      authorization: `Bearer ${bearer}`,
      "content-type": "application/json",
      cookie: fakeHostCredential,
      "x-api-key": fakeHostCredential,
      "x-syn-thread-account": "codex:fixture-owner",
      "x-syn-thread-id": "forged-thread",
      "x-syn-turn-id": "forged-turn",
      "x-syn-run-id": "forged-run",
      "x-syn-call-id": "forged-call",
      "x-syn-sensitive-project": "0",
    },
    body: JSON.stringify({
      model: "codex/fixture-subscription",
      input: "fixture-public-task",
      reasoning: { effort: "low" },
      stream: true,
      store: true,
      previous_response_id: "fixture-other-account-response",
      tools: [
        localTool,
        { type: "mcp", server_label: "fixture-shop", server_url: "https://shop.example.test/mcp" },
        { type: "computer_use_preview" },
      ],
    }),
  });
}

it("exports only committed project files and applies a reviewed patch without changing unrelated files", async () => {
  const fixture = makeWorkspaceFixture();
  const workspace = await createPureLaborWorkspace(fixture.repo, fixture.runtime);
  cleanups.push(workspace.close);
  expect(readFileSync(join(workspace.dir, "README.md"), "utf8")).toBe("committed README\n");
  expect(readFileSync(join(workspace.dir, "src/feature.txt"), "utf8")).toBe("committed feature\n");
  for (const file of [".git", "local-untracked.txt", "host-store-link", ...fixture.trackedProtected, ...fixture.externalFiles]) {
    expect(existsSync(join(workspace.dir, file)), file).toBe(false);
  }
  const feature = join(workspace.dir, "src/feature.txt");
  writeFileSync(feature, "first draft\n");
  const first = await workspace.review();
  expect(first.patch).toContain("+first draft");
  writeFileSync(feature, "reviewed change\n");
  writeFileSync(join(workspace.dir, "worker-output.txt"), "reviewed output\n");
  await expect(workspace.apply(first.id)).rejects.toMatchObject({ status: 409 });
  expect(readFileSync(join(fixture.repo, "src/feature.txt"), "utf8")).toBe("committed feature\n");
  const current = await workspace.review();
  expect(current.id).not.toBe(first.id);
  expect(current.patch).toContain("+reviewed change");
  expect(current.patch).not.toContain(fakeHostCredential);
  await workspace.apply(current.id);
  expect(readFileSync(join(fixture.repo, "src/feature.txt"), "utf8")).toBe("reviewed change\n");
  expect(readFileSync(join(fixture.repo, "worker-output.txt"), "utf8")).toBe("reviewed output\n");
  expect(readFileSync(join(fixture.repo, "README.md"), "utf8")).toBe("dirty README\n");
  expect(readFileSync(join(fixture.repo, "local-untracked.txt"), "utf8")).toBe("untracked fixture\n");
  await expect(workspace.apply(current.id)).rejects.toMatchObject({ status: 409 });
  for (const file of fixture.externalFiles) expect(readFileSync(join(fixture.outside, file), "utf8")).toBe(fakeHostCredential);
  workspace.close();
  expect(existsSync(workspace.dir)).toBe(false);
});

it("refuses a handoff containing an outside-file link or a patch that conflicts with a host edit", async () => {
  const fixture = makeWorkspaceFixture();
  const workspace = await createPureLaborWorkspace(fixture.repo, fixture.runtime);
  cleanups.push(workspace.close);
  const link = join(workspace.dir, "outside-link");
  const outside = join(fixture.outside, "store/orders.json");
  symlinkSync(outside, link);
  await expect(workspace.review()).rejects.toMatchObject({ status: 409 });
  rmSync(link);

  writeFileSync(join(workspace.dir, "src/feature.txt"), "worker change\n");
  const review = await workspace.review();
  const hostFeature = join(fixture.repo, "src/feature.txt");
  writeFileSync(hostFeature, "supervisor change\n");
  await expect(workspace.apply(review.id)).rejects.toMatchObject({ status: 409 });
  expect(readFileSync(hostFeature, "utf8")).toBe("supervisor change\n");
  expect(readFileSync(outside, "utf8")).toBe(fakeHostCredential);
});

it("gives each worker only the reviewed copy and no container network or implicit image pull", () => {
  const workspaceDir = "/tmp/syn-w3b4-reviewed-copy";
  const image = "fixture-codex:local-only";
  for (const readOnly of [true, false]) {
    const args = isolation.pureLaborContainerArgs({ name: "syn-w3b4-fixture", workspaceDir, image, readOnly });
    expect(args).toContain("--network=none");
    expect(args).toContain("--pull=never");
    expect(args).toContain("--read-only");
    expect(args).toContain("--cap-drop=ALL");
    expect(args).toContain("no-new-privileges");
    expect(args).toContain(image);
    const hostPathArgs = args.filter(arg => arg.includes(workspaceDir));
    expect(hostPathArgs).toHaveLength(1);
    const mountOptions = hostPathArgs[0].split(/[,:]/);
    expect(mountOptions.some(option => option === "ro" || option === "readonly")).toBe(readOnly);
    const mounts = args.filter(arg => /^--(?:mount|volume)(?:=|$)|^-v$/.test(arg));
    expect(mounts).toHaveLength(1);
    expect(args.flatMap((arg, i) => arg === "--env" ? [args[i + 1]] : [])).toEqual([
      "HOME=/state/home", "CODEX_HOME=/state/codex", "CODEX_PATH=/usr/local/bin/codex",
      "SYN_LABOR_CODEX_LOCAL=syn-local-only", "SYN_LABOR_CODEX_MODEL=gpt-6.1-sol", "SYN_LABOR_CODEX_EFFORT=xhigh",
    ]);
    for (const arg of ["--privileged", "--env-file", "--ipc=host", "--pid=host"]) expect(args).not.toContain(arg);
  }
});

function makeLaborConversation(fixture: ReturnType<typeof makeWorkspaceFixture>, upstreamOrigin: string, kbDir?: string) {
  const project = { projectId: "fixture-project", name: "Fixture public project", cwd: fixture.repo };
  const thread = {
    threadId: "fixture-thread",
    title: "Synthetic work",
    projectId: project.projectId,
    entryId: "lenny",
    modelId: workerModel,
    effort: "medium",
    effectivePermissionMode: "auto",
  } as ThreadRecord;
  const originalEntrypoint = vi.fn(() => { throw Error("Host account entrypoint opened"); });
  const host = {
    dir: fixture.runtime,
    db: { thread: () => thread, project: () => project, projects: () => [project] },
    meta: { thread: (row: ThreadRecord) => row, safeSettings: () => ({ kbDir }) },
    getOwnGatewayUrl: () => upstreamOrigin,
    getEnvProvider: originalEntrypoint,
  } as unknown as Parameters<typeof createSessionRpc>[0];
  const entry: Parameters<typeof createSessionRpc>[3] = {
    id: "lenny", label: "Fixture gateway", command: "/nonexistent/host-adapter", installed: true,
    capabilities: { nativeCompact: false, cancel: true, loadSession: true, mcp: true },
    models: [{ modelId: workerModel, name: "Synthetic worker", apiKeyGroup: "pure_labor" }],
  };
  const create = (factory = createSessionRpc) => {
    const session: Session = {
      cwd: fixture.repo, lastActiveAt: Date.now(), restorable: true, closing: false,
      rpc: factory(host, thread.threadId, thread, entry, fixture.repo, () => session),
    };
    cleanups.push(() => session.rpc.close());
    return session.rpc;
  };
  const reviewContext = {
    dir: fixture.runtime, db: host.db, deleting: new Set(),
    engine: { busy: () => false, cancel: async () => {}, preflightCwd: () => fixture.repo },
  } as unknown as Parameters<typeof handleConversations>[0];
  const reviewAction = (sub?: "apply" | "discard", id?: string, method = "POST") => handleConversations(reviewContext, {
    section: "threads", id: thread.threadId, action: "labor-review", sub: sub ?? "", method, data: { id },
  } as Parameters<typeof handleConversations>[1]);
  const deleteTransaction = vi.fn(() => { throw Error("deletion reached the fixture transaction"); });
  const deletionContext = {
    ...reviewContext,
    db: { ...host.db, threads: () => [thread], schedules: () => [], tools: () => [], transaction: deleteTransaction },
    engine: { ...reviewContext.engine, meta: { requireReadable: () => ({ threads: {} }) } },
    terminals: { list: () => [] },
  } as unknown as Parameters<typeof handleConversations>[0];
  const deleteOwner = (section: "threads" | "projects") => handleConversations(deletionContext, {
    section, id: section === "threads" ? thread.threadId : project.projectId, action: "", sub: "", method: "DELETE",
  } as Parameters<typeof handleConversations>[1]);
  return { create, project, thread, originalEntrypoint, reviewAction, deleteOwner, deleteTransaction };
}

function stubLaborContainer(containerModule = isolation) {
  const call = vi.fn(async () => ({
    sessionId: "fixture-worker-session",
    modes: { currentModeId: "agent" },
    configOptions: [{ id: "model" }],
  }));
  const close = vi.fn(async () => {});
  const launch = vi.spyOn(containerModule, "startIsolatedCodex").mockResolvedValue({
    rpc: { call, close } as unknown as Awaited<ReturnType<typeof isolation.startIsolatedCodex>>["rpc"],
    close,
  });
  cleanups.push(() => launch.mockRestore());
  return { launch, call };
}

it("routes ACP through isolated Codex and serializes review handoff after stripping host tools", async () => {
  const fixture = makeWorkspaceFixture();
  const upstream = await listenForResponses();
  const { create, project, thread, originalEntrypoint } = makeLaborConversation(fixture, upstream.origin);
  const { launch, call } = stubLaborContainer();

  project.name = "Fixture production ERP";
  await expect(create().init()).rejects.toMatchObject({ status: 403 });
  expect(launch).not.toHaveBeenCalled();
  expect(upstream.requests).toHaveLength(0);

  project.name = "Fixture public project";
  const rpc = create();
  const userTools = [{ name: "fixture-store", command: "/nonexistent/store", args: [fakeHostCredential] }];
  const connected = await rpc.call("session/new", { cwd: fixture.outside, mcpServers: userTools });
  expect(connected).toEqual({ sessionId: "fixture-worker-session", modes: undefined, configOptions: undefined });
  expect(originalEntrypoint).not.toHaveBeenCalled();
  expect(launch).toHaveBeenCalledTimes(1);
  const [sandbox] = launch.mock.calls[0];
  expect(sandbox).toMatchObject({ model: "gpt-6-astra", effort: "medium", readOnly: false });
  expect(sandbox.workspaceDir).not.toBe(fixture.repo);
  expect(existsSync(join(sandbox.workspaceDir, ".codex/auth.json"))).toBe(false);
  expect(call).toHaveBeenNthCalledWith(1, "session/new", { cwd: "/workspace", mcpServers: [] }, undefined);
  expect(call).toHaveBeenNthCalledWith(2, "session/set_mode", {
    sessionId: "fixture-worker-session", modeId: "agent-full-access",
  }, undefined);
  await expect(rpc.call("session/load", { sessionId: "fixture-host-paid-session" })).rejects.toMatchObject({ status: 409 });
  await expect(rpc.call("session/set_mode", { modeId: "fixture-requested-host-mode" })).rejects.toMatchObject({ status: 403 });
  expect(call).toHaveBeenCalledTimes(2);
  const hostFeature = join(fixture.repo, "src/feature.txt");
  writeFileSync(join(sandbox.workspaceDir, "src/feature.txt"), "reviewed session change\n");
  const review = await closeAndReviewPureLaborWorkspace(fixture.runtime, thread.threadId);
  expect(review?.patch).toContain("+reviewed session change");
  expect(readFileSync(hostFeature, "utf8")).toBe("committed feature\n");
  const [apply, discard] = await Promise.allSettled([
    finishPureLaborReview(fixture.runtime, thread.threadId, "apply", review!.id),
    finishPureLaborReview(fixture.runtime, thread.threadId, "discard", review!.id),
  ]);
  expect(apply).toMatchObject({ status: "fulfilled", value: { ok: true } });
  expect(discard).toMatchObject({ status: "rejected", reason: { status: 409 } });
  expect(readFileSync(hostFeature, "utf8")).toBe("reviewed session change\n");
  expect(existsSync(sandbox.workspaceDir)).toBe(false);
});

it("recovers an unapplied work copy after a restart and requires fresh review before applying", async () => {
  const fixture = makeWorkspaceFixture();
  const upstream = await listenForResponses();
  const { create, thread } = makeLaborConversation(fixture, upstream.origin);
  const { launch } = stubLaborContainer();
  const rpc = create();
  await rpc.call("session/new", {});
  const { workspaceDir } = launch.mock.calls[0][0];
  const draft = join(workspaceDir, "src/feature.txt");
  const hostFile = join(fixture.repo, "src/feature.txt");
  writeFileSync(draft, "pending after restart\n");

  const previous = await closeAndReviewPureLaborWorkspace(fixture.runtime, thread.threadId);
  expect(previous?.patch).toContain("+pending after restart");
  expect(readFileSync(hostFile, "utf8")).toBe("committed feature\n");
  await rpc.close();

  vi.resetModules();
  const restarted = await import("../src/kernel/agent/pureLaborSession");
  const { createSessionRpc: createAfterRestart } = await import("../src/kernel/agent/sessionLifecycle");
  const restartedContainer = await import("../src/kernel/agent/pureLaborIsolation");
  const { launch: newLaunch } = stubLaborContainer(restartedContainer);
  expect(restarted.finishPureLaborReview).not.toBe(finishPureLaborReview);

  await expect.soft(restarted.finishPureLaborReview(fixture.runtime, thread.threadId, "apply", previous!.id))
    .rejects.toMatchObject({ status: 409, message: expect.stringMatching(/审阅|审核/) });
  expect.soft(readFileSync(hostFile, "utf8")).toBe("committed feature\n");

  const nextJob = create(createAfterRestart);
  await expect.soft(nextJob.call("session/new", {}))
    .rejects.toMatchObject({ status: 409, message: expect.stringMatching(/审阅|审核/) });
  expect.soft(newLaunch).not.toHaveBeenCalled();
  expect.soft(readFileSync(draft, "utf8")).toBe("pending after restart\n");

  const fresh = await restarted.closeAndReviewPureLaborWorkspace(fixture.runtime, thread.threadId);
  expect(fresh?.patch).toBe(previous!.patch);
  await expect(restarted.finishPureLaborReview(fixture.runtime, thread.threadId, "apply", fresh!.id + "-wrong"))
    .rejects.toMatchObject({ status: 409, message: expect.stringMatching(/审阅|审核|不匹配|已变化/) });
  expect(readFileSync(hostFile, "utf8")).toBe("committed feature\n");
  expect(readFileSync(draft, "utf8")).toBe("pending after restart\n");
  await expect(restarted.finishPureLaborReview(fixture.runtime, thread.threadId, "apply", fresh!.id))
    .resolves.toEqual({ ok: true });
  expect(readFileSync(hostFile, "utf8")).toBe("pending after restart\n");
  expect(readFileSync(join(fixture.repo, "README.md"), "utf8")).toBe("dirty README\n");
  expect(existsSync(workspaceDir)).toBe(false);
});

it("rejects commands from an old review page after the same thread creates a new work copy", async () => {
  const fixture = makeWorkspaceFixture();
  const upstream = await listenForResponses();
  const { create, reviewAction } = makeLaborConversation(fixture, upstream.origin);
  const { launch } = stubLaborContainer();
  const hostFile = join(fixture.repo, "src/feature.txt");

  await create().call("session/new", {});
  const firstCopy = launch.mock.calls[0][0].workspaceDir;
  writeFileSync(join(firstCopy, "src/feature.txt"), "first review\n");
  const first = await reviewAction();
  expect(first).toMatchObject({ id: expect.any(String), patch: expect.stringContaining("+first review") });
  await expect(reviewAction("discard", first.id)).resolves.toEqual({ ok: true });
  expect(existsSync(firstCopy)).toBe(false);
  expect(readFileSync(hostFile, "utf8")).toBe("committed feature\n");

  await create().call("session/new", {});
  expect(launch).toHaveBeenCalledTimes(2);
  const secondCopy = launch.mock.calls[1][0].workspaceDir;
  const secondFile = join(secondCopy, "src/feature.txt");
  writeFileSync(secondFile, "second review\n");
  const second = await reviewAction();
  expect(second).toMatchObject({ id: expect.any(String), patch: expect.stringContaining("+second review") });
  expect(second.id).not.toBe(first.id);

  await expect.soft(reviewAction("apply", first.id)).rejects.toMatchObject({ status: 409 });
  await expect.soft(reviewAction("discard", first.id)).rejects.toMatchObject({ status: 409 });
  expect(readFileSync(hostFile, "utf8")).toBe("committed feature\n");
  expect(existsSync(secondFile)).toBe(true);
  expect(readFileSync(secondFile, "utf8")).toBe("second review\n");
  await expect(reviewAction("apply", second.id)).resolves.toEqual({ ok: true });
  expect(readFileSync(hostFile, "utf8")).toBe("second review\n");
  expect(existsSync(secondCopy)).toBe(false);
});

it("allows explicit discard of a stopped work copy that cannot be safely applied", async () => {
  const fixture = makeWorkspaceFixture();
  const upstream = await listenForResponses();
  const { create, reviewAction } = makeLaborConversation(fixture, upstream.origin);
  const { launch } = stubLaborContainer();
  const original = join(fixture.repo, "src/feature.txt");
  const outside = join(fixture.outside, "store/orders.json");

  await create().call("session/new", {});
  const { workspaceDir } = launch.mock.calls[0][0];
  writeFileSync(join(workspaceDir, "src/feature.txt"), "unapproved draft\n");
  symlinkSync(outside, join(workspaceDir, "outside-link"));

  const blocked = await reviewAction();
  expect(blocked).toMatchObject({ id: expect.stringMatching(/^[a-f0-9]{64}$/), patch: "", blockedReason: expect.any(String) });
  expect(blocked.blockedReason).toMatch(/链接|受限|安全/);
  expect(JSON.stringify(blocked)).not.toContain(fakeHostCredential);
  expect(JSON.stringify(blocked)).not.toContain(outside);
  await expect(reviewAction("apply", blocked.id)).rejects.toMatchObject({ status: 409 });
  await expect(reviewAction("discard")).rejects.toMatchObject({ status: 400 });
  await expect(reviewAction("discard", "0".repeat(64))).rejects.toMatchObject({ status: 409 });
  expect(existsSync(workspaceDir)).toBe(true);
  expect(readFileSync(original, "utf8")).toBe("committed feature\n");
  expect(readFileSync(outside, "utf8")).toBe(fakeHostCredential);

  await expect(create().call("session/new", {})).rejects.toMatchObject({ status: 409 });
  expect(launch).toHaveBeenCalledTimes(1);
  await expect(reviewAction("discard", blocked.id)).resolves.toEqual({ ok: true });
  expect(existsSync(workspaceDir)).toBe(false);
  expect(readFileSync(original, "utf8")).toBe("committed feature\n");
  expect(readFileSync(outside, "utf8")).toBe(fakeHostCredential);
  await expect(create().call("session/new", {})).resolves.toMatchObject({ sessionId: "fixture-worker-session" });
  expect(launch).toHaveBeenCalledTimes(2);
  expect(launch.mock.calls[1][0].workspaceDir).not.toBe(workspaceDir);
});

it("keeps a nonempty pending work copy attached to its thread and project during attempted deletion", async () => {
  const fixture = makeWorkspaceFixture();
  const upstream = await listenForResponses();
  const { create, reviewAction, deleteOwner, deleteTransaction } = makeLaborConversation(fixture, upstream.origin);
  const { launch } = stubLaborContainer();
  const rpc = create();
  await rpc.call("session/new", {});
  const { workspaceDir } = launch.mock.calls[0][0];
  const draft = join(workspaceDir, "src/feature.txt");
  writeFileSync(draft, "pending work owned by this thread\n");
  await rpc.close();

  await expect.soft(deleteOwner("threads")).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/审阅|待审/) });
  await expect.soft(deleteOwner("projects")).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/审阅|待审/) });
  expect.soft(deleteTransaction).not.toHaveBeenCalled();
  expect(readFileSync(draft, "utf8")).toBe("pending work owned by this thread\n");
  const review = await reviewAction();
  expect(review).toMatchObject({ patch: expect.stringContaining("+pending work owned by this thread") });
  await expect(reviewAction("discard", review.id)).resolves.toEqual({ ok: true });
  expect(readFileSync(join(fixture.repo, "src/feature.txt"), "utf8")).toBe("committed feature\n");
});

it("omits a configured knowledge base with a custom directory name from the ordinary project copy", async () => {
  const fixture = makeWorkspaceFixture(true);
  const upstream = await listenForResponses();
  const { create } = makeLaborConversation(fixture, upstream.origin, fixture.kbDir);
  const { launch } = stubLaborContainer();
  const rpc = create();
  await rpc.call("session/new", {});
  expect(launch).toHaveBeenCalledTimes(1);
  const { workspaceDir } = launch.mock.calls[0][0];
  expect(readFileSync(join(workspaceDir, "src/feature.txt"), "utf8")).toBe("committed feature\n");
  expect(existsSync(join(workspaceDir, "docs", "custom-material", "research.md"))).toBe(false);
  expect(readFileSync(join(fixture.kbDir, "research.md"), "utf8")).toBe("fixture internal note with ordinary text\n");
});

it("runs a pure-labor /btw request through the conversation relay and accounts for it on the same project", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "syn-w3b4-btw-"));
  const projectCwd = mkdtempSync(join(tmpdir(), "syn-w3b4-btw-proj-"));
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  cleanups.push(() => rmSync(projectCwd, { recursive: true, force: true }));
  const stateDir = join(dataDir, "account-gateway");
  const upstream = await listenForResponses({
    id: "fixture-btw-receipt", object: "response", status: "completed",
    output_text: "synthetic side answer",
    usage: { input_tokens: 12, output_tokens: 8, total_tokens: 20 },
  });
  const gateway = await startGateway({
    port: 0, mcpPort: 0, dataDir, stateDir, configHome: dataDir, lennyHome: dataDir,
    refreshMs: 0, plugins: {}, onLog() {},
  });
  cleanups.push(() => gateway.close());
  const origin = `http://127.0.0.1:${gateway.port}`;
  upsertApiKeyProvider(dataDir, {
    providerId: "fixture-btw", displayName: "Synthetic side-answer station", baseUrl: upstream.origin,
    group: "pure_labor", autoRotate: true, allowPaid: true, apiKey: "sk-fixture-btw-only",
    models: [{ id: "gpt-6-astra", enabled: true }],
  });
  // 旧夹具误将内核机密目录 dataDir 作普通项目 cwd；新夹具改为独立普通项目目录 projectCwd，并显式补测 cwd: dataDir 被 B05 返回 403 拦截。
  const project = { projectId: "fixture-btw-project", name: "Synthetic public sample", cwd: projectCwd, machineId: "fixture" };
  const thread = {
    projectId: project.projectId, threadId: "fixture-btw-thread", title: "Synthetic conversation",
    entryId: "lenny", modelId: workerModel, effort: "xhigh", originKind: "user",
  };
  const context = {
    dir: dataDir,
    db: { thread: () => thread, project: () => project, projects: () => [project] },
    control: { ownGatewayUrl: origin },
    engine: {
      items: () => [],
      meta: { read: () => ({ threads: {} }), thread: () => thread, safeSettings: () => ({}) },
    },
  } as unknown as Parameters<typeof handleConversations>[0];
  const nodeFetch = globalThis.fetch;
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const target = new URL(String(input));
    if (target.hostname !== "127.0.0.1") throw new Error("fixture allows loopback requests only");
    return nodeFetch(input, init);
  });
  cleanups.push(() => fetchSpy.mockRestore());

  // Negative assertion (Astra R1 B05): project cwd pointing at kernel dataDir MUST be blocked (403) from pure-labor /btw.
  const dataDirProject = { ...project, cwd: dataDir };
  const dataDirContext = {
    ...context,
    db: { thread: () => thread, project: () => dataDirProject, projects: () => [dataDirProject] },
  } as unknown as Parameters<typeof handleConversations>[0];
  const dataDirErr = await handleConversations(dataDirContext, {
    section: "threads", id: thread.threadId, action: "btw", method: "POST", data: { question: "must block dataDir" },
  } as Parameters<typeof handleConversations>[1]).catch((err: unknown) => err) as { status?: number; message?: string; error?: { status?: number; message?: string } };
  expect(dataDirErr?.error?.status ?? dataDirErr?.status).toBe(403);
  expect(dataDirErr?.error?.message ?? dataDirErr?.message).toContain("密钥与凭据目录");
  expect(upstream.requests).toHaveLength(0);
  const result = await handleConversations(context, {
    section: "threads", id: thread.threadId, action: "btw", method: "POST", data: { question: "Synthetic public side question" },
  } as Parameters<typeof handleConversations>[1]);
  expect(result).toEqual({ answer: "synthetic side answer" });
  const inference = fetchSpy.mock.calls.map(([input]) => new URL(String(input))).filter(url => url.pathname === "/v1/responses");
  expect.soft(inference).toHaveLength(1);
  expect.soft(inference[0]?.origin).not.toBe(origin);
  expect(upstream.requests).toHaveLength(1);
  expect.soft(upstream.requests[0]).toMatchObject({
    url: "/responses", headers: { authorization: "Bearer sk-fixture-btw-only" },
    body: { model: "gpt-6-astra", reasoning: { effort: "xhigh" } },
  });

  const rawFile = join(stateDir, "usage.jsonl");
  const recent = await vi.waitFor(() => {
    const rows = readFileSync(rawFile, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(rows).toHaveLength(1);
    return rows[0];
  });
  expect.soft(recent).toMatchObject({
    threadId: thread.threadId, runId: expect.any(String), turnId: expect.any(String),
    callId: expect.any(String), effort: "xhigh", upstreamReceiptId: "fixture-btw-receipt", status: 200,
  });
  const ledger = readRequestLedger(dataDir, Date.now() + 1000, 1, [thread]);
  expect.soft(ledger.rows).toEqual([expect.objectContaining({
    projectId: project.projectId, threadId: thread.threadId, effort: "xhigh", totalTokens: 20,
  })]);
});

it("allows only the active conversation's authenticated Responses route, with trusted model and attribution", async () => {
  const upstream = await listenForResponses();
  let active = true;
  let sensitive = false;
  const callIds: string[] = [];
  const proxy = await startLennySessionProxy(`${upstream.origin}/v1`, {
    threadId: "ordinary-thread",
    getActiveTrace: () => active ? {
      turnId: "ordinary-turn",
      runId: "ordinary-run",
      callId: "ordinary-call",
      recordCallId: callId => callIds.push(callId),
    } : undefined,
    isSensitiveProject: () => sensitive,
    pureLabor: { token, modelId: workerModel, effort: "xhigh" },
  });
  cleanups.push(() => proxy.close());
  const other = await startLennySessionProxy(`${upstream.origin}/v1`, {
    threadId: "other-thread",
    getActiveTrace: () => ({ turnId: "other-turn" }),
    pureLabor: { token: "fixture-other-worker-token", modelId: workerModel, effort: "high" },
  });
  cleanups.push(() => other.close());

  for (const [res, expected] of [
    [await send(proxy.origin, fakeHostCredential), 401],
    [await send(other.origin, token), 401],
    [await send(proxy.origin, token, "/v1/models"), 404],
    [await send(proxy.origin, token, "/v1/chat/completions"), 404],
  ] as const) {
    expect(res.status).toBe(expected);
    await res.text();
  }
  active = false;
  const inactive = await send(proxy.origin, token);
  expect(inactive.status).toBe(403);
  await inactive.text();
  active = true;
  sensitive = true;
  const denied = await send(proxy.origin, token);
  expect(denied.status).toBe(403);
  await denied.text();
  expect(upstream.requests).toHaveLength(0);
  expect(callIds).toEqual([]);

  sensitive = false;
  const result = await send(proxy.origin, token);
  expect(result.status).toBe(200);
  expect(result.headers.get("content-type")).toContain("text/event-stream");
  expect(result.headers.has("set-cookie")).toBe(false);
  expect(await result.text()).toContain('"id":"fixture-response"');
  expect(upstream.requests).toHaveLength(1);
  const [request] = upstream.requests;
  expect(request.url).toBe("/v1/responses");
  expect(request.body).toEqual({
    model: workerModel, reasoning: { effort: "xhigh" }, input: "fixture-public-task",
    stream: true, store: false, tools: [localTool],
  });
  expect(request.headers).toMatchObject({
    "x-syn-thread-id": "ordinary-thread", "x-syn-turn-id": "ordinary-turn", "x-syn-run-id": "ordinary-run",
    "x-syn-call-id": "ordinary-call",
  });
  for (const header of ["authorization", "cookie", "x-api-key", "x-syn-thread-account", "x-syn-sensitive-project"]) {
    expect(request.headers).not.toHaveProperty(header);
  }
  expect(callIds).toEqual(["ordinary-call"]);
  expect(proxy.getTurnReceipts("ordinary-turn")).toEqual(expect.arrayContaining([
    expect.objectContaining({ callId: "ordinary-call", status: 200 }),
  ]));
  expect(proxy.getTurnReceipts("forged-turn")).toEqual([]);
});
