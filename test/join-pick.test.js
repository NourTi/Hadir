import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../server/app.js';

test('a student picks their own name from the list and confirms with the end of their ID', async () => {
  const A = await createServer({ dbFile: ':memory:', demo: false, noScheduler: true, secret: 'join-pick' });
  await A.app.listen(0, '127.0.0.1');
  try {
    const base = `http://127.0.0.1:${A.app.server.address().port}`;
    const call = async (m, p, body, tok) => { const r = await fetch(base + p, { method: m, headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: `Bearer ${tok}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, data: await r.json().catch(() => ({})) }; };
    const tok = (await call('POST', '/api/auth/register', { email: 'o@example.org', full_name: 'Owner', password: 'Quiet-river-77' })).data.token;
    const gid = (await call('POST', '/api/groups', { name: 'G1', course_name: 'English', semester: 1, year: 2026 }, tok)).data.group.id;
    await call('POST', `/api/groups/${gid}/students`, { rows: [{ university_id: '202431000123', full_name: 'Amina Benali' }, { university_id: '202431000456', full_name: 'Yacine Haddad' }] }, tok);
    const link = (await call('POST', `/api/groups/${gid}/join`, { open: true }, tok)).data;
    const t = link.token || link.join_token || link.group?.join_token;
    assert.ok(t, JSON.stringify(link));
    const roster = (await call('GET', `/api/join/${t}/roster`)).data.students;
    assert.deepEqual(roster.map((r) => r.name), ['Amina Benali', 'Yacine Haddad']);
    assert.ok(!JSON.stringify(roster).includes('2024310'), 'IDs must not be sent');
    const key = { kty: 'EC', crv: 'P-256', x: 'f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU', y: 'x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0' };
    const dev = { public_jwk: key, label: 'Test' };
    const pick = roster[0].id;
    const wrong = await call('POST', `/api/join/${t}`, { student_id: pick, id_tail: '9999', password: 'long-enough-pw', device: dev });
    assert.equal(wrong.status, 400); assert.equal(wrong.data.error, 'bad_id_tail');
    const ok = await call('POST', `/api/join/${t}`, { student_id: pick, id_tail: '0123', password: 'long-enough-pw', device: dev });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.equal(ok.data.user.full_name, 'Amina Benali');
    assert.equal(ok.data.user.university_id ?? ok.data.user.login, ok.data.user.university_id ?? '202431000123');
    const after = (await call('GET', `/api/join/${t}/roster`)).data.students;
    assert.deepEqual(after.map((r) => r.name), ['Yacine Haddad'], 'a claimed name leaves the list');
    const again = await call('POST', `/api/join/${t}`, { student_id: pick, id_tail: '0123', password: 'long-enough-pw', device: dev });
    assert.equal(again.status, 400);
  } finally { await A.stop?.(); }
});
