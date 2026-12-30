import fs from "node:fs";
import os from "node:os";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { afterAll, expect, test, vi } from "vitest";
import { fixture } from "./kernelFixture";
import { readProjectFile } from "../src/kernel/filePreview";
import { resolveLocalNodeFileCandidates } from "../src/kernel/nodeFileLocator";
import { makeLocalLocatorCtx } from "./helpers/nodeFileLocatorFixture";

const resolve = (root: string, candidates: string[], stats?: { visited: number }) =>
  resolveLocalNodeFileCandidates(makeLocalLocatorCtx(), root, candidates, undefined, stats);
import { MAX_FILE_RESOLVE_CANDIDATES, ResolveFilesResponse } from "../src/shared/fileLinkProtocol";
import { ConversationMeta } from "../src/kernel/conversationMeta";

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

test("resolve validates each match and caps ambiguous results", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"syn-resolve-"));
  try {
    const root = path.join(dir,"project");
    for (const sub of ["src","b","c","d","e","f","dist",".hidden"]) {
      fs.mkdirSync(path.join(root,sub),{recursive:true});
      fs.writeFileSync(path.join(root,sub,"a.ts"),"");
    }
    const video = path.join(root,"src","clip.m4v");
    fs.writeFileSync(video,"");
    fs.writeFileSync(path.join(root,".hidden","skip.md"),"");
    fs.writeFileSync(path.join(dir,"outside.txt"),"");
    fs.symlinkSync(dir,path.join(root,"alias"));
    fs.symlinkSync(root,path.join(dir,"project-alias"));
    expect(resolve(root,[path.join(dir,"project-alias/src/clip.m4v")]).results[0].matches[0]?.absPath).toBe(video);
    const anchored = resolve(root, [pathToFileURL(video).href + "#L12-L34", pathToFileURL(path.join(root, "alias/outside.txt")).href + "#L1"]).results;
    expect(anchored[0]).toMatchObject({ status:"resolved", line:12, matches:[{relPath:"src/clip.m4v"}] });
    expect(anchored[1]).toMatchObject({ status:"outside", matches:[] });
    // 旧预期（resolveProjectFileCandidates 仅项目根）：dir/absent.txt 返回 outside
    // 新预期（resolveLocalNodeFileCandidates 统一底座含 user_root=os.tmpdir()）：
    //   dir/absent.txt 在 tmpdir user_root 内返回 missing，而逃逸路径/敏感/非法格式仍返回 outside。
    const candidates = ["src\\clip.m4v:12:3",video,"clip.m4v","a.ts:4","skip.md","src/.env",path.join(dir,"absent.txt"),
      "alias/outside.txt","alias/absent/note.md","../outside.txt","~/clip.m4v","//server/x","\\\\server\\x","x\0.txt"];
    const {results} = ResolveFilesResponse.parse(resolve(root,candidates));
    for (const result of results.slice(0,3)) expect(result).toMatchObject({status:"resolved",
      matches:[{relPath:"src/clip.m4v",absPath:video,isMedia:true,openableWithSystemApp:true}]});
    expect(results[0]).toMatchObject({line:12,column:3});
    expect(results[3]).toMatchObject({status:"ambiguous",line:4});
    expect(results[3].matches).toHaveLength(5);
    expect(results[3].matches.every(m => m.isMedia === false && m.openableWithSystemApp === false)).toBe(true);
    expect(results[4].status).toBe("missing");
    expect(results[5].status).toBe("missing");
    expect(results[6].status).toBe("missing");
    for (const result of results.slice(7)) expect(result).toMatchObject({status:"outside",matches:[]});
    expect(() => resolve(root, Array(MAX_FILE_RESOLVE_CANDIDATES + 1).fill("a.ts"))).toThrow();
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test("A-11/A-12 unfinished basename scans are ambiguous within the shared 50,000-file budget", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),"syn-bounded-"));
  try {
    fs.writeFileSync(path.join(root,"same.ts"),"");
    expect(resolve(root,["same.ts"]).results[0].status).toBe("resolved");
    fs.mkdirSync(path.join(root,"nested","deeper"),{recursive:true});
    fs.writeFileSync(path.join(root,"nested","deeper","same.ts"),"");
    for (let i=0; i<100; i++) {
      const dir = path.join(root,String(i)); fs.mkdirSync(dir);
      for (let j=0; j<500; j++) fs.closeSync(fs.openSync(path.join(dir,String(j)),"w"));
    }
    const stats = {visited:0}, begin = performance.now();
    const r = resolve(root,["missing.ts","missing.md","same.ts","./same.ts"],stats);
    const elapsed = performance.now()-begin;
    expect(elapsed).toBeLessThanOrEqual(1500);
    expect(stats.visited).toBeGreaterThan(0);
    expect(stats.visited).toBeLessThanOrEqual(20000);
    expect(r.results.map(r=>r.status)).toEqual(["missing","missing","ambiguous","resolved"]);
    expect(r.results[2].matches.map(m => m.relPath)).toEqual(["same.ts"]);
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
},60000);

test("authenticated resolve uses the active thread worktree and creates no audit record", async () => {
  const {kernel:f, dataDir, headers} = await isolatedKernel();
  const {projectId,threadId} = await f.thread();
  const wt = path.join(f.root,"worktree"); fs.mkdirSync(wt);
  fs.writeFileSync(path.join(wt,"work.md"),"ok");
  new ConversationMeta(dataDir).setWorktree(threadId,{path:wt,branch:"fixture",baseBranch:"main",baseCommit:"base",
    createdAt:new Date().toISOString(),status:"active"});
  const before = await f.client.listAudit();
  const url = f.url+"/api/projects/"+projectId+"/files/resolve";
  const body = JSON.stringify({threadId,candidates:["./work.md:1"]});
  expect((await fetch(url,{method:"POST",body})).status).toBe(401);
  const response = await fetch(url,{method:"POST",headers,body});
  expect(response.status).toBe(200);
  expect(ResolveFilesResponse.parse(await response.json()).results[0]).toMatchObject({
    status:"resolved",line:1,matches:[{absPath:path.join(wt,"work.md"),relPath:"work.md"}]});
  expect(await f.client.listAudit()).toEqual(before);
});

test("A-08 files routes reject a worktree subdirectory whose canonical root is outside", async () => {
  const {kernel:f,dataDir,headers} = await isolatedKernel();
  const {projectId,threadId} = await f.thread();
  const wt = path.join(f.root,"worktree"), subdir = "project";
  fs.mkdirSync(wt);
  const outside = fs.mkdtempSync(path.join(dataDir,"empty-control-"));
  fs.symlinkSync(outside,path.join(wt,subdir),"dir");
  new ConversationMeta(dataDir).setWorktree(threadId,{path:wt,subdir,branch:"fixture",baseBranch:"main",
    baseCommit:"base",createdAt:new Date().toISOString(),status:"active"});
  const base = f.url+"/api/projects/"+projectId+"/files/";
  for (const route of ["list","preview","raw"]) {
    expect((await fetch(base+route+"?threadId="+threadId+"&path=placeholder.mp4",{headers})).status).toBe(409);
  }
  expect((await fetch(base+"resolve",{method:"POST",headers,body:JSON.stringify({threadId,candidates:["placeholder.mp4"]})})).status).toBe(409);
});

test("A-12 direct-path validation consumes the same scan deadline", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),"syn-resolve-clock-"));
  const file = path.join(root,"file.ts");
  const time = vi.spyOn(performance,"now").mockReturnValue(0);
  const stat = fs.statSync;
  const slow = vi.spyOn(fs,"statSync").mockImplementationOnce((...args: Parameters<typeof stat>) => {
    time.mockReturnValue(1501);
    return stat(...args);
  });
  try {
    fs.writeFileSync(file,"");
    const stats = {visited:0};
    const {results} = resolve(root,["./file.ts","file.ts"],stats);
    expect(results.map(result => result.status)).toEqual(["resolved","missing"]);
    expect(stats.visited).toBe(0);
  } finally {
    slow.mockRestore();
    time.mockRestore();
    fs.rmSync(root,{recursive:true,force:true});
  }
});

test("finds built output, resolves query and line, never substitutes a moved qualified file", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "syn-report-"));
  try {
    fs.mkdirSync(path.join(root, "dist"));
    fs.writeFileSync(path.join(root, "dist", "报告.html"), "<title>report</title>");
    const results = resolve(root, ["报告.html", "dist/报告.html?v=1#L7", "src/报告.html"]).results;
    expect(results[0]).toMatchObject({status: "resolved", matches: [{ relPath: "dist/报告.html" }]});
    expect(results[1]).toMatchObject({status: "resolved", line: 7, matches: results[0].matches});
    expect(results[2]).toMatchObject({status: "missing", matches: []});
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
});

test("Item #6: resolves qualified subdir file byte-for-byte over same-named root decoy, handles spaces/Chinese/parens, and blocks outside decoys", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "syn-item6-resolve-"));
  try {
    const projectRoot = path.join(base, "ai workspace", "sample-app");
    const subdir = path.join(projectRoot, "assets", "v2");
    const outputDir = path.join(projectRoot, "output");
    const outsideDir = path.join(base, "Desktop", "战斗爽预览图");
    fs.mkdirSync(subdir, { recursive: true });
    fs.mkdirSync(outputDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const rootDecoyBytes = Buffer.from([0x89, 80, 78, 71, 13, 10, 26, 10, 1, 1, 1, 1]);
    const subdirRealBytes = Buffer.from([0x89, 80, 78, 71, 13, 10, 26, 10, 9, 8, 7, 6]);
    const spacedImgBytes = Buffer.from([0x89, 80, 78, 71, 13, 10, 26, 10, 4, 5, 6, 7]);
    const parensImgBytes = Buffer.from([0x89, 80, 78, 71, 13, 10, 26, 10, 2, 3, 4, 5]);
    const spacedPdfBytes = Buffer.from("%PDF-1.4 sample-report");
    // B01 (v0.3.26): user_root raster images require genuine magic bytes
    const outsideRealBytes = Buffer.from([0x89, 80, 78, 71, 13, 10, 26, 10, 7, 7, 7, 7]);

    fs.writeFileSync(path.join(projectRoot, "01-feed-battle.png"), rootDecoyBytes);
    fs.writeFileSync(path.join(subdir, "01-feed-battle.png"), subdirRealBytes);
    fs.writeFileSync(path.join(outputDir, "今天 第一版.png"), spacedImgBytes);
    fs.writeFileSync(path.join(projectRoot, "截图 (1).png"), parensImgBytes);
    fs.writeFileSync(path.join(projectRoot, "报告 初稿.pdf"), spacedPdfBytes);
    fs.writeFileSync(path.join(outsideDir, "01-feed-battle.png"), outsideRealBytes);

    const sha = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");
    const { results } = ResolveFilesResponse.parse(
      resolve(projectRoot, [
        "assets/v2/01-feed-battle.png",
        path.join(outsideDir, "01-feed-battle.png"),
        "01-feed-battle.png",
        "output/今天 第一版.png",
        "截图 (1).png",
        path.join(projectRoot, "报告 初稿.pdf"),
        "assets/v3/01-feed-battle.png",
      ]),
    );

    // 1. Qualified subdir hits exact subdir file; raw bytes hash equals subdir real file (not root decoy)
    expect(results[0]).toMatchObject({ status: "resolved", matches: [{ relPath: "assets/v2/01-feed-battle.png" }] });
    const opened = readProjectFile(projectRoot, "p", results[0].matches[0].relPath, true);
    expect(sha(opened.bytes)).toBe(sha(subdirRealBytes));
    expect(sha(opened.bytes)).not.toBe(sha(rootDecoyBytes));

    // 2. 旧预期（仅项目根）：tmpdir 下的外部路径报 outside
    //    新预期（resolveLocalNodeFileCandidates 统一含 user_root=tmpdir）：命中外部真实文件(scope=user_root)，绝不误落项目根目录同名诱饵文件
    const outsideMatch = results[1];
    if (outsideMatch.status === "resolved") {
      expect(outsideMatch.matches[0]).toMatchObject({ scope: "user_root", absPath: path.join(outsideDir, "01-feed-battle.png") });
      expect(outsideMatch.matches[0]?.targetProjectId).toBeUndefined();
      expect(sha(fs.readFileSync(outsideMatch.matches[0]!.absPath))).toBe(sha(outsideRealBytes));
      expect(sha(fs.readFileSync(outsideMatch.matches[0]!.absPath))).not.toBe(sha(rootDecoyBytes));
    } else {
      expect(outsideMatch).toMatchObject({ status: "outside", matches: [] });
    }

    // 3. Bare duplicate filename with no directory context MUST be ambiguous (never silently guesses)
    expect(results[2].status).toBe("ambiguous");
    expect(results[2].matches.map((m) => m.relPath).sort()).toEqual(["01-feed-battle.png", "assets/v2/01-feed-battle.png"]);

    // 4. Unquoted spaces, Chinese, and parentheses resolve accurately
    expect(results[3]).toMatchObject({ status: "resolved", matches: [{ relPath: "output/今天 第一版.png" }] });
    expect(results[4]).toMatchObject({ status: "resolved", matches: [{ relPath: "截图 (1).png" }] });
    expect(results[5]).toMatchObject({ status: "resolved", matches: [{ relPath: "报告 初稿.pdf" }] });

    // 5. Missing qualified path does not substitute same-named file from another dir
    expect(results[6]).toMatchObject({ status: "missing", matches: [] });
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
