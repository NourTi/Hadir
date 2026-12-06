// Desktop only: runs the free ngrok tunnel for the educator so phones get a stable https address.
// The educator saves an ngrok token and a free static domain once. Hadir starts ngrok with the app and keeps the address in settings.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bad } from './http.js';

const WIN_ZIP = 'https://bin.equinox.io/c/bNyj1mQVY4c/ngrok-v3-stable-windows-amd64.zip';
const live = new Set();
process.on('exit', () => { for (const t of live) { try { t.child?.kill(); } catch { /* gone */ } } }); // never leave ngrok running after the app closes
const FATAL = /authentication|authtoken|ERR_NGROK_10\d|ERR_NGROK_3\d\d|bad_domain|no_token|not installed|unknown flag/i; // retrying cannot fix these
const HOST = /^(?=.{4,120}$)([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i;

export function cleanDomain(v) {
  let s = String(v ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!HOST.test(s)) throw bad('bad_domain', 'Enter your free ngrok domain, for example your-name.ngrok-free.app');
  return s;
}

export class Tunnel {
  constructor({ db, app, dataDir, getPort, spawnFn = spawn }) {
    Object.assign(this, { db, app, dataDir, getPort, spawnFn });
    this.state = 'off'; this.error = ''; this.url = ''; this.child = null; this.tail = []; this.wanted = false; this.retryTimer = null; this.retryMs = 15000; live.add(this);
  }
  status() {
    return { state: this.state, url: this.url, error: this.error, domain: this.db.kvGet('ngrok_domain') || '', has_token: !!this.db.kvGet('ngrok_token') };
  }
  binPath() {
    if (process.env.HADIR_NGROK_BIN) return process.env.HADIR_NGROK_BIN;
    const local = path.join(this.dataDir, 'bin', process.platform === 'win32' ? 'ngrok.exe' : 'ngrok');
    return fs.existsSync(local) ? local : 'ngrok';
  }
  async ensureBinary() {
    const bin = this.binPath();
    if (bin !== 'ngrok') return bin;
    if (process.platform !== 'win32') return bin; // on Mac and Linux ngrok must already be installed
    const dir = path.join(this.dataDir, 'bin'); fs.mkdirSync(dir, { recursive: true });
    this.state = 'downloading';
    const res = await fetch(WIN_ZIP);
    if (!res.ok) throw new Error(`Could not download ngrok (${res.status}). Check the internet connection.`);
    const zip = path.join(os.tmpdir(), `ngrok-${Date.now()}.zip`);
    fs.writeFileSync(zip, Buffer.from(await res.arrayBuffer()));
    await new Promise((ok, fail) => {
      const p = this.spawnFn('powershell', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zip.replace(/'/g, "''")}' -DestinationPath '${dir.replace(/'/g, "''")}' -Force`]);
      p.on('exit', (c) => (c === 0 ? ok() : fail(new Error('Could not unpack ngrok.')))); p.on('error', fail);
    });
    fs.rmSync(zip, { force: true });
    return path.join(dir, 'ngrok.exe');
  }
  async start({ token, domain } = {}) {
    if (this.child) this.kill();
    clearTimeout(this.retryTimer);
    this.wanted = true;
    const tok = String(token || this.db.kvGet('ngrok_token') || '').trim();
    const dom = cleanDomain(domain || this.db.kvGet('ngrok_domain'));
    if (tok.length < 20) throw bad('no_token', 'Paste your ngrok authtoken first. It is a long text from the ngrok dashboard.');
    this.error = ''; this.url = ''; this.tail = [];
    this.state = 'starting';
    let bin;
    try { bin = await this.ensureBinary(); } catch (e) { this.state = 'error'; this.error = e.message; this.retry(); throw bad('download_failed', e.message); }
    this.state = 'starting';
    const port = this.getPort();
    const args = ['http', String(port), `--url=https://${dom}`, '--log=stdout', '--log-format=json'];
    const child = this.spawnFn(bin, args, { env: { ...process.env, NGROK_AUTHTOKEN: tok }, windowsHide: true });
    this.child = child;
    let buf = '';
    const onData = (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line) this.line(line, dom); }
    };
    child.stdout?.on('data', onData); child.stderr?.on('data', onData);
    child.on('error', (e) => { if (this.child !== child) return; this.child = null; this.state = 'error'; this.error = e.code === 'ENOENT' ? 'ngrok is not installed. Install it from ngrok.com/download, then try again.' : e.message; });
    child.on('exit', () => { if (this.child !== child) return; this.child = null; if (this.state !== 'error') { this.state = this.state === 'running' ? 'off' : 'error'; if (this.state === 'error' && !this.error) this.error = this.tail.slice(-3).join(' ') || 'ngrok stopped. Check the token and domain.'; } this.url = ''; this.retry(); });
    // Save now: the address is the same every time.
    this.db.kvSet('ngrok_token', tok); this.db.kvSet('ngrok_domain', dom);
    await new Promise((ok) => { const t0 = Date.now(); const id = setInterval(() => { if (this.state === 'running' || this.state === 'error' || Date.now() - t0 > 20000) { clearInterval(id); ok(); } }, 150); });
    if (this.state === 'starting') { this.state = 'error'; this.error = 'ngrok did not answer in time. Check the internet connection, token and domain.'; this.kill(); this.retry(); }
    return this.status();
  }
  line(line, dom) {
    let j = null; try { j = JSON.parse(line); } catch { /* plain text */ }
    if (!j) { this.tail.push(line.slice(0, 300)); if (this.tail.length > 8) this.tail.shift(); if (/ERR_NGROK|authentication failed|unknown flag/i.test(line)) { this.state = 'error'; this.error = line.slice(0, 300); } return; }
    if (j.msg === 'started tunnel' && (j.url || '').startsWith('https://')) {
      this.url = j.url; this.state = 'running'; this.error = '';
      this.db.kvSet('public_url', j.url);
      const u = new URL(j.url); this.app.allowedHosts.add(u.host.toLowerCase()); this.app.allowedHosts.add(u.hostname.toLowerCase());
    } else if (j.err && j.err !== 'nil') {
      const m = String(j.err); this.tail.push(m.slice(0, 300));
      if (/ERR_NGROK_\d+/.test(m)) { this.state = 'error'; this.error = m.replace(/\s+/g, ' ').slice(0, 300); }
    }
    void dom;
  }
  kill() {
    const c = this.child; this.child = null;
    if (c) { try { c.kill(); } catch { /* already gone */ } }
    if (this.state !== 'error') this.state = 'off';
    this.url = '';
  }
  stop() { this.wanted = false; clearTimeout(this.retryTimer); this.kill(); }
  // If the link drops or could not start because there was no internet, try again by itself. It never retries a wrong token or domain.
  retry() {
    clearTimeout(this.retryTimer);
    if (!this.wanted || FATAL.test(this.error)) return;
    this.retryTimer = setTimeout(() => { if (this.wanted && !this.child) this.start().then(() => { this.retryMs = 15000; }).catch(() => {}); }, this.retryMs);
    this.retryTimer.unref?.();
    this.retryMs = Math.min(this.retryMs * 2, 5 * 60e3);
  }
  forget() { this.stop(); this.db.kvSet('ngrok_token', ''); this.db.kvSet('ngrok_domain', ''); this.error = ''; this.state = 'off'; }
  autostart() { if (this.db.kvGet('ngrok_token') && this.db.kvGet('ngrok_domain')) this.start().catch(() => { this.retry(); }); }
}
