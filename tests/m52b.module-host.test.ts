import { expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { ModuleHost } from "../src/kernel/moduleHost";
import { CapabilityRegistry } from "../src/kernel/capabilityRegistry";

it("isolates initialization and runtime faults and preserves healthy subscriptions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "host-"));
  const registry = new CapabilityRegistry({ dataDir: dir });
  const host = new ModuleHost<void>({
    capabilityRegistry: registry,
    faultModules: new Set(["injected"]),
  });
  const handler = vi.fn(() => 42);
  const fail = () => {
    throw Error("token=sampleValue");
  };
  for (const id of ["init", "injected", "route", "cap", "event", "good"]) {
    host.register({
      id,
      name: id,
      init() {
        host.eventBus.on("ping", id, id === "event" ? fail : handler);
        if (id === "init") fail();
      },
      routes: () => [
        {
          method: "GET",
          path: "/" + id,
          handler: id === "route" ? fail : () => 42,
        },
      ],
      capabilities: () => [
        {
          moduleId: id,
          id,
          title: id,
          description: "",
          permission: "normal",
          mutating: false,
          inputSchema: z.object({}),
          handler: id === "cap" ? fail : () => 42,
        },
      ],
    });
  }
  try {
    await host.initAll();
    await expect(host.dispatchRoute({ method: "GET", path: "/route" })).resolves.toMatchObject({
      statusCode: 503,
    });
    await expect(registry.invoke("cap", {}, { caller: "test" })).rejects.toMatchObject({ statusCode: 503 });
    await host.eventBus.emit("ping", {});
    await host.eventBus.emit("ping", {});
    expect(handler).toHaveBeenCalledTimes(2);
    for (const id of ["init", "injected", "route", "cap", "event"]) {
      expect(await host.dispatchRoute({ method: "GET", path: "/" + id })).toMatchObject({
        statusCode: 503,
        body: { moduleId: id },
      });
    }
    expect(registry.listCapabilities().map((c) => c.id)).toEqual(["good"]);
    expect(await host.dispatchRoute({ method: "GET", path: "/good" })).toBe(42);
    host.tripModule("good", "maintenance");
    expect(host.listModuleStates().find((m) => m.id === "good")).toMatchObject({
      faultCount: 1,
      degradedReason: "maintenance",
    });
    expect(JSON.stringify(host.listModuleStates())).not.toContain("sampleValue");
    await host.recoverModule("good", undefined);
    expect(await host.runGuarded("good", () => 1)).toBe(1);
    await expect(host.runGuarded("good", () => z.int().parse("bad"))).rejects.toBeInstanceOf(z.ZodError);
    expect(host.listModuleStates().at(-1)?.status).toBe("healthy");
  } finally {
    await host.disposeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});
