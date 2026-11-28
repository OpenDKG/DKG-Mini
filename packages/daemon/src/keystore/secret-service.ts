// SPDX-License-Identifier: GPL-3.0-or-later
//
// Linux key store: the freedesktop Secret Service (GNOME Keyring, KWallet's Secret Service API,
// KeePassXC) over the D-Bus session bus.
//
// Why a hand-written client: the vault is constructed synchronously inside createDaemonApp, the
// daemon ships as a plain esbuild bundle with no native modules, and `secret-tool` is not
// installed by default on Debian/Ubuntu. So the daemon runs `secretServiceHelper` below in a
// child Node process (`process.execPath -e <source>`) with spawnSync. The request (including any
// secret) goes in on stdin and the answer comes back on stdout; nothing secret is ever in argv,
// the environment or a log. The function must stay self-contained: it is serialised with
// Function.prototype.toString and may only use its `require` parameter and Node globals.
//
// Wire protocol subset: SASL EXTERNAL auth, method calls, replies, errors and signals; the D-Bus
// types y b u i s o g v a ( ) { }. Secrets travel in a "dh-ietf1024-sha256-aes128-cbc-pkcs7"
// session (as libsecret does), with "plain" only if the service refuses DH.

import { spawnSync } from 'node:child_process';
import type { KeyAccessOptions, KeyBackend, SecretName } from './types.js';
import { KeyStoreError } from './types.js';

export interface SecretServiceRequest {
  op: 'get' | 'set' | 'delete';
  attributes: Record<string, string>;
  label?: string;
  /** base64; only for op=set. */
  value?: string;
  /** false: report `locked` instead of showing an unlock prompt. */
  allowPrompt?: boolean;
  /** Test hook: force the session algorithm. */
  algorithm?: 'dh' | 'plain';
  timeoutMs: number;
}

export type SecretServiceResponse =
  | { ok: true; value?: string | null; algorithm?: string }
  | { ok: false; code: 'unavailable' | 'locked' | 'dismissed' | 'timeout' | 'error'; message: string };

/* eslint-disable */
// prettier-ignore
export function secretServiceHelper(require: (id: string) => any): void {
  const net = require('node:net');
  const nodeCrypto = require('node:crypto');
  const fs = require('node:fs');

  const SS = 'org.freedesktop.secrets';
  const SS_PATH = '/org/freedesktop/secrets';
  const SS_SERVICE = 'org.freedesktop.Secret.Service';
  const DH_ALGO = 'dh-ietf1024-sha256-aes128-cbc-pkcs7';

  let finished = false;
  function finish(resp: any): void {
    if (finished) return;
    finished = true;
    process.stdout.write(JSON.stringify(resp));
    process.exit(0);
  }
  function fail(code: string, message: string): void {
    finish({ ok: false, code, message: String(message).slice(0, 300) });
  }

  // ---- D-Bus marshalling -------------------------------------------------------------
  function alignOf(t: string): number {
    switch (t[0]) {
      case 'y': case 'g': case 'v': return 1;
      case 'n': case 'q': return 2;
      case 'b': case 'u': case 'i': case 's': case 'o': case 'a': case 'h': return 4;
      case 'x': case 't': case 'd': case '(': case '{': return 8;
      default: throw new Error('unsupported D-Bus type ' + t);
    }
  }
  // Index just past the single complete type starting at sig[i].
  function typeEnd(sig: string, i: number): number {
    const c = sig[i];
    if (c === 'a') return typeEnd(sig, i + 1);
    if (c === '(' || c === '{') {
      const close = c === '(' ? ')' : '}';
      let j = i + 1;
      while (sig[j] !== close) {
        if (j >= sig.length) throw new Error('bad signature ' + sig);
        j = typeEnd(sig, j);
      }
      return j + 1;
    }
    return i + 1;
  }
  function splitTypes(sig: string): string[] {
    const out: string[] = [];
    for (let i = 0; i < sig.length;) { const e = typeEnd(sig, i); out.push(sig.slice(i, e)); i = e; }
    return out;
  }

  class Writer {
    buf: any = Buffer.alloc(512);
    len = 0;
    ensure(n: number): void {
      if (this.len + n <= this.buf.length) return;
      const next = Buffer.alloc(Math.max(this.buf.length * 2, this.len + n));
      this.buf.copy(next, 0, 0, this.len);
      this.buf = next;
    }
    align(a: number): void {
      const pad = (a - (this.len % a)) % a;
      this.ensure(pad);
      this.buf.fill(0, this.len, this.len + pad);
      this.len += pad;
    }
    u8(v: number): void { this.ensure(1); this.buf[this.len++] = v & 0xff; }
    u32(v: number): void { this.align(4); this.ensure(4); this.buf.writeUInt32LE(v >>> 0, this.len); this.len += 4; }
    i32(v: number): void { this.align(4); this.ensure(4); this.buf.writeInt32LE(v | 0, this.len); this.len += 4; }
    bytes(b: any): void { this.ensure(b.length); b.copy(this.buf, this.len); this.len += b.length; }
    str(s: string): void { const b = Buffer.from(s, 'utf8'); this.u32(b.length); this.bytes(b); this.u8(0); }
    sig(s: string): void { const b = Buffer.from(s, 'ascii'); this.u8(b.length); this.bytes(b); this.u8(0); }
    write(t: string, v: any): void {
      switch (t[0]) {
        case 'y': this.u8(v); return;
        case 'b': this.u32(v ? 1 : 0); return;
        case 'u': this.u32(v); return;
        case 'i': this.i32(v); return;
        case 's': case 'o': this.str(v); return;
        case 'g': this.sig(v); return;
        case 'v': this.sig(v[0]); this.write(v[0], v[1]); return;
        case '(': case '{': {
          this.align(8);
          const inner = splitTypes(t.slice(1, -1));
          inner.forEach((it, k) => this.write(it, v[k]));
          return;
        }
        case 'a': {
          const elem = t.slice(1);
          this.u32(0);
          const lenAt = this.len - 4;
          this.align(alignOf(elem));
          const start = this.len;
          if (elem === 'y') this.bytes(Buffer.from(v));
          else for (const item of v) this.write(elem, item);
          this.buf.writeUInt32LE(this.len - start, lenAt);
          return;
        }
        default: throw new Error('cannot marshal ' + t);
      }
    }
    take(): any { return this.buf.subarray(0, this.len); }
  }

  class Reader {
    constructor(public b: any, public p: number, public le: boolean) {}
    align(a: number): void { this.p += (a - (this.p % a)) % a; }
    u8(): number { return this.b[this.p++]; }
    u32(): number { this.align(4); const v = this.le ? this.b.readUInt32LE(this.p) : this.b.readUInt32BE(this.p); this.p += 4; return v; }
    i32(): number { this.align(4); const v = this.le ? this.b.readInt32LE(this.p) : this.b.readInt32BE(this.p); this.p += 4; return v; }
    str(): string { const n = this.u32(); const s = this.b.toString('utf8', this.p, this.p + n); this.p += n + 1; return s; }
    sig(): string { const n = this.u8(); const s = this.b.toString('ascii', this.p, this.p + n); this.p += n + 1; return s; }
    read(t: string): any {
      switch (t[0]) {
        case 'y': return this.u8();
        case 'b': return this.u32() !== 0;
        case 'u': return this.u32();
        case 'i': return this.i32();
        case 'n': { this.align(2); const v = this.le ? this.b.readInt16LE(this.p) : this.b.readInt16BE(this.p); this.p += 2; return v; }
        case 'q': { this.align(2); const v = this.le ? this.b.readUInt16LE(this.p) : this.b.readUInt16BE(this.p); this.p += 2; return v; }
        case 'x': case 't': { this.align(8); const v = this.le ? this.b.readBigUInt64LE(this.p) : this.b.readBigUInt64BE(this.p); this.p += 8; return v; }
        case 'd': { this.align(8); const v = this.le ? this.b.readDoubleLE(this.p) : this.b.readDoubleBE(this.p); this.p += 8; return v; }
        case 'h': return this.u32();
        case 's': case 'o': return this.str();
        case 'g': return this.sig();
        case 'v': { const s = this.sig(); return [s, this.read(s)]; }
        case '(': case '{': {
          this.align(8);
          return splitTypes(t.slice(1, -1)).map((it) => this.read(it));
        }
        case 'a': {
          const n = this.u32();
          const elem = t.slice(1);
          this.align(alignOf(elem));
          const end = this.p + n;
          if (elem === 'y') { const out = Buffer.from(this.b.subarray(this.p, end)); this.p = end; return out; }
          const out: any[] = [];
          while (this.p < end) out.push(this.read(elem));
          return out;
        }
        default: throw new Error('cannot unmarshal ' + t);
      }
    }
  }

  // ---- Connection ----------------------------------------------------------------------
  function busSocketPath(): string {
    const addrs = (process.env.DBUS_SESSION_BUS_ADDRESS || '').split(';').filter(Boolean);
    for (const addr of addrs) {
      const m = /^unix:(.*)$/.exec(addr);
      if (!m) continue;
      const kv: Record<string, string> = {};
      for (const part of m[1].split(',')) {
        const eq = part.indexOf('=');
        if (eq > 0) kv[part.slice(0, eq)] = decodeURIComponent(part.slice(eq + 1));
      }
      if (kv.path) return kv.path;
      if (kv.abstract) return '\0' + kv.abstract;
    }
    if (addrs.length === 0 && process.env.XDG_RUNTIME_DIR) {
      const p = process.env.XDG_RUNTIME_DIR + '/bus';
      if (fs.existsSync(p)) return p;
    }
    throw Object.assign(new Error('no D-Bus session bus (DBUS_SESSION_BUS_ADDRESS unset)'), { code: 'unavailable' });
  }

  class Bus {
    sock: any;
    serial = 0;
    pending = new Map<number, { resolve: (m: any) => void; reject: (e: any) => void }>();
    signalWaiters: Array<(m: any) => boolean> = [];
    inbuf: any = Buffer.alloc(0);

    connect(): Promise<void> {
      return new Promise((resolve, reject) => {
        let path: string;
        try { path = busSocketPath(); } catch (e) { reject(e); return; }
        const sock = net.createConnection(path);
        this.sock = sock;
        let authed = false;
        let line = '';
        sock.once('error', (e: any) => reject(Object.assign(new Error('session bus: ' + e.message), { code: 'unavailable' })));
        sock.on('connect', () => {
          const uid = typeof process.getuid === 'function' ? String(process.getuid()) : '0';
          sock.write(Buffer.concat([Buffer.from([0]), Buffer.from('AUTH EXTERNAL ' + Buffer.from(uid, 'ascii').toString('hex') + '\r\n', 'ascii')]));
        });
        sock.on('data', (chunk: any) => {
          if (!authed) {
            line += chunk.toString('latin1');
            const nl = line.indexOf('\r\n');
            if (nl < 0) return;
            const first = line.slice(0, nl);
            if (!first.startsWith('OK ')) { reject(Object.assign(new Error('D-Bus auth refused: ' + first), { code: 'unavailable' })); sock.destroy(); return; }
            authed = true;
            sock.write('BEGIN\r\n');
            const rest = Buffer.from(line.slice(nl + 2), 'latin1');
            sock.on('error', (e: any) => this.failAll(e));
            sock.on('close', () => this.failAll(new Error('session bus closed')));
            if (rest.length) this.onData(rest);
            this.call('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'Hello', '', [])
              .then(() => resolve(), reject);
            return;
          }
          this.onData(chunk);
        });
      });
    }

    failAll(e: any): void {
      for (const p of this.pending.values()) p.reject(e);
      this.pending.clear();
    }

    onData(chunk: any): void {
      this.inbuf = Buffer.concat([this.inbuf, chunk]);
      for (;;) {
        if (this.inbuf.length < 16) return;
        const le = this.inbuf[0] === 0x6c; // 'l'
        const bodyLen = le ? this.inbuf.readUInt32LE(4) : this.inbuf.readUInt32BE(4);
        const fieldsLen = le ? this.inbuf.readUInt32LE(12) : this.inbuf.readUInt32BE(12);
        const headerEnd = 16 + fieldsLen + ((8 - ((16 + fieldsLen) % 8)) % 8);
        const total = headerEnd + bodyLen;
        if (this.inbuf.length < total) return;
        const msg = this.parse(this.inbuf.subarray(0, total), le, headerEnd);
        this.inbuf = this.inbuf.subarray(total);
        this.dispatch(msg);
      }
    }

    parse(buf: any, le: boolean, headerEnd: number): any {
      const r = new Reader(buf, 12, le);
      const fields = r.read('a(yv)');
      const msg: any = { type: buf[1], serial: le ? buf.readUInt32LE(8) : buf.readUInt32BE(8), body: [] };
      for (const [code, [, val]] of fields) {
        if (code === 1) msg.path = val;
        else if (code === 2) msg.iface = val;
        else if (code === 3) msg.member = val;
        else if (code === 4) msg.errorName = val;
        else if (code === 5) msg.replySerial = val;
        else if (code === 8) msg.signature = val;
      }
      if (msg.signature) {
        const br = new Reader(buf, headerEnd, le);
        msg.body = splitTypes(msg.signature).map((t) => br.read(t));
      }
      return msg;
    }

    dispatch(msg: any): void {
      if ((msg.type === 2 || msg.type === 3) && this.pending.has(msg.replySerial)) {
        const p = this.pending.get(msg.replySerial)!;
        this.pending.delete(msg.replySerial);
        if (msg.type === 2) p.resolve(msg);
        else {
          const text = typeof msg.body[0] === 'string' ? msg.body[0] : '';
          p.reject(Object.assign(new Error(msg.errorName + (text ? ': ' + text : '')), { dbusName: msg.errorName }));
        }
        return;
      }
      if (msg.type === 4) this.signalWaiters = this.signalWaiters.filter((w) => !w(msg));
    }

    call(dest: string, path: string, iface: string, member: string, sig: string, args: any[]): Promise<any> {
      const serial = ++this.serial;
      const body = new Writer();
      splitTypes(sig).forEach((t, k) => body.write(t, args[k]));
      const bodyBuf = body.take();
      const fields: any[] = [
        [1, ['o', path]], [2, ['s', iface]], [3, ['s', member]], [6, ['s', dest]],
      ];
      if (sig) fields.push([8, ['g', sig]]);
      const w = new Writer();
      w.u8(0x6c); w.u8(1); w.u8(0); w.u8(1);
      w.u32(bodyBuf.length); w.u32(serial);
      w.write('a(yv)', fields);
      w.align(8);
      w.bytes(bodyBuf);
      return new Promise((resolve, reject) => {
        this.pending.set(serial, { resolve, reject });
        this.sock.write(w.take());
      });
    }

    close(): void { try { this.sock.destroy(); } catch { /* ignore */ } }
  }

  // ---- Secret Service --------------------------------------------------------------------
  async function openSession(bus: Bus, algorithm: string | undefined) {
    if (algorithm !== 'plain') {
      try {
        const dh = nodeCrypto.createDiffieHellmanGroup('modp2');
        dh.generateKeys();
        const reply = await bus.call(SS, SS_PATH, SS_SERVICE, 'OpenSession', 'sv', [DH_ALGO, ['ay', dh.getPublicKey()]]);
        const serverPub = reply.body[0][1];
        let shared = dh.computeSecret(serverPub);
        if (shared.length < 128) shared = Buffer.concat([Buffer.alloc(128 - shared.length), shared]);
        const aesKey = Buffer.from(nodeCrypto.hkdfSync('sha256', shared, Buffer.alloc(0), Buffer.alloc(0), 16));
        return { path: reply.body[1] as string, aesKey, algorithm: 'dh' };
      } catch (e: any) {
        if (algorithm === 'dh' || e.dbusName !== 'org.freedesktop.DBus.Error.NotSupported') throw e;
      }
    }
    const reply = await bus.call(SS, SS_PATH, SS_SERVICE, 'OpenSession', 'sv', ['plain', ['s', '']]);
    return { path: reply.body[1] as string, aesKey: null as any, algorithm: 'plain' };
  }

  function encodeSecret(session: any, value: any): any[] {
    if (!session.aesKey) return [session.path, Buffer.alloc(0), value, 'application/octet-stream'];
    const iv = nodeCrypto.randomBytes(16);
    const c = nodeCrypto.createCipheriv('aes-128-cbc', session.aesKey, iv);
    return [session.path, iv, Buffer.concat([c.update(value), c.final()]), 'application/octet-stream'];
  }
  function decodeSecret(session: any, secret: any[]): any {
    const [, params, value] = secret;
    if (!session.aesKey) return value;
    const d = nodeCrypto.createDecipheriv('aes-128-cbc', session.aesKey, params);
    return Buffer.concat([d.update(value), d.final()]);
  }

  // Runs a Secret Service prompt (unlock dialog). Resolves with the result variant.
  async function runPrompt(bus: Bus, prompt: string): Promise<any> {
    if (!prompt || prompt === '/') return null;
    const done = new Promise<any>((resolve, reject) => {
      bus.signalWaiters.push((m) => {
        if (m.path !== prompt || m.member !== 'Completed') return false;
        if (m.body[0]) reject(Object.assign(new Error('the keyring prompt was dismissed'), { code: 'dismissed' }));
        else resolve(m.body[1]);
        return true;
      });
    });
    await bus.call('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'AddMatch', 's',
      ["type='signal',interface='org.freedesktop.Secret.Prompt',member='Completed',path='" + prompt + "'"]);
    await bus.call(SS, prompt, 'org.freedesktop.Secret.Prompt', 'Prompt', 's', ['']);
    return done;
  }

  let allowPrompt = true;
  async function unlock(bus: Bus, paths: string[]): Promise<string[]> {
    const reply = await bus.call(SS, SS_PATH, SS_SERVICE, 'Unlock', 'ao', [paths]);
    let unlocked: string[] = reply.body[0];
    if (reply.body[1] && reply.body[1] !== '/' && !allowPrompt) {
      throw Object.assign(new Error('the keyring is locked and prompting is off'), { code: 'locked' });
    }
    const prompted = await runPrompt(bus, reply.body[1]);
    if (prompted && Array.isArray(prompted[1])) unlocked = unlocked.concat(prompted[1]);
    return unlocked;
  }

  async function findItems(bus: Bus, attrs: Record<string, string>): Promise<string[]> {
    const reply = await bus.call(SS, SS_PATH, SS_SERVICE, 'SearchItems', 'a{ss}', [Object.entries(attrs)]);
    const [unlocked, locked] = reply.body as [string[], string[]];
    if (unlocked.length > 0 || locked.length === 0) return unlocked;
    return unlock(bus, locked);
  }

  async function getSecret(bus: Bus, session: any, attrs: Record<string, string>): Promise<any> {
    const items = await findItems(bus, attrs);
    if (items.length === 0) return null;
    const reply = await bus.call(SS, SS_PATH, SS_SERVICE, 'GetSecrets', 'aoo', [[items[0]], session.path]);
    const entries: any[] = reply.body[0];
    if (entries.length === 0) throw Object.assign(new Error('the keyring item is locked'), { code: 'locked' });
    return decodeSecret(session, entries[0][1]);
  }

  async function defaultCollection(bus: Bus): Promise<string> {
    const alias = await bus.call(SS, SS_PATH, SS_SERVICE, 'ReadAlias', 's', ['default']);
    const coll: string = alias.body[0];
    if (!coll || coll === '/') throw Object.assign(new Error('the Secret Service has no default keyring'), { code: 'unavailable' });
    const locked = await bus.call(SS, coll, 'org.freedesktop.DBus.Properties', 'Get', 'ss', ['org.freedesktop.Secret.Collection', 'Locked']);
    if (locked.body[0][1]) {
      const unlocked = await unlock(bus, [coll]);
      if (!unlocked.includes(coll)) throw Object.assign(new Error('the default keyring is locked'), { code: 'locked' });
    }
    return coll;
  }

  async function run(req: any): Promise<void> {
    const bus = new Bus();
    allowPrompt = req.allowPrompt !== false;
    try {
      await bus.connect();
      const session = await openSession(bus, req.algorithm);
      const attrs: Record<string, string> = req.attributes;
      if (req.op === 'get') {
        const value = await getSecret(bus, session, attrs);
        finish({ ok: true, value: value ? value.toString('base64') : null, algorithm: session.algorithm });
      } else if (req.op === 'set') {
        const coll = await defaultCollection(bus);
        const value = Buffer.from(String(req.value), 'base64');
        const props = [
          ['org.freedesktop.Secret.Item.Label', ['s', String(req.label || 'DKG Mini secret')]],
          ['org.freedesktop.Secret.Item.Attributes', ['a{ss}', Object.entries(attrs)]],
        ];
        const reply = await bus.call(SS, coll, 'org.freedesktop.Secret.Collection', 'CreateItem', 'a{sv}(oayays)b',
          [props, encodeSecret(session, value), true]);
        await runPrompt(bus, reply.body[1]);
        const back = await getSecret(bus, session, attrs);
        if (!back || !back.equals(value)) throw new Error('the keyring did not return the stored value');
        finish({ ok: true, algorithm: session.algorithm });
      } else if (req.op === 'delete') {
        const items = await findItems(bus, attrs);
        for (const item of items) {
          const reply = await bus.call(SS, item, 'org.freedesktop.Secret.Item', 'Delete', '', []);
          await runPrompt(bus, reply.body[0]);
        }
        finish({ ok: true });
      } else {
        fail('error', 'unknown op');
      }
    } catch (e: any) {
      const name = e && e.dbusName ? String(e.dbusName) : '';
      const code = e && e.code === 'unavailable' ? 'unavailable'
        : e && e.code === 'locked' ? 'locked'
        : e && e.code === 'dismissed' ? 'dismissed'
        : /ServiceUnknown|NameHasNoOwner|Spawn\.|NoReply/.test(name) ? 'unavailable'
        : /IsLocked/.test(name) ? 'locked'
        : 'error';
      fail(code, e && e.message ? e.message : String(e));
    } finally {
      bus.close();
    }
  }

  const chunks: any[] = [];
  process.stdin.on('data', (c: any) => chunks.push(c));
  process.stdin.on('end', () => {
    let req: any;
    try { req = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { fail('error', 'bad request'); return; }
    setTimeout(() => fail('timeout', 'the Secret Service did not answer in time'), Math.max(1000, Number(req.timeoutMs) || 20000)).unref();
    run(req);
  });
}
/* eslint-enable */

/** Source run by the child: tolerant of an esbuild `__name` helper if keepNames is on. */
export function secretServiceHelperSource(): string {
  return `"use strict";var __name=function(t){return t};(${secretServiceHelper.toString()})(require);`;
}

export type HelperRunner = (request: SecretServiceRequest) => SecretServiceResponse;

const HELPER_ENV_KEYS = ['DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'HOME', 'PATH', 'LANG'];

/** Runs the helper in a child Node process. Secrets cross only stdin and stdout. */
export function runSecretServiceHelper(
  request: SecretServiceRequest,
  sourceEnv: NodeJS.ProcessEnv = process.env,
): SecretServiceResponse {
  const result = spawnSync(process.execPath, ['-e', secretServiceHelperSource()], {
    input: JSON.stringify(request),
    timeout: request.timeoutMs + 5_000,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
    // The child needs the session bus address and nothing that changes how Node loads code.
    env: pickEnv(sourceEnv, HELPER_ENV_KEYS),
  });
  if (result.error) {
    return { ok: false, code: 'unavailable', message: `could not run the Secret Service helper: ${result.error.message}` };
  }
  const out = result.stdout?.toString('utf8') ?? '';
  try {
    return JSON.parse(out) as SecretServiceResponse;
  } catch {
    return { ok: false, code: 'error', message: `Secret Service helper exited with ${result.status ?? result.signal}` };
  }
}

function pickEnv(source: NodeJS.ProcessEnv, keys: string[]): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of keys) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

export interface SecretServiceBackendOptions {
  runner?: HelperRunner;
  /** Environment that holds the session bus address (default: this process's). */
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  algorithm?: 'dh' | 'plain';
}

/**
 * Items carry `service=dkg-mini` and `username=<name>`, the attribute names that libsecret's
 * `secret-tool` examples, Python keyring and the Rust `keyring` crate use, so the desktop shell
 * can read the same item later if it ever needs to.
 */
export class SecretServiceBackend implements KeyBackend {
  public readonly kind = 'secret-service' as const;
  public readonly protectedByOs = true;
  public readonly location = 'the desktop keyring (freedesktop Secret Service)';
  private readonly runner: HelperRunner;
  private readonly timeoutMs: number;
  private readonly algorithm?: 'dh' | 'plain';

  constructor(options: SecretServiceBackendOptions = {}) {
    const env = options.env;
    this.runner = options.runner ?? ((req) => runSecretServiceHelper(req, env));
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.algorithm = options.algorithm;
  }

  private attributes(name: SecretName): Record<string, string> {
    return { service: 'dkg-mini', username: name, application: 'dkg-mini' };
  }

  private request(req: Omit<SecretServiceRequest, 'timeoutMs' | 'attributes'>, name: SecretName) {
    // A prompt waits for the user; without one every call finishes in about a second.
    const timeoutMs = req.allowPrompt === false ? Math.min(this.timeoutMs, 10_000) : this.timeoutMs;
    const resp = this.runner({ ...req, attributes: this.attributes(name), timeoutMs, algorithm: this.algorithm });
    if (!resp.ok) throw new KeyStoreError(this.kind, resp.code === 'error' ? 'error' : 'unavailable', resp.message);
    return resp;
  }

  public get(name: SecretName, options: KeyAccessOptions = {}): Buffer | null {
    const resp = this.request({ op: 'get', allowPrompt: options.allowPrompt }, name);
    return resp.value ? Buffer.from(resp.value, 'base64') : null;
  }

  public set(name: SecretName, value: Buffer, label: string, options: KeyAccessOptions = {}): void {
    this.request({ op: 'set', value: value.toString('base64'), label, allowPrompt: options.allowPrompt }, name);
  }

  public delete(name: SecretName): void {
    this.request({ op: 'delete' }, name);
  }
}
