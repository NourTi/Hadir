import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../server/app.js';

async function boot() {
  const a = await createServer({ dbFile: ':memory:', demo: false, noScheduler: true, secret: 'import-test-secret' });
  await a.app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${a.app.server.address().port}`;
  const call = async (method, p, body, token) => {
    const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let data = {}; try { data = JSON.parse(text); } catch { /* not json */ }
    return { status: r.status, data };
  };
  return { a, call };
}

test('"Download my data" JSON can be imported into a fresh server', async () => {
  const A = await boot();
  try {
    const tok = (await A.call('POST', '/api/auth/register', { email: 'o@example.org', full_name: 'Owner', password: 'Quiet-river-77' })).data.token;
    const gid = (await A.call('POST', '/api/groups', { name: 'G1', course_name: 'Writing', semester: 1, year: 2026 }, tok)).data.group.id;
    await A.call('POST', `/api/groups/${gid}/students`, { rows: [{ university_id: '111111', full_name: 'One' }, { university_id: '222222', full_name: 'Two' }] }, tok);
    const exp = (await A.call('GET', '/api/export/mine', undefined, tok)).data;
    assert.equal(exp.groups[0].students.length, 2);
    // a fresh server, as after a Render reset
    const B = await boot();
    try {
      const tb = (await B.call('POST', '/api/auth/register', { email: 'o@example.org', full_name: 'Owner', password: 'Quiet-river-77' })).data.token;
      const r = await B.call('POST', '/api/import/mine', { data: exp }, tb);
      assert.equal(r.status, 200, JSON.stringify(r.data));
      assert.equal(r.data.counts.groups, 1);
      assert.equal(r.data.counts.students, 2);
      const gs = (await B.call('GET', '/api/groups', undefined, tb)).data;
      assert.ok(JSON.stringify(gs).includes('G1'));
      assert.equal((await B.call('POST', '/api/import/mine', { data: { nope: 1 } }, tb)).status, 400);
    } finally { await B.a.stop?.(); }
  } finally { await A.a.stop?.(); }
});
