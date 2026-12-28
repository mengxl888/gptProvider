import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { Store } from '../src/store.js';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-durability-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('Store maintains store.json.bak and recovers automatically when store.json is zero-byte after a hard reboot', (t) => {
  const dir = tempDir(t);
  const s1 = new Store(dir);
  const token = s1.data.adminToken;
  s1.upsertAccount({ id: 'acc-1', email: 'a@example.invalid', status: 'ready' });
  s1.createApiKey({ name: 'K1', channel: 'codex' });
  // One more save ensures store.json.bak contains the latest account + key snapshot
  s1.save();

  const file = path.join(dir, 'store.json');
  const bak = path.join(dir, 'store.json.bak');
  assert.equal(fs.existsSync(bak), true);

  // Simulate XFS power-loss zero-byte truncation on store.json
  fs.writeFileSync(file, '');
  assert.equal(fs.statSync(file).size, 0);

  const s2 = new Store(dir);
  assert.equal(s2.data.adminToken, token);
  assert.equal(s2.data.accounts.length, 1);
  assert.equal(s2.data.accounts[0].email, 'a@example.invalid');
  assert.equal(s2.data.apiKeys.length, 1);
  assert.equal(s2.data.apiKeys[0].name, 'K1');
  assert.ok(fs.statSync(file).size > 0, 'recovered store.json is rewritten durably');
});

test('Store recovers from store.json.bak when store.json has truncated non-empty JSON without clobbering .bak', (t) => {
  const dir = tempDir(t);
  const s1 = new Store(dir);
  const token = s1.data.adminToken;
  s1.upsertAccount({ id: 'acc-2', email: 'b@example.invalid', status: 'ready' });
  s1.save();

  const file = path.join(dir, 'store.json');
  const bak = path.join(dir, 'store.json.bak');
  fs.writeFileSync(file, '{"adminToken":"partial-corrupt');

  const s2 = new Store(dir);
  assert.equal(s2.data.adminToken, token);
  assert.equal(s2.data.accounts[0].id, 'acc-2');
  const corruptFiles = fs.readdirSync(dir).filter((f) => f.startsWith('store.json.corrupt.'));
  assert.equal(corruptFiles.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(bak, 'utf8')).adminToken, token, 'store.json.bak remains valid JSON');
});

test('Store falls back to store.json.tmp when .bak is absent and tolerates UTF-8 BOM', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'store.json');
  const tmp = path.join(dir, 'store.json.tmp');
  fs.writeFileSync(file, '');
  fs.writeFileSync(tmp, JSON.stringify({ adminToken: 'adm-from-tmp', accounts: [{ id: 'a1' }] }));

  const recovered = new Store(dir);
  assert.equal(recovered.data.adminToken, 'adm-from-tmp');
  assert.equal(recovered.data.accounts.length, 1);

  // UTF-8 BOM in store.json is accepted cleanly
  const dirBom = tempDir(t);
  fs.writeFileSync(path.join(dirBom, 'store.json'), `\uFEFF${JSON.stringify({ adminToken: 'adm-bom' })}`);
  const fromBom = new Store(dirBom);
  assert.equal(fromBom.data.adminToken, 'adm-bom');

  // Empty store.json with no backup surfaces a clear error
  const dirEmpty = tempDir(t);
  fs.writeFileSync(path.join(dirEmpty, 'store.json'), '');
  assert.throws(() => new Store(dirEmpty), /文件为空或 JSON 损坏/);
});
