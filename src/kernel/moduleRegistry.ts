import { z } from "zod";
import type { CapabilityRegistry, InvocationContext } from "./capabilityRegistry";
import type { ModuleCommandDescriptor } from "../shared/protocol";
import { httpError } from "./db";

type Command = Omit<ModuleCommandDescriptor, "moduleId"> & {
  mutating?: boolean;
  handler(input: Record<string, unknown>): unknown;
};

export class ModuleRegistry {
  private commands = new Map<string, Command & { moduleId: string }>();
  constructor(private capabilities?: CapabilityRegistry) {}
  registerModule(moduleId: string, commands: Command[]) {
    const ids = new Set<string>();
    const existing = new Map(this.listCommands().map((c) => [c.commandId, c]));
    for (const { commandId } of commands) {
      const owner = existing.get(commandId);
      if (ids.has(commandId) || (owner && owner.moduleId !== moduleId))
        throw httpError(409, "Duplicate command: " + commandId);
      ids.add(commandId);
    }
    this.unregisterModule(moduleId);
    for (const command of commands) {
      this.capabilities?.register({
        id: command.commandId,
        moduleId,
        title: command.title,
        description: command.description,
        permission: "normal",
        mutating: command.mutating ?? false,
        inputSchema: z.record(z.string(), z.unknown()),
        handler: command.handler,
      });
      this.commands.set(command.commandId, { ...command, moduleId });
    }
  }
  unregisterModule(moduleId: string) {
    this.capabilities?.unregisterModule(moduleId);
    for (const [id, command] of this.commands) if (command.moduleId === moduleId) this.commands.delete(id);
  }
  listCommands(): ModuleCommandDescriptor[] {
    if (this.capabilities)
      return this.capabilities.listCapabilities().map(({ id, moduleId, title, description }) => ({
        commandId: id,
        moduleId,
        title,
        description,
        inputHint: this.commands.get(id)?.inputHint,
      }));
    return Array.from(this.commands.values(), ({ handler, mutating, ...descriptor }) => descriptor);
  }
  invokeCommand(
    commandId: string,
    input: Record<string, unknown> = {},
    ctx: InvocationContext = { caller: "moduleRegistry" },
  ) {
    if (this.capabilities) {
      if (!this.listCommands().some((c) => c.commandId === commandId))
        throw httpError(404, "Unknown command: " + commandId);
      return this.capabilities.invoke(commandId, input, ctx).then((reply) => reply.result);
    }
    const command = this.commands.get(commandId);
    if (!command) throw httpError(404, "Unknown command: " + commandId);
    return command.handler(input);
  }
}
