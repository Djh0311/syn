import fs from "node:fs";
import http from "node:http";
import { Socket } from "node:net";
import { ConversationMeta } from "../src/kernel/conversationMeta";
import os from "node:os";
import path from "node:path";
import { format } from "node:util";
import { randomUUID } from "node:crypto";
import { afterAll, onTestFinished, expect, test, vi } from "vitest";
import { fixture } from "./kernelFixture";
import { signMediaToken, verifyMediaToken, streamProjectMediaFile } from "../src/kernel/filePreview";
import { ExtendedFilePreviewResponse, MAX_RAW_PREVIEW_BYTES, MEDIA_TOKEN_MAX_TTL_MS } from "../src/shared/fileLinkProtocol";
import { createBlackboxLogger } from "../src/shared/blackbox";

async function isolatedKernel() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"syn-isolated-node-"));
  const dataDir = path.join(dir, "data");
  for (const [key,value] of Object.entries({ HOME:dir, SYN_V2_DATA_DIR:dataDir,
    SYN_OWN_GATEWAY_URL:"http://127.0.0.1:9", SYN_OWN_MCP_URL:"http://127.0.0.1:9", SYN_GATEWAY_BACKEND:"own",
    SYN_V2_DISABLE_AUTO_MAGPIE:"1", SYN_V2_DISABLE_AUTO_PROBE:"1", SYN_V2_DISABLE_DEFAULT_MCP:"1" }))
    vi.stubEnv(key,value);
  const authToken = randomUUID();
  afterCleanup.push(() => { vi.unstubAllEnvs(); fs.rmSync(dir,{recursive:true,force:true}); });
  const kernel = await fixture({dataDir,authToken});
  return { kernel, dataDir, headers:{Authorization:"Bearer "+authToken, "Content-Type":"application/json"} };
}
const afterCleanup: (() => void)[] = [];
afterAll(() => { while (afterCleanup.length) afterCleanup.pop()!(); });

test("HMAC is bound to the exact fields, expiration and issuing key", () => {
  const now = Date.now(), expMs = now + 500;
  const binding = { root:"/fixture", projectId:"p", relPath:"a|b.mp4", threadId:"id", expMs };
  const token = signMediaToken("fixture",binding);
  expect(verifyMediaToken("fixture",token,{...binding,nowMs:expMs-1})).toBe(true);
  for (const change of [{nowMs:expMs},{root:"/other"},{projectId:"other"},{relPath:"a",threadId:"b.mp4|id"},{threadId:undefined}])
    expect(verifyMediaToken("fixture",token,{...binding,...change})).toBe(false);
  expect(verifyMediaToken("other",token,binding)).toBe(false);
  expect(() => signMediaToken("fixture",{...binding,expMs:now+MEDIA_TOKEN_MAX_TTL_MS+10000})).toThrow();
});

test("A-02/A-23 cancelling playback releases the stream and keeps the complete playback log token-free", async () => {
  const { kernel:f, dataDir, headers } = await isolatedKernel();
  const {projectId,threadId} = await f.thread();
  const rel = "clip 片.mp4", file = path.join(f.root,rel), bytes = Buffer.alloc(1024);
  for (let i=0; i<bytes.length; i++) bytes[i]=i%251;
  fs.writeFileSync(file,bytes);
  const total = MAX_RAW_PREVIEW_BYTES+1;
  fs.truncateSync(file,total);
  const files = f.url+"/api/projects/"+projectId+"/files/";
  const query = "?path="+encodeURIComponent(rel)+"&threadId="+threadId;
  const log = createBlackboxLogger({name:"kernel",dataDir});
  // In production the CLI mirrors stdout/stderr to the blackbox. Vitest
  // intercepts console calls, so send those records to this kernel's log.
  for (const name of ["log", "info", "warn", "error", "debug"] as const) {
    const capture = vi.spyOn(console,name).mockImplementation((...args) => log.write(name, format(...args)));
    onTestFinished(() => capture.mockRestore());
  }
  console.info("begin playback");
  expect((await fetch(files+"preview"+query)).status).toBe(401);
  expect((await fetch(files+"raw"+query,{headers})).status).toBe(413);
  const preview = ExtendedFilePreviewResponse.parse(await (await fetch(files+"preview"+query,{headers})).json());
  expect(preview).toMatchObject({kind:"video",mimeType:"video/mp4",absPath:file});
  const url = new URL(preview.mediaStreamUrl!,f.url);
  const r = await fetch(url,{headers:{Range:"bytes=0-1023"}});
  expect(r.status).toBe(206);
  expect(Object.fromEntries(r.headers)).toMatchObject({"accept-ranges":"bytes","content-range":"bytes 0-1023/"+total,
    "content-length":"1024","content-type":"video/mp4","x-content-type-options":"nosniff","cache-control":"private, no-store"});
  expect(Buffer.from(await r.arrayBuffer())).toEqual(bytes);
  for (const range of ["bytes=2-1","bytes="+total+"-","invalid","bytes=-0","bytes=1-3,5-7"])
    expect((await fetch(url,{headers:{Range:range}})).status).toBe(416);
  for (const filePath of ["other.mp4","a.txt","a.js",".env"]) {
    const other = new URL(url); other.searchParams.set("path",filePath);
    expect((await fetch(other)).status).toBe(403);
  }
  const changed = new URL(url); changed.searchParams.delete("threadId");
  expect((await fetch(changed)).status).toBe(403);
  changed.searchParams.delete("t");
  expect((await fetch(changed,{headers})).status).toBe(403);
  const duplicate = new URL(url);
  duplicate.searchParams.append("path",rel);
  expect((await fetch(duplicate)).status).toBe(403);
  const otherProject = new URL(url);
  otherProject.pathname = otherProject.pathname.replace(projectId,"other");
  expect((await fetch(otherProject)).status).toBe(403);
  const end = await fetch(url,{headers:{Range:"bytes=-1"}});
  expect(end.status).toBe(206);
  expect(Buffer.from(await end.arrayBuffer())).toEqual(Buffer.from([0]));
  const unhandled = vi.fn(), uncaught = vi.fn();
  process.on("unhandledRejection",unhandled);
  process.on("uncaughtException",uncaught);
  const fdCount = () => process.platform === "linux" ? fs.readdirSync("/proc/self/fd").length : undefined;
  const before = fdCount();
  // Keep an invalid second header write inside the fixture and count it as a failure.
  const original = http.ServerResponse.prototype.writeHead;
  let duplicateHeaders = 0;
  let playbackResponse: http.ServerResponse | undefined;
  const guard = vi.spyOn(http.ServerResponse.prototype,"writeHead").mockImplementation(function(this:http.ServerResponse, ...args) {
    if (this.headersSent) { duplicateHeaders++; return this; }
    if (args[0] === 206) playbackResponse = this;
    return Reflect.apply(original,this,args);
  });
  try {
    await new Promise<void>((resolve,reject) => {
      const req = http.get(url,{agent:false,headers:{Range:"bytes=0-"}},res => {
        res.once("error",reject);
        res.once("data",() => { req.destroy(); resolve(); });
      });
      req.once("error",reject);
    });
    await new Promise(resolve => setTimeout(resolve,200));
    expect(playbackResponse?.writableEnded).toBe(true);
    expect(duplicateHeaders).toBe(0);
    if (before !== undefined) expect(fdCount()!).toBeLessThanOrEqual(before);
    const health = await fetch(f.url+"/api/health");
    expect(health.status).toBe(200);
    await health.arrayBuffer();
    const next = await fetch(url,{headers:{Range:"bytes=0-3"}});
    expect(next.status).toBe(206);
    expect(Buffer.from(await next.arrayBuffer())).toEqual(bytes.subarray(0,4));
    expect(unhandled).not.toHaveBeenCalled();
    expect(uncaught).not.toHaveBeenCalled();
  } finally {
    guard.mockRestore();
    process.off("unhandledRejection",unhandled);
    process.off("uncaughtException",uncaught);
  }
  fs.truncateSync(file,bytes.length);
  const full = await fetch(url);
  expect(full.status).toBe(200);
  expect(Buffer.from(await full.arrayBuffer())).toEqual(bytes);
  const now = vi.spyOn(Date,"now").mockReturnValue(Date.now()+MEDIA_TOKEN_MAX_TTL_MS+1);
  try { expect((await fetch(url)).status).toBe(403); } finally { now.mockRestore(); }
  const dir = path.join(dataDir,"logs");
  const logs = fs.readdirSync(dir,{recursive:true,withFileTypes:true}).filter(f=>f.isFile());
  expect(logs.length).toBeGreaterThan(0);
  const contents = logs.map(entry => fs.readFileSync(path.join(entry.parentPath,entry.name),"utf8")).join("\n");
  expect(contents).toContain("begin playback");
  expect(contents).not.toContain("t=");
  expect(contents).not.toContain(url.searchParams.get("t"));
});

test("A-08/A-09 media tickets follow the canonical active root and expire on worktree transition", async () => {
  const {kernel:f,dataDir} = await isolatedKernel();
  const {projectId,threadId} = await f.thread();
  const wt = path.join(f.root,"worktree"), subdir = "nested", rel = "clip.mp4";
  const nested = path.join(wt,subdir);
  fs.mkdirSync(nested,{recursive:true});
  fs.writeFileSync(path.join(nested,rel),"work");
  fs.writeFileSync(path.join(f.root,rel),"main");
  const meta = new ConversationMeta(dataDir);
  const worktree = {path:wt,subdir,branch:"fixture",baseBranch:"main",baseCommit:"base",createdAt:new Date().toISOString()};
  meta.setWorktree(threadId,{...worktree,status:"active"});
  const preview = () => f.client.getFilePreview(projectId,rel,undefined,threadId);
  const old = new URL((await preview()).mediaStreamUrl!,f.url);
  expect([...old.searchParams.keys()]).toEqual(["t","threadId","path"]);
  const range = {headers:{Range:"bytes=0-3"}};
  expect(await (await fetch(old,range)).text()).toBe("work");
  fs.renameSync(nested,nested+"-saved");
  fs.symlinkSync(dataDir,nested,"dir");
  expect((await fetch(old,range)).status).toBe(403);
  meta.setWorktree(threadId,{...worktree,status:"merged"});
  expect((await fetch(old,range)).status).toBe(403);
  const current = new URL((await preview()).mediaStreamUrl!,f.url);
  const media = await fetch(current,range);
  expect(media.status).toBe(206);
  expect(await media.text()).toBe("main");
});

test("A-17 demo-token.mp4 plays without a thread ID", async () => {
  const {kernel:f} = await isolatedKernel();
  const {projectId} = await f.project();
  fs.writeFileSync(path.join(f.root,"demo-token.mp4"),"demo");
  const preview = await f.client.getFilePreview(projectId,"demo-token.mp4");
  const url = new URL(preview.mediaStreamUrl!,f.url);
  expect([...url.searchParams.keys()]).toEqual(["t","path"]);
  const res = await fetch(url,{headers:{Range:"bytes=0-3"}});
  expect(res.status).toBe(206);
  expect(await res.text()).toBe("demo");
});

test("A-02 ends the response and closes its fd on synchronous stream creation failure", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),"syn-media-open-"));
  const socket = new Socket();
  const res = new http.ServerResponse(new http.IncomingMessage(socket));
  const fail = vi.spyOn(fs,"createReadStream").mockImplementationOnce(() => { throw Error("fixture read failure"); });
  try {
    fs.writeFileSync(path.join(root,"clip.mp4"),"demo");
    await streamProjectMediaFile(root,"clip.mp4","bytes=0-1",res);
    expect(res.headersSent).toBe(true);
    expect(res.writableEnded).toBe(true);
    expect(fail).toHaveBeenCalledOnce();
    const options = fail.mock.calls[0][1] as {fd:number};
    expect(() => fs.fstatSync(options.fd)).toThrow(expect.objectContaining({code:"EBADF"}));
  } finally {
    fail.mockRestore();
    socket.destroy();
    fs.rmSync(root,{recursive:true,force:true});
  }
});

test("跨机播放器只携带本次预览凭据，也能读取所选音视频并跳播，不放开其他读取", async () => {
  const { kernel: f, headers } = await isolatedKernel();
  const { projectId, threadId } = await f.thread();
  const files = f.url + "/api/projects/" + projectId + "/files/";
  const part = (url: URL, extra = {}) => new Promise<{ status: number; body: Buffer }>((resolve, reject) => {
    // Connect only to the fixture. Model the private-network Host seen by the peer.
    http.get(url, { headers: { Host: "qa.example.test", Range: "bytes=4-8", ...extra } }, res => {
      const chunks: Buffer[] = [];
      res.on("data", bytes => chunks.push(bytes));
      res.on("end", () => resolve({ status: res.statusCode!, body: Buffer.concat(chunks) }));
      res.on("error", reject);
    }).on("error", reject);
  });
  for (const rel of ["校验 声音.wav", "校验 视频.webm"]) {
    fs.writeFileSync(path.join(f.root, rel), "0123456789");
    const query = new URLSearchParams({ path: rel, threadId });
    const preview = ExtendedFilePreviewResponse.parse(await (await fetch(files + "preview?" + query, { headers })).json());
    const url = new URL(preview.mediaStreamUrl!, f.url);
    expect((await part(url)).status).toBe(206);
    expect((await part(url)).body.toString()).toBe("45678");
    expect((await part(url, { Origin: "https://other.example.test" })).status).toBe(403);
    expect((await part(new URL(files + "raw" + url.search))).status).toBe(403);
    expect((await part(new URL(files + "preview" + url.search))).status).toBe(403);
    url.searchParams.set("path", "其他.wav");
    expect((await part(url)).status).toBe(403);
    expect((await part(new URL(files + "media?" + query))).status).toBe(403);
  }
});
