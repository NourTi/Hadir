import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server/app.js';
import { cleanDomain } from '../server/tunnel.js';

const fake = (body) => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fake-ngrok-')), 'ngrok');
  fs.writeFileSync(f, `#!/usr/bin/env node\n${body}\n`); fs.chmodSync(f, 0o755); return f;
};

test('domain cleaning', () => {
  assert.equal(cleanDomain(' https://My-Name.ngrok-free.app/ '), 'my-name.ngrok-free.app');
  assert.throws(() => cleanDomain('not a domain'));
  assert.throws(() => cleanDomain(''));
});

test('desktop student link starts, reports and stops', async () => {
  const ok = fake("console.log(JSON.stringify({msg:'started tunnel',url:'https://demo-class.ngrok-free.app'})); setInterval(()=>{},1000);");
  process.env.HADIR_NGROK_BIN = ok;
  const a = await createServer({ dbFile: ':memory:', desktop: true, demo: false, noScheduler: true, secret: 'tunnel-test-secret' });
  try {
    await a.app.listen(0, '127.0.0.1');
    const base = `http://127.0.0.1:${a.app.server.address().port}`;
    const call = async (method, p, body, token) => {
      const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', Host: `127.0.0.1:${a.app.server.address().port}`, ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: r.status, data: await r.json().catch(() => ({})) };
    };
    const t = (await call('POST', '/api/auth/register', { email: 'owner@example.org', full_name: 'Owner One', password: 'Quiet-river-77' })).data.token;
    assert.equal((await call('POST', '/api/system/tunnel', { token: 'short', domain: 'demo-class.ngrok-free.app' }, t)).status, 400, 'token too short');
    assert.equal((await call('POST', '/api/system/tunnel', { token: 'x'.repeat(30), domain: 'bad domain' }, t)).status, 400, 'bad domain');
    const r = await call('POST', '/api/system/tunnel', { token: 'x'.repeat(30), domain: 'https://Demo-Class.ngrok-free.app/' }, t);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.state, 'running');
    assert.equal(r.data.url, 'https://demo-class.ngrok-free.app');
    assert.equal(JSON.stringify(r.data).includes('xxxxxxxx'), false, 'the token is never sent back');
    assert.equal((await (await fetch(base + '/api/config')).json()).public_url, 'https://demo-class.ngrok-free.app');
    assert.ok(a.app.allowedHosts.has('demo-class.ngrok-free.app'));
    assert.equal((await call('GET', '/api/system/tunnel', undefined, t)).data.has_token, true);
    assert.equal((await call('DELETE', '/api/system/tunnel', undefined, t)).data.state, 'off');
    // a failing ngrok shows its message
    process.env.HADIR_NGROK_BIN = fake("console.log(JSON.stringify({lvl:'eror',err:'authentication failed: ERR_NGROK_105 The authtoken is not valid'})); setTimeout(()=>process.exit(1),200);");
    const bad = await call('POST', '/api/system/tunnel', { token: 'y'.repeat(30), domain: 'demo-class.ngrok-free.app' }, t);
    assert.equal(bad.data.state, 'error');
    assert.match(bad.data.error, /ERR_NGROK_105/);
  } finally { delete process.env.HADIR_NGROK_BIN; await a.stop(); }
});
