import {DatabaseSync} from "node:sqlite";
import {execFileSync} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {createHash, randomUUID} from "node:crypto";
import {expect,it,onTestFinished} from "vitest";
import {fixture} from "./kernelFixture";
import {promptImages} from "../src/kernel/filePreview";

it("uses attachment magic, transport support and independent byte and item limits",()=>{
  const root = fs.mkdtempSync(path.join(os.tmpdir(),"prompt-images-"));
  onTestFinished(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.mkdirSync(path.join(root,".syn/attachments"),{recursive:true});
  function file(data:Buffer) {
    const relPath = ".syn/attachments/"+randomUUID()+"-image.png";
    fs.writeFileSync(path.join(root,relPath),data);
    return {relPath};
  }
  const pngBytes = (size = 33) => {
    const bytes = Buffer.alloc(size);
    Buffer.from("89504e470d0a1a0a","hex").copy(bytes);
    bytes.writeUInt32BE(13,8);
    bytes.write("IHDR",12,"latin1");
    bytes.writeUInt32BE(1,16);
    bytes.writeUInt32BE(1,20);
    bytes.write("IEND",size-4,"latin1");
    return bytes;
  };
  const gifBytes = () => {
    const bytes = Buffer.alloc(10);
    bytes.write("GIF89a",0,"latin1");
    bytes.writeUInt16LE(1,6);
    bytes.writeUInt16LE(1,8);
    return bytes;
  };
  const png = pngBytes();
  const normal=file(png), gif=file(gifBytes()), svg=file(Buffer.from("<svg/>"));
  expect(promptImages(root,[normal,gif,svg],true).map(b=>b.mimeType)).toEqual(["image/png","image/gif"]);
  expect(promptImages(root,[gif],false)).toEqual([]);
  const linked = file(png);
  fs.unlinkSync(path.join(root,linked.relPath));
  fs.symlinkSync(path.join(root,normal.relPath),path.join(root,linked.relPath));
  expect(promptImages(root,[linked,{relPath:"../image.png"}],true)).toEqual([]);
  expect(promptImages(root,Array(5).fill(normal),true)).toHaveLength(4);
  const sized=(size:number)=>file(pngBytes(size));
  expect(promptImages(root,[sized(3.5*1024*1024+1)],true)).toEqual([]);
  const large=sized(3.5*1024*1024);
  expect(promptImages(root,Array(4).fill(large),true)).toHaveLength(3);
});

it("retries image refusal once on the same ACP session and turn without persisting image bytes",async()=>{
  const f=await fixture();
  fs.writeFileSync(path.join(f.root,"image-capable"),"1");
  const {threadId,projectId}=await f.thread();
  const data=(()=>{const b=Buffer.alloc(33);Buffer.from("89504e470d0a1a0a","hex").copy(b);b.writeUInt32BE(13,8);b.write("IHDR",12,"latin1");b.writeUInt32BE(1,16);b.writeUInt32BE(1,20);b.write("IEND",29,"latin1");return b.toString("base64");})();
  const attachment=await f.client.uploadAttachment(projectId,{threadId,fileName:"a.png",mimeType:"image/png",contentBase64:data});
  const {rpcFailure} = await import("../src/kernel/acpRpc");
  const diagnostic=rpcFailure("session/prompt",{code:-32600,data:{message:"unsupported image "+data}});
  expect(diagnostic.message).not.toContain(data);
  const requestId=randomUUID();
  await f.client.sendMessage(threadId,{text:"vision-refusal",attachments:[attachment],requestId});
  const detail=await f.done(threadId);
  const prompts=f.calls().filter(c=>c.method==="session/prompt").map(c=>c.params);
  expect(prompts).toHaveLength(2);
  expect(prompts[0].prompt.map((b:{type:string})=>b.type)).toEqual(["text","image"]);
  expect(prompts[1]).toMatchObject({sessionId:prompts[0].sessionId,prompt:[{type:"text",text:expect.stringContaining(attachment.relPath)}]});
  expect(prompts[1]._meta?.turnId).toBe(prompts[0]._meta?.turnId);
  expect(prompts[1]._meta?.callId).not.toBe(prompts[0]._meta?.callId);
  expect(detail.items.filter(i=>i.type==="user")).toHaveLength(1);
  expect(detail.items.find(i=>i.type==="user")).toMatchObject({itemId:requestId,attachments:[attachment]});
  const answers = detail.items.filter(i=>i.type==="assistant").map(i=>i.text).join("");
  expect(answers).toContain("answer ");
  expect(answers).not.toContain("检测到 ACP 历史重放");
  expect(detail.items.filter(i=>i.type==="system_error")).toMatchObject([{message:expect.stringContaining("已改为发送图片路径")}]);
  const db = new DatabaseSync(path.join(f.dataDir,"kernel.sqlite"), {readOnly:true});
  try { expect(db.prepare("SELECT COUNT(*) AS n FROM idempotency_requests WHERE thread_id=?").get(threadId)?.n).toBe(1); }
  finally { db.close(); }
  expect(JSON.stringify(detail)).not.toContain(data);
  expect(fs.readFileSync(path.join(f.dataDir,"threads",threadId+".jsonl"),"utf8")).not.toContain(data);
});

it("accepts allowed attachment punctuation and an empty name while rejecting traversal and controls",async()=>{
  const f=await fixture(), project=await f.project();
  const upload=(fileName:string)=>f.client.uploadAttachment(project.projectId,{fileName,contentBase64:"eA=="});
  expect((await upload("@a+[b]#,~.png")).relPath).toMatch(/-@a\+\[b\]#,~\.png$/);
  expect((await upload("")).relPath).toMatch(/-attachment$/);
  for (const name of ["../a","a:b","a/b","a\\b","a\n","\u0000"]) await expect(upload(name)).rejects.toThrow();
});

it("Item #6: project assistant with useWorktree=true syncs first-turn uploaded attachment into new worktree byte-for-byte, and rejects send when source attachment is missing", async () => {
  const f = await fixture();
  const repoCwd = path.join(f.root, "wt-assistant-repo");
  fs.mkdirSync(repoCwd, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repoCwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "Demo User");
  git("config", "user.email", "demo@example.test");
  fs.writeFileSync(path.join(repoCwd, "README.md"), "# sample-app\n");
  git("add", ".");
  git("commit", "-m", "initial");

  const project = await f.client.createProject({ name: "sample-app", cwd: repoCwd });
  const bot = await f.client.createBot({
    name: "项目助手-Worktree",
    mode: "persistent",
    entryId: "mock",
    projectId: project.projectId,
    useWorktree: true,
    recipeContent: "# 项目助手\n",
  });
  expect(bot.activeThreadId ?? null).toBeNull();

  // Construct distinct valid PNG bytes
  const originalBytes = Buffer.alloc(48);
  Buffer.from("89504e470d0a1a0a", "hex").copy(originalBytes);
  originalBytes.writeUInt32BE(13, 8);
  originalBytes.write("IHDR", 12, "latin1");
  originalBytes.writeUInt32BE(2, 16);
  originalBytes.writeUInt32BE(2, 20);
  originalBytes.write("WT_SYNC_OK", 28, "latin1");
  originalBytes.write("IEND", 44, "latin1");
  const expectedSha = createHash("sha256").update(originalBytes).digest("hex");

  // 1. Upload before active thread exists (lands in main project .syn/attachments/)
  const uploaded = await f.client.uploadAttachment(project.projectId, {
    fileName: "首句附件.png",
    mimeType: "image/png",
    contentBase64: originalBytes.toString("base64"),
  });
  expect(fs.existsSync(path.join(repoCwd, uploaded.relPath))).toBe(true);

  // Send first message -> creates new thread + worktree -> must auto-sync attachment into worktree!
  const sent = await f.client.sendBotMessage(bot.botId, {
    text: "plain",
    attachments: [{ relPath: uploaded.relPath, name: "首句附件.png", mimeType: "image/png", sizeBytes: uploaded.sizeBytes }],
    requestId: randomUUID(),
  });
  await f.done(sent.thread.threadId);

  const snap = await f.client.snapshot();
  const createdThread = snap.threads.find((t) => t.threadId === sent.thread.threadId);
  expect(createdThread?.worktree?.status).toBe("active");
  const wtFile = path.join(createdThread!.worktree!.path, uploaded.relPath);
  expect(fs.existsSync(wtFile)).toBe(true);
  expect(createHash("sha256").update(fs.readFileSync(wtFile)).digest("hex")).toBe(expectedSha);

  // Reading via HTTP raw API with threadId must return byte-for-byte identical original
  const raw = await f.client.getFileRaw(project.projectId, uploaded.relPath, undefined, sent.thread.threadId);
  expect(createHash("sha256").update(Buffer.from(raw.data)).digest("hex")).toBe(expectedSha);

  // 2. If source attachment file is missing on disk before first send -> MUST reject send!
  await f.client.resetBot(bot.botId, { clearPrevious: true });
  const uploadedMissing = await f.client.uploadAttachment(project.projectId, {
    fileName: "缺失原件.png",
    mimeType: "image/png",
    contentBase64: originalBytes.toString("base64"),
  });
  fs.unlinkSync(path.join(repoCwd, uploadedMissing.relPath));

  await expect(
    f.client.sendBotMessage(bot.botId, {
      text: "plain",
      attachments: [{ relPath: uploadedMissing.relPath, name: "缺失原件.png", mimeType: "image/png", sizeBytes: uploadedMissing.sizeBytes }],
      requestId: randomUUID(),
    }),
  ).rejects.toMatchObject({ status: expect.any(Number) });
});

it("Astra 6.3: project assistant continues sending new attachments in the same process after worktree merge+cleanup, and preserves conflicting same-path worktree bytes", async () => {
  const f = await fixture();
  const repoCwd = path.join(f.root, "wt-astra63-repo");
  fs.mkdirSync(repoCwd, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repoCwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "Demo User");
  git("config", "user.email", "demo@example.test");
  fs.writeFileSync(path.join(repoCwd, "README.md"), "# sample-app\n");
  git("add", ".");
  git("commit", "-m", "initial");

  const makePng = (tag: string) => {
    const payload = Buffer.from(tag, "utf8");
    const buf = Buffer.alloc(36 + payload.length);
    Buffer.from("89504e470d0a1a0a", "hex").copy(buf, 0);
    buf.writeUInt32BE(13, 8);
    buf.write("IHDR", 12, "latin1");
    buf.writeUInt32BE(2, 16);
    buf.writeUInt32BE(2, 20);
    payload.copy(buf, 29);
    buf.write("IEND", buf.length - 4, "latin1");
    return buf;
  };
  const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

  const project = await f.client.createProject({ name: "sample-app-63", cwd: repoCwd });
  const bot = await f.client.createBot({
    name: "项目助手-63",
    mode: "persistent",
    entryId: "mock",
    projectId: project.projectId,
    useWorktree: true,
    recipeContent: "# 项目助手-63\n",
  });

  // Part A: First turn with attachment A -> creates active worktree
  const attABytes = makePng("ATT-A-FIRST-TURN");
  const attA = await f.client.uploadAttachment(project.projectId, {
    fileName: "att-a.png",
    mimeType: "image/png",
    contentBase64: attABytes.toString("base64"),
  });
  const turn1 = await f.client.sendBotMessage(bot.botId, {
    text: "plain",
    attachments: [{ relPath: attA.relPath, name: "att-a.png", mimeType: "image/png", sizeBytes: attA.sizeBytes }],
    requestId: randomUUID(),
  });
  await f.done(turn1.thread.threadId);

  const snapAfterTurn1 = await f.client.snapshot();
  const activeThread = snapAfterTurn1.threads.find((t) => t.threadId === turn1.thread.threadId)!;
  expect(activeThread.worktree?.status).toBe("active");
  const wtRoot = activeThread.worktree!.path;

  // Part B (6.3 ②): Pre-seed a same-relPath decoy with DIFFERENT bytes inside the active worktree,
  // [旧预期：主仓同名附件静默覆盖 → 新预期：返回 409，磁盘和线程读取均保留工作副本原字节 → 依据：波次 2 包 2A 附件同步冲突保护]
  const realOverwriteBytes = makePng("REAL-MAIN-BYTES-OVERWRITE");
  const fakeDecoyBytes = makePng("FAKE-WORKTREE-DECOY-BYTES");
  const attOverwrite = await f.client.uploadAttachment(project.projectId, {
    fileName: "same-path.png",
    mimeType: "image/png",
    contentBase64: realOverwriteBytes.toString("base64"),
  });
  const wtDecoyPath = path.join(wtRoot, attOverwrite.relPath);
  fs.mkdirSync(path.dirname(wtDecoyPath), { recursive: true });
  fs.writeFileSync(wtDecoyPath, fakeDecoyBytes);
  expect(sha(fs.readFileSync(wtDecoyPath))).toBe(sha(fakeDecoyBytes));

  await expect(f.client.sendBotMessage(bot.botId, {
    text: "plain",
    attachments: [{ relPath: attOverwrite.relPath, name: "same-path.png", mimeType: "image/png", sizeBytes: attOverwrite.sizeBytes }],
    requestId: randomUUID(),
  })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("工作副本附件已修改，已保留原文件") });
  expect(sha(fs.readFileSync(wtDecoyPath))).toBe(sha(fakeDecoyBytes));
  const rawOverwrite = await f.client.getFileRaw(project.projectId, attOverwrite.relPath, undefined, turn1.thread.threadId);
  expect(sha(Buffer.from(rawOverwrite.data))).toBe(sha(fakeDecoyBytes));

  // Part C (6.3 ①): Remove Part B's intentional conflicting decoy so clean merge + cleanup can remove the worktree,
  // then WITHOUT restarting kernel process, send new attachment B -> must succeed & getFileRaw matches byte-for-byte!
  fs.unlinkSync(wtDecoyPath);
  const mergeRes = await f.client.mergeThreadWorktree(turn1.thread.threadId, true);
  expect(mergeRes.ok).toBe(true);
  expect(fs.existsSync(wtRoot)).toBe(false);

  const attBBytes = makePng("ATT-B-POST-MERGE-CLEANUP");
  const attB = await f.client.uploadAttachment(project.projectId, {
    fileName: "att-b.png",
    mimeType: "image/png",
    contentBase64: attBBytes.toString("base64"),
    threadId: turn1.thread.threadId,
  });
  const turn3 = await f.client.sendBotMessage(bot.botId, {
    text: "plain",
    attachments: [{ relPath: attB.relPath, name: "att-b.png", mimeType: "image/png", sizeBytes: attB.sizeBytes }],
    requestId: randomUUID(),
  });
  await f.done(turn3.thread.threadId);

  const rawB = await f.client.getFileRaw(project.projectId, attB.relPath, undefined, turn3.thread.threadId);
  expect(sha(Buffer.from(rawB.data))).toBe(sha(attBBytes));
  // Original attachment A from before merge/cleanup also stays readable byte-for-byte
  const rawA = await f.client.getFileRaw(project.projectId, attA.relPath, undefined, turn1.thread.threadId);
  expect(sha(Buffer.from(rawA.data))).toBe(sha(attABytes));
});

it("Astra R2 #12: refuses with 403 FILE_OUTSIDE_SCOPE when worktree attachment target is a symlink, hardlink (nlink>1), or .syn/attachments is a symlink, leaving victim files intact", async () => {
  const f = await fixture();
  const repoCwd = path.join(f.root, "wt-astra12-repo");
  fs.mkdirSync(repoCwd, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repoCwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "Demo User");
  git("config", "user.email", "demo@example.test");
  fs.writeFileSync(path.join(repoCwd, "README.md"), "# sample-app\n");
  git("add", ".");
  git("commit", "-m", "initial");

  const makePng = (tag: string) => {
    const payload = Buffer.from(tag, "utf8");
    const buf = Buffer.alloc(36 + payload.length);
    Buffer.from("89504e470d0a1a0a", "hex").copy(buf, 0);
    buf.writeUInt32BE(13, 8);
    buf.write("IHDR", 12, "latin1");
    buf.writeUInt32BE(2, 16);
    buf.writeUInt32BE(2, 20);
    payload.copy(buf, 29);
    buf.write("IEND", buf.length - 4, "latin1");
    return buf;
  };

  const project = await f.client.createProject({ name: "sample-app-12", cwd: repoCwd });
  const bot = await f.client.createBot({
    name: "项目助手-12",
    mode: "persistent",
    entryId: "mock",
    projectId: project.projectId,
    useWorktree: true,
    recipeContent: "# 项目助手-12\n\n- 角色标识：`[syn-role:project-assistant]`\n",
  });

  // Start first turn to create active worktree
  const turn1 = await f.client.sendBotMessage(bot.botId, { text: "plain", requestId: randomUUID() });
  await f.done(turn1.thread.threadId);
  const snap = await f.client.snapshot();
  const wtRoot = snap.threads.find((t) => t.threadId === turn1.thread.threadId)!.worktree!.path;
  const wtAttDir = path.join(wtRoot, ".syn", "attachments");
  fs.mkdirSync(wtAttDir, { recursive: true });

  // Case 1: Worktree attachment path is a SYMLINK pointing to another normal file `victim.txt` inside the worktree
  const victimSymlinkPath = path.join(wtRoot, "victim.txt");
  const victimSymlinkOriginal = "VICTIM_SYMLINK_CONTENT_MUST_NOT_CHANGE";
  fs.writeFileSync(victimSymlinkPath, victimSymlinkOriginal);

  const mainAtt1 = await f.client.uploadAttachment(project.projectId, {
    fileName: "sym-target.png",
    mimeType: "image/png",
    contentBase64: makePng("MAIN-BYTES-SYMLINK-CASE").toString("base64"),
  });
  const wtSymTarget = path.join(wtRoot, mainAtt1.relPath);
  fs.symlinkSync(victimSymlinkPath, wtSymTarget);

  await expect(
    f.client.sendBotMessage(bot.botId, {
      text: "plain",
      attachments: [{ relPath: mainAtt1.relPath, name: "sym-target.png", mimeType: "image/png", sizeBytes: mainAtt1.sizeBytes }],
      requestId: randomUUID(),
    }),
  ).rejects.toMatchObject({ status: 403, code: "FILE_OUTSIDE_SCOPE" });
  expect(fs.readFileSync(victimSymlinkPath, "utf8")).toBe(victimSymlinkOriginal);
  fs.unlinkSync(wtSymTarget);

  // Case 2: Worktree attachment path is a HARDLINK (nlink > 1) sharing inode with `victim-hard.txt` inside the worktree
  const victimHardPath = path.join(wtRoot, "victim-hard.txt");
  const victimHardOriginal = "VICTIM_HARDLINK_CONTENT_MUST_NOT_CHANGE";
  fs.writeFileSync(victimHardPath, victimHardOriginal);

  const mainAtt2 = await f.client.uploadAttachment(project.projectId, {
    fileName: "hard-target.png",
    mimeType: "image/png",
    contentBase64: makePng("MAIN-BYTES-HARDLINK-CASE").toString("base64"),
  });
  const wtHardTarget = path.join(wtRoot, mainAtt2.relPath);
  fs.linkSync(victimHardPath, wtHardTarget);
  expect(fs.lstatSync(wtHardTarget).nlink).toBeGreaterThan(1);

  await expect(
    f.client.sendBotMessage(bot.botId, {
      text: "plain",
      attachments: [{ relPath: mainAtt2.relPath, name: "hard-target.png", mimeType: "image/png", sizeBytes: mainAtt2.sizeBytes }],
      requestId: randomUUID(),
    }),
  ).rejects.toMatchObject({ status: 403, code: "FILE_OUTSIDE_SCOPE" });
  expect(fs.readFileSync(victimHardPath, "utf8")).toBe(victimHardOriginal);
  fs.unlinkSync(wtHardTarget);

  // Case 3: `.syn/attachments` directory itself inside the worktree is a SYMLINK
  const victimDir = path.join(wtRoot, "victim-dir");
  fs.mkdirSync(victimDir, { recursive: true });
  const victimDirFile = path.join(victimDir, "keep.txt");
  fs.writeFileSync(victimDirFile, "KEEP_DIR_INTACT");
  fs.rmSync(wtAttDir, { recursive: true, force: true });
  fs.symlinkSync(victimDir, wtAttDir, "dir");

  const mainAtt3 = await f.client.uploadAttachment(project.projectId, {
    fileName: "dir-sym.png",
    mimeType: "image/png",
    contentBase64: makePng("MAIN-BYTES-DIR-SYMLINK").toString("base64"),
  });

  await expect(
    f.client.sendBotMessage(bot.botId, {
      text: "plain",
      attachments: [{ relPath: mainAtt3.relPath, name: "dir-sym.png", mimeType: "image/png", sizeBytes: mainAtt3.sizeBytes }],
      requestId: randomUUID(),
    }),
  ).rejects.toMatchObject({ status: 403, code: "FILE_OUTSIDE_SCOPE" });
  expect(fs.readFileSync(victimDirFile, "utf8")).toBe("KEEP_DIR_INTACT");
  expect(fs.readdirSync(victimDir)).toEqual(["keep.txt"]);
});
