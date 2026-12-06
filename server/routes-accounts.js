// Educator accounts: sign-up with a profile, recovery codes, "forgot password", the owner's tools, and each educator's own data export.
import { uid, hashPassword, verifyPassword, jparse, str, clamp, num, recoveryCode, normalizeRecovery, weakPassword, DUMMY_HASH } from './util.js';
import { HttpError, bad, forbidden, notFound, conflict } from './http.js';
import { insertRule, defaultRules } from './engine.js';

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
export const ACCENTS = ['green', 'ink', 'plum', 'clay', 'teal', 'slate', 'ocean', 'royal', 'indigo', 'violet', 'rose', 'crimson', 'ember', 'amber', 'olive', 'forest', 'sage', 'bronze', 'graphite', 'midnight'];
const TITLES = ['', 'Mr', 'Ms', 'Dr', 'Prof', 'Assoc. Prof', 'Asst. Lecturer'];
const EMAIL = /^[^@\s]{1,64}@[^@\s]+\.[^@\s]{2,}$/;
const RESET_TTL = 24 * 3600e3;

export function registerAccounts(app, ctx) {
  const { db, cfg, engine } = ctx;
  const { teacher, owner, anyone } = ctx.auth;
  const { session, limit, profileOf } = ctx.helpers;
  const registrationOpen = () => db.kvGet('registration_open') !== '0';
  const hasTeacher = () => !!db.get("SELECT 1 AS x FROM users WHERE role IN ('teacher','admin')");

  // Sliding session: the app calls this on every start and while it is open, so the sign-in never expires during normal use.
  app.post('/api/auth/refresh', anyone, (req) => session(req.user));


  // Restore a backup file (owner only). Replaces everything except this server's signing key and public address.
  app.post('/api/restore', owner, (req) => {
    const data = req.body?.data;
    if (typeof data !== 'string' || !data) throw bad('no_file', 'Choose a backup file first.');
    const buf = Buffer.from(data, 'base64');
    if (buf.length < 4096 || buf.subarray(0, 15).toString('latin1') !== 'SQLite format 3') throw bad('not_backup', 'That file is not a Hadir backup.');
    const tmp = path.join(os.tmpdir(), `hadir-restore-${uid()}.db`);
    fs.writeFileSync(tmp, buf);
    try {
      const chk = new DatabaseSync(tmp, { readOnly: true });
      let have;
      try { have = chk.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name); } finally { chk.close(); }
      for (const need of ['users', 'students', 'groups', 'sessions', 'attendance']) if (!have.includes(need)) throw bad('not_backup', 'That file is not a Hadir backup.');
      try { engine.backup('before-restore'); } catch { /* the safety copy is best effort */ }
      const q = (n) => `"${String(n).replace(/"/g, '""')}"`;
      const live = db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").map((r) => r.name);
      const counts = {};
      db.raw.exec('PRAGMA foreign_keys = OFF');
      db.raw.exec(`ATTACH DATABASE '${tmp.replace(/'/g, "''")}' AS bk`);
      try {
        db.raw.exec('BEGIN IMMEDIATE');
        try {
          for (const tname of live) {
            if (!have.includes(tname)) continue;
            const mine = db.raw.prepare(`PRAGMA main.table_info(${q(tname)})`).all().map((c) => c.name);
            const theirs = new Set(db.raw.prepare(`PRAGMA bk.table_info(${q(tname)})`).all().map((c) => c.name));
            const cols = mine.filter((c) => theirs.has(c)).map(q).join(', ');
            if (!cols) continue;
            const keep = tname === 'kv' ? " WHERE key NOT IN ('secret', 'public_url', 'ngrok_token', 'ngrok_domain')" : '';
            db.raw.exec(`DELETE FROM main.${q(tname)}${keep}`);
            db.raw.exec(`INSERT OR REPLACE INTO main.${q(tname)} (${cols}) SELECT ${cols} FROM bk.${q(tname)}${keep}`);
            counts[tname] = db.raw.prepare(`SELECT COUNT(*) AS n FROM main.${q(tname)}`).get().n;
          }
          db.raw.exec('COMMIT');
        } catch (e) { db.raw.exec('ROLLBACK'); throw e; }
      } finally {
        db.raw.exec('DETACH DATABASE bk');
        db.raw.exec('PRAGMA foreign_keys = ON');
      }
      db.audit(null, 'system.restore', 'system', null, null, { students: counts.students ?? 0, sessions: counts.sessions ?? 0 });
      return { ok: true, counts: { students: counts.students ?? 0, groups: counts.groups ?? 0, sessions: counts.sessions ?? 0, attendance: counts.attendance ?? 0 } };
    } finally { fs.rmSync(tmp, { force: true }); }
  });

  const cleanProfile = (b = {}, base = {}) => {
    const subjects = (Array.isArray(b.subjects) ? b.subjects : typeof b.subjects === 'string' ? b.subjects.split(/[,;\n،]/) : base.subjects || [])
      .map((x) => str(x, 60)).filter(Boolean).filter((x, i, a) => a.indexOf(x) === i).slice(0, 20);
    const d = { ...(base.defaults || {}), ...(b.defaults || {}) };
    const defaults = {
      late_after_min: clamp(num(d.late_after_min, 15), 0, 120), close_after_min: clamp(num(d.close_after_min, 45), 5, 240),
      absence_warn: clamp(num(d.absence_warn, 2), 1, 20), absence_notice: clamp(num(d.absence_notice, 3), 1, 20), semester: clamp(num(d.semester, 1), 1, 2),
    };
    const pick = (k, n) => str(b[k] ?? base[k], n);
    const email = pick('public_email', 120);
    if (email && !EMAIL.test(email)) throw bad('bad_email', 'The contact email is not valid.');
    const title = pick('title', 20);
    return {
      title: TITLES.includes(title) ? title : '', institution: pick('institution', 120), faculty: pick('faculty', 120), department: pick('department', 120), degree: pick('degree', 120),
      specialization: pick('specialization', 120), office: pick('office', 60), phone: pick('phone', 30), public_email: email, subjects,
      accent: ACCENTS.includes(b.accent) ? b.accent : (ACCENTS.includes(base.accent) ? base.accent : 'green'), intro: pick('intro', 400), defaults,
    };
  };
  const saveProfile = (userId, p) => db.run(
    `INSERT INTO educators (user_id, title, institution, faculty, department, degree, specialization, office, phone, public_email, subjects, accent, intro, defaults, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(user_id) DO UPDATE SET title=excluded.title, institution=excluded.institution, faculty=excluded.faculty, department=excluded.department, degree=excluded.degree, specialization=excluded.specialization,
       office=excluded.office, phone=excluded.phone, public_email=excluded.public_email, subjects=excluded.subjects, accent=excluded.accent, intro=excluded.intro, defaults=excluded.defaults, updated_at=excluded.updated_at`,
    userId, p.title, p.institution, p.faculty, p.department, p.degree, p.specialization, p.office, p.phone, p.public_email, JSON.stringify(p.subjects), p.accent, p.intro, JSON.stringify(p.defaults), Date.now());

  // ---------- sign-up ----------
  function register(req) {
    limit(`register:${req.ip}`, 10, 60 * 60e3);
    const first = !hasTeacher();
    // When HADIR_SETUP_KEY is set, an empty server can only be claimed by someone who knows it.
    const key = process.env.HADIR_SETUP_KEY;
    if (first && key) {
      const digest = (v) => crypto.createHash('sha256').update(String(v ?? '')).digest();
      if (!crypto.timingSafeEqual(digest(req.body?.setup_key), digest(key))) throw forbidden('bad_setup_key', 'This server needs its setup password before the first account can be created.');
    }
    if (!first && !registrationOpen()) throw forbidden('registration_closed', 'New educator accounts are closed on this installation. Ask the owner to open sign-up.');
    const email = str(req.body.email, 120).toLowerCase();
    const name = str(req.body.full_name, 80);
    const password = String(req.body.password || '');
    if (!EMAIL.test(email)) throw bad('bad_email', 'Enter a valid email address.');
    if (name.length < 3) throw bad('name_required', 'Enter your full name.');
    const weak = weakPassword(password, { email, name });
    if (weak) throw bad('weak_password', weak);
    if (db.get('SELECT 1 AS x FROM users WHERE login = ?', email)) throw conflict('email_taken', 'An account with this email already exists. Sign in, or use "Forgot password".');
    const profile = cleanProfile(req.body);
    const id = uid(); const code = recoveryCode();
    db.tx(() => {
      db.run('INSERT INTO users (id, role, login, password_hash, full_name, language, is_owner, recovery_hash, created_at, last_login) VALUES (?,?,?,?,?,?,?,?,?,?)',
        id, 'teacher', email, hashPassword(password), name, req.body.language === 'ar' ? 'ar' : 'en', first ? 1 : 0, hashPassword(normalizeRecovery(code)), Date.now(), Date.now());
      saveProfile(id, profile);
      for (const r of defaultRules()) insertRule(db, id, r);
      if (first) db.kvSet('registration_open', '0'); // a new installation starts closed: the owner opens sign-up only while colleagues register
      db.audit(id, 'account.create', 'user', id, null, { role: 'teacher', owner: first });
    });
    return { ...session(db.get('SELECT * FROM users WHERE id = ?', id)), recovery_code: code };
  }
  app.post('/api/auth/register', register);
  app.post('/api/auth/setup', register);

  // ---------- forgot password ----------
  // The code is either the recovery code shown at sign-up, or a one-time code the owner issued. Both give the same answer when wrong.
  app.post('/api/auth/forgot', (req) => {
    const email = str(req.body.email, 120).toLowerCase();
    limit(`forgot:${req.ip}`, 15, 60 * 60e3);
    limit(`forgot:${email}`, 6, 60 * 60e3);
    const code = normalizeRecovery(req.body.code);
    const u = db.get("SELECT * FROM users WHERE login = ? AND role IN ('teacher','admin') AND active = 1", email);
    const newPw = String(req.body.new_password || '');
    const fail = () => bad('bad_recovery', 'The email or the code is not right.');
    if (!u || code.length < 19) { verifyPassword(code, DUMMY_HASH); throw fail(); }
    let via = null, resetRow = null;
    if (u.recovery_hash && verifyPassword(code, u.recovery_hash)) via = 'recovery';
    else {
      for (const r of db.all('SELECT * FROM password_resets WHERE user_id = ? AND used_at IS NULL AND expires_at > ?', u.id, Date.now())) if (verifyPassword(code, r.code_hash)) { via = 'owner'; resetRow = r; break; }
    }
    if (!via) throw fail();
    const weak = weakPassword(newPw, { email, name: u.full_name });
    if (weak) throw bad('weak_password', weak);
    const next = recoveryCode();
    db.tx(() => {
      db.run('UPDATE users SET password_hash = ?, token_ver = token_ver + 1, failed_logins = 0, locked_until = 0, recovery_hash = ? WHERE id = ?', hashPassword(newPw), hashPassword(normalizeRecovery(next)), u.id);
      db.run('UPDATE password_resets SET used_at = ? WHERE user_id = ? AND used_at IS NULL', Date.now(), u.id);
      db.audit(u.id, 'account.reset', 'user', u.id, null, { via });
    });
    // The old recovery code is spent. A new one is shown so the educator always holds a working one.
    return { ok: true, recovery_code: next };
  });

  // ---------- profile and recovery code ----------
  app.get('/api/me/profile', teacher, (req) => ({ profile: profileOf(req.user.id) }));
  app.put('/api/me/profile', teacher, (req) => {
    const p = cleanProfile(req.body, profileOf(req.user.id) || {});
    saveProfile(req.user.id, p);
    if (req.body.full_name) db.run('UPDATE users SET full_name = ? WHERE id = ?', str(req.body.full_name, 80), req.user.id);
    db.audit(req.user.id, 'profile.update', 'user', req.user.id);
    return { user: ctx.helpers.publicUser(db.get('SELECT * FROM users WHERE id = ?', req.user.id)) };
  });
  app.post('/api/me/recovery', teacher, (req) => {
    limit(`recovery:${req.user.id}`, 6, 15 * 60e3);
    if (!verifyPassword(req.body.password, req.user.password_hash)) throw bad('wrong_password', 'The password is not right.');
    const code = recoveryCode();
    db.run('UPDATE users SET recovery_hash = ? WHERE id = ?', hashPassword(normalizeRecovery(code)), req.user.id);
    db.audit(req.user.id, 'account.recovery', 'user', req.user.id);
    return { recovery_code: code };
  });

  // ---------- the owner's tools ----------
  app.get('/api/educators', owner, () => ({
    registration_open: registrationOpen(),
    educators: db.all(`SELECT u.id, u.full_name, u.login, u.is_owner, u.active, u.created_at, u.last_login, e.institution, e.department,
        (SELECT COUNT(*) FROM groups g WHERE g.teacher_id = u.id AND g.archived = 0) AS groups FROM users u LEFT JOIN educators e ON e.user_id = u.id
        WHERE u.role IN ('teacher','admin') ORDER BY u.created_at`).map((r) => ({ ...r, is_owner: !!r.is_owner, active: !!r.active })),
  }));
  app.post('/api/settings/registration', owner, (req) => {
    db.kvSet('registration_open', req.body.open ? '1' : '0');
    db.audit(req.user.id, 'settings.registration', 'system', null, null, { open: !!req.body.open });
    return { registration_open: registrationOpen() };
  });
  // The https address students use to reach this computer (a tunnel or a domain). The QR codes and join links are built from it.
  app.post('/api/settings/public-url', owner, (req) => {
    const raw = str(req.body.url, 200);
    if (!raw) { db.kvSet('public_url', ''); db.audit(req.user.id, 'settings.public_url', 'system', null, null, { url: '' }); return { public_url: '' }; }
    let u;
    try { u = new URL(raw); } catch { throw bad('bad_url', 'Enter a full address that starts with https://'); }
    if (u.protocol !== 'https:' || u.pathname !== '/' || u.search || u.hash || u.username) throw bad('bad_url', 'Use an address like https://your-name.ngrok-free.app with nothing after it.');
    db.kvSet('public_url', u.origin);
    app.allowedHosts.add(u.host.toLowerCase()); app.allowedHosts.add(u.hostname.toLowerCase());
    db.audit(req.user.id, 'settings.public_url', 'system', null, null, { url: u.origin });
    return { public_url: u.origin };
  });
  // ---------- desktop student link (ngrok) ----------
  const needDesktop = () => { if (!cfg.desktop) throw bad('not_desktop', 'This is only available in the desktop app.'); };
  app.get('/api/system/tunnel', owner, () => ({ available: !!cfg.desktop, ...ctx.tunnel.status() }));
  app.post('/api/system/tunnel', owner, async (req) => {
    needDesktop(); limit(`tunnel:${req.user.id}`, 10, 10 * 60e3);
    const st = await ctx.tunnel.start({ token: req.body?.token, domain: req.body?.domain });
    db.audit(req.user.id, 'settings.tunnel', 'system', null, null, { state: st.state, domain: st.domain });
    return st;
  });
  app.del('/api/system/tunnel', owner, () => { needDesktop(); ctx.tunnel.stop(); return ctx.tunnel.status(); });
  app.post('/api/system/tunnel/forget', owner, () => { needDesktop(); ctx.tunnel.forget(); return ctx.tunnel.status(); });
  app.post('/api/educators/:id/reset', owner, (req) => {
    const u = db.get("SELECT * FROM users WHERE id = ? AND role IN ('teacher','admin')", req.params.id);
    if (!u || u.id === req.user.id) throw notFound('educator_not_found', 'That educator does not exist.');
    const code = recoveryCode();
    db.run('INSERT INTO password_resets (id, user_id, code_hash, issued_by, expires_at, created_at) VALUES (?,?,?,?,?,?)', uid(), u.id, hashPassword(normalizeRecovery(code)), req.user.id, Date.now() + RESET_TTL, Date.now());
    db.audit(req.user.id, 'educator.reset_code', 'user', u.id);
    return { code, email: u.login, expires_at: Date.now() + RESET_TTL };
  });
  app.post('/api/educators/:id/active', owner, (req) => {
    const u = db.get("SELECT * FROM users WHERE id = ? AND role IN ('teacher','admin')", req.params.id);
    if (!u || u.id === req.user.id) throw notFound('educator_not_found', 'That educator does not exist.');
    db.run('UPDATE users SET active = ?, token_ver = token_ver + 1 WHERE id = ?', req.body.active ? 1 : 0, u.id);
    db.audit(req.user.id, req.body.active ? 'educator.enable' : 'educator.disable', 'user', u.id);
    return { ok: true };
  });


  // Bring back a "Download my data" JSON file: adds the groups, students, sessions, attendance and grades to this educator's account.
  app.post('/api/import/mine', teacher, (req) => {
    const d = req.body?.data;
    if (!d || !Array.isArray(d.groups)) throw bad('not_export', 'That file is not a Hadir data file.');
    const me = req.user.id, now = Date.now(), n = (v) => (Number.isFinite(+v) ? +v : null);
    const c = { groups: 0, students: 0, sessions: 0, attendance: 0, grades: 0 };
    const stu = new Map();
    const student = (x) => {
      const uidn = str(x?.university_id, 40); if (!uidn) return null;
      if (stu.has(uidn)) return stu.get(uidn);
      let r = db.get('SELECT id FROM students WHERE university_id = ?', uidn);
      if (!r) {
        r = { id: uid() };
        db.run('INSERT INTO students (id, university_id, full_name, email, phone, created_at) VALUES (?,?,?,?,?,?)', r.id, uidn, str(x.full_name, 120) || uidn, str(x.email, 120) || null, str(x.phone, 40) || null, now);
        c.students++;
      }
      stu.set(uidn, r.id); return r.id;
    };
    db.raw.exec('BEGIN IMMEDIATE');
    try {
      for (const g of d.groups.slice(0, 200)) {
        const gid = uid();
        db.run('INSERT INTO groups (id, teacher_id, name, course_name, code, semester, year, schedule, late_after_min, close_after_min, absence_warn, absence_notice, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
          gid, me, str(g.name, 120) || 'Group', str(g.course_name, 120), str(g.code, 40) || null, clamp(num(g.semester, 1), 1, 12), num(g.year, new Date().getFullYear()),
          JSON.stringify(Array.isArray(g.schedule) ? g.schedule : []), clamp(num(g.late_after_min, 15), 0, 240), clamp(num(g.close_after_min, 45), 1, 600), clamp(num(g.absence_warn, 2), 1, 50), clamp(num(g.absence_notice, 3), 1, 50), now);
        c.groups++;
        for (const x of g.students || []) { const sid = student(x); if (sid) db.run('INSERT OR IGNORE INTO enrollments (group_id, student_id, created_at) VALUES (?,?,?)', gid, sid, now); }
        for (const s of g.sessions || []) {
          const sid = uid();
          db.run('INSERT INTO sessions (id, group_id, teacher_id, starts_at, topic, status, closed_at, created_at) VALUES (?,?,?,?,?,?,?,?)', sid, gid, me, n(s.starts_at) ?? now, str(s.topic, 200) || null, 'closed', n(s.closed_at) ?? n(s.starts_at) ?? now, now);
          c.sessions++;
          for (const a of s.attendance || []) {
            const stid = student({ university_id: a.university_id }); if (!stid || !['present', 'late', 'absent', 'excused'].includes(a.status)) continue;
            db.run('INSERT OR IGNORE INTO attendance (id, session_id, student_id, status, scanned_at, method, note, updated_at) VALUES (?,?,?,?,?,?,?,?)', uid(), sid, stid, a.status, n(a.scanned_at), ['qr', 'manual', 'system'].includes(a.method) ? a.method : 'manual', str(a.note, 200) || null, now);
            c.attendance++;
          }
        }
        for (const a of g.assessments || []) {
          const aid = uid();
          db.run('INSERT INTO assessments (id, group_id, title, skill, weight, max_score, due_at, published, created_at) VALUES (?,?,?,?,?,?,?,?,?)', aid, gid, str(a.title, 160) || 'Assessment', str(a.skill, 40) || 'general', num(a.weight, 1), num(a.max_score, 20), n(a.due_at), a.published ? 1 : 0, now);
          for (const r of a.grades || []) { const stid = student({ university_id: r.university_id }); if (stid) { db.run('INSERT OR IGNORE INTO grades (assessment_id, student_id, score, cefr, feedback, updated_at) VALUES (?,?,?,?,?,?)', aid, stid, n(r.score), str(r.cefr, 4) || null, str(r.feedback, 1000) || null, now); c.grades++; } }
        }
      }
      db.raw.exec('COMMIT');
    } catch (e) { db.raw.exec('ROLLBACK'); throw e; }
    db.audit(me, 'import.mine', 'user', me, null, c);
    return { ok: true, counts: c };
  });

  // ---------- each educator can take their own data with them ----------
  app.get('/api/export/mine', teacher, (req, res) => {
    const id = req.user.id;
    const groups = db.all('SELECT * FROM groups WHERE teacher_id = ? ORDER BY created_at', id).map((g) => ({
      ...g, schedule: jparse(g.schedule, []), join_token: undefined,
      students: db.all('SELECT s.university_id, s.full_name, s.email, s.phone FROM enrollments e JOIN students s ON s.id = e.student_id WHERE e.group_id = ? ORDER BY s.full_name', g.id),
      sessions: db.all('SELECT id, starts_at, topic, status, closed_at FROM sessions WHERE group_id = ? ORDER BY starts_at', g.id).map((s) => ({
        ...s, attendance: db.all('SELECT s2.university_id, a.status, a.scanned_at, a.method, a.note FROM attendance a JOIN students s2 ON s2.id = a.student_id WHERE a.session_id = ? ORDER BY s2.full_name', s.id) })),
      assessments: db.all('SELECT id, title, skill, weight, max_score, due_at, published FROM assessments WHERE group_id = ?', g.id).map((a) => ({
        ...a, grades: db.all('SELECT s3.university_id, r.score, r.cefr, r.feedback FROM grades r JOIN students s3 ON s3.id = r.student_id WHERE r.assessment_id = ?', a.id) })),
    }));
    const body = JSON.stringify({ exported_at: new Date().toISOString(), educator: { name: req.user.full_name, email: req.user.login, profile: profileOf(id) }, groups }, null, 1);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Content-Disposition': `attachment; filename="hadir-my-data-${new Date().toISOString().slice(0, 10)}.json"`, 'Cache-Control': 'no-store' });
    res.end(body);
    db.audit(id, 'export.mine', 'user', id);
  });
}
