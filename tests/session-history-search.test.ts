import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SessionHistoryStore, defaultHistoryRoots } from '../src/kernel/sessionHistoryStore';
import { handle } from '../src/kernel/modules/core';

let tmp: string, root: string, store: SessionHistoryStore;
const forbidden = ['auth.json', 'logins.json', 'plugin-auth.json', '.env', '.env.local', 'example.env', 'oauth_tokens.json', 'state.sqlite', 'state.sqlite-wal', 'id_rsa', 'id_ed25519', 'private.pem', 'service.key'];

function write(file: string, text = '洛阳店货位编号 function.call() 100% under_score') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({ type: 'user', itemId: 'u1', cwd: tmp, message: { content: text, model: 'test-model' } }) + '\n',
  );
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'syn-history-'));
  root = path.join(tmp, 'threads');
  fs.mkdirSync(root, { recursive: true });
  store = new SessionHistoryStore(tmp);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

it('never opens credentials or state.sqlite, even beside or inside threads; opens whitelist read-only/no-follow', async () => {
  for (const name of forbidden) for (const dir of [root, path.dirname(root)]) fs.writeFileSync(path.join(dir, name), 'PRIVATE');
  write(path.join(root, 'thread-2026-11-27.jsonl'));
  const open = vi.spyOn(fs, 'openSync'),
    asyncOpen = vi.spyOn(fs.promises, 'open'),
    read = vi.spyOn(fs, 'readFileSync');
  await store.scan();
  const calls = [...open.mock.calls, ...asyncOpen.mock.calls, ...read.mock.calls];
  expect(calls.filter((c) => typeof c[0] === 'string' && forbidden.includes(path.basename(c[0])))).toHaveLength(0);
  expect(open.mock.calls.find((c) => String(c[0]).endsWith('thread-2026-11-27.jsonl'))?.[1]).toBe(
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
  );
  expect(store.search('洛阳').items).toHaveLength(1);
});

it('keeps old rows on ENOENT and EACCES', async () => {
  write(path.join(root, 'thread-good.jsonl'));
  await store.scan();
  const read = vi.spyOn(fs.promises, 'readdir').mockRejectedValue(Object.assign(new Error('denied'), { code: 'EACCES' }));
  await store.scan();
  expect(store.search('货位').items).toHaveLength(1);
  read.mockRestore();
  fs.renameSync(root, root + '-away');
  await store.scan();
  expect(store.search('货位').items).toHaveLength(1);
});

it('uses trigram for 3+ characters, LIKE for short segments and literal wildcards', async () => {
  write(path.join(root, 'thread-good.jsonl'));
  write(path.join(root, 'thread-other.jsonl'), '其他城市 unrelated 1000 underXscore');
  await store.scan();
  for (const query of ['洛阳店', 'function.call()']) {
    const r = store.search(query);
    expect(r.strategy).toBe('fts');
    expect(r.items).toHaveLength(1);
    expect(r.items[0].preview).toContain(query);
  }
  for (const query of ['货位', '洛阳', '洛阳 货位编号', '%', '_']) {
    const r = store.search(query);
    expect(r.strategy).toBe('like');
    expect(r.items).toHaveLength(1);
  }
});

it('redacts before any index write, secures modes and rebuilds after deletion', async () => {
  const secret = 'sk-live-abcdefghijklmnopqrstuvwxyz',
    bearer = 'opaque-super-secret-123456789';
  write(
    path.join(root, 'thread-good.jsonl'),
    `洛阳店 ${secret}\nBearer ${bearer}\npassword=hello-world\nghp_abcdefghijklmnopqrstuvwxyz\neyJabc.def.ghi`,
  );
  await store.scan();
  expect(store.indexPath).toBe(path.join(tmp, 'modules/session-history/index.sqlite'));
  expect(fs.statSync(store.indexPath).mode & 0o777).toBe(0o600);
  expect(fs.statSync(path.dirname(store.indexPath)).mode & 0o777).toBe(0o700);
  const bytes = fs.readFileSync(store.indexPath).toString();
  for (const value of [secret, bearer, 'hello-world', 'ghp_abcdefghijklmnopqrstuvwxyz', 'eyJabc.def.ghi']) {
    expect(bytes).not.toContain(value);
  }
  const first = store.search('洛阳').items;
  expect(first[0].preview).toContain('[REDACTED]');
  fs.unlinkSync(store.indexPath);
  await store.scan();
  expect(store.search('洛阳').items).toEqual(first);
});

it('skips symlink files and roots, supports incremental updates and only exposes syn threads root', async () => {
  write(path.join(tmp, 'outside.jsonl'));
  fs.symlinkSync(path.join(tmp, 'outside.jsonl'), path.join(root, 'thread-link.jsonl'));
  await store.scan();
  expect(store.search().items).toHaveLength(0);
  write(path.join(root, 'thread-good.jsonl'));
  await store.scan();
  const open = vi.spyOn(fs, 'openSync');
  await store.scan();
  expect(open.mock.calls.some((c) => String(c[0]).endsWith('thread-good.jsonl'))).toBe(false);
  open.mockRestore();
  write(path.join(root, 'thread-good.jsonl'), '更改后的洛阳记录');
  await store.scan();
  expect(store.search('更改后').items).toHaveLength(1);
  expect(defaultHistoryRoots(tmp)).toEqual([{ source: 'syn', path: path.join(tmp, 'threads') }]);
});

it('syn backend enforces resume boundary and summary restore', async () => {
  write(path.join(root, 'thread1.jsonl'));
  await store.scan();
  const hit = store.search().items[0];
  const ctx: any = {
    dir: tmp,
    db: {
      thread: () => ({ threadId: 'thread1' }),
      project: () => ({ cwd: tmp }),
      threads: () => [],
      update: (_id: string, p: any) => ({ threadId: 'new', ...p }),
    },
    updateThread: vi.fn(() => ({ threadId: 'thread1', archived: false })),
    engine: { meta: { thread: (x: any) => x } },
    bus: { emit: vi.fn() },
  };
  const dispatch = vi.fn(async () => ({ threadId: 'new' }));
  const req: any = {
    section: 'session-history',
    id: hit.id,
    action: 'restore',
    method: 'POST',
    url: new URL('http://localhost/api/session-history'),
    data: { mode: 'resume', projectId: 'p', entryId: 'codex' },
    headers: {},
    dispatch,
  };
  expect((await handle(ctx, req)).threadId).toBe('thread1');
  req.data.mode = 'summary';
  await handle(ctx, req);
  expect(dispatch).toHaveBeenLastCalledWith(
    expect.any(URL),
    'POST',
    expect.objectContaining({ bootstrapContext: expect.stringContaining('洛阳店') }),
    {},
  );
});

it('retires SessionHistoryDrawer component in v0.2.9 while keeping backend restore boundary', () => {
  expect(fs.existsSync(path.resolve('src/renderer/components/SessionHistoryDrawer.tsx'))).toBe(false);
});

it('rejects nested directories, unrelated files and directory symlinks before opening', async () => {
  write(path.join(root, 'sub', 'nested.jsonl'));
  fs.writeFileSync(path.join(root, 'not-jsonl.txt'), 'ignored');
  write(path.join(tmp, 'outside', 'thread-ext.jsonl'));
  fs.symlinkSync(path.join(tmp, 'outside'), path.join(root, 'linked'));
  const open = vi.spyOn(fs, 'openSync');
  await store.scan();
  expect(store.search().items).toHaveLength(0);
  expect(open.mock.calls.some((c) => String(c[0]).endsWith('.jsonl'))).toBe(false);
});

it('indexes syn dataDir whose path contains oauth, token, secret, or sk-prefix', async () => {
  const specialDataDir = path.join(tmp, 'oauth-demo/token-meter/secret-notes');
  const specialThreads = path.join(specialDataDir, 'threads');
  write(path.join(specialThreads, 'thread-secret.jsonl'), '讨论 sk-proj-notes 目录和 oauth 流程');
  const specialStore = new SessionHistoryStore(specialDataDir);
  await specialStore.scan();
  const hits = specialStore.search('sk-proj-notes').items;
  expect(hits).toHaveLength(1);
  expect(hits[0].preview).toContain('sk-proj-notes');
});
