import { beforeEach, describe, expect, it, vi } from "vitest";
import { APP_VERSION } from "../../shared/appVersion";
import { CONFLICT_ERROR_CODES } from "../../shared/errorEnvelope";
import { RemoteHttpError } from "../../shared/remoteClient";
import {
  clearResourceStore,
  clearStreamSeq,
  getReadModelRevision,
  getStreamSeq,
  HISTORICAL_USAGE_TTL_MS,
  invalidateGatewayModules,
  invalidateNode,
  PERSIST_CACHE_PREFIX,
  pruneExpiredResources,
  pruneStalePersistedCacheVersions,
  readResource,
  reconcileReadModelRevision,
  recordStreamSeq,
  resourceKey,
  resourceStoreSize,
  streamStateKey,
  writeResource,
} from "./resourceStore";
import { ensureTestStorage } from "../../../tests/testStorage";
import {
  conflictCodeOf,
  errorLabel,
  optimisticPatchThread,
  startNewChat,
  useWorkbench,
} from "./workbenchStore";

describe("Batch 1C L4 resourceStore & workbenchStore 409/draft semantics", () => {
  beforeEach(() => {
    clearResourceStore();
  });

  it("isolates resources strictly by (nodeId, moduleId, revision) with zero cross-node bleed", () => {
    writeResource("win-wsl", "routing", 1, { primary: "da***" });
    writeResource("mac-remote", "routing", 1, { primary: "jo***" });

    expect(readResource<{ primary: string }>("win-wsl", "routing", 1)?.data.primary).toBe("da***");
    expect(readResource<{ primary: string }>("mac-remote", "routing", 1)?.data.primary).toBe("jo***");
    // Revision bump misses old revision and replaces on write
    expect(readResource("win-wsl", "routing", 2)).toBeUndefined();
    writeResource("win-wsl", "routing", 2, { primary: "va***" });
    expect(readResource("win-wsl", "routing", 1)).toBeUndefined();
    expect(readResource<{ primary: string }>("win-wsl", "routing", 2)?.data.primary).toBe("va***");
    // Mac node remains completely untouched
    expect(readResource<{ primary: string }>("mac-remote", "routing", 1)?.data.primary).toBe("jo***");

    invalidateNode("win-wsl");
    expect(readResource("win-wsl", "routing", 2)).toBeUndefined();
    expect(readResource<{ primary: string }>("mac-remote", "routing", 1)?.data.primary).toBe("jo***");
    expect(resourceKey("win-wsl", "routing", 2)).toBe('["win-wsl","routing","2",""]');
    expect(resourceStoreSize()).toBe(1);
  });

  it("invalidates gateway-coupled modules immediately on gatewayRevision change", () => {
    writeResource("win-wsl", "routing", 3, { ok: true });
    writeResource("win-wsl", "accounts", 3, { ok: true });
    writeResource("win-wsl", "quotas", 3, { ok: true });
    writeResource("win-wsl", "liveFeed", 3, { ok: true });
    writeResource("win-wsl", "usage", 3, { ok: true });
    writeResource("win-wsl", "usage-history", 1, { keep: true }, "range:7d");
    writeResource("win-wsl", "workflows", 3, { keep: true });

    invalidateGatewayModules("win-wsl");

    for (const mod of ["routing", "accounts", "quotas", "liveFeed", "usage"]) {
      expect(readResource("win-wsl", mod, 3)).toBeUndefined();
    }
    expect(readResource<{ keep: boolean }>("win-wsl", "usage-history", 1, "range:7d")?.data.keep).toBe(true);
    expect(readResource<{ keep: boolean }>("win-wsl", "workflows", 3)?.data.keep).toBe(true);
  });

  it("retains usage-history entries at 9 minutes under DEFAULT_RESOURCE_MAX_AGE_MS (30m) without 6-minute early eviction", () => {
    expect(HISTORICAL_USAGE_TTL_MS).toBe(600_000);
    const now = Date.now();
    writeResource("win-wsl", "usage-history", 1, { range: "7d" }, "range:7d", now - 9 * 60_000);
    writeResource("win-wsl", "usage-history", 1, { range: "30d" }, "range:30d", now - 31 * 60_000);

    const pruned = pruneExpiredResources(now);
    expect(pruned).toBe(1);
    expect(readResource<{ range: string }>("win-wsl", "usage-history", 1, "range:7d")?.data.range).toBe("7d");
    expect(readResource("win-wsl", "usage-history", 1, "range:30d")).toBeUndefined();
  });

  it("keys stream state by (nodeId, threadId, seq) monotonically", () => {
    expect(streamStateKey("win-wsl", "t1", 42)).toBe('["win-wsl","t1",42]');
    expect(recordStreamSeq("win-wsl", "t1", 10)).toBe(true);
    expect(recordStreamSeq("win-wsl", "t1", 10)).toBe(false);
    expect(recordStreamSeq("win-wsl", "t1", 9)).toBe(false);
    expect(recordStreamSeq("mac-remote", "t1", 5)).toBe(true);
    expect(getStreamSeq("win-wsl", "t1")).toBe(10);
    expect(getStreamSeq("mac-remote", "t1")).toBe(5);
    clearStreamSeq("win-wsl", "t1");
    expect(getStreamSeq("win-wsl", "t1")).toBeUndefined();
    expect(getStreamSeq("mac-remote", "t1")).toBe(5);
  });

  it("renders truthful 409 messages: REVISION_CONFLICT vs MIGRATION_PENDING vs generic 409", () => {
    const revErr = new RemoteHttpError(409, "stale rev");
    revErr.code = CONFLICT_ERROR_CODES.REVISION_CONFLICT;
    expect(conflictCodeOf(revErr)).toBe("REVISION_CONFLICT");
    expect(errorLabel(revErr)).toBe("内容刚刚被别处改过，正在自动刷新最新状态");

    const migErr = new RemoteHttpError(409, "请升级 Syn 选号策略补丁后再保存（当前状态：pending）");
    migErr.code = CONFLICT_ERROR_CODES.MIGRATION_PENDING;
    expect(conflictCodeOf(migErr)).toBe("MIGRATION_PENDING");
    expect(errorLabel(migErr)).toBe("请升级 Syn 选号策略补丁后再保存（当前状态：pending）");

    const generic409 = new RemoteHttpError(409, "当前账号正在登录中，请先完成或取消");
    expect(conflictCodeOf(generic409)).toBeUndefined();
    expect(errorLabel(generic409)).toBe("当前账号正在登录中，请先完成或取消");
    expect(errorLabel(generic409)).not.toContain("别处改过");
  });

  it("startNewChat in draftChat emits focus + pulse increment, and optimisticPatchThread updates snapshot immediately", () => {
    const prev = useWorkbench.getState();
    const events: string[] = [];
    const listener = (e: Event) => events.push(`${e.type}:${(e as CustomEvent).detail ?? ""}`);
    if (typeof window !== "undefined") {
      window.addEventListener("syn-composer-focus", listener);
      window.addEventListener("syn-draft-focus-pulse", listener);
    }
    try {
      const at = new Date().toISOString();
      useWorkbench.setState({
        nodes: {
          n1: {
            config: { nodeId: "n1", label: "WSL", baseUrl: "http://127.0.0.1:4000", token: "t", isLocal: true },
            status: "online",
            snapshot: {
              epoch: "e1",
              seq: 1,
              machine: { machineId: "n1", hostname: "wsl", displayName: "WSL", osKind: "wsl" },
              projects: [{ projectId: "p1", machineId: "n1", name: "proj", cwd: "/tmp", createdAt: at, updatedAt: at, archived: false, isSystem: false }],
              threads: [{ threadId: "t1", projectId: "p1", entryId: "agy", title: "Chat 1", status: "idle", originKind: "user", queuedCount: 0, archived: false, permissionMode: "ask", createdAt: at, updatedAt: at, lastActivityAt: at }],
              entries: [],
              pendingApprovals: [],
              pendingGavels: [],
              touchedFilesByThread: {},
              threadRuntimeByThread: {},
            } as never,
          },
        },
        draftChat: {
          draftId: "draft-1",
          nodeId: "n1",
          projectId: "p1",
          entryId: "agy",
          modelId: "gemini-2.5-pro",
          text: "",
        },
      });
      const beforePulse = useWorkbench.getState().newChatPulseSeq;
      expect(startNewChat()).toBe(true);
      expect(useWorkbench.getState().newChatPulseSeq).toBe(beforePulse + 1);

      const original = optimisticPatchThread("n1", "t1", { archived: true });
      expect(original?.archived).toBe(false);
      expect(useWorkbench.getState().nodes.n1.snapshot?.threads[0].archived).toBe(true);
    } finally {
      if (typeof window !== "undefined") {
        window.removeEventListener("syn-composer-focus", listener);
        window.removeEventListener("syn-draft-focus-pulse", listener);
      }
      useWorkbench.setState(prev, true);
    }
  });

  it("U5: PERSIST_CACHE_PREFIX binds to APP_VERSION and pruneStalePersistedCacheVersions removes unversioned & old-version keys", () => {
    ensureTestStorage();
    localStorage.clear();
    expect(PERSIST_CACHE_PREFIX).toBe(`syn-cache:${APP_VERSION}:`);

    const unversionedKey = "syn-cache:overview-usage:n1:0";
    const legacyVerKey = "syn-cache:v1:quotas:n1:0";
    const oldSemverKey = "syn-cache:0.2.5:inbox:n1:1";
    const currentKey = `${PERSIST_CACHE_PREFIX}overview-usage:n1:1#0`;
    const unrelatedKey = "syn-ui:usage-tab";

    localStorage.setItem(unversionedKey, JSON.stringify({ data: { old: true }, fetchedAt: Date.now() }));
    localStorage.setItem(legacyVerKey, JSON.stringify({ data: { old: true }, fetchedAt: Date.now() }));
    localStorage.setItem(oldSemverKey, JSON.stringify({ data: { old: true }, fetchedAt: Date.now() }));
    localStorage.setItem(currentKey, JSON.stringify({ data: { fresh: true }, fetchedAt: Date.now() }));
    localStorage.setItem(unrelatedKey, "usage");

    const removed = pruneStalePersistedCacheVersions();
    expect(removed).toBe(3);
    expect(localStorage.getItem(unversionedKey)).toBeNull();
    expect(localStorage.getItem(legacyVerKey)).toBeNull();
    expect(localStorage.getItem(oldSemverKey)).toBeNull();
    expect(localStorage.getItem(currentKey)).toContain("fresh");
    expect(localStorage.getItem(unrelatedKey)).toBe("usage");
    localStorage.clear();
  });

  it("U5: reconcileReadModelRevision invalidates stale module cache when server ReadModelIndex advances", () => {
    writeResource("n1", "inbox", "rev-1", { items: ["old"] });
    expect(reconcileReadModelRevision("n1", "inbox", "rev-1")).toBe(false);
    expect(getReadModelRevision("n1", "inbox")).toBe("rev-1");
    expect(readResource("n1", "inbox", "rev-1")).toBeTruthy();

    expect(reconcileReadModelRevision("n1", "inbox", "rev-1")).toBe(false);
    expect(reconcileReadModelRevision("n1", "inbox", "rev-2")).toBe(true);
    expect(getReadModelRevision("n1", "inbox")).toBe("rev-2");
    expect(readResource("n1", "inbox", "rev-1")).toBeUndefined();
  });
});
