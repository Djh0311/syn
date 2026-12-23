// Operator-only helper for this WSL checkout. Never used by the Syn application.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

const root = path.resolve(import.meta.dirname, "..");
const { runnerImport } = await import("vite");
const { module: { DEFAULT_PURE_LABOR_MODEL_ORDER } } = await runnerImport(
  path.join(root, "src/shared/contracts/apiKeyProviders.ts"), { configFile: false, root },
);
const modelOrder = DEFAULT_PURE_LABOR_MODEL_ORDER.map(({ modelId }) => modelId);
function providerRank(providerId, primaryModel) {
  if (primaryModel && providerId === "openminds") return 0;
  if (primaryModel && providerId === "omniai") return 1;
  if (providerId === "openminds") return 2;
  if (providerId === "jarvis") return 3;
  return providerId === "nofx" ? 5 : 4;
}

function compareWorkers(a, b) {
  const ma = modelOrder.indexOf(a.model), mb = modelOrder.indexOf(b.model);
  if (ma !== mb) return ma - mb;
  return providerRank(a.provider.providerId, ma === 0) - providerRank(b.provider.providerId, mb === 0);
}

export function planWorkers(providers) {
  const candidates = [], unavailable = [];
  const pool = providers.filter(p => p.enabled && p.group === "pure_labor");
  for (const p of pool) {
    const keys = (p.keys ?? []).filter(k => k.enabled);
    const models = modelOrder.filter(id => p.models.some(m => m.enabled && m.id === id));
    if (!keys.length || !models.length) unavailable.push(p.providerId);
    const priority = k => p.providerId === "jarvis" ? ({"key-1":1,"key-4":2,"key-5":3}[k.id] ?? 4) : 0;
    keys.sort((a,b) => priority(a) - priority(b));
    for (const k of keys) if (k.skipReason) unavailable.push(p.providerId + ":" + k.id);
    for (const model of models) {
      for (const k of keys) {
        if (!k.skipReason) candidates.push({provider:p, keyId:k.id, model, label:p.providerId + ":" + k.id + "/" + model});
      }
    }
  }
  candidates.sort(compareWorkers);
  return {candidates, unavailable};
}

// The metadata reader supplies key-1 for a legacy single key stored as "default".
// Never substitute the first available key in a multi-key account.
export function resolveEntry({provider, keyId}, entries) {
  const exact = entries.find(e => e.id === keyId);
  if (exact) return exact;
  if (provider.keys?.length === 1 && keyId === "key-1" && entries.length === 1 && entries[0].id === "default")
    return entries[0];
}

function runAttempt(c, key, options, prompt, home) {
  const config = [
    'model = ' + JSON.stringify(c.model),
    'model_provider = "pl_direct"',
    'model_reasoning_effort = "xhigh"',
    'approval_policy = "never"',
    '[model_providers.pl_direct]',
    'name = "pl_direct"',
    'base_url = ' + JSON.stringify(c.provider.baseUrl),
    'env_key = "PURE_LABOR_DIRECT_KEY"',
    'wire_api = "responses"',
    'supports_websockets = false',
    'http_headers = { originator = "codex_cli_rs", "User-Agent" = "codex_cli_rs/0.177.4 (Syn-Gateway)" }',
  ];
  fs.writeFileSync(path.join(home,"config.toml"),config.join("\n"),{mode:0o600});
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(SYN_|MAGPIE_|OPENAI_|CODEX_)/.test(k)));
  env.CODEX_HOME = home;
  env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE = "codex_cli_rs";
  env.PURE_LABOR_DIRECT_KEY = key;
  const result = path.join(home,"result.md");
  console.log("START", c.label, options.sandbox);
  const child = spawnSync("codex",["exec","--ephemeral","-s",options.sandbox,"-C",root,"-o",result,"-"],
    {env, cwd:root, input:prompt, timeout:20*60_000, stdio:["pipe","ignore","pipe"], maxBuffer:8*1024*1024});
  if (child.error || child.signal) throw new Error("CLI interrupted, no fallback");
  if (child.status === 0) {
    const output = fs.readFileSync(result,"utf8");
    if (!output.trim()) throw new Error("Missing worker report, inspect the task before retrying");
    fs.writeFileSync(options.report,output,{flag:"wx",mode:0o600});
    console.log("DONE", c.label);
    return true;
  }
  // Do not expose prompts, tool output or authentication data in the dispatch log.
  const status = child.stderr?.toString().match(/(?:status|HTTP)[:\s]+([45]\d\d)\b/i)?.[1];
  console.log("FAILED", c.label, status ?? "exit=" + child.status);
  return false;
}

async function main() {
  const {values:o} = parseArgs({options:{
    list:{type:"boolean"}, check:{type:"boolean"}, slot:{type:"string"},
    prompt:{type:"string"}, report:{type:"string"}, sandbox:{type:"string", default:"read-only"},
  }});
  if (!o.list && !o.check && (!o.prompt || !o.report || fs.existsSync(o.report) || !["workspace-write","read-only"].includes(o.sandbox)))
    throw new Error("Use --list, --check or --prompt FILE --report NEW_FILE [--sandbox workspace-write]");
  const {module:api} = await runnerImport(path.join(root,"src/account-gateway/apiKeyProviders.ts"),{configFile:false, root});
  const data = path.join(os.homedir(),".syn-v2");
  const {candidates, unavailable} = planWorkers(api.listApiKeyProviders(data));
  const entry = c => resolveEntry(c, api.getApiKeyProviderSecretEntries(data, c.provider.providerId));
  if (o.list || o.check) {
    if (o.check) for (const c of candidates) if (!entry(c)?.apiKey) unavailable.push(c.label);
    console.log(JSON.stringify({slot:o.slot, candidates:candidates.map(c=>c.label), unavailable, checked:!!o.check}));
    return candidates.length && !unavailable.length ? 0 : 3;
  }
  const prompt = fs.readFileSync(o.prompt,"utf8");
  if (!prompt.trim()) throw new Error("Empty task");
  const state = path.join(os.homedir(),".local","state","syn-labor-codex");
  fs.mkdirSync(state,{recursive:true,mode:0o700});
  // Queue competing dispatches on the same key. A busy worker never changes the priority.
  for (const c of candidates) {
    const key = entry(c)?.apiKey;
    if (!key) throw new Error("Missing key binding for " + c.label);
    const id = encodeURIComponent(c.provider.providerId + ":" + c.keyId);
    const fd = fs.openSync(path.join(state,id+".lock"),"a",0o600);
    try {
      if (spawnSync("flock",["-x","3"],{stdio:["ignore","ignore","inherit",fd]}).status !== 0)
        throw new Error("Worker lock unavailable");
      const home = fs.mkdtempSync(path.join(state,"worker-"));
      try {
        if (runAttempt(c,key,o,prompt,home)) return 0;
      } finally {
        fs.rmSync(home,{recursive:true,force:true});
      }
    } finally {
      fs.closeSync(fd);
    }
  }
  if (!candidates.length || unavailable.length) throw new Error("Incomplete coverage, check enabled keys");
  console.error("All configured candidates returned failure. Supervisor must review the evidence.");
  return 1;
}

if (import.meta.main) main().then(code=>{process.exitCode=code}).catch(e=>{
  console.error("Stopped:",e.message);
  process.exitCode=3;
});
