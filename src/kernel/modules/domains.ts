import governance from "./governance";
import core from "./core";
import machines from "./machines";
import memory from "./memory";
import workflows from "./workflows";
import conversations from "./conversations";
import terminal from "./terminal";
import automation from "./automation";
import toolbox from "./toolbox";
import gateway from "./gateway";
import notifications from "./notifications";
import settingsMcp from "./settingsMcp";
import jobs from "./jobs";
import evolution from "./evolution";
import friction from "./friction";
import rooms from "./rooms";
import { httpError } from "../db";

export const domains = [
  governance,
  core,
  machines,
  memory,
  workflows,
  conversations,
  terminal,
  automation,
  toolbox,
  gateway,
  notifications,
  settingsMcp,
  jobs,
  evolution,
  friction,
  rooms,
];
export function domainFor(section: string) {
  const domain = domains.find((d) => d.sections.includes(section));
  if (!domain) throw httpError(404, "Not found");
  return domain;
}
