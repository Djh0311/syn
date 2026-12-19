import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

import { VERSION_BUNDLE_FILES } from '../src/shared/selfUpgrade';

let tempHome: string;
let dir: string;
const file = (name: string) => path.join(dir, name);
const marker = 'SENSITIVE_BODY_MARKER';
const secret = 'sk-test-secret-1234567890abcdef12345678';
beforeEach(() => {
  tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-c-probes-'));
  dir = path.join(tempHome, '0.2.1');
  fs.mkdirSync(dir);
});
afterEach(() => fs.rmSync(tempHome, { recursive: true, force: true }));

function run(probe: string, status: number, ...args: string[]) {
  const proc = spawnSync(process.execPath, [`probes/v021/${probe}.mjs`, '--dir', dir, ...args], { encoding: 'utf8', env: { ...process.env, HOME: tempHome } });
  expect(proc.error).toBeUndefined();
  expect(proc.stdout + proc.stderr).not.toContain(secret);
  expect(proc.stdout + proc.stderr).not.toContain(marker);
  expect(proc.status).toBe(status);
  const json = JSON.parse(proc.stdout);
  expect(json).toMatchObject({ ok: status === 0, dir });
  return json;
}

const manifestPath = () => file('manifest.json');
const verify = (status: number) => run('verify-manifest', status);
describe('release manifest', () => {
  beforeEach(() => {
    const files = Object.fromEntries(VERSION_BUNDLE_FILES.map(name => {
      fs.writeFileSync(file(name), name);
      return [name, { size: Buffer.byteLength(name), sha256: createHash('sha256').update(name).digest('hex') }];
    }));
    fs.writeFileSync(manifestPath(), JSON.stringify({ version: '0.2.1', stagedAt: '2026-11-28T00:00:00Z', files }));
  });
  it('C-17: verifies the production bundle contract', () => {
    expect(verify(0)).toMatchObject({ checked: 5, version: '0.2.1', expectedVersion: '0.2.1', mismatches: [], missing: [], extra: [] });
  });
  it('C-17: rejects a matching one-file manifest and directory', () => {
    const manifest = JSON.parse(fs.readFileSync(manifestPath(), 'utf8'));
    const missing = VERSION_BUNDLE_FILES.filter(name => name !== 'kernel.cjs');
    for (const name of missing) {
      delete manifest.files[name];
      fs.unlinkSync(file(name));
    }
    fs.writeFileSync(manifestPath(), JSON.stringify(manifest));
    expect(verify(1)).toMatchObject({ checked: 1, missing });
  });
  it('C-17: rejects a manifest for another version', () => {
    const manifest = JSON.parse(fs.readFileSync(manifestPath(), 'utf8'));
    fs.writeFileSync(manifestPath(), JSON.stringify({ ...manifest, version: '0.2.0' }));
    expect(verify(1)).toMatchObject({ version: '0.2.0', expectedVersion: '0.2.1', error: 'version_mismatch' });
  });
  it('C-17: accepts an explicit expected version for stage-x', () => {
    const stage = path.join(tempHome, 'stage-x');
    fs.renameSync(dir, stage);
    dir = stage;
    expect(run('verify-manifest', 0, '--expect-version', '0.2.1')).toMatchObject({ checked: 5, expectedVersion: '0.2.1' });
  });
  it('C-17: rejects unknown manifest keys', () => {
    const manifest = JSON.parse(fs.readFileSync(manifestPath(), 'utf8'));
    manifest.files['foo.cjs'] = manifest.files['kernel.cjs'];
    fs.writeFileSync(manifestPath(), JSON.stringify(manifest));
    expect(verify(1).error).toBe('invalid_manifest_entry');
  });
  it.each([['tamper.cjs', 'sha256_mismatch'], ['x', 'size_mismatch']])('reports changed bytes %s', (bytes, reason) => {
    fs.writeFileSync(file('kernel.cjs'), bytes);
    const { mismatches } = verify(1);
    expect(mismatches).toHaveLength(1);
    expect(mismatches[0]).toMatchObject({ file: 'kernel.cjs', reason, actualSize: bytes.length, expectedSize: 10,
      actualSha256: createHash('sha256').update(bytes).digest('hex') });
  });
  it('reports a missing file and a nested extra file', () => {
    fs.unlinkSync(file('bridge.cjs'));
    expect(verify(1).missing).toEqual(['bridge.cjs']);
    fs.writeFileSync(file('bridge.cjs'), 'bridge.cjs');
    fs.mkdirSync(file('dist/main'), { recursive: true });
    fs.writeFileSync(file('dist/main/bridge.cjs'), 'extra');
    expect(verify(1).extra).toEqual(['dist/main/bridge.cjs']);
  });
  it('refuses a symlink including one pointing to matching bytes', () => {
    fs.renameSync(file('bridge.cjs'), file('copy'));
    fs.symlinkSync('copy', file('bridge.cjs'));
    expect(verify(1).mismatches[0]).toMatchObject({ file: 'bridge.cjs', reason: 'symlink', actualSha256: null });
  });
  it.each(['missing', 'malformed', 'symlink', 'traversal', 'empty', 'size', 'digest'])('rejects %s manifest', kind => {
    const manifest = JSON.parse(fs.readFileSync(manifestPath(), 'utf8'));
    if (kind === 'missing') fs.unlinkSync(manifestPath());
    else if (kind === 'malformed') fs.writeFileSync(manifestPath(), '{');
    else if (kind === 'symlink') {
      fs.renameSync(manifestPath(), file('copy'));
      fs.symlinkSync('copy', manifestPath());
    } else {
      if (kind === 'traversal') manifest.files['../escape'] = manifest.files['syn.cjs'];
      if (kind === 'empty') manifest.files = {};
      if (kind === 'size') manifest.files['syn.cjs'].size = 0;
      if (kind === 'digest') manifest.files['syn.cjs'].sha256 = 'F'.repeat(64);
      fs.writeFileSync(manifestPath(), JSON.stringify(manifest));
    }
    expect(verify(1).error).toBeTruthy();
  });
});

const scan = (status: number, ...args: string[]) => run('transcript-double-scan', status, ...args);
const assistant = (text: string, itemId?: string) => ({ type: 'assistant', text, itemId });
function transcript(...items: object[]) {
  fs.writeFileSync(file('thread.jsonl'), items.map(item => JSON.stringify(item)).join('\n') + '\n');
}
describe('final transcript items', () => {
  it('C-19: a valid JSON tail without LF is uncommitted', () => {
    transcript(assistant('Finished', 'a'));
    fs.appendFileSync(file('thread.jsonl'), JSON.stringify(assistant('ABCDABCD', 'a')));
    expect(scan(0)).toMatchObject({ skippedLines: 1, assistantMessagesScanned: 1, hits: [] });
  });
  it('C-19: an untyped update cannot overwrite a valid snapshot', () => {
    transcript(assistant('ABCDABCD', 'a'), { itemId: 'a' });
    expect(scan(1)).toMatchObject({ skippedLines: 1, assistantMessagesScanned: 1, exactDuplicates: 1,
      hits: [{ itemId: 'a', pattern: 'intra_message' }] });
  });
  it('preserves first-seen order across late updates and user turns', () => {
    transcript({ ...assistant('xxxxxxxx', 'a'), status: 'streaming' }, { type: 'user', text: '继续' },
      assistant('已完成。', 'b'), { ...assistant('已完成。', 'a'), status: 'completed' });
    fs.appendFileSync(file('thread.jsonl'), '\n{"text":"' + secret);
    fs.symlinkSync('thread.jsonl', file('alias.jsonl'));
    fs.writeFileSync(file('other.txt'), '{}');
    expect(scan(0)).toMatchObject({ filesScanned: 1, assistantMessagesScanned: 2, skippedLines: 2,
      exactDuplicates: 0, normalizedDuplicates: 0, hits: [] });
  });
  it.each([['Hello world!Hello world!', 'exact'], ['Hello world!\n\nHello  world!', 'normalized']])(
    'finds a doubled message %s', (raw, matchType) => {
      transcript(assistant(raw, 'item'));
      expect(scan(1)).toMatchObject({ exactDuplicates: Number(matchType === 'exact'),
        normalizedDuplicates: Number(matchType === 'normalized'), hits: [{ pattern: 'intra_message', matchType }] });
    });
  it('counts consecutive messages including ID-less lines, respecting user boundaries', () => {
    transcript(assistant('A reply'), { type: 'thought' }, { role: 'assistant', content: 'A reply' },
      assistant('A  reply'), { role: 'user' }, assistant('A reply'));
    expect(scan(1)).toMatchObject({ exactDuplicates: 1, normalizedDuplicates: 1, hits: [
      { index: 2, pattern: 'consecutive_assistant', matchType: 'exact' },
      { index: 3, pattern: 'consecutive_assistant', matchType: 'normalized' }] });
  });
  it('uses the item timestamp first and file mtime as fallback, including the boundary', () => {
    const since = '2026-11-28T00:00:00Z';
    const duplicate = assistant('ABCDABCD');
    transcript({ ...duplicate, createdAt: '2026-11-27T23:59:59Z' });
    fs.utimesSync(file('thread.jsonl'), new Date(since), new Date(since));
    expect(scan(0, '--since', since).assistantMessagesScanned).toBe(0);
    for (const item of [duplicate, { ...duplicate, createdAt: since }, { ...duplicate, createdAt: '2026-11-29T00:00:00Z' }]) {
      transcript(item);
      fs.utimesSync(file('thread.jsonl'), new Date(since), new Date(since));
      expect(scan(1, '--since', since)).toMatchObject({ since, exactDuplicates: 1, assistantMessagesScanned: 1 });
    }
  });
  it.each(['nonsense', '11/28/2026', '2026-02-30T00:00:00Z'])('rejects invalid since %s', value => {
    expect(scan(1, '--since', value).error).toBe('invalid_since');
  });
  it('only emits the permitted hit metadata', () => {
    const raw = (marker + secret).repeat(2);
    transcript(assistant(raw, 'private'));
    expect(scan(1).hits).toEqual([{ threadId: 'thread', itemId: 'private', index: 0, matchType: 'exact',
      pattern: 'intra_message', length: raw.length, normalizedLength: raw.length, createdAt: null }]);
  });
});
