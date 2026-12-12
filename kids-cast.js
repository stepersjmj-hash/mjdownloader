/**
 * 하이쮸 플레이어 — 스피커(구글 홈·네스트·스피커 그룹 '멀티룸')로 소리 보내기 (/kids/cast/*)
 *
 * 의존성 없이 직접 구현 (Reelsnap 은 npm 패키지를 안 씀 — Docker 빌드에 네트워크 불필요):
 *  - 기기 찾기: mDNS(_googlecast._tcp.local) 질의를 각 IPv4 인터페이스에서 임시 포트로 보냄 → 기기가 그 포트로 바로 답함(legacy unicast).
 *    docker-compose 가 network_mode: host 라 NAS 랜에서 그대로 보임. 스피커 그룹도 기기 하나처럼 나옴(md = 'Google Cast Group', 포트가 8009 가 아님).
 *  - 조종: Cast v2 = TLS(인증서 검사 안 함) + [4바이트 길이 + protobuf CastMessage]. Default Media Receiver(CC1AD845)를 띄우고 mp3 주소를 LOAD.
 *  - 소리: 서버가 유튜브(yt-dlp)·NAS 파일(ffmpeg)을 mp3 로 만들어 캐시해 두고, 스피커는 랜 주소 http://<NAS 랜 IP>:<PORT>/kids/cast/media?k=… 로 받아 감
 *    (스피커는 구글 DNS 를 써서 DDNS 주소면 공유기 헤어핀이 필요 — 랜 IP 가 더 확실). CAST_MEDIA_BASE 로 바꿀 수 있음.
 *  - 재생 목록(queue)은 서버가 들고 있다가 한 곡이 끝나면(IDLE/FINISHED) 다음 곡을 LOAD. 다음 곡 mp3 는 미리 만들어 둠.
 * 권한: 구글 로그인 토큰의 메일이 KIDS_CAST_ALLOW(쉼표 구분) 또는 config/kids-cast-allow.txt 에 있거나, X-Kids-Pin 헤더가 config/kids-cast-pin.txt 와 같아야 함(바꾸면 빌드 없이 바로) — 공개 서버라 아무 구글 계정이나 집 스피커를 울리면 안 됨.
 */
const dgram = require('dgram');
const tls = require('tls');
const os = require('os');
const fs = require('fs');
const { EventEmitter } = require('events');

const NS = {
  conn: 'urn:x-cast:com.google.cast.tp.connection',
  beat: 'urn:x-cast:com.google.cast.tp.heartbeat',
  recv: 'urn:x-cast:com.google.cast.receiver',
  media: 'urn:x-cast:com.google.cast.media',
};
const APP_ID = 'CC1AD845';   // Default Media Receiver

// ─── mDNS ────────────────────────────────────────────────
function dnsName(name) {
  const parts = name.split('.').filter(Boolean).map(p => { const b = Buffer.from(p); return Buffer.concat([Buffer.from([b.length]), b]); });
  return Buffer.concat([...parts, Buffer.from([0])]);
}
function dnsQuery(name, type) {
  const h = Buffer.alloc(12); h.writeUInt16BE(1, 4);   // id 0, flags 0, qdcount 1
  const q = Buffer.alloc(4); q.writeUInt16BE(type, 0); q.writeUInt16BE(1, 2);
  return Buffer.concat([h, dnsName(name), q]);
}
function readName(buf, off) {
  const labels = []; let jumped = false, end = off, guard = 0;
  while (off < buf.length && guard++ < 64) {
    const len = buf[off];
    if (len === 0) { off++; break; }
    if ((len & 0xc0) === 0xc0) { if (!jumped) end = off + 2; jumped = true; off = ((len & 0x3f) << 8) | buf[off + 1]; continue; }
    labels.push(buf.toString('utf8', off + 1, off + 1 + len)); off += 1 + len;
  }
  return { name: labels.join('.'), end: jumped ? end : off };
}
function parseDns(buf) {
  const out = [];
  if (buf.length < 12) return out;
  const qd = buf.readUInt16BE(4), n = buf.readUInt16BE(6) + buf.readUInt16BE(8) + buf.readUInt16BE(10);
  let off = 12;
  for (let i = 0; i < qd; i++) off = readName(buf, off).end + 4;
  for (let i = 0; i < n && off < buf.length; i++) {
    const nm = readName(buf, off); off = nm.end;
    const type = buf.readUInt16BE(off), len = buf.readUInt16BE(off + 8), rd = off + 10;
    const r = { name: nm.name, type };
    if (type === 12) r.ptr = readName(buf, rd).name;
    else if (type === 33) r.srv = { port: buf.readUInt16BE(rd + 4), target: readName(buf, rd + 6).name };
    else if (type === 1 && len === 4) r.a = [...buf.slice(rd, rd + 4)].join('.');
    else if (type === 16) {
      r.txt = {}; let p = rd;
      while (p < rd + len) { const l = buf[p]; const s = buf.toString('utf8', p + 1, p + 1 + l); const k = s.indexOf('='); if (k > 0) r.txt[s.slice(0, k)] = s.slice(k + 1); p += 1 + l; }
    }
    out.push(r); off = rd + len;
  }
  return out;
}
function lanAddrs() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  return out;
}
// 약 2.5초 동안 묻고 모은 기기 목록. 두 가지로 묻고 받음:
//  1) 각 IPv4 주소의 임시 포트에서 질의 → 기기가 그 포트로 바로 답(legacy unicast)
//  2) 5353 포트(다른 mDNS 데몬과 같이 씀, reuseAddr)에서 224.0.0.251 에 가입해 질의 → 기기가 멀티캐스트로 답
//     (NAS 방화벽이 임시 포트로 오는 답을 막는 경우 대비 — 2026-12-10 NAS 에서 기기가 0개로 나와 추가)
// 답에 A 레코드가 없으면 답을 보낸 주소를 씀. lastScan 에 진단 정보(인터페이스·받은 패킷·보낸 주소·오류)
let lastScan = null;
function discover(ms = 2500) {
  return new Promise(resolve => {
    const recs = [], socks = [], diag = { at: Date.now(), ifaces: lanAddrs(), sent: 0, packets: 0, from: new Set(), errors: [] };
    const onMsg = (m, rinfo) => { diag.packets++; try { const rs = parseDns(m); if (rs.some(r => r.name.includes('_googlecast'))) diag.from.add(rinfo.address); for (const r of rs) recs.push({ ...r, from: rinfo.address }); } catch {} };
    const sendErr = (a, e) => { const m = `send ${a}: ${e.code || e.message}`; if (!diag.errors.includes(m)) diag.errors.push(m); };
    const ask = (name, type) => { const q = dnsQuery(name, type); for (const s of socks) if (s.ready) for (const a of s.ifs) { try { s.setMulticastInterface(a); s.send(q, 5353, '224.0.0.251', e => { if (e) sendErr(a, e); else diag.sent++; }); } catch (e) { sendErr(a, e); } } };
    for (const addr of diag.ifaces) {
      try {
        const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
        s.ifs = [addr];
        s.on('error', e => diag.errors.push(`${addr}: ${e.code || e.message}`));
        s.on('message', onMsg);
        s.bind(0, addr, () => { s.ready = true; ask('_googlecast._tcp.local', 12); });
        socks.push(s);
      } catch (e) { diag.errors.push(`${addr}: ${e.code || e.message}`); }
    }
    try {
      const m = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      m.ifs = diag.ifaces;
      m.on('error', e => diag.errors.push(`5353: ${e.code || e.message}`));
      m.on('message', onMsg);
      m.bind(5353, () => {
        for (const a of diag.ifaces) { try { m.addMembership('224.0.0.251', a); } catch (e) { diag.errors.push(`join ${a}: ${e.code || e.message}`); } }
        m.ready = true; ask('_googlecast._tcp.local', 12);
      });
      socks.push(m);
    } catch (e) { diag.errors.push(`5353: ${e.code || e.message}`); }
    // 중간에 한 번 더: PTR 은 왔는데 SRV/TXT/A 가 빠진 기기는 따로 물음
    setTimeout(() => {
      ask('_googlecast._tcp.local', 12);
      const ptrs = recs.filter(r => r.ptr && r.name === '_googlecast._tcp.local').map(r => r.ptr);
      for (const p of new Set(ptrs)) {
        if (!recs.some(r => r.name === p && r.srv)) ask(p, 33);
        if (!recs.some(r => r.name === p && r.txt)) ask(p, 16);
        const srv = recs.find(r => r.name === p && r.srv);
        if (srv && !recs.some(r => r.name === srv.srv.target && r.a)) ask(srv.srv.target, 1);
      }
    }, ms * 0.5);
    setTimeout(() => {
      socks.forEach(s => { try { s.close(); } catch {} });
      const devs = new Map();
      const ptrs = new Set(recs.filter(r => r.ptr && r.name === '_googlecast._tcp.local').map(r => r.ptr));
      for (const inst of ptrs) {
        const srv = recs.find(r => r.name === inst && r.srv), txt = (recs.find(r => r.name === inst && r.txt) || {}).txt || {};
        if (!srv) continue;
        const a = recs.find(r => r.name === srv.srv.target && r.a);
        const host = a ? a.a : srv.from;   // A 가 없으면 답을 보낸 기기 주소
        if (!host) continue;
        const id = txt.id || inst;
        devs.set(id, { id, name: txt.fn || inst.split('._googlecast')[0], model: txt.md || '', host, port: srv.srv.port, group: txt.md === 'Google Cast Group' });
      }
      const list = [...devs.values()].sort((x, y) => (y.group - x.group) || x.name.localeCompare(y.name, 'ko'));
      lastScan = { ...diag, from: [...diag.from], found: list.length };
      resolve(list);
    }, ms);
  });
}

// ─── Cast v2 연결 ────────────────────────────────────────
function varint(n) { const b = []; do { let x = n & 0x7f; n >>>= 7; if (n) x |= 0x80; b.push(x); } while (n); return Buffer.from(b); }
function pbStr(field, s) { const b = Buffer.from(s, 'utf8'); return Buffer.concat([Buffer.from([(field << 3) | 2]), varint(b.length), b]); }
function encodeMsg(src, dst, ns, payload) {
  const body = Buffer.concat([Buffer.from([0x08, 0x00]), pbStr(2, src), pbStr(3, dst), pbStr(4, ns), Buffer.from([0x28, 0x00]), pbStr(6, payload)]);
  const len = Buffer.alloc(4); len.writeUInt32BE(body.length);
  return Buffer.concat([len, body]);
}
function decodeMsg(buf) {
  const m = {}; let off = 0;
  const rv = () => { let r = 0, s = 0, b; do { b = buf[off++]; r += (b & 0x7f) * 2 ** s; s += 7; } while (b & 0x80); return r; };
  while (off < buf.length) {
    const key = rv(), f = key >> 3, w = key & 7;
    if (w === 0) rv();
    else if (w === 2) { const l = rv(); const v = buf.slice(off, off + l); off += l; if (f === 2) m.src = v.toString(); else if (f === 3) m.dst = v.toString(); else if (f === 4) m.ns = v.toString(); else if (f === 6) m.payload = v.toString(); }
    else if (w === 5) off += 4; else if (w === 1) off += 8; else break;
  }
  return m;
}
class CastConn extends EventEmitter {
  constructor(host, port) { super(); this.host = host; this.port = port; this.reqId = 1; this.pending = new Map(); this.buf = Buffer.alloc(0); this.closed = false; }
  open() {
    return new Promise((resolve, reject) => {
      const s = tls.connect({ host: this.host, port: this.port, rejectUnauthorized: false, timeout: 10000 }, () => {
        this.sock = s; this.localAddress = s.localAddress;
        this.send(NS.conn, { type: 'CONNECT' });
        this.beat = setInterval(() => this.send(NS.beat, { type: 'PING' }), 5000);
        resolve(this);
      });
      s.on('data', d => this.onData(d));
      s.on('timeout', () => s.destroy(new Error('timeout')));
      s.on('error', e => { if (!this.sock) reject(e); this.close(); });
      s.on('close', () => this.close());
    });
  }
  close() {
    if (this.closed) return; this.closed = true;
    clearInterval(this.beat); try { this.sock && this.sock.destroy(); } catch {}
    for (const p of this.pending.values()) { clearTimeout(p.t); p.reject(new Error('연결 끊김')); }
    this.pending.clear(); this.emit('close');
  }
  send(ns, data, dst = 'receiver-0') { if (!this.closed && this.sock) this.sock.write(encodeMsg('sender-0', dst, ns, JSON.stringify(data))); }
  request(ns, data, dst = 'receiver-0', ms = 10000) {
    return new Promise((resolve, reject) => {
      const requestId = this.reqId++;
      const t = setTimeout(() => { this.pending.delete(requestId); reject(new Error('응답 없음 (' + data.type + ')')); }, ms);
      this.pending.set(requestId, { resolve, reject, t });
      this.send(ns, { ...data, requestId }, dst);
    });
  }
  onData(d) {
    this.buf = Buffer.concat([this.buf, d]);
    while (this.buf.length >= 4) {
      const len = this.buf.readUInt32BE(0);
      if (this.buf.length < 4 + len) break;
      const m = decodeMsg(this.buf.slice(4, 4 + len)); this.buf = this.buf.slice(4 + len);
      let j; try { j = JSON.parse(m.payload || '{}'); } catch { continue; }
      if (m.ns === NS.beat) { if (j.type === 'PING') this.send(NS.beat, { type: 'PONG' }, m.src); continue; }
      if (m.ns === NS.conn && j.type === 'CLOSE') { this.emit('appclose', m.src); continue; }
      const p = j.requestId && this.pending.get(j.requestId);
      if (p) { this.pending.delete(j.requestId); clearTimeout(p.t); p.resolve(j); }
      this.emit('message', m.ns, j, m.src);
    }
  }
}

// ─── 모듈 ────────────────────────────────────────────────
module.exports = function kidsCast({ port, makeMp3, mp3Path, authEmail, log = console.log }) {
  // 설정 파일(허용 계정·수동 스피커 목록)은 config/ 폴더를 먼저 봄 — docker-compose 가 NAS 의 /docker/reelsnap/config 를 /app/config 로 붙여 두므로
  // 거기 파일을 고쳐 올리면 빌드 없이 바로 적용(2026-12-11). 없으면 예전 자리(이 폴더, 이미지에 복사된 것)
  const confPath = name => { const P = require('path'); const a = P.join(__dirname, 'config', name); return fs.existsSync(a) ? a : P.join(__dirname, name); };
  // 허용 목록: 환경변수 KIDS_CAST_ALLOW + kids-cast-allow.txt (메일·sub, 쉼표·줄바꿈 구분, # 주석). 파일은 git 에 안 올림.
  // 파일이 바뀌면(수정 시각·크기) 다시 읽음 — 5초에 한 번만 확인
  let allowCache = { at: 0, key: '', set: new Set() };
  function allowSet() {
    if (Date.now() - allowCache.at < 5000) return allowCache.set;
    const f = confPath('kids-cast-allow.txt');
    let key = 'none', txt = '';
    try { const st = fs.statSync(f); key = `${f}:${st.mtimeMs}:${st.size}`; if (key !== allowCache.key) txt = fs.readFileSync(f, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') log('[cast] 허용 목록 못 읽음', f, e.code || e.message); }
    if (key !== allowCache.key) {
      const set = new Set(`${process.env.KIDS_CAST_ALLOW || ''},${txt.replace(/#.*$/gm, '')}`.toLowerCase().split(/[,\s]+/).filter(Boolean));
      log(`[cast] 스피커 보내기 허용 계정 ${set.size}개 (${key === 'none' ? '파일 없음' : f})`);
      allowCache = { at: Date.now(), key, set };
    } else allowCache.at = Date.now();
    return allowCache.set;
  }
  allowSet();
  // PIN(2026-12-11): 로그인 없이 쓰는 길. config/kids-cast-pin.txt 의 첫 낱말(4자 이상, # 주석). 페이지가 X-Kids-Pin 헤더로 보냄.
  // 바뀌면 다시 읽음(5초). 틀리면 IP 마다 5번에 10분 잠금 + 전체 1시간에 20번 틀리면 1시간 동안 PIN 끔(로그인은 계속 됨)
  let pinCache = { at: 0, key: '', pin: '' };
  function pinNow() {
    if (Date.now() - pinCache.at < 5000) return pinCache.pin;
    const f = confPath('kids-cast-pin.txt');
    let key = 'none', pin = pinCache.pin;
    try { const st = fs.statSync(f); key = `${st.mtimeMs}:${st.size}`; if (key !== pinCache.key) pin = (fs.readFileSync(f, 'utf8').replace(/#.*$/gm, '').trim().split(/\s+/)[0] || ''); } catch { pin = ''; }
    if (pin.length < 4) pin = '';
    if (key !== pinCache.key) log(`[cast] PIN ${pin ? '설정됨' : '없음(로그인만)'}`);
    pinCache = { at: Date.now(), key, pin };
    return pin;
  }
  pinNow();
  const pinFails = new Map();      // ip → {n, until}
  let pinGlobal = { from: 0, n: 0, until: 0 };
  const clientIp = req => String(req.headers['x-real-ip'] || String(req.headers['x-forwarded-for'] || '').split(',').pop().trim() || req.socket.remoteAddress || '');
  // → 'ok' | 'bad' | 'locked' | 'off'
  function checkPin(req, given) {
    const pin = pinNow();
    if (!pin) return 'off';
    const now = Date.now(), ip = clientIp(req);
    if (pinGlobal.until > now) return 'locked';
    const f = pinFails.get(ip);
    if (f && f.until > now) return 'locked';
    const a = Buffer.from(String(given)), b = Buffer.from(pin);
    if (a.length === b.length && require('crypto').timingSafeEqual(a, b)) { pinFails.delete(ip); return 'ok'; }
    const g = pinFails.get(ip) || { n: 0, until: 0 };
    g.n++; if (g.n >= 5) { g.n = 0; g.until = now + 10 * 60e3; }
    if (pinFails.size > 5000) pinFails.clear();
    pinFails.set(ip, g);
    if (now - pinGlobal.from > 3600e3) pinGlobal = { from: now, n: 0, until: 0 };
    if (++pinGlobal.n >= 20) { pinGlobal.until = now + 3600e3; log('[cast] PIN 이 너무 많이 틀려 1시간 동안 막음'); }
    log('[cast] PIN 틀림', ip);
    return g.until > now ? 'locked' : 'bad';
  }
  let devCache = { at: 0, list: [] }, scanning = null;
  const sessions = new Map();   // 기기 id → 세션

  // 수동 목록: mDNS 가 막힌 곳(2026-12-10 NAS: 방화벽 등으로 mDNS 응답 0개)용. 이 폴더의 kids-cast-devices.txt 한 줄에 하나
  //   IP[:포트] 이름 [그룹]    예) 192.168.22.14 미니스피커 / 192.168.22.9:32103 멀티룸 그룹   (포트 없으면 8009, # 주석)
  // mDNS 로 찾은 기기와 주소:포트가 같으면 mDNS 쪽을 씀. 스피커 그룹은 대표 기기가 바뀌면 주소·포트가 바뀌므로 그때 고쳐야 함
  function manualDevices() {
    let txt = '';
    try { txt = fs.readFileSync(confPath('kids-cast-devices.txt'), 'utf8'); } catch { return []; }
    const out = [];
    for (const line of txt.split(/\r?\n/)) {
      const m = /^\s*(\d{1,3}(?:\.\d{1,3}){3})(?::(\d+))?\s+(.+?)\s*$/.exec(line.replace(/#.*$/, ''));
      if (!m) continue;
      let name = m[3], group = false;
      if (/\s(그룹|group)$/i.test(name)) { group = true; name = name.replace(/\s+(그룹|group)$/i, ''); }
      const port = +(m[2] || 8009);
      out.push({ id: `m:${m[1]}:${port}`, name, model: group ? 'Google Cast Group' : '(수동 목록)', host: m[1], port, group, manual: true });
    }
    return out;
  }
  async function devices(force) {
    if (!force && Date.now() - devCache.at < 60000 && devCache.list.length) return devCache.list;
    if (!scanning) scanning = (process.env.KIDS_CAST_NO_MDNS === '1' ? Promise.resolve([]) : discover()).then(found => {   // NO_MDNS = 수동 목록 시험용
      const seen = new Set(found.map(d => `${d.host}:${d.port}`));
      const list = [...found, ...manualDevices().filter(d => !seen.has(`${d.host}:${d.port}`))];
      if (list.length || !devCache.list.length) devCache = { at: Date.now(), list };
      return devCache.list;
    }).finally(() => { scanning = null; });
    return scanning;
  }

  function newSession(dev) {
    return { dev, conn: null, transportId: null, appSession: null, mediaSessionId: null, queue: [], pos: -1, loop: true, gen: 0,
      player: 'IDLE', cur: 0, dur: 0, at: Date.now(), rate: 1, volume: null, loading: false, error: '', errs: 0 };
  }
  function stateOf(S) {
    const it = S.queue[S.pos];
    const playing = S.player === 'PLAYING';
    const cur = S.cur + (playing ? (Date.now() - S.at) / 1000 * (S.rate || 1) : 0);
    return { dev: S.dev.id, name: S.dev.name, id: it ? it.id : '', title: it ? it.title || it.id : '', pos: S.pos, len: S.queue.length,
      player: S.player, playing: playing || S.player === 'BUFFERING' || S.loading, loading: S.loading, cur: S.dur ? Math.min(cur, S.dur) : cur, dur: S.dur,
      rate: S.rate, volume: S.volume, error: S.error, active: !!(S.conn && S.transportId) };
  }

  async function connect(S) {
    if (S.conn && !S.conn.closed) return S.conn;
    let conn;
    try { conn = await new CastConn(S.dev.host, S.dev.port).open(); }
    catch (e) {   // 그룹은 대표 기기가 바뀌면 주소·포트가 바뀜 → 다시 찾아서 한 번 더
      const fresh = S.dev.manual ? null : (await devices(true)).find(d => d.id === S.dev.id);
      if (!fresh) throw new Error('스피커를 찾지 못했어요 (' + S.dev.name + ')');
      S.dev = fresh;
      conn = await new CastConn(fresh.host, fresh.port).open().catch(() => { throw new Error('스피커 연결 실패 (' + fresh.name + ')'); });
    }
    S.conn = conn; S.transportId = null;
    conn.on('message', (ns, j) => onMessage(S, ns, j));
    conn.on('appclose', src => { if (src === S.transportId) { S.transportId = null; S.mediaSessionId = null; S.player = 'IDLE'; } });
    conn.on('close', () => { if (S.conn === conn) { S.conn = null; S.transportId = null; } });
    return conn;
  }
  function applyReceiver(S, status) {
    if (!status) return;
    if (status.volume && typeof status.volume.level === 'number') S.volume = status.volume.muted ? 0 : status.volume.level;
    const app = (status.applications || []).find(a => a.appId === APP_ID);
    if (S.transportId && (!app || app.transportId !== S.transportId)) {   // 다른 앱(유튜브 뮤직 등)이 스피커를 가져감
      S.transportId = null; S.mediaSessionId = null; S.player = 'IDLE'; S.loading = false;
    }
  }
  async function ensureApp(S) {
    const conn = await connect(S);
    if (S.transportId) return conn;
    let st = await conn.request(NS.recv, { type: 'GET_STATUS' });
    applyReceiver(S, st.status);
    let app = ((st.status || {}).applications || []).find(a => a.appId === APP_ID);
    if (!app) {
      st = await conn.request(NS.recv, { type: 'LAUNCH', appId: APP_ID }, 'receiver-0', 20000);
      app = ((st.status || {}).applications || []).find(a => a.appId === APP_ID);
      for (let i = 0; !app && i < 10; i++) {   // LAUNCH 응답에 아직 없으면 잠깐 기다렸다 다시 확인
        await new Promise(r => setTimeout(r, 700));
        st = await conn.request(NS.recv, { type: 'GET_STATUS' });
        app = ((st.status || {}).applications || []).find(a => a.appId === APP_ID);
      }
      if (!app) throw new Error('스피커에서 재생기를 못 띄웠어요');
    }
    S.transportId = app.transportId; S.appSession = app.sessionId;
    conn.send(NS.conn, { type: 'CONNECT' }, S.transportId);
    return conn;
  }
  function onMessage(S, ns, j) {
    if (ns === NS.recv && j.type === 'RECEIVER_STATUS') { applyReceiver(S, j.status); return; }
    if (ns !== NS.media || j.type !== 'MEDIA_STATUS') return;
    const m = (j.status || [])[0];
    if (!m) return;
    if (m.mediaSessionId) S.mediaSessionId = m.mediaSessionId;
    if (typeof m.currentTime === 'number') { S.cur = m.currentTime; S.at = Date.now(); }
    if (m.media && m.media.duration) S.dur = m.media.duration;
    if (m.playbackRate) S.rate = m.playbackRate;
    if (m.playerState) {
      const was = S.player; S.player = m.playerState;
      if (m.playerState === 'PLAYING') { S.loading = false; S.errs = 0; S.error = ''; preloadNext(S); }
      if (m.playerState === 'IDLE' && was !== 'IDLE' && !S.loading) {
        if (m.idleReason === 'FINISHED') advance(S, 1, true);
        else if (m.idleReason === 'ERROR') { S.error = '이 곡을 스피커가 못 틀었어요'; if (++S.errs < 3) setTimeout(() => advance(S, 1, true), 1000); }
      }
    }
  }
  function nextPos(S, dir) {
    if (!S.queue.length) return -1;
    let p = S.pos + dir;
    if (p >= S.queue.length) p = S.loop ? 0 : -1;
    if (p < 0 && dir < 0) p = S.queue.length - 1;
    return p;
  }
  function advance(S, dir, auto) {
    const p = nextPos(S, dir);
    if (p < 0) { S.player = 'IDLE'; S.loading = false; if (auto) log('[cast] 목록 끝'); return; }
    playAt(S, p, dir).catch(e => log('[cast] 재생 실패', e.message));
  }
  // 다음 곡 mp3 미리 만들기. PLAYING 상태는 5초마다 오므로 같은 곡은 한 번만 시도(실패한 곡을 5초마다 유튜브에 다시 묻지 않게)
  function preloadNext(S) {
    const p = nextPos(S, 1), it = S.queue[p];
    if (!it) return;
    const k = `${it.id}@${it.start || 0}`;
    if (S.preTried === k) return;
    S.preTried = k;
    makeMp3(it.id, it.start || 0).catch(e => log('[cast] 다음 곡 미리 만들기 실패:', it.title || it.id, '—', e.message));
  }
  // 곡을 못 틀었을 때(2026-12-12): 예전엔 그대로 멈춰서, NAS yt-dlp 가 낡아 다음 곡 mp3 를 못 만들자 아침 루틴이 한 곡 뒤 끊겼음.
  //  - 그 곡 문제(e.skip: mp3 를 못 만듦·스피커가 못 받음) → 1초 뒤 같은 방향의 다음 곡
  //  - 그 밖(스피커 연결·응답 없음) → 3초 뒤 같은 곡을 다시
  // 연속으로 MAX_SKIP 번(목록이 더 짧으면 한 바퀴) 또는 다시 틀기 3번이면 멈춤. PLAYING 이 오면 errs 는 0
  const MAX_SKIP = 5;
  function playFailed(S, gen, p, dir, e) {
    S.error = e.message; S.loading = false; S.player = 'IDLE';
    if (++S.errs >= (e.skip ? Math.min(MAX_SKIP, S.queue.length) : 3)) { log(`[cast] ${S.dev.name}: 연속 ${S.errs}번 실패 — 멈춤`); return; }
    setTimeout(() => {
      if (gen !== S.gen) return;   // 그 사이 다른 곡을 고르거나 멈춤
      if (e.skip) advance(S, dir, true);
      else playAt(S, p, dir).catch(e2 => log('[cast] 재생 실패', e2.message));
    }, e.skip ? 1000 : 3000);
  }
  async function playAt(S, p, dir = 1) {
    const it = S.queue[p]; if (!it) return;
    const gen = ++S.gen;
    S.pos = p; S.loading = true; S.error = ''; S.cur = 0; S.dur = 0; S.at = Date.now(); S.player = 'BUFFERING';
    log(`[cast] ${S.dev.name} ← ${it.title || it.id}`);
    try {
      let [{ key }, conn] = await Promise.all([makeMp3(it.id, it.start || 0).catch(e => { e.skip = true; throw e; }), ensureApp(S)]);
      if (gen !== S.gen) return;   // 그 사이 다른 곡을 고름
      if (!S.transportId || conn.closed) conn = await ensureApp(S);   // mp3 를 기다리는 사이 재생기가 닫혔거나 연결이 끊김 → 다시 띄움
      if (gen !== S.gen) return;
      const base = process.env.CAST_MEDIA_BASE || `http://${conn.localAddress}:${port}`;
      const thumb = /^[A-Za-z0-9_-]{11}$/.test(it.id) ? `https://i.ytimg.com/vi/${it.id}/hqdefault.jpg` : undefined;
      const r = await conn.request(NS.media, {
        type: 'LOAD', autoplay: true, currentTime: 0, ...(it.rate && it.rate !== 1 ? { playbackRate: it.rate } : {}),
        media: { contentId: `${base}/kids/cast/media?k=${key}`, contentType: 'audio/mpeg', streamType: 'BUFFERED',
          metadata: { metadataType: 3, title: it.title || it.id, artist: '하이쮸 플레이어', ...(thumb ? { images: [{ url: thumb }] } : {}) } },
      }, S.transportId, 30000);
      if (gen !== S.gen) return;
      if (r.type === 'LOAD_FAILED' || r.type === 'LOAD_CANCELLED' || r.type === 'INVALID_REQUEST') { const e = new Error('스피커가 소리를 못 받았어요 (' + r.type + ')'); e.skip = true; throw e; }
    } catch (e) {
      if (gen !== S.gen) return;
      playFailed(S, gen, p, dir, e);
      throw e;
    }
  }
  async function mediaCmd(S, type, extra = {}) {
    if (!S.conn || !S.transportId || !S.mediaSessionId) throw new Error('스피커에서 재생 중이 아니에요');
    return S.conn.request(NS.media, { type, mediaSessionId: S.mediaSessionId, ...extra }, S.transportId);
  }
  // 5초마다 상태 확인 (시간 보정, 다른 앱이 가져갔는지)
  setInterval(() => {
    for (const S of sessions.values()) {
      if (!S.conn || S.conn.closed) continue;
      S.conn.request(NS.recv, { type: 'GET_STATUS' }).then(j => applyReceiver(S, j.status)).catch(() => {});
      if (S.transportId && S.mediaSessionId) S.conn.request(NS.media, { type: 'GET_STATUS', mediaSessionId: S.mediaSessionId }, S.transportId).then(j => onMessage(S, NS.media, j)).catch(() => {});
    }
  }, 5000).unref();

  async function sessionFor(id) {
    let S = sessions.get(id);
    if (S) return S;
    const dev = (await devices()).find(d => d.id === id) || (await devices(true)).find(d => d.id === id);
    if (!dev) return null;
    S = newSession(dev); sessions.set(dev.id, S);
    return S;
  }
  function cleanItems(arr) {
    return (Array.isArray(arr) ? arr : []).slice(0, 500)
      .filter(x => x && typeof x.id === 'string' && (/^[A-Za-z0-9_-]{11}$/.test(x.id) || x.id.startsWith('nas:')))
      .map(x => ({ id: x.id, title: String(x.title || '').slice(0, 200), start: Math.max(0, Math.floor(+x.start || 0)), rate: +x.rate || 1 }));
  }

  // ─── 아침 루틴 (스피커) ───
  // 페이지가 루틴(시각·요일·스피커)과 그 카테고리 곡 목록을 보내 두면, 서버가 그 시각(페이지의 시간대 tz 기준)에 스피커에서 처음부터 틀어 줌.
  // 구글 계정(sub)마다 하나. 파일에 저장(이미지 다시 빌드하면 지워지지만 페이지가 열릴 때마다 다시 보냄)
  const RT_FILE = process.env.CAST_ROUTINE_FILE || require('path').join(__dirname, 'kids-cast-routines.json');
  // 아침 루틴은 집에 하나(2026-12-11): 누가(어느 계정·PIN·기기) 저장하든 이 하나를 바꾸고, 모든 페이지가 이걸 따라감.
  // RT = { setting: 페이지의 routine 설정 {on,time,days,cat,spk|null} | null, at: 저장 시각, rt: 스피커로 틀 때 쓰는 값(cleanRoutine + last) | null }
  let RT = { setting: null, at: 0, rt: null };
  try {
    const o = JSON.parse(fs.readFileSync(RT_FILE, 'utf8')) || {};
    if ('setting' in o) RT = { setting: o.setting || null, at: o.at || 0, rt: o.rt || null };
    else { const old = Object.values(o).find(r => r && r.time && r.dev); if (old) RT = { setting: { on: true, time: old.time, days: old.days || [], cat: old.cat || '', spk: { id: old.dev, name: old.devName || '', volume: old.volume ?? null } }, at: Date.now(), rt: old }; }   // 예전(계정별) 파일
  } catch {}
  const saveRoutines = () => fs.writeFile(RT_FILE, JSON.stringify(RT), () => {});
  function cleanSetting(s) {
    if (!s || typeof s !== 'object' || !/^\d{1,2}:\d{2}$/.test(s.time || '')) return null;
    const sp = s.spk && s.spk.id ? { id: String(s.spk.id).slice(0, 80), name: String(s.spk.name || '').slice(0, 60), volume: s.spk.volume == null || s.spk.volume === '' || !Number.isFinite(+s.spk.volume) ? null : Math.max(0, Math.min(1, +s.spk.volume)) } : null;
    return { on: !!s.on, time: s.time.padStart(5, '0'), days: (Array.isArray(s.days) ? s.days : []).map(Number).filter(d => d >= 0 && d <= 6).sort(), cat: String(s.cat || '').slice(0, 60), spk: sp };
  }
  function cleanRoutine(j) {
    if (!/^\d{1,2}:\d{2}$/.test(j.time || '')) return null;
    let tz = String(j.tz || 'Asia/Seoul');
    try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); } catch { tz = 'Asia/Seoul'; }
    const items = cleanItems(j.items);
    const vol = j.volume == null || j.volume === '' ? null : Math.max(0, Math.min(1, +j.volume));
    return { on: true, time: j.time.padStart(5, '0'), days: (Array.isArray(j.days) ? j.days : []).map(Number).filter(d => d >= 0 && d <= 6),
      dev: String(j.dev), devName: String(j.devName || '').slice(0, 60), cat: String(j.cat || '').slice(0, 60), tz, volume: Number.isFinite(vol) ? vol : null, items };
  }
  function localNow(tz, at = Date.now()) {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short' }).formatToParts(at).map(x => [x.type, x.value]));
    return { ymd: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}`, dow: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday) };
  }
  const dueNow = (rt, n) => n.hm === rt.time && (!rt.days.length || rt.days.includes(n.dow));
  function nextFire(rt) {   // 다음 울릴 시각(ms) — 1분씩 8일 안에서 찾음
    const t0 = Math.ceil(Date.now() / 60000) * 60000;
    for (let t = t0; t < t0 + 8 * 864e5; t += 60000) if (dueNow(rt, localNow(rt.tz, t))) return t;
    return 0;
  }
  async function fireRoutine(rt) {
    if (!rt.items.length) { log('[cast] 아침 루틴: 틀 곡이 없음'); return; }
    const S = await sessionFor(rt.dev);
    if (!S) { log('[cast] 아침 루틴: 스피커를 못 찾음', rt.devName); return; }
    log(`[cast] ⏰ 아침 루틴 → ${S.dev.name} (${rt.cat || '전체'}, ${rt.items.length}곡)`);
    S.queue = rt.items; S.loop = true; S.errs = 0;
    if (rt.volume != null) {
      try { await connect(S); await S.conn.request(NS.recv, { type: 'SET_VOLUME', volume: { level: rt.volume } }); S.volume = rt.volume; } catch (e) { log('[cast] 아침 루틴 음량 실패', e.message); }
    }
    await playAt(S, 0);
  }
  setInterval(() => {
    const rt = RT.rt;
    if (!rt) return;
    let n; try { n = localNow(rt.tz); } catch { return; }
    if (rt.last === n.ymd || !dueNow(rt, n)) return;
    rt.last = n.ymd; saveRoutines();
    fireRoutine(rt).catch(e => log('[cast] 아침 루틴 실패', e.message));
  }, 15000).unref();

  // ─── HTTP ───
  const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
  const body = req => new Promise((resolve, reject) => { let b = ''; req.on('data', d => { b += d; if (b.length > 200000) req.destroy(); }); req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch (e) { reject(e); } }); });

  // 스피커가 받아 가는 mp3 (인증 없음 — 키는 캐시 파일 이름(해시)이라 추측 불가, 만들어 둔 파일만 줌). Range 지원
  function serveMedia(req, res, q) {
    const file = mp3Path(q.get('k') || '');
    if (!file || !fs.existsSync(file)) { res.writeHead(404); res.end('not found'); return; }
    const size = fs.statSync(file).size;
    const h = { 'Content-Type': 'audio/mpeg', 'Accept-Ranges': 'bytes', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=86400' };
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (m) {
      let s = m[1] === '' ? size - Number(m[2]) : Number(m[1]), e = m[1] !== '' && m[2] !== '' ? Number(m[2]) : size - 1;
      s = Math.max(0, s); e = Math.min(e, size - 1);
      if (s > e) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); res.end(); return; }
      res.writeHead(206, { ...h, 'Content-Range': `bytes ${s}-${e}/${size}`, 'Content-Length': e - s + 1 });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(file, { start: s, end: e }).pipe(res);
    } else {
      res.writeHead(200, { ...h, 'Content-Length': size });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(file).pipe(res);
    }
  }

  return async function handle(req, res, pathname) {
    const q = new URL(req.url, 'http://x').searchParams;
    if (pathname === '/kids/cast/media') return serveMedia(req, res, q);
    // 확인: 허용된 구글 로그인이면 그대로, 아니면 PIN(X-Kids-Pin). PIN 사용자는 모두 sub 'pin' 하나(아침 루틴도 하나)
    let who = await authEmail(req);
    const ALLOW = allowSet();
    const allowed = who && (who.test || ALLOW.has(String(who.email || '').toLowerCase()) || ALLOW.has(String(who.sub)));
    if (!allowed) {
      const given = req.headers['x-kids-pin'];
      const pinOn = !!pinNow();
      if (given) {
        const r = checkPin(req, given);
        if (r === 'ok') who = { sub: 'pin', email: '' };
        else return json(res, 403, { badPin: r !== 'off', pin: pinOn, error: r === 'locked' ? 'PIN 을 여러 번 틀려 잠시 막았어요. 10분 뒤 다시 해 주세요' : r === 'off' ? 'NAS 에 PIN 이 정해져 있지 않아요 — 로그인해 주세요' : 'PIN 이 틀렸어요' });
      } else if (!who) return json(res, 401, { pin: pinOn, error: pinOn ? '로그인하거나 PIN 을 입력해 주세요' : '구글 로그인이 필요합니다' });
      else return json(res, 403, { pin: pinOn, error: ALLOW.size ? '이 구글 계정은 스피커를 쓸 수 없어요' + (pinOn ? ' — PIN 으로 쓸 수 있어요' : '') : 'NAS 서버에 허용할 구글 메일(kids-cast-allow.txt)이 없어요' });
    }
    try {
      if (pathname === '/kids/cast/devices') {
        const list = await devices(q.get('refresh') === '1');
        return json(res, 200, { devices: list.map(d => ({ id: d.id, name: d.name, model: d.model, group: d.group })), ...(list.some(d => !d.manual) ? {} : { scan: lastScan }) });
      }
      if (pathname === '/kids/cast/routine' && req.method === 'GET') {
        const rt = RT.rt;
        return json(res, 200, { setting: RT.setting, at: RT.at, count: rt ? rt.items.length : 0, next: rt ? nextFire(rt) : 0 });
      }
      if (pathname === '/kids/cast/state') {
        const S = sessions.get(q.get('dev') || '');
        return json(res, 200, S ? stateOf(S) : { active: false });
      }
      if (req.method !== 'POST') return json(res, 404, { error: 'not found' });
      const j = await body(req).catch(() => null);
      if (!j) return json(res, 400, { error: 'JSON 아님' });
      if (pathname === '/kids/cast/routine') {
        // mode: 'save' = 루틴 창의 저장(무조건 바꿈) / 'init' = 서버에 아직 없을 때만(서버를 다시 빌드해 잊은 경우) / 'items' = 설정이 같을 때 곡 목록만 새로
        const mode = j.mode, set = cleanSetting(j.setting);
        if (!set) return json(res, 400, { error: '루틴 형식이 잘못됐어요' });
        const same = RT.setting && JSON.stringify(RT.setting) === JSON.stringify(set);
        if ((mode === 'init' && RT.setting) || (mode === 'items' && !same) || !['save', 'init', 'items'].includes(mode)) return json(res, 200, { ok: false, setting: RT.setting, at: RT.at });
        let rt = null;
        if (set.on && set.spk) {
          rt = cleanRoutine({ time: set.time, days: set.days, cat: set.cat, dev: set.spk.id, devName: set.spk.name, volume: set.spk.volume, tz: j.tz, items: j.items });
          if (rt) rt.last = RT.rt && RT.rt.time === rt.time ? RT.rt.last : '';   // 같은 시각이면 오늘 이미 튼 기록 유지
        }
        if (mode !== 'items') { RT.setting = set; RT.at = Date.now(); log(`[cast] 아침 루틴 ${mode === 'init' ? '처음 받음' : '저장'} (${who.sub === 'pin' ? 'PIN' : who.email || who.sub}): ${set.on ? `${set.time} [${set.days.join(',') || '매일'}] ${set.spk ? set.spk.name : 'TV 앱'}` : '꺼짐'}`); }
        RT.rt = rt; saveRoutines();
        return json(res, 200, { ok: true, setting: RT.setting, at: RT.at, next: rt ? nextFire(rt) : 0 });
      }
      const S = await sessionFor(j.dev);
      if (!S) return json(res, 404, { error: '그 스피커를 찾지 못했어요' });
      if (pathname === '/kids/cast/play') {
        const items = cleanItems(j.items);
        if (!items.length) return json(res, 400, { error: '틀 곡이 없어요' });
        S.queue = items; S.loop = j.loop !== false; S.errs = 0;
        const pos = Math.min(Math.max(0, Math.floor(+j.pos || 0)), items.length - 1);
        playAt(S, pos).catch(e => log('[cast] 재생 실패', e.message));
        return json(res, 200, stateOf(S));
      }
      if (pathname === '/kids/cast/ctl') {
        const cmd = j.cmd;
        if (cmd === 'next' || cmd === 'prev' || cmd === 'toggle') S.errs = 0;   // 사람이 누른 것 → 실패 횟수 새로
        if (cmd === 'next' || cmd === 'prev') advance(S, cmd === 'next' ? 1 : -1);
        else if (cmd === 'toggle') {
          if (S.player === 'PAUSED') await mediaCmd(S, 'PLAY');
          else if (S.player === 'PLAYING' || S.player === 'BUFFERING') await mediaCmd(S, 'PAUSE');
          else if (S.pos >= 0) await playAt(S, S.pos);
        }
        else if (cmd === 'seek') await mediaCmd(S, 'SEEK', { currentTime: Math.max(0, +j.t || 0) });
        else if (cmd === 'hello') { await connect(S); const st = await S.conn.request(NS.recv, { type: 'GET_STATUS' }); applyReceiver(S, st.status); }   // 연결만 하고 음량 등 상태 받기
        else if (cmd === 'volume') { await connect(S); const lv = Math.max(0, Math.min(1, +j.level || 0)); await S.conn.request(NS.recv, { type: 'SET_VOLUME', volume: { level: lv } }); S.volume = lv; }
        else if (cmd === 'stop') {
          S.gen++; S.loading = false;
          if (S.conn && S.appSession && S.transportId) await S.conn.request(NS.recv, { type: 'STOP', sessionId: S.appSession }).catch(() => {});
          S.transportId = null; S.mediaSessionId = null; S.player = 'IDLE'; S.queue = []; S.pos = -1;
          if (S.conn) S.conn.close();
        }
        else return json(res, 400, { error: '모르는 명령' });
        return json(res, 200, stateOf(S));
      }
      json(res, 404, { error: 'not found' });
    } catch (e) {
      json(res, 500, { error: e.message });
    }
  };
};
module.exports.discover = discover;
module.exports.lastScan = () => lastScan;
