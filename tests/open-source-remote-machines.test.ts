import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { fixture } from "./kernelFixture";

describe("ops.remoteMachines HTTP + Syn AI capability同源增删改与安全边界", () => {
  test("HTTP 与 Syn AI 能力同源执行增/查/改/删，实时反映到设备页且支持撤销、不触碰凭据文件", async () => {
    const f = await fixture();

    // 1. 初始列表为空
    expect(await f.client.opsRemoteMachinesList()).toEqual({ machines: [] });

    // 2. 通过 Syn AI 同源能力 ops_remote_machine_upsert 新增服务器（仅填显示名、SSH 别名/IP、备注）
    const added = await f.client.invokeCapability("ops_remote_machine_upsert", {
      name: "生产网关",
      host: "root@203.0.113.10",
      note: "反向代理与站点托管",
    });
    const addedResult = added.result as {
      created: boolean;
      machine: { id: string; name: string; host: string; note?: string };
      machines: Array<{ id: string }>;
    };
    expect(addedResult.created).toBe(true);
    expect(addedResult.machine).toEqual({
      id: "203.0.113.10",
      name: "生产网关",
      host: "root@203.0.113.10",
      note: "反向代理与站点托管",
    });
    expect(addedResult.machines).toHaveLength(1);

    // 3. HTTP GET 与 /api/ops/devices 立即读到新登记服务器及备注
    const listed = await f.client.opsRemoteMachinesList();
    expect(listed.machines).toEqual([addedResult.machine]);

    const devices = await f.client.opsDevices();
    const addedDevice = devices.devices.find((d) => d.id === "203.0.113.10");
    expect(addedDevice).toMatchObject({
      id: "203.0.113.10",
      name: "生产网关",
      host: "root@203.0.113.10",
      note: "反向代理与站点托管",
    });

    // 4. 通过 HTTP PUT 更新名称并清空备注
    const updated = await f.client.opsRemoteMachineUpsert({
      id: "203.0.113.10",
      name: "欧洲网关",
      host: "edge-eu",
      note: null,
    });
    expect(updated.created).toBe(false);
    expect(updated.machine).toEqual({
      id: "203.0.113.10",
      name: "欧洲网关",
      host: "edge-eu",
    });

    // 5. 同源 AI 能力 ops_remote_machine_delete 删除服务器
    const removed = await f.client.invokeCapability("ops_remote_machine_delete", {
      id: "203.0.113.10",
    });
    expect(removed.result).toMatchObject({
      removedId: "203.0.113.10",
      machines: [],
      receipt: {
        undoable: true,
        target: "ops.remoteMachines:203.0.113.10",
      },
    });
    expect(await f.client.opsRemoteMachinesList()).toEqual({ machines: [] });

    // 6. 删除后支持审计撤销恢复
    const deleteAudit = (await f.client.listAudit()).find(
      (entry) => entry.capabilityId === "ops_remote_machine_delete",
    );
    expect(deleteAudit?.auditId).toBeTruthy();
    await f.client.undoAudit(deleteAudit!.auditId);
    expect((await f.client.opsRemoteMachinesList()).machines).toEqual([updated.machine]);

    // 7. 全程不创建/不触碰 ops 加密凭据文件
    expect(fs.existsSync(path.join(f.dataDir, "modules", "ops", "credentials.json"))).toBe(false);
  });

  test("严格拦截 SSH 参数注入、明文密码/私钥/Token、凭据路径与保留本机 ID", async () => {
    const f = await fixture();
    const badInputs: Array<Record<string, unknown>> = [
      { name: "注入测试", host: "-oProxyCommand=id" },
      { name: "注入测试2", host: "root@-oProxyCommand=id" },
      { name: "空格注入", host: "web-01; rm -rf /" },
      { name: "明文密码URL", host: "root:MySecret123@203.0.113.10" },
      { id: "mac", name: "冒充本机", host: "edge-1" },
      { id: "win-wsl", name: "冒充WSL", host: "edge-2" },
      { name: "节点A", host: "node-a", note: "password=super-secret-value" },
      { name: "节点B", host: "node-b", note: "-----BEGIN OPENSSH PRIVATE KEY-----" },
      { name: "节点C", host: "node-c", note: "ghp_" + "a".repeat(36) },
      { name: "节点D", host: "node-d", note: "key at ~/.ssh/id_rsa" },
    ];

    for (const input of badInputs) {
      await expect(
        f.client.invokeCapability("ops_remote_machine_upsert", input),
        `input should be rejected: ${JSON.stringify(input)}`,
      ).rejects.toMatchObject({ status: 400 });
    }

    // 全部拦截后清单仍为空
    expect(await f.client.opsRemoteMachinesList()).toEqual({ machines: [] });

    // 删除不存在 ID 返回 404
    await expect(f.client.opsRemoteMachineDelete("non-existent-server")).rejects.toMatchObject({
      status: 404,
    });
  });
});
