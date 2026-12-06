import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from '../server/app.js';

test('a busy port is reported, not thrown as a crash', async () => {
  const A = await createServer({ dbFile: ':memory:', demo: false, noScheduler: true, secret: 'x1' });
  const B = await createServer({ dbFile: ':memory:', demo: false, noScheduler: true, secret: 'x2' });
  await A.app.listen(0, '127.0.0.1');
  const busy = A.app.server.address().port;
  await assert.rejects(B.app.listen(busy, '127.0.0.1'), (e) => e.code === 'EADDRINUSE');
  await B.app.listen(0, '127.0.0.1'); // and the same App can then listen elsewhere
  await A.stop?.(); await B.stop?.();
});

test('the downloaded backup carries no signing key and no ngrok token', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hadir-bk-'));
  const A = await createServer({ dbFile: ':memory:', demo: false, noScheduler: true, secret: 'secret-in-memory', backupDir: dir });
  await A.app.listen(0, '127.0.0.1');
  try {
  const base = `http://127.0.0.1:${A.app.server.address().port}`;
  const reg = await (await fetch(base + '/api/auth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'o@example.org', full_name: 'Owner', password: 'Quiet-river-77' }) })).json();
  A.db.kvSet('secret', 'THE-SIGNING-KEY'); A.db.kvSet('ngrok_token', 'NGROK-TOKEN-VALUE-123456');
  const r = await fetch(base + '/api/export/backup', { headers: { Authorization: `Bearer ${reg.token}` } });
  assert.equal(r.status, 200);
  const f = path.join(dir, 'dl.db'); fs.writeFileSync(f, Buffer.from(await r.arrayBuffer()));
  const raw = fs.readFileSync(f).toString('latin1');
  assert.ok(!raw.includes('THE-SIGNING-KEY') && !raw.includes('NGROK-TOKEN-VALUE'));
  const chk = new DatabaseSync(f, { readOnly: true });
  try { assert.equal(chk.prepare("SELECT COUNT(*) AS n FROM kv WHERE key IN ('secret','ngrok_token')").get().n, 0); } finally { chk.close(); }
  } finally { await A.stop?.(); }
});

test('the student link retries after a network failure but never after a wrong token', async () => {
  const A = await createServer({ dbFile: ':memory:', demo: false, noScheduler: true, secret: 'x3', desktop: true });
  const t = A.tunnel;
  t.wanted = true; t.error = 'dial tcp: no such host';
  t.retry(); assert.ok(t.retryTimer, 'should schedule a retry');
  clearTimeout(t.retryTimer); t.retryTimer = null;
  t.error = 'ERR_NGROK_105 authentication failed';
  t.retry(); assert.equal(t.retryTimer, null);
  t.wanted = true; t.error = 'offline'; t.retry(); t.stop(); // stopping cancels a pending retry
  assert.equal(t.wanted, false);
  await A.stop?.();
});

test('the offline file list names every view, so no page is missing without internet', async () => {
  const A = await createServer({ dbFile: ':memory:', demo: false, noScheduler: true, secret: 'x4' });
  await A.app.listen(0, '127.0.0.1');
  try {
    const { files } = await (await fetch(`http://127.0.0.1:${A.app.server.address().port}/api/shell`)).json();
    for (const f of fs.readdirSync(new URL('../public/js/views', import.meta.url))) assert.ok(files.includes(`/js/views/${f}`), `missing ${f}`);
    assert.ok(files.includes('/js/guard.js') && files.includes('/app/'));
  } finally { await A.stop?.(); }
});
