/**
 * Reelsnap 백엔드 — yt-dlp 기반 프록시 서버 (Instagram + YouTube)
 * 로컬 실행: node server.js  →  http://localhost:3000
 * Render 배포: render.yaml 참고
 * NAS 배포: NAS_DEPLOYMENT.md 참고
 */

const http   = require('http');
const https  = require('https');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');
const { spawn } = require('child_process');

// Render는 PORT 환경변수를 주입함
const PORT = process.env.PORT || 3000;

// ─── 메타데이터 캐시 (5분 TTL) ────────────────────────────
const metaCache = new Map();
const CACHE_TTL = 5 * 60 * 1000;
function getCached(igurl) {
  const entry = metaCache.get(igurl);
  if (!entry) return null;
  if (Date.now() - entry.ts > CACHE_TTL) { metaCache.delete(igurl); return null; }
  return entry.data;
}
function setCache(igurl, data) { metaCache.set(igurl, { data, ts: Date.now() }); }

// ─── yt-dlp 경로 결정 ────────────────────────────────────
// Windows: 폴더 내 yt-dlp.exe 우선
// Linux(Render): pip 설치된 yt-dlp (시스템 PATH)
const IS_WIN    = process.platform === 'win32';
const LOCAL_EXE = path.join(__dirname, 'yt-dlp.exe');
const LOCAL_BIN = path.join(__dirname, 'yt-dlp');

let YT_DLP_BIN;
if (IS_WIN && fs.existsSync(LOCAL_EXE)) {
  // Windows: 폴더 내 .exe
  YT_DLP_BIN = LOCAL_EXE;
} else if (!IS_WIN && fs.existsSync(LOCAL_BIN)) {
  // Linux: curl로 받은 폴더 내 바이너리 (Render 빌드)
  YT_DLP_BIN = LOCAL_BIN;
} else {
  // 시스템 PATH 폴백
  YT_DLP_BIN = 'yt-dlp';
}
console.log(`[yt-dlp] 경로: ${YT_DLP_BIN} (platform: ${process.platform})`);

// ─── ffmpeg 경로 결정 ────────────────────────────────────
// YouTube 1080p+ 같은 분리형 포맷 merge 시 필요. Instagram에는 불필요.
// Windows: ffmpeg.exe, Linux: ffmpeg (프로젝트 루트)
const FFMPEG_WIN = path.join(__dirname, 'ffmpeg.exe');
const FFMPEG_BIN = path.join(__dirname, 'ffmpeg');
let FFMPEG_PATH = null;
if (IS_WIN && fs.existsSync(FFMPEG_WIN)) {
  FFMPEG_PATH = FFMPEG_WIN;
} else if (!IS_WIN && fs.existsSync(FFMPEG_BIN)) {
  FFMPEG_PATH = FFMPEG_BIN;
}
console.log(`[ffmpeg] 경로: ${FFMPEG_PATH || '(없음 — YouTube 720p+ 불가)'}`);

// ─── YouTube JS 챌린지용 JS 런타임 ───────────────────────
// 최근 yt-dlp 는 YouTube 서명(nsig) 해제를 위해 외부 JS 런타임이 필요하다.
// 기본 활성 런타임은 deno 뿐이라, deno 가 없는 서버(NAS/Render 컨테이너)에서는
// 모든 YouTube 요청이 "This video is not available" 로 즉시 실패한다.
//   → --js-runtimes 로 deno / node / bun 을 모두 허용해 컨테이너의 node 로도 풀게 한다.
//     (node 로 풀 때 yt-dlp 가 `node --permission` 을 쓰므로 Node 24 이상 필요)
//
// ⚠ 이 옵션은 콤마 나열('deno,node')이 아니라 플래그를 여러 번 반복해야 한다.
//   콤마로 주면 yt-dlp 가 인식하지 못하고 기본값(deno 만)으로 되돌아가서,
//   deno 가 없는 컨테이너에서는 여전히 'JS runtimes: none' 이 된다.
// 구버전 yt-dlp 에는 이 옵션 자체가 없어서, 시작 시 --help 로 지원 여부를 1회 검사한다.
const JS_RUNTIMES = ['deno', 'node', 'bun'];   // yt-dlp 우선순위 순서
let JS_RUNTIMES_SUPPORTED = false;
let JS_RUNTIMES_DETECTED  = 'none';            // yt-dlp 가 실제로 인식한 런타임 (기동 시 조회)

function jsRuntimeArgs() {
  if (!JS_RUNTIMES_SUPPORTED) return [];
  return JS_RUNTIMES.flatMap(rt => ['--js-runtimes', rt]);
}

// yt-dlp 가 실제로 어떤 JS 런타임을 인식하는지 직접 물어본다.
// -v 는 추출 전에 '[debug] JS runtimes: ...' 를 찍으므로, 존재하지 않는 file:// URL 을
// 주면 네트워크 없이 그 한 줄만 얻을 수 있다. (종료코드는 무시)
function probeJsRuntimes() {
  return new Promise((resolve) => {
    const args = ['-v', '--simulate', ...jsRuntimeArgs(), 'file:///__ytdlp_runtime_probe__'];
    let out = '', done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    let child;
    try { child = spawn(YT_DLP_BIN, args); } catch { return finish('none'); }
    const timer = setTimeout(() => { try { child.kill(); } catch {} finish('none'); }, 15000);
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { out += d; });
    child.on('error', () => { clearTimeout(timer); finish('none'); });
    child.on('close', () => {
      clearTimeout(timer);
      const m = out.match(/JS runtimes:\s*(.+)/);
      finish(m ? m[1].trim() : 'none');
    });
  });
}

function detectJsRuntimesOption() {
  return new Promise((resolve) => {
    const child = spawn(YT_DLP_BIN, ['--help']);
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.on('error', () => resolve(false));
    child.on('close', () => resolve(out.includes('--js-runtimes')));
  });
}

// 실행파일 버전 확인 (없으면 null) — /health 진단용
function probeBin(bin, args) {
  return new Promise((resolve) => {
    let out = '', done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    let child;
    try { child = spawn(bin, args); } catch { return finish(null); }
    const timer = setTimeout(() => { try { child.kill(); } catch {} finish(null); }, 5000);
    child.stdout.on('data', d => { out += d; });
    child.on('error', () => { clearTimeout(timer); finish(null); });
    child.on('close', (code) => { clearTimeout(timer); finish(code === 0 ? out.trim() : null); });
  });
}

// YouTube 믹스/재생목록 링크(?list=RD... 등) 는 재생목록 전체를 먼저 훑어서 느리고
// 실패 여지가 크다. 단일 영상만 받도록 --no-playlist 를 붙인다.
function isYoutubePlaylistUrl(url) {
  if (!url) return false;
  if (!/youtube\.com|youtu\.be/.test(url)) return false;
  return /[?&]list=/.test(url);
}

// 모든 yt-dlp 호출에 공통으로 붙는 인자
function commonYtDlpArgs(url) {
  const args = [];
  args.push(...jsRuntimeArgs());
  if (FFMPEG_PATH) args.push('--ffmpeg-location', FFMPEG_PATH);
  if (isYoutubePlaylistUrl(url)) args.push('--no-playlist');
  return args;
}

// ─── 지원 플랫폼 ──────────────────────────────────────────
const SUPPORTED_HOSTS = [
  'instagram.com',
  'youtube.com',
  'youtu.be',
  'm.youtube.com',
  'tiktok.com',
  'vm.tiktok.com',
  'vt.tiktok.com',
];
function isSupportedUrl(url) {
  if (!url) return false;
  return SUPPORTED_HOSTS.some(h => url.includes(h));
}

// Instagram /reels/ (복수) → /reel/ (단수) 정규화
// 일부 yt-dlp 버전은 복수형 경로를 인식하지 못하므로 사전 치환
function normalizeIgUrl(url) {
  if (!url) return url;
  return url.replace(/(instagram\.com\/)reels\//i, '$1reel/');
}

// ─── AVC(H.264) 우선 포맷 선택 ───────────────────────────
// HEVC(H.265)는 Windows 브라우저 대부분에서 재생 불가.
// 같은 게시물에 AVC 포맷이 있으면 변환 없이 그것을 우선 선택한다.
// (vcodec 표기가 사이트마다 다름: Instagram 'avc1...', TikTok 'h264' — 두 표기 모두 필터)
const FMT_BEST_AVC  = 'best[ext=mp4][vcodec^=avc][acodec!=none]/best[ext=mp4][vcodec^=h264][acodec!=none]/best[ext=mp4][vcodec!=none][acodec!=none]/best[ext=mp4]/best';
const FMT_WORST_AVC = 'worst[ext=mp4][vcodec^=avc][acodec!=none]/worst[ext=mp4][vcodec^=h264][acodec!=none]/worst[ext=mp4][vcodec!=none][acodec!=none]/worst[ext=mp4]/worst';

function isAvc(vcodec) {
  const v = (vcodec || '').toLowerCase();
  return v.startsWith('avc') || v.startsWith('h264');
}

const HEVC_NAMES = new Set(['hevc', 'h265', 'hvc1', 'hev1', 'x265']);

function checkYtDlp() {
  return new Promise((resolve) => {
    const child = spawn(YT_DLP_BIN, ['--version']);
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.on('error', () => resolve(null));
    child.on('close', (code) => resolve(code === 0 ? out.trim() : null));
  });
}

// URL 파싱 헬퍼 (WHATWG URL API 사용 — url.parse 경고 제거)
function parseUrl(reqUrl) {
  return new URL(reqUrl, `http://localhost:${PORT}`);
}

// ─── 메타데이터 추출 ──────────────────────────────────────
function getMediaInfo(instagramUrl) {
  instagramUrl = normalizeIgUrl(instagramUrl);
  return new Promise((resolve, reject) => {
    // 셸을 거치지 않도록 spawn + 인자 배열 사용 (명령어 인젝션 차단)
    const args = ['--dump-json', '--no-warnings', ...commonYtDlpArgs(instagramUrl)];
    args.push(instagramUrl);
    console.log('[yt-dlp] 메타데이터 조회:', instagramUrl);

    const child = spawn(YT_DLP_BIN, args);
    let stdout = '', stderr = '';
    let settled = false;

    // exec 의 timeout:30000 동작 보존
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch {}
      reject(new Error('yt-dlp 응답 시간 초과 (30초)'));
    }, 30000);

    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });

    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(e.message));
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(stderr.trim() || `yt-dlp 종료코드 ${code}`));

      try {
        const lines = stdout.trim().split('\n').filter(Boolean);
        const items = lines.map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
        if (!items.length) return reject(new Error('미디어 정보를 가져오지 못했습니다.'));

        const links = [];
        const thumbnail = items[0].thumbnail || null;

        items.forEach((item, i) => {
          const idx   = i + 1;
          const ext   = (item.ext || 'mp4').toLowerCase();
          const isImg = ['jpg','jpeg','png','webp','gif'].includes(ext);
          const type  = isImg ? 'image' : 'video';

          const itemThumb = (() => {
            if (item.thumbnails && item.thumbnails.length) {
              const sorted = [...item.thumbnails].sort((a, b) => (b.width || 0) - (a.width || 0));
              return sorted[0].url || null;
            }
            return item.thumbnail || null;
          })();

          if (isImg && item.url) {
            links.push({ url: item.url, quality: 'Original', type, index: idx, igurl: instagramUrl, thumbnail: itemThumb });
          } else if (item.formats && item.formats.length > 0) {
            // 영상+음성이 이미 합쳐진(muxed) 포맷만 선택 — ffmpeg 없이 재생 가능
            const vf = item.formats.filter(f =>
              f.vcodec && f.vcodec !== 'none' &&
              f.acodec && f.acodec !== 'none'
            );
            // 같은 해상도에 AVC/HEVC가 모두 있으면 AVC(H.264) 우선 — 변환 없이 호환 확보
            const byHeight = new Map();
            vf.forEach(f => {
              const key = f.height || 0;
              const cur = byHeight.get(key);
              if (!cur || (isAvc(f.vcodec) && !isAvc(cur.vcodec))) byHeight.set(key, f);
            });
            const chosen = [...byHeight.values()].sort((a, b) => (b.height || 0) - (a.height || 0));
            chosen.forEach(f => {
              const q = f.height ? `${f.height}p` : (f.format_note || 'HD');
              links.push({ quality: q, type: 'video', index: idx, igurl: instagramUrl, fmtId: f.format_id, vcodec: f.vcodec || null, thumbnail: itemThumb });
            });
            if (!chosen.length) {
              // muxed 포맷이 없으면 yt-dlp가 자체 선택하도록 AVC 우선 포맷 문자열 사용
              links.push({ quality: 'HD', type: 'video', index: idx, igurl: instagramUrl, fmtId: FMT_BEST_AVC, thumbnail: itemThumb });
            }
          } else {
            links.push({ quality: 'HD', type: 'video', index: idx, igurl: instagramUrl, fmtId: FMT_BEST_AVC, thumbnail: itemThumb });
          }
        });

        if (!links.length) return reject(new Error('다운로드 가능한 미디어를 찾지 못했습니다.'));
        resolve({ success: true, links, thumbnail });
      } catch (e) {
        reject(new Error('파싱 오류: ' + e.message));
      }
    });
  });
}

// ─── yt-dlp 스트리밍 ──────────────────────────────────────
// temp 파일 경유 대상:
//   1) merge 필요 포맷(YouTube 720p+ 의 bv+ba) — stdout 파이핑 시 moov atom 문제
//   2) AVC 여부가 불확실한 mp4 — 코덱 검사 후 HEVC 면 AVC 자동 변환
// vc 파라미터로 AVC 가 확정된 mp4 와 오디오(m4a 등)는 stdout 파이핑 유지.

function isMergeFormat(fmt) {
  // yt-dlp 포맷 문자열의 '+' 가 분리 스트림 merge 를 의미
  // URL 인코딩된 경우 %2B 도 포함되어 있을 수 있음
  return fmt.includes('+') || fmt.toLowerCase().includes('%2b');
}

function handleStream(req, res) {
  const qs         = parseUrl(req.url).searchParams;
  const igurl      = normalizeIgUrl(qs.get('igurl'));
  const idx        = parseInt(qs.get('idx') || '1', 10);
  const fmt        = qs.get('fmt') || FMT_BEST_AVC;
  const ext        = qs.get('ext') || 'mp4';   // mp4(기본) / m4a(오디오) 등
  const vc         = qs.get('vc')  || '';      // 메타데이터에서 확인된 vcodec (AVC 확정이면 직접 스트리밍)
  const fnPrefix   = qs.get('fn')  || 'download';
  const isDownload = qs.get('dl')  === '1';

  if (!igurl) { res.writeHead(400); res.end('igurl 파라미터 필요'); return; }

  // merge 필요, 또는 AVC 확신이 없는 mp4 → temp 파일 방식 (HEVC면 ffmpeg 변환)
  if (ext === 'mp4' && (isMergeFormat(fmt) || !isAvc(vc))) {
    return handleStreamTempFile(req, res, { igurl, idx, fmt, ext, fnPrefix, isDownload });
  }

  console.log(`[stream] idx=${idx} fmt=${fmt} ext=${ext} ${igurl}`);

  const args = ['--playlist-items', String(idx), '--format', fmt, '--no-warnings'];
  if (ext === 'mp4')  args.push('--merge-output-format', 'mp4');
  args.push(...commonYtDlpArgs(igurl));
  args.push('-o', '-', igurl);

  const child = spawn(YT_DLP_BIN, args);
  let headerSent = false;

  child.stdout.once('data', () => {
    if (headerSent) return;
    headerSent = true;
    const contentType = ext === 'm4a' ? 'audio/mp4'
                      : ext === 'mp3' ? 'audio/mpeg'
                      : 'video/mp4';
    const headers = {
      'Content-Type': contentType,
      'Access-Control-Allow-Origin': '*',
      'Transfer-Encoding': 'chunked',
      'Cache-Control': 'no-cache',
    };
    if (isDownload) headers['Content-Disposition'] = `attachment; filename="${fnPrefix}_${idx}.${ext}"`;
    res.writeHead(200, headers);
  });

  // pipe 의 자동 end 를 끄고 직접 마무리한다.
  // (자동 end 로 두면 yt-dlp 가 한 바이트도 못 내고 죽어도 응답이 200 + 0바이트로 끝나서,
  //  브라우저에 빈 파일이 저장되고 실패 원인이 드러나지 않는다.)
  let exitCode = null, stdoutEnded = false;
  function finishStream() {
    if (exitCode === null || !stdoutEnded) return;
    if (res.writableEnded) return;
    if (headerSent) {
      // 이미 헤더/데이터를 보낸 뒤라 500 을 줄 수 없다.
      // 실패했으면 그냥 end() 하지 말고 연결을 끊어야 브라우저가 '실패'로 처리한다
      // (end() 로 닫으면 잘린 파일이 정상 완료된 것처럼 저장됨).
      if (exitCode !== 0) res.destroy(); else res.end();
      return;
    }
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(exitCode === 0 ? 'yt-dlp 가 빈 결과를 반환했습니다.' : 'yt-dlp 다운로드 실패');
  }

  child.stdout.pipe(res, { end: false });
  child.stdout.on('end', () => { stdoutEnded = true; finishStream(); });
  child.stderr.on('data', d => { const m = d.toString().trim(); if (m) console.log('[yt-dlp]', m); });
  child.on('error', (e) => {
    if (!headerSent && !res.headersSent) { res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(e.message); }
  });
  child.on('close', (code) => { exitCode = code; finishStream(); });
  req.on('close', () => child.kill());
}

// ─── HEVC → AVC 자동 변환 헬퍼 ───────────────────────────
// ffprobe 가 없는 환경 대응: ffmpeg -i 의 stderr 에서 비디오 코덱명 추출
function probeVideoCodec(filePath) {
  return new Promise((resolve) => {
    if (!FFMPEG_PATH) return resolve(null);
    const child = spawn(FFMPEG_PATH, ['-hide_banner', '-i', filePath]);
    let err = '';
    child.stderr.on('data', d => { err += d; });
    child.on('error', () => resolve(null));
    child.on('close', () => {
      const m = err.match(/Video:\s*([A-Za-z0-9_]+)/);
      resolve(m ? m[1].toLowerCase() : null);
    });
  });
}

// 동시 변환 제한 — 일괄 다운로드 시 변환 폭주로 NAS CPU 가 마비되는 것 방지.
// 슬롯이 다 차면 대기 후 순차 실행 (각 변환이 CPU 를 충분히 써서 빨리 끝나도록).
const MAX_CONCURRENT_TRANSCODES = 2;
let activeTranscodes = 0;
const transcodeWaiters = [];
function acquireTranscodeSlot() {
  if (activeTranscodes < MAX_CONCURRENT_TRANSCODES) {
    activeTranscodes++;
    return Promise.resolve();
  }
  return new Promise(resolve => transcodeWaiters.push(resolve));
}
function releaseTranscodeSlot() {
  const next = transcodeWaiters.shift();
  if (next) next();          // 대기자에게 슬롯 승계 (activeTranscodes 유지)
  else activeTranscodes--;
}

// HEVC → H.264 재인코딩 (오디오는 복사). CPU 부하 큼 — HEVC 감지 시에만 호출.
function transcodeToAvc(inPath, outPath) {
  return new Promise((resolve, reject) => {
    const args = [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-i', inPath,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
      '-pix_fmt', 'yuv420p',   // 10bit/HDR HEVC 소스도 브라우저 호환 8bit 로 강제
      '-c:a', 'copy',
      '-movflags', '+faststart',
      outPath,
    ];
    const child = spawn(FFMPEG_PATH, args);
    let err = '';
    child.stderr.on('data', d => { err += d; });
    child.on('error', reject);
    child.on('close', code => {
      if (code === 0) resolve();
      else reject(new Error(err.trim() || `ffmpeg 종료코드 ${code}`));
    });
  });
}

// ─── yt-dlp 스트리밍 (temp 파일 방식) ─────────────────────
// merge 가 필요한 포맷, 또는 AVC 여부가 불확실한 mp4 를 임시 파일에 먼저 저장.
// moov atom 이 파일 앞쪽에 정상 배치되어 재생 가능.
// mp4 는 코덱 검사 후 HEVC 면 ffmpeg 로 AVC(H.264) 변환 후 전송.
function handleStreamTempFile(req, res, opts) {
  const { igurl, idx, fmt, ext, fnPrefix, isDownload } = opts;

  const uniq    = Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
  const tmpPath = path.join(os.tmpdir(), `reelsnap_${uniq}.${ext}`);
  const avcPath = path.join(os.tmpdir(), `reelsnap_${uniq}_avc.mp4`);

  console.log(`[stream-temp] idx=${idx} fmt=${fmt} ext=${ext} → ${tmpPath}`);

  const args = [
    '--playlist-items', String(idx),
    '--format', fmt,
    '--merge-output-format', 'mp4',
    '--no-warnings',
    '--no-part',
    ...commonYtDlpArgs(igurl),
  ];
  args.push('-o', tmpPath, igurl);

  const child = spawn(YT_DLP_BIN, args);
  let cleanupDone = false;

  function cleanup() {
    if (cleanupDone) return;
    cleanupDone = true;
    for (const p of [tmpPath, avcPath]) {
      fs.unlink(p, (err) => {
        if (!err) console.log('[stream-temp] 삭제:', p);
      });
    }
  }

  child.stderr.on('data', d => { const m = d.toString().trim(); if (m) console.log('[yt-dlp]', m); });

  child.on('error', (e) => {
    console.error('[stream-temp] spawn 오류:', e.message);
    if (!res.headersSent) { res.writeHead(500); res.end(e.message); }
    cleanup();
  });

  child.on('close', async (code) => {
    if (res.headersSent || cleanupDone) return; // 이미 클라이언트 끊김 처리됨
    if (code !== 0 || !fs.existsSync(tmpPath)) {
      res.writeHead(500); res.end('yt-dlp 다운로드 실패');
      cleanup();
      return;
    }

    // mp4 코덱 검사 → HEVC 면 AVC(H.264) 로 변환
    let servePath = tmpPath;
    if (ext === 'mp4' && FFMPEG_PATH) {
      const codec = await probeVideoCodec(tmpPath);
      if (codec) console.log(`[stream-temp] 비디오 코덱: ${codec}`);
      if (codec && HEVC_NAMES.has(codec)) {
        console.log(`[stream-temp] HEVC 감지 → AVC 변환 대기 (진행 중 ${activeTranscodes}/${MAX_CONCURRENT_TRANSCODES})`);
        await acquireTranscodeSlot();
        // 슬롯 대기 중 클라이언트가 끊었으면 변환 자체를 생략
        if (cleanupDone || res.destroyed) { releaseTranscodeSlot(); cleanup(); return; }
        try {
          console.log('[stream-temp] AVC 변환 시작 (시간이 걸릴 수 있음)');
          await transcodeToAvc(tmpPath, avcPath);
          servePath = avcPath;
          console.log('[stream-temp] AVC 변환 완료');
        } catch (e) {
          // 변환 실패 시 원본이라도 전송 (다운로드 자체는 성공시킴)
          console.error('[stream-temp] AVC 변환 실패 — 원본 전송:', e.message);
        } finally {
          releaseTranscodeSlot();
        }
      }
      // 변환 대기 중 클라이언트가 끊었으면 중단
      if (cleanupDone || res.destroyed) { cleanup(); return; }
    }

    // 파일 완성 → 브라우저로 전송
    let stat;
    try { stat = fs.statSync(servePath); }
    catch (e) { res.writeHead(500); res.end('temp 파일 접근 실패'); cleanup(); return; }

    const contentType = ext === 'm4a' ? 'audio/mp4' : 'video/mp4';
    const headers = {
      'Content-Type': contentType,
      'Access-Control-Allow-Origin': '*',
      'Content-Length': stat.size,
      'Cache-Control': 'no-cache',
    };
    if (isDownload) headers['Content-Disposition'] = `attachment; filename="${fnPrefix}_${idx}.${ext}"`;
    res.writeHead(200, headers);

    const readStream = fs.createReadStream(servePath);
    readStream.pipe(res);
    readStream.on('close', cleanup);
    readStream.on('error', cleanup);
  });

  // 클라이언트가 중간에 연결 끊으면 yt-dlp 중단 + temp 정리
  req.on('close', () => {
    try { child.kill(); } catch {}
    cleanup();
  });
}

// ─── /audio: 소리만 mp3(128k) 로 — 하이쮸 플레이어(kids 저장소)가 쓴다 ──────
// GET /audio?url=<YouTube URL 또는 11자 ID>&start=<초, 선택: 그 지점부터 끝까지>&fn=<파일명, 선택>
// -x(오디오 추출)는 후처리라 stdout 파이프가 안 되므로 temp 폴더 경유. 원본은 bestaudio(m4a 130k 정도)라 128k 가 상한.
const YT_ID_RE = /^[A-Za-z0-9_-]{11}$/;
function handleAudio(req, res) {
  const qs    = parseUrl(req.url).searchParams;
  let   url   = (qs.get('url') || '').trim();
  const start = Math.max(0, Math.floor(Number(qs.get('start')) || 0));
  const fn    = (qs.get('fn') || '').replace(/[\\/:*?"<>|\r\n]+/g, ' ').trim().slice(0, 120);
  const cors  = { 'Access-Control-Allow-Origin': '*' };
  if (YT_ID_RE.test(url)) url = 'https://www.youtube.com/watch?v=' + url;
  if (!isSupportedUrl(url)) { res.writeHead(400, cors); res.end('url 파라미터 필요 (YouTube URL 또는 영상 ID)'); return; }

  const uniq   = Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
  const tmpDir = path.join(os.tmpdir(), `reelsnap_audio_${uniq}`);
  console.log(`[audio] start=${start} ${url}`);
  const job = audioToMp3(url, start, tmpDir);
  let cleanupDone = false;
  function cleanup() {
    if (cleanupDone) return;
    cleanupDone = true;
    fs.rm(tmpDir, { recursive: true, force: true }, () => {});
  }
  function fail(msg) {
    console.error('[audio]', msg);
    if (!res.headersSent) { res.writeHead(500, cors); res.end(msg); }
    cleanup();
  }
  job.done.then((mp3Path) => {
    if (res.headersSent || cleanupDone) return;
    const stat = fs.statSync(mp3Path);
    const name = (fn || 'audio') + '.mp3';
    res.writeHead(200, {
      ...cors,
      'Content-Type': 'audio/mpeg',
      'Content-Length': stat.size,
      'Content-Disposition': `attachment; filename="audio.mp3"; filename*=UTF-8''${encodeURIComponent(name)}`,
      'Access-Control-Expose-Headers': 'Content-Disposition',
      'Cache-Control': 'no-cache',
    });
    console.log(`[audio] 전송 ${name} (${Math.round(stat.size / 1024)} KB, start=${start})`);
    const rs = fs.createReadStream(mp3Path);
    rs.pipe(res);
    rs.on('close', cleanup);
    rs.on('error', cleanup);
  }, (e) => { if (!cleanupDone) fail(e.message); });
  req.on('close', () => { if (!res.writableEnded) { job.kill(); cleanup(); } });
}

// 유튜브 오디오 → tmpDir/a.mp3 (128k, start 초부터). { done: Promise<mp3 경로>, kill() } — /audio 와 스피커 보내기(/kids/cast)가 같이 씀
function audioToMp3(url, start, tmpDir) {
  fs.mkdirSync(tmpDir, { recursive: true });
  const mp3Path = path.join(tmpDir, 'a.mp3');
  // 1) yt-dlp 로 원본 오디오(m4a)만 받고 2) ffmpeg 로 자르기+mp3 변환.
  //    yt-dlp 의 --download-sections 는 ffmpeg 가 직접 https 로 받아야 해서 NAS 의 static ffmpeg 에선 실패(start 가 있으면 500) → 쓰지 않는다.
  //    ffmpeg 가 없으면(FFMPEG_PATH null) yt-dlp -x 로 폴백(이때 start 는 --download-sections).
  const args = ['--no-warnings', '--no-part', '--no-playlist',
    '--format', 'bestaudio[ext=m4a]/bestaudio',
    ...commonYtDlpArgs(url)];
  if (!FFMPEG_PATH) {
    args.push('-x', '--audio-format', 'mp3', '--audio-quality', '128K');
    if (start > 0) args.push('--download-sections', `*${start}-inf`, '--force-keyframes-at-cuts');
  }
  args.push('-o', path.join(tmpDir, 'a.%(ext)s'), url);
  let proc = null, killed = false;
  const done = new Promise((resolve, reject) => {
    proc = spawn(YT_DLP_BIN, args);
    proc.stderr.on('data', d => { const m = d.toString().trim(); if (m) console.log('[yt-dlp]', m); });
    proc.on('error', (e) => reject(new Error('yt-dlp 실행 오류: ' + e.message)));
    proc.on('close', (code) => {
      if (killed) return reject(new Error('취소됨'));
      if (code !== 0) return reject(new Error('오디오 내려받기 실패 (yt-dlp)'));
      if (!FFMPEG_PATH) return fs.existsSync(mp3Path) ? resolve(mp3Path) : reject(new Error('mp3 파일이 만들어지지 않았습니다'));
      const src = fs.readdirSync(tmpDir).find(f => f.startsWith('a.') && f !== 'a.mp3');
      if (!src) return reject(new Error('내려받은 오디오 파일이 없습니다'));
      ffmpegToMp3(path.join(tmpDir, src), start, mp3Path, (p) => { proc = p; }).then(resolve, reject);
    });
  });
  return { done, kill: () => { killed = true; try { proc && proc.kill(); } catch {} } };
}
// 아무 오디오/영상 파일 → mp3 128k (start 초부터 끝까지)
function ffmpegToMp3(input, start, out, onProc) {
  return new Promise((resolve, reject) => {
    const fa = ['-y', '-hide_banner', '-loglevel', 'error'];
    if (start > 0) fa.push('-ss', String(start));             // 시작 시각부터 끝까지
    fa.push('-i', input, '-vn', '-codec:a', 'libmp3lame', '-b:a', '128k', '-f', 'mp3', out);
    const p = spawn(FFMPEG_PATH, fa);
    if (onProc) onProc(p);
    p.stderr.on('data', d => { const m = d.toString().trim(); if (m) console.log('[ffmpeg]', m); });
    p.on('error', (e) => reject(new Error('ffmpeg 실행 오류: ' + e.message)));
    p.on('close', (c2) => { if (c2 !== 0 || !fs.existsSync(out)) return reject(new Error('mp3 변환 실패 (ffmpeg)')); resolve(out); });
  });
}

// ─── quickstream: 메타데이터 없이 바로 다운로드 (일괄 다운로드용) ──
// temp 파일 경유 — 코덱 검사 후 HEVC 면 AVC(H.264) 자동 변환
function handleQuickStream(req, res) {
  const qs         = parseUrl(req.url).searchParams;
  const igurl      = normalizeIgUrl(qs.get('igurl'));
  const idx        = parseInt(qs.get('idx') || '1', 10);
  const quality    = qs.get('q') || 'low'; // low=최저화질, best=최고화질
  const fnPrefix   = qs.get('fn')  || 'download';
  const isDownload = qs.get('dl')  === '1';

  if (!igurl) { res.writeHead(400); res.end('igurl 파라미터 필요'); return; }

  // AVC 우선 muxed 스트림 (+ 연산자 사용 금지 → merge 불필요)
  const fmt = quality === 'best' ? FMT_BEST_AVC : FMT_WORST_AVC;

  console.log(`[quickstream] idx=${idx} q=${quality} ${igurl}`);
  handleStreamTempFile(req, res, { igurl, idx, fmt, ext: 'mp4', fnPrefix, isDownload });
}

// ─── 썸네일 프록시 ────────────────────────────────────────
function handleThumb(req, res) {
  const src = parseUrl(req.url).searchParams.get('url');
  if (!src) { res.writeHead(400); res.end('url 파라미터 필요'); return; }

  try {
    const parsed    = new URL(src);
    const transport = parsed.protocol === 'https:' ? https : http;
    const proxyReq  = transport.get({
      hostname: parsed.hostname,
      path: parsed.pathname + parsed.search,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        'Referer': 'https://www.instagram.com/',
        'Accept': 'image/webp,image/apng,image/*,*/*;q=0.8',
      },
    }, (upstream) => {
      res.writeHead(upstream.statusCode, {
        'Content-Type': upstream.headers['content-type'] || 'image/jpeg',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'public, max-age=3600',
      });
      upstream.pipe(res);
    });
    proxyReq.on('error', (e) => { if (!res.headersSent) { res.writeHead(502); res.end(); } });
    proxyReq.setTimeout(8000, () => { proxyReq.destroy(); if (!res.headersSent) { res.writeHead(504); res.end(); } });
  } catch (e) {
    res.writeHead(400); res.end('잘못된 URL');
  }
}

// ─── 하이쮸 플레이어(kids) — NAS 폴더 영상 목록·썸네일 ─────────────────
// NAS 의 web/site/mjimage/kids 를 컨테이너에 읽기 전용으로 붙여(docker-compose volumes → /kids) 폴더별 영상 목록을 준다.
// 파일 자체는 Web Station 이 https://stepersjmj.synology.me/site/mjimage/kids/... 로 서빙(Range 지원) — 여기선 목록과 썸네일만.
const KIDS_DIR  = process.env.KIDS_DIR || '/kids';
const KIDS_EXT  = /\.(mp4|m4v|webm|mov|mp3|m4a)$/i;
const KIDS_SKIP = n => n.startsWith('.') || n.startsWith('@') || n === '#recycle';   // .DS_Store, @eaDir(Synology 썸네일 폴더) 등
const THUMB_DIR = path.join(os.tmpdir(), 'reelsnap_kids_thumb');

function kidsSafePath(rel) {
  // 폴더 밖으로 나가는 경로(../) 차단
  const full = path.resolve(KIDS_DIR, String(rel || '').replace(/^[\/]+/, ''));
  return full === path.resolve(KIDS_DIR) || full.startsWith(path.resolve(KIDS_DIR) + path.sep) ? full : null;
}

function handleKidsList(req, res) {
  const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' }); res.end(JSON.stringify(obj)); };
  let top;
  try { top = fs.readdirSync(KIDS_DIR, { withFileTypes: true }); }
  catch (e) { return json(500, { error: `폴더를 읽을 수 없습니다 (${KIDS_DIR}) — docker-compose 의 volumes 설정·권한 확인: ${e.code || e.message}` }); }
  const files = dir => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true })
        .filter(d => d.isFile() && !KIDS_SKIP(d.name) && KIDS_EXT.test(d.name))
        .map(d => { const st = fs.statSync(path.join(dir, d.name)); return { name: d.name, size: st.size, mtime: Math.floor(st.mtimeMs) }; })
        .sort((a, b) => a.name.localeCompare(b.name, 'ko', { numeric: true }));
    } catch { return []; }
  };
  const folders = top.filter(d => d.isDirectory() && !KIDS_SKIP(d.name))
    .map(d => ({ name: d.name, files: files(path.join(KIDS_DIR, d.name)) }))
    .sort((a, b) => a.name.localeCompare(b.name, 'ko', { numeric: true }));
  const root = files(KIDS_DIR);
  if (root.length) folders.unshift({ name: '', files: root });   // kids 바로 아래 파일은 카테고리 없이
  json(200, { folders });
}

// 영상 썸네일: 3초 지점 한 장(없으면 첫 장면)을 320px JPEG 로, /tmp 에 캐시 (파일이 바뀌면 mtime 이 달라져 새로 만듦)
function handleKidsThumb(req, res) {
  const rel  = parseUrl(req.url).searchParams.get('path') || '';
  const full = kidsSafePath(rel);
  if (!full || !KIDS_EXT.test(full) || !fs.existsSync(full)) { res.writeHead(404); res.end('not found'); return; }
  if (!FFMPEG_PATH) { res.writeHead(501); res.end('ffmpeg 없음'); return; }
  const st  = fs.statSync(full);
  const key = require('crypto').createHash('sha1').update(full + ':' + st.mtimeMs).digest('hex');
  const out = path.join(THUMB_DIR, key + '.jpg');
  const send = () => {
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=604800' });
    fs.createReadStream(out).pipe(res);
  };
  if (fs.existsSync(out)) return send();
  fs.mkdirSync(THUMB_DIR, { recursive: true });
  const grab = (ss, next) => {
    const p = spawn(FFMPEG_PATH, ['-v', 'error', '-y', '-ss', String(ss), '-i', full, '-frames:v', '1', '-vf', 'scale=320:-2', '-q:v', '5', out]);
    p.on('close', code => (code === 0 && fs.existsSync(out) && fs.statSync(out).size > 0) ? send() : next());
    p.on('error', next);
  };
  grab(3, () => grab(0, () => { if (!res.headersSent) { res.writeHead(404); res.end('no frame'); } }));   // 음악 파일 등 화면이 없으면 404 → 페이지가 기본 그림
}

// ─── 하이쮸 리모컨 중계 (/kids/remote/*) ─────────────────────
// 폰·PC 페이지(remote) → TV 앱 페이지(tv) 로 "이 영상 틀어", 재생/정지·이전/다음 같은 명령을 넘기고, TV 는 지금 상태를 되돌려 보낸다.
// 채널 = 구글 계정 — 두 쪽이 같은 구글 계정으로 로그인해 있으면 따로 짝짓기 없이 연결된다.
// 인증은 페이지가 이미 가진 구글 액세스 토큰(Authorization: Bearer)을 tokeninfo 로 확인 (sub 를 채널 키로, 토큰 만료까지 캐시).
// 전송은 긴 폴링(최대 25초 대기) — DSM 리버스 프록시가 SSE 를 버퍼링해도 상관없고, 연결이 끊겨도 다음 폴링으로 이어진다.
const REMOTE_WAIT = 25000, REMOTE_KEEP = 60000, TV_ALIVE = 40000;
const remoteTokens = new Map();   // 토큰 → { sub, exp }
const remoteChans  = new Map();   // sub → { seq, msgs:[{seq,to,msg,t}], waiters:Set, tvSeen, tvState, used }
async function remoteAuth(req) {
  const who = await authInfo(req);
  return who ? who.sub : null;
}
// { sub, email, test? } — 스피커 보내기(/kids/cast)는 email 로 허용 목록(KIDS_CAST_ALLOW)을 봄
async function authInfo(req) {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
  if (!m) return null;
  const tok = m[1], hit = remoteTokens.get(tok);
  if (process.env.KIDS_REMOTE_TEST === '1' && tok.startsWith('test:')) return { sub: tok, email: '', test: true };   // 로컬 시험용 (NAS 에선 켜지 말 것)
  if (hit && hit.exp > Date.now()) return hit;
  try {
    const r = await fetch('https://oauth2.googleapis.com/tokeninfo?access_token=' + encodeURIComponent(tok));
    if (!r.ok) return null;
    const j = await r.json();
    const sub = j.sub || j.email;
    if (!sub) return null;
    if (remoteTokens.size > 2000) remoteTokens.clear();
    const who = { sub, email: j.email || '', exp: Date.now() + Math.min(Number(j.expires_in || 600), 3600) * 1000 };
    remoteTokens.set(tok, who);
    return who;
  } catch { return null; }
}
function remoteChan(sub) {
  let c = remoteChans.get(sub);
  if (!c) {
    if (remoteChans.size > 500) {   // 오래 안 쓴 채널부터 정리
      for (const [k, v] of remoteChans) if (!v.waiters.size && Date.now() - v.used > 3600000) remoteChans.delete(k);
    }
    c = { seq: 0, msgs: [], waiters: new Set(), tvSeen: 0, remoteSeen: 0, tvState: null, used: Date.now() };
    remoteChans.set(sub, c);
  }
  c.used = Date.now();
  return c;
}
function remoteReply(c, role, since, res) {
  const now = Date.now();
  const msgs = since < 0 ? [] : c.msgs.filter(x => x.seq > since && x.to === role).map(x => x.msg);
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ seq: c.seq, msgs, tvOnline: now - c.tvSeen < TV_ALIVE, tvState: role === 'remote' ? c.tvState : undefined, tvAge: role === 'remote' && c.tvState ? now - c.tvState.at : undefined, remoteOnline: role === 'tv' ? now - c.remoteSeen < TV_ALIVE : undefined }));
}
function remoteWake(c) {
  for (const w of [...c.waiters]) {
    if (c.msgs.some(x => x.seq > w.since && x.to === w.role)) { c.waiters.delete(w); clearTimeout(w.timer); remoteReply(c, w.role, w.since, w.res); }
  }
}
async function handleRemote(req, res, pathname) {
  const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
  const sub = await remoteAuth(req);
  if (!sub) return json(401, { error: '구글 로그인이 필요합니다' });
  const c = remoteChan(sub);
  const q = parseUrl(req.url).searchParams;

  if (pathname === '/kids/remote/poll') {
    const role = q.get('role') === 'tv' ? 'tv' : 'remote';
    const since = Number(q.get('since') ?? -1);
    const wasOnline = Date.now() - c.tvSeen < TV_ALIVE;
    if (role === 'tv') c.tvSeen = Date.now(); else c.remoteSeen = Date.now();
    if (role === 'tv' && !wasOnline) { for (const w of [...c.waiters]) if (w.role === 'remote') { c.waiters.delete(w); clearTimeout(w.timer); remoteReply(c, w.role, w.since, w.res); } }   // TV 가 켜졌다고 리모컨들에 바로 알림
    if (since < 0 || c.msgs.some(x => x.seq > since && x.to === role)) return remoteReply(c, role, since, res);
    const w = { role, since, res, timer: setTimeout(() => { c.waiters.delete(w); remoteReply(c, role, since, res); }, REMOTE_WAIT) };
    c.waiters.add(w);
    req.on('close', () => { if (c.waiters.delete(w)) clearTimeout(w.timer); });
    return;
  }
  if (pathname === '/kids/remote/send' && req.method === 'POST') {
    let body = '';
    req.on('data', d => { body += d; if (body.length > 20000) req.destroy(); });
    req.on('end', () => {
      let j; try { j = JSON.parse(body); } catch { return json(400, { error: 'JSON 아님' }); }
      const to = j.to === 'tv' ? 'tv' : 'remote', msg = j.msg;
      if (!msg || typeof msg !== 'object') return json(400, { error: 'msg 없음' });
      if (to === 'remote' && msg.type === 'state') {
        // TV 상태는 마지막 것만 둔다 (리모컨이 늦게 붙어도 바로 받음). 리모컨들의 폴링을 깨워 넘김
        c.tvState = { ...msg, at: Date.now() }; c.tvSeen = Date.now();
        for (const w of [...c.waiters]) if (w.role === 'remote') { c.waiters.delete(w); clearTimeout(w.timer); remoteReply(c, w.role, w.since, w.res); }
        return json(200, { ok: true });
      }
      const now = Date.now();
      c.msgs.push({ seq: ++c.seq, to, msg, t: now });
      c.msgs = c.msgs.filter(x => now - x.t < REMOTE_KEEP).slice(-50);
      remoteWake(c);
      json(200, { ok: true, seq: c.seq, tvOnline: now - c.tvSeen < TV_ALIVE });
    });
    return;
  }
  json(404, { error: 'not found' });
}

// ─── 하이쮸 스피커 보내기 (/kids/cast/*, kids-cast.js) ─────────────
// 유튜브·NAS 영상을 mp3 로 만들어 /tmp/reelsnap_cast 에 캐시(최근 60개) → 스피커가 /kids/cast/media?k=키 로 받아 감
const CAST_DIR = path.join(os.tmpdir(), 'reelsnap_cast');
const castJobs = new Map();
const castKey = (id, start) => require('crypto').createHash('sha1').update(`${id}@${start}`).digest('hex').slice(0, 24);
function castMp3Path(key) { return /^[0-9a-f]{24}$/.test(key) ? path.join(CAST_DIR, key + '.mp3') : null; }
function castMp3(id, start) {
  const key = castKey(id, start), out = castMp3Path(key);
  if (fs.existsSync(out)) { const t = new Date(); fs.utimes(out, t, t, () => {}); return Promise.resolve({ key, file: out }); }
  if (castJobs.has(key)) return castJobs.get(key);
  const job = (async () => {
    fs.mkdirSync(CAST_DIR, { recursive: true });
    const tmpDir = path.join(os.tmpdir(), `reelsnap_cast_${key}_${Date.now().toString(36)}`);
    try {
      let mp3;
      if (id.startsWith('nas:')) {
        const full = kidsSafePath(id.slice(4));
        if (!full || !fs.existsSync(full)) throw new Error('NAS 파일이 없어요');
        if (!FFMPEG_PATH) throw new Error('ffmpeg 없음');
        fs.mkdirSync(tmpDir, { recursive: true });
        mp3 = await ffmpegToMp3(full, start, path.join(tmpDir, 'a.mp3'));
      } else {
        mp3 = await audioToMp3('https://www.youtube.com/watch?v=' + id, start, tmpDir).done;
      }
      fs.copyFileSync(mp3, out + '.part'); fs.renameSync(out + '.part', out);
      console.log(`[cast] mp3 준비 ${id} (${Math.round(fs.statSync(out).size / 1024)} KB)`);
      // 오래된 캐시 정리
      const files = fs.readdirSync(CAST_DIR).filter(f => f.endsWith('.mp3')).map(f => ({ f, t: fs.statSync(path.join(CAST_DIR, f)).mtimeMs })).sort((a, b) => b.t - a.t);
      for (const x of files.slice(60)) fs.rm(path.join(CAST_DIR, x.f), { force: true }, () => {});
      return { key, file: out };
    } finally {
      fs.rm(tmpDir, { recursive: true, force: true }, () => {});
    }
  })().finally(() => castJobs.delete(key));
  castJobs.set(key, job);
  return job;
}
const handleCast = require('./kids-cast')({ port: PORT, makeMp3: castMp3, mp3Path: castMp3Path, authEmail: authInfo });

// ─── HTTP 서버 ────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Kids-Pin');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  const { pathname } = parseUrl(req.url);
  if (pathname !== '/kids/remote/poll' && pathname !== '/kids/cast/state' && pathname !== '/kids/cast/media') console.log(`[${new Date().toLocaleTimeString()}] ${req.method} ${pathname}`);   // 폴링은 25초마다라 로그 생략

  if (pathname.startsWith('/kids/remote/')) handleRemote(req, res, pathname);
  else if (pathname.startsWith('/kids/cast/')) handleCast(req, res, pathname);
  else if (pathname === '/thumb')       handleThumb(req, res);
  else if (pathname === '/stream')      handleStream(req, res);
  else if (pathname === '/quickstream') handleQuickStream(req, res);
  else if (pathname === '/audio')       handleAudio(req, res);
  else if (pathname === '/kids/list')   handleKidsList(req, res);
  else if (pathname === '/kids/thumb')  handleKidsThumb(req, res);
  else if (pathname === '/health') {
    // 진단용 — yt-dlp 버전, JS 런타임 감지 결과, ffmpeg 유무를 한눈에 확인.
    // YouTube 가 안 될 때 여기부터 본다 (youtubeReady 가 false 면 그게 원인).
    const ytdlpVer     = await probeBin(YT_DLP_BIN, ['--version']);
    const runtimes     = await probeJsRuntimes();   // yt-dlp 에 직접 물어본 현재 상태
    const youtubeReady = JS_RUNTIMES_SUPPORTED && !!runtimes && runtimes !== 'none';
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      ok: !!ytdlpVer,
      platform: process.platform,
      node: process.version,
      ytdlp: ytdlpVer || null,
      ytdlpPath: YT_DLP_BIN,
      ffmpeg: FFMPEG_PATH || null,
      jsRuntimesOption: JS_RUNTIMES_SUPPORTED,   // yt-dlp 가 --js-runtimes 를 지원하는가
      jsRuntimes: runtimes,                      // yt-dlp 가 인식한 런타임 ('none' 이면 없음)
      youtubeReady,                              // false 면 YouTube 다운로드가 전부 실패한다
      hint: youtubeReady ? null
        : (!ytdlpVer ? 'yt-dlp 를 찾을 수 없습니다.'
        : !JS_RUNTIMES_SUPPORTED ? 'yt-dlp 가 구버전입니다 — 최신 바이너리로 교체하세요.'
        : 'yt-dlp 가 인식하는 JS 런타임이 없습니다 — deno 설치 또는 Node 24 이상 필요.'),
    }, null, 2));

  } else if (pathname === '/msec') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ msec: Date.now() / 1000 }));

  } else if (pathname === '/api/convert') {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', async () => {
      try {
        const { target_url } = JSON.parse(body);
        if (!isSupportedUrl(target_url)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            success: false,
            html: '지원하지 않는 URL입니다. (Instagram, YouTube 지원)'
          }));
        }
        const cached = getCached(target_url);
        if (cached) {
          console.log('[cache] 히트:', target_url);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify(cached));
        }
        const result = await getMediaInfo(target_url);
        if (result.success) setCache(target_url, result);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        let msg = err.message;
        if (msg.includes('login') || msg.includes('private')) msg = '비공개 계정이거나 로그인이 필요한 게시물입니다.';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, html: msg }));
      }
    });

  } else {
    // index.html 서빙 (Render에서도 HTML 직접 접근 가능)
    const name = (pathname === '/' || pathname === '') ? 'index.html' : pathname.slice(1);
    fs.readFile(path.join(__dirname, name), (err, data) => {
      if (err) { res.writeHead(404); res.end('Not found'); return; }
      const ct = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'application/javascript', '.json': 'application/json' };
      res.writeHead(200, { 'Content-Type': ct[path.extname(name)] || 'text/plain' });
      res.end(data);
    });
  }
});

// 기동 준비 — 리스닝 전에 yt-dlp / JS 런타임 점검을 끝낸다.
// (listen 후에 검사하면 첫 몇 백 ms 요청이 --js-runtimes 없이 나가 YouTube 가 실패한다)
(async () => {
  console.log('');
  const v = await checkYtDlp();
  if (!v) {
    console.log('❌ yt-dlp 를 찾을 수 없습니다.');
    console.log('   Windows: yt-dlp.exe 를 이 폴더에 넣고 재시작');
    console.log('   Render:  render.yaml buildCommand 확인');
  } else {
    console.log(`✅ yt-dlp ${v} 감지됨`);
  }

  // YouTube 전용: JS 챌린지 런타임 준비 상태 점검 (yt-dlp 에 직접 물어봄)
  JS_RUNTIMES_SUPPORTED = v ? await detectJsRuntimesOption() : false;
  JS_RUNTIMES_DETECTED  = JS_RUNTIMES_SUPPORTED ? await probeJsRuntimes() : 'none';
  if (v && !JS_RUNTIMES_SUPPORTED) {
    console.log('⚠️  yt-dlp 가 --js-runtimes 를 지원하지 않습니다 (구버전).');
    console.log('   → YouTube 다운로드가 전부 실패합니다. yt-dlp 를 최신으로 교체하세요.');
  } else if (JS_RUNTIMES_DETECTED !== 'none') {
    console.log(`✅ YouTube JS 런타임: ${JS_RUNTIMES_DETECTED}`);
  } else if (v) {
    console.log(`⚠️  yt-dlp 가 인식하는 JS 런타임이 없습니다 (node ${process.version}).`);
    console.log('   → YouTube 다운로드가 전부 실패합니다. deno 설치 또는 Node 24 이상 필요.');
  }

  server.listen(PORT, () => {
    console.log(`✅ http://localhost:${PORT}   (진단: /health)`);
    console.log('   종료: Ctrl+C\n');
  });
})();
