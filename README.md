# Reelsnap

인스타그램 릴스/게시물, YouTube 영상, TikTok 영상을 브라우저에서 바로 다운로드하는 웹 서비스. yt-dlp 기반 프록시 서버를 경유해 인스타그램 CDN의 IP 잠금 이슈를 우회합니다.

**지원 플랫폼**: Instagram (릴스, 게시물, 이미지), YouTube (영상, 쇼츠, 오디오 추출), TikTok (영상, 워터마크 없음, 일괄 다운로드).

**코덱 호환성**: 다운로드되는 mp4 는 AVC(H.264) 를 우선합니다. AVC 포맷이 있으면 변환 없이 그것을 선택하고, HEVC(H.265) 만 제공되는 영상은 서버에서 ffmpeg 로 자동 변환 후 전송합니다. (하단 [HEVC → AVC 자동 변환](#hevc--avc-자동-변환) 참고)

**요구 환경**: 서버는 **Node 24 이상** + **최신 yt-dlp** 가 필요합니다. YouTube 가 서명 해제에 JS 챌린지를 쓰기 때문입니다. (하단 [YouTube JS 런타임](#youtube-js-런타임-필수) 참고)

## 접속 URL

| 환경 | URL | 용도 |
|---|---|---|
| NAS (주 서버) | https://stepersjmj.synology.me:8443/ | 메인 서비스 — 빠름, 일괄 다운로드 안정적 |
| Render (백업) | https://mjdownloader-fo5w.onrender.com/ | NAS 점검 시 폴백, 자동 배포 — **YouTube 불가** (아래 참고) |
| GitHub Pages | https://stepersjmj-hash.github.io/mjdownloader/ | 정적 프론트 — API는 Render 호출 |

## 기술 스택

- **프론트엔드**: HTML + Vanilla JavaScript + CSS (프레임워크 없음)
- **백엔드**: Node.js 24+ (내장 `http` 모듈만 사용, 외부 의존성 0개)
- **미디어 추출**: [yt-dlp](https://github.com/yt-dlp/yt-dlp)
- **배포**: Render (자동) + Synology NAS Docker (수동)

## 프로젝트 구조

```
.
├── server.js                 # Node.js HTTP 서버 (백엔드 API + 정적 파일 서빙)
├── index.html                # 프론트엔드 페이지 (탭 네비게이션)
├── app.js                    # 프론트 코어 — 공통 유틸 + 탭 전환 + 백엔드 분기
├── app_instagram.js          # Instagram 플랫폼 모듈
├── app_youtube.js            # YouTube 플랫폼 모듈
├── app_tiktok.js             # TikTok 플랫폼 모듈 (단일 + 일괄)
├── style.css                 # 스타일 (탭 + 플랫폼 컬러 포함)
├── package.json              # postinstall 훅으로 yt-dlp 다운로드
├── scripts/
│   └── install-ytdlp.js      # yt-dlp 자동 설치 (Render 빌드용)
├── render.yaml               # Render 배포 설정
├── Dockerfile                # NAS Docker 이미지 (빌드 네트워크 불필요)
├── docker-compose.yml        # NAS 컨테이너 설정 (host 네트워크 모드)
├── .dockerignore
├── .gitignore
├── NAS_DEPLOYMENT.md         # NAS 배포 상세 가이드
└── README.md
```

**프론트 모듈 구조**: `app.js` 가 공통 유틸/탭 전환을 담당하고, 각 플랫폼은 `app_<platform>.js` 에서 독립적으로 로직을 처리합니다. 새 플랫폼 추가 시 `app_tiktok.js` 같이 파일 하나 추가 + `index.html` 에 탭/섹션만 넣으면 됩니다.

## 사용 방법

### Instagram 탭
1. 인스타그램에서 릴스/게시물 링크 복사
2. 입력창에 URL 붙여넣기 → **다운로드** 버튼 클릭
3. 썸네일 + 화질 옵션 표시됨
4. 항목의 **⬇ 다운로드** 버튼 클릭

**일괄 다운로드**: 텍스트를 통째로 붙여넣으면 정규식으로 URL을 자동 추출해 체크박스 목록으로 보여주고, 선택한 것들을 순차 저장합니다.

### YouTube 탭
1. YouTube 영상 URL 복사 (`watch`, `shorts`, `youtu.be` 전부 지원)
2. 입력창에 붙여넣고 **품질 선택** (360p / 720p / 1080p / Best / Audio)
3. **다운로드** 버튼 클릭

- **360p, Audio**: ffmpeg 없이 즉시 다운로드 시작 (빠름)
- **720p 이상**: 영상+음성 분리 스트림을 ffmpeg로 병합 — 1~3분 소요 (영상 길이에 따라)
- **재생목록/믹스 링크 지원**: `&list=RD...` 가 붙은 링크(자동 재생 믹스)를 넣어도 **그 영상 하나만** 받습니다 (`--no-playlist`)
- **코덱**: 360p / 720p / 1080p 는 AVC(H.264) 를 우선 선택합니다. **Best(4K) 는 예외** — 유튜브가 AVC 를 1080p 까지만 제공하므로 VP9 또는 AV1 로 받아집니다. 편집기·구형 플레이어 호환이 중요하면 1080p 이하를 고르세요.

### TikTok 탭
1. TikTok 앱/웹에서 영상 링크 복사 (`www.tiktok.com/@user/video/...`)
2. 입력창에 붙여넣고 **다운로드** 버튼 클릭 → 워터마크 없는 mp4 저장

- **AVC(h264) 우선 선택**: TikTok 은 h264(대개 540~720p)와 h265(대개 1080p)를 함께 제공하는데, 호환성과 속도를 위해 h264 를 우선 선택합니다 (변환 불필요 → 즉시 다운로드). h265 만 제공되는 영상은 서버가 자동으로 AVC 변환합니다.

**일괄 다운로드**: 텍스트를 통째로 붙여넣으면 TikTok URL을 자동 추출(쿼리스트링·중복 제거)해 체크박스 목록으로 보여주고, 선택한 것들을 순차 저장합니다.

- TikTok 은 영상+음성이 합쳐진(muxed) 포맷만 제공하므로 **ffmpeg 없이 즉시 다운로드**됩니다. 오디오 전용 추출은 지원하지 않습니다(별도 오디오 스트림 없음).

### `/audio` — 소리만 mp3 (다른 앱에서 쓰는 API)

하이쮸 플레이어([kids](https://github.com/stepersjmj-hash/kids))의 "mp3 다운로드" 버튼이 NAS 의 이 엔드포인트를 부릅니다. 탭 UI 에는 없습니다.

```
GET /audio?url=<YouTube URL 또는 11자 영상 ID>&start=<초>&fn=<파일명>
```
- 소리만 **mp3 128k** 로 변환해 `attachment` 로 응답 (유튜브 원본이 130k 안팎이라 그 이상은 의미 없음)
- `start` 가 있으면 그 지점부터 끝까지만 (`--download-sections`, ffmpeg 필요), 없으면 전체
- `fn` 은 저장 파일명(확장자 없이). CORS `*`, `Content-Disposition` 노출
- temp 폴더 경유라 긴 영상은 변환 시간이 걸림. Render 에서는 YouTube 가 안 되므로 NAS 전용

### `/kids/list`·`/kids/thumb` — NAS 영상 폴더 (하이쮸 플레이어 'NAS에서 가져오기')

NAS 의 `web/site/mjimage/kids/` 를 컨테이너 `/kids` 에 읽기 전용으로 붙여(`docker-compose.yml` 의 `volumes`, 경로는 `KIDS_DIR` 로 바꿀 수 있음) 쓴다.
파일 자체는 Web Station 이 `https://stepersjmj.synology.me/site/mjimage/kids/폴더/파일.mp4` 로 서빙하고(폴더 목록은 403), 이 서버는 목록·썸네일만 준다.

```
GET /kids/list                → {"folders":[{"name":"겨울왕국","files":[{"name":"Let It Go.mp4","size":…,"mtime":…}]}]}
GET /kids/thumb?path=겨울왕국/Let It Go.mp4  → 320px JPEG (3초 지점, ffmpeg, /tmp 캐시)
```
- 영상·소리 확장자(mp4·m4v·webm·mov·mp3·m4a)만, `.`·`@`(Synology `@eaDir`) 로 시작하는 건 건너뜀. kids 바로 아래 파일은 `name:""` 폴더로
- 폴더 밖 경로(`../`)는 404. 볼륨이 없거나 못 읽으면 `/kids/list` 가 500 + 원인 메시지

### `/kids/remote/*` — 하이쮸 'TV로 보내기' 중계 (리모컨식 캐스트)

폰·PC 페이지(remote) 가 TV 앱 페이지(tv) 에 "이 영상 틀어 / 재생·정지 / 이전·다음 / 이동" 을 보내고, TV 는 지금 상태를 돌려준다.
채널 = 구글 계정 — 요청마다 `Authorization: Bearer <구글 액세스 토큰>` 을 `oauth2.googleapis.com/tokeninfo` 로 확인해 `sub` 로 묶는다(토큰 만료까지 메모리 캐시). 저장은 메모리뿐(재시작하면 비워짐, 메시지는 60초·50개까지).

```
GET  /kids/remote/poll?role=tv|remote&since=N   긴 폴링(최대 25초) → {seq, msgs:[…], tvOnline, tvState?(remote), tvAge?, remoteOnline?(tv)}
                                                since=-1 이면 지금 seq 만 바로 돌려줌(지난 명령 재생 방지)
POST /kids/remote/send  {to:'tv'|'remote', msg}  tv 로: {type:'play',id,t,cat,item} · {type:'toggle'} · {type:'step',dir} · {type:'seek',t} · {type:'hello'}
                                                remote 로: {type:'state',id,title,cur,dur,playing,rate} (마지막 것만 보관)
```
- SSE 대신 긴 폴링 — DSM 리버스 프록시 버퍼링·`proxy_read_timeout` 과 상관없이 동작. `/kids/remote/poll` 은 로그에 안 찍음
- TV 는 마지막 폴링 40초 안이면 online. 로컬 시험: `KIDS_REMOTE_TEST=1` 이면 `Bearer test:아무거나` 토큰을 그대로 채널로 씀 (**NAS 에선 켜지 말 것**)

### `/kids/cast/*` — 하이쮸 '스피커로 듣기' (구글 홈·네스트·스피커 그룹)

`kids-cast.js` (의존성 없음). 서버가 집 랜에서 mDNS 로 Cast 기기·스피커 그룹을 찾고, Cast v2(TLS 8009 등) 로 Default Media Receiver 를 띄워
유튜브·NAS 영상을 mp3 로 바꾼 주소를 넘긴다. 재생 목록은 서버가 들고 한 곡이 끝나면 다음 곡을 넣는다(페이지를 닫아도 계속).
`network_mode: host` 가 필요(mDNS·스피커 연결). 인증은 `/kids/remote` 와 같은 구글 토큰 + **허용 목록**.

```
GET  /kids/cast/devices[?refresh=1]   → {devices:[{id,name,model,group}]}  (60초 캐시)
GET  /kids/cast/state?dev=ID          → {name,id,title,pos,len,player,playing,loading,cur,dur,rate,volume,error,active}
POST /kids/cast/play  {dev, items:[{id,title,start?,rate?}], pos, loop}   id = 유튜브 11자 또는 nas:폴더/파일
POST /kids/cast/ctl   {dev, cmd:'toggle'|'next'|'prev'|'seek'(t)|'volume'(level 0~1)|'stop'|'hello'}
POST /kids/cast/routine {mode:'save'|'init'|'items', setting:{on,time,days,cat,spk:{id,name,volume}|null}, tz, items}  아침 루틴(집에 하나 — 아래)
GET  /kids/cast/routine → {setting, at, count, next(ms)}
GET  /kids/cast/media?k=키            스피커가 받아 가는 mp3 (인증 없음, 캐시에 있는 것만, Range 지원)
```
- 인증: 허용된 구글 로그인(`Authorization: Bearer`) **또는 PIN**(`X-Kids-Pin` 헤더 = `config/kids-cast-pin.txt` 의 첫 낱말, 4자 이상 — 파일이 없으면 PIN 꺼짐). PIN 은 IP 마다 5번 틀리면 10분, 전체 1시간에 20번 틀리면 1시간 막음. PIN 사용자는 모두 같은 사용자('pin')
- 허용 계정: NAS `/docker/reelsnap/config/kids-cast-allow.txt` 에 구글 메일을 한 줄씩 (또는 환경변수 `KIDS_CAST_ALLOW`, 쉼표 구분). **git 에 안 올림.** 없으면 403.
  `config/` 는 docker-compose 볼륨(`./config:/app/config:ro`)이라 **고쳐 올리면 빌드 없이 5초 안에 반영**(로그 `[cast] 스피커 보내기 허용 계정 N개 (경로)`). config 에 없으면 예전 자리(이미지 안 `kids-cast-allow.txt`). `kids-cast-devices.txt` 도 같음
- **DSM 방화벽 필수 설정(2026-12-10)**: 방화벽이 켜져 있으면 mDNS 응답이 0개 → 스피커 0개. 제어판 → 보안 → 방화벽에 **포트 모두 · 소스 IP 서브넷 192.168.22.0/255.255.255.0 · 허용** 규칙을 거부 규칙보다 위에 둘 것
  (Bonjour 5353 만 열면 받은 응답 5개(자기 질의)뿐 — 스피커는 질의를 보낸 임시 포트로 답하므로 랜 전체 포트를 열어야 함. 같은 규칙으로 스피커가 :3100 mp3 도 받음)
- 방화벽을 못 바꾸는 곳의 대체: 이 폴더(NAS `/docker/reelsnap/`)의 `kids-cast-devices.txt`(git 제외)에
  `IP[:포트] 이름 [그룹]` 을 한 줄씩 적으면 그 목록을 씀(mDNS 로 찾은 것과 같은 주소면 mDNS 쪽). 값은 mDNS 가 되는 PC 에서 `node -e "require('./kids-cast').discover().then(console.log)"` 로 확인.
  스피커 IP 는 공유기에서 고정(DHCP 예약) 권장, 그룹은 대표 기기가 바뀌면 주소·포트가 바뀜. 못 찾으면 `/kids/cast/devices` 가 `scan`(인터페이스·보낸 질의·받은 응답·오류) 진단을 줌. 시험: `KIDS_CAST_NO_MDNS=1`
- 아침 루틴: **집에 하나**(2026-12-11) — 어느 계정·PIN 으로 저장하든 그 하나를 바꾸고(`save`), 페이지들은 열 때·1분마다 받아서 따라감. `items` = 설정이 같을 때만 곡 목록 갱신(예전 설정을 가진 기기가 덮어쓰지 못함), `init` = 서버에 없을 때만.
  스피커 루틴이면 서버가 15초마다 페이지의 시간대(tz) 기준으로 확인해 그 분에 하루 한 번 스피커로 재생(음량 지정 시 먼저 맞춤). TV 앱 루틴은 설정만 보관(알람은 TV 앱이). `kids-cast-routines.json`(이미지 안, git 제외)에 저장 — 다시 빌드하면 지워지지만 페이지가 열릴 때 그 기기 것을 처음 값으로 다시 보냄
- 곡을 못 틀 때(2026-12-12): mp3 를 못 만들거나(yt-dlp 실패) 스피커가 `LOAD_FAILED` 면 그 곡을 건너뛰고 1초 뒤 다음 곡, 스피커 연결·응답 문제면 3초 뒤 같은 곡을 다시.
  연속 5번(목록이 더 짧으면 한 바퀴) 건너뛰거나 다시 틀기 3번이면 멈추고 `state.error` 에 이유. 로그 `[cast] 다음 곡 미리 만들기 실패`·`[cast] 재생 실패`·`연속 N번 실패 — 멈춤`.
  **아침 루틴이 한 곡만 나오고 멈추면 yt-dlp 부터 최신으로**(낡으면 키즈 영상부터 변환이 실패함 — `/health` 의 `youtubeReady: true` 로는 안 드러남. 확인: `/audio?url=<그 영상 ID>` 가 500 인지)
- mp3 캐시: `/tmp/reelsnap_cast` 최근 60개. 스피커에 주는 주소는 랜 IP(`http://<NAS 랜 IP>:3100`) — 바꾸려면 `CAST_MEDIA_BASE`. DSM 방화벽을 켰다면 랜에서 3100 허용 필요

## YouTube JS 런타임 (필수)

최근 yt-dlp 는 YouTube 의 서명(nsig) 챌린지를 풀기 위해 **외부 JavaScript 런타임**이 필요합니다. 없으면 화질과 무관하게 **모든 YouTube 요청이 즉시 실패**합니다:

```
WARNING: [youtube] No supported JavaScript runtime could be found...
ERROR:   [youtube] <id>: This video is not available
```

yt-dlp 가 기본으로 활성화하는 런타임은 **deno 뿐**입니다. 그래서 서버에서는 `server.js` 가 모든 yt-dlp 호출에 아래처럼 런타임을 명시적으로 추가합니다:

```
--js-runtimes deno --js-runtimes node --js-runtimes bun
```

> ⚠️ **콤마 나열(`--js-runtimes deno,node`)은 동작하지 않습니다.** yt-dlp 가 인식하지 못하고 기본값(deno 만)으로 되돌아가서, deno 가 없는 컨테이너에서는 여전히 `JS runtimes: none` 이 됩니다. 반드시 플래그를 **여러 번 반복**해야 합니다.

| 환경 | 쓰이는 런타임 | 조건 |
|---|---|---|
| 로컬 Windows | deno (설치돼 있으면) 또는 node | `winget install DenoLand.Deno` 또는 Node 24+ |
| NAS Docker | node (이미지 내장) | 베이스 이미지 `node:24-slim` |
| Render | node / bun | `render.yaml` 의 `NODE_VERSION=24` — 단, YouTube 는 IP 차단으로 불가 |

**Node 24 이상이 필요한 이유**: yt-dlp 가 node 를 샌드박스로 띄울 때 `node --permission` 을 쓰는데, 이 플래그가 정식으로 들어간 것이 Node 24 입니다. Node 20/22 는 인식하지 못해 실패합니다.

구버전 yt-dlp 에는 `--js-runtimes` 옵션 자체가 없으므로, 서버는 기동 시 `yt-dlp --help` 로 지원 여부를 한 번 검사하고 지원할 때만 옵션을 붙입니다.

### 상태 확인 — `/health`

서버가 준비됐는지는 브라우저로 `/health` 를 열어 확인합니다 (예: `https://stepersjmj.synology.me:8443/health`).

```json
{
  "ok": true,
  "node": "v24.15.0",
  "ytdlp": "2026.07.04",
  "ffmpeg": "/app/ffmpeg",
  "jsRuntimesOption": true,
  "jsRuntimes": "deno-2.7.12, node-24.15.0",
  "youtubeReady": true,
  "hint": null
}
```

`jsRuntimes` 는 추측이 아니라 **yt-dlp 에 직접 물어본 값**입니다 (`yt-dlp -v` 의 `JS runtimes:` 줄, 네트워크 호출 없음). `"none"` 이면 챌린지를 풀 수 없는 상태입니다.

`youtubeReady` 가 `false` 면 YouTube 다운로드가 전부 실패하는 상태이고, `hint` 에 원인이 적혀 있습니다.

### Render 에서는 YouTube 를 쓸 수 없습니다

JS 런타임이 정상(`youtubeReady: true`)이어도 Render 에서는 YouTube 가 아래 오류로 실패합니다:

```
ERROR: [youtube] <id>: Sign in to confirm you're not a bot.
```

YouTube 가 **데이터센터 IP 를 봇으로 차단**하기 때문이며, 쿠키를 넘기지 않는 한 우회할 수 없습니다. (계정 쿠키를 클라우드 호스트에 두는 것은 계정 정지 위험이 있어 적용하지 않았습니다.)

- **YouTube 는 NAS 서버 또는 로컬**에서 받으세요 — 가정용 IP 라 차단되지 않습니다.
- Render 는 Instagram / TikTok 백업 용도로만 유효합니다.
- 이 오류와 `This video is not available` 은 원인이 다릅니다. 후자가 JS 런타임 문제입니다.

## HEVC → AVC 자동 변환

일부 게시물(특히 TikTok, 인스타그램 고화질 릴스)은 HEVC(H.265) 코덱으로 제공되어 Windows 브라우저/플레이어에서 재생이 안 될 수 있습니다. 서버가 두 단계로 AVC(H.264)를 보장합니다:

1. **AVC 우선 선택** — yt-dlp 포맷 문자열에 `[vcodec^=avc]` 우선순위를 두어, 같은 게시물에 AVC 포맷이 있으면 **변환 없이** 그것을 선택 (속도·화질 손실 없음)
2. **ffmpeg 자동 변환** — AVC 포맷이 없는 경우: temp 파일로 받은 뒤 코덱을 검사(`ffmpeg -i` stderr 파싱)하고, HEVC 면 `libx264 -preset veryfast -crf 23 -pix_fmt yuv420p` 로 변환 후 전송 (오디오는 복사)

동작 세부사항:

- 메타데이터(`/api/convert`)가 코덱을 아는 경우 `vc` 파라미터로 서버에 전달 → AVC 확정이면 temp 파일 없이 즉시 스트리밍
- 코덱 미상 mp4 와 `/quickstream`(일괄 다운로드)은 항상 temp 파일 경유로 코덱 검사
- 변환 실패 시 원본(HEVC)이라도 전송해서 다운로드 자체는 성공시킴
- **ffmpeg 이 없는 환경**(Render 무료 플랜 등)에서는 변환이 생략되고 원본 코덱 그대로 전송됨
- **AV1 / VP9 은 변환 대상이 아님** — 변환은 HEVC 만 대상으로 합니다. YouTube `Best(4K)` 로 받은 AV1/VP9 영상은 그대로 전송됩니다 (4K 재인코딩은 NAS 에 과부하)
- 변환은 CPU 부하가 큼 — 1분 영상 기준 PC 수십 초, NAS(DS920+) 수 분 소요 가능. 다운로드 시작이 그만큼 늦어짐
- **동시 변환 제한(2개)**: 일괄 다운로드로 변환 요청이 몰리면 2개씩만 실행하고 나머지는 대기 — NAS CPU 마비 방지
- **NAS 리버스 프록시 타임아웃 주의**: 변환 대기 중엔 응답 바이트가 없으므로, Synology 리버스 프록시 기본 타임아웃(60초)이면 연결이 끊겨 "알 수 없는 서버 오류" 가 발생. [NAS_DEPLOYMENT.md](./NAS_DEPLOYMENT.md)의 리버스 프록시 설정에서 600초로 연장 필요

## 로컬 개발 (Windows)

```powershell
cd C:\Users\stepe\Desktop\mj\mjdownloader
# 1) yt-dlp.exe 를 프로젝트 루트에 배치
#    https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe
# 2) (선택) YouTube 720p+ 필요 시 ffmpeg.exe 도 배치
#    https://www.gyan.dev/ffmpeg/builds/ → release essentials → 압축 해제 후 ffmpeg.exe 만 복사
node server.js
# → http://localhost:3000
```

**간편 실행**: `start-server.bat` 을 더블클릭하면 됩니다. Node.js / yt-dlp 존재 여부를 점검한 뒤 서버를 띄우고, **잠시 후 기본 브라우저로 `http://localhost:PORT` 를 자동으로 엽니다**. `PORT` 환경변수를 설정하면 해당 포트로 뜹니다(기본 3000). 종료는 창에서 Ctrl+C.

`package.json` 에 외부 의존성이 없어 `npm install` 이 필수는 아닙니다. postinstall 훅은 Windows 환경에서 스킵됩니다 (`scripts/install-ytdlp.js` 참고).

서버 기동 로그에서 `[yt-dlp]` / `[ffmpeg]` 경로와 `YouTube JS 런타임` 줄이 정상인지 확인합니다:

```
✅ yt-dlp 2026.07.04 감지됨
✅ YouTube JS 런타임: deno
✅ http://localhost:3000   (진단: /health)
```

- ffmpeg 이 없으면 YouTube 360p / 오디오까지만 작동합니다.
- `⚠️ JS 런타임이 없습니다` 가 뜨면 YouTube 가 전부 실패합니다 → `winget install DenoLand.Deno` 로 deno 설치, 또는 Node 24 이상으로 실행.
- **포트 충돌**: 3000 번을 다른 프로그램이 쓰고 있으면 서버가 즉시 죽습니다(`EADDRINUSE`). `$env:PORT=3010; node server.js` 처럼 다른 포트로 띄우세요.

## 배포 방식

### 1. Render (자동 배포)

`render.yaml` 기반으로 GitHub `main` 브랜치에 푸시하면 자동 재배포됩니다. Render가 `npm install` 실행 → postinstall 훅이 Linux용 `yt-dlp` Python zipapp을 자동 다운로드합니다.

**특징 / 한계**
- 무료 플랜: 15분 유휴 후 슬립 → 첫 요청 콜드스타트 30초+
- CPU 0.1코어 공유, 대역폭 제한
- **일괄 다운로드 동시 요청 시 실패 빈번** — NAS 배포의 주된 이유
- **ffmpeg 없음** → YouTube 는 360p / 오디오까지만 가능 (720p+ 는 NAS 사용)

### 2. GitHub Pages (정적 프론트엔드)

`index.html`, `style.css`, `app.js` 만 호스팅. 백엔드 API는 `app.js` 의 분기 로직에 의해 Render URL로 호출됩니다 (`REMOTE_BACKEND` 상수).

### 3. Synology NAS Docker

별도 문서 **[NAS_DEPLOYMENT.md](./NAS_DEPLOYMENT.md)** 참고. DS920+ 환경에서 검증된 절차입니다.

## 백엔드 분기 로직 (`app.js`)

```js
const REMOTE_BACKEND = 'https://mjdownloader-fo5w.onrender.com';
const host = location.hostname;
const isGitHubPages = host.endsWith('.github.io');
const BACKEND = isGitHubPages ? REMOTE_BACKEND : '';
```

| 접속 호스트 | `BACKEND` 값 | API 호출 대상 |
|---|---|---|
| `localhost` | `''` (상대경로) | 로컬 `server.js` |
| `stepersjmj.synology.me` | `''` (상대경로) | NAS의 `server.js` |
| `mjdownloader-fo5w.onrender.com` | `''` (상대경로) | Render의 `server.js` |
| `stepersjmj-hash.github.io` | `REMOTE_BACKEND` | Render API 원격 호출 |

같은 도메인에서 서빙되는 경우는 CORS 이슈가 없고, GitHub Pages에서만 원격 CORS 호출이 발생합니다. 서버의 `Access-Control-Allow-Origin: *` 헤더로 허용됩니다.

## 트러블슈팅

### "Not Found" 페이지가 뜨면서 브라우저가 다른 곳으로 이동
→ `app.js` 의 `REMOTE_BACKEND` 가 구 Render URL(`mjdownloader-bbm5`) 로 캐시됐을 수 있음. 강제 새로고침(Ctrl+Shift+R) 후 재시도.

### Render에서 다운로드 속도 느림 또는 일괄 다운로드 실패
→ Render 무료 플랜 한계. **NAS URL** (`https://stepersjmj.synology.me:8443/`) 사용 권장.

### YouTube 만 안 됨 — "사이트를 사용할 수 없음" / 빈 파일이 받아짐
→ 서버에 JS 런타임이 없거나 yt-dlp 가 구버전일 때 나타나는 대표 증상입니다 (인스타그램·틱톡은 멀쩡한 게 특징). `/health` 를 열어 `youtubeReady` 를 확인하세요.
- `youtubeReady: false` + `jsRuntimesOption: false` → yt-dlp 가 구버전. 최신 바이너리로 교체 후 재빌드/재배포.
- `youtubeReady: false` + `jsRuntimes: "none"` → JS 런타임 없음. Node 24 이상으로 올리거나 deno 설치.
- 자세한 내용은 [YouTube JS 런타임](#youtube-js-런타임-필수) 참고.

### Render 에서만 YouTube 가 "Sign in to confirm you're not a bot" 으로 실패
→ 코드 문제가 아니라 YouTube 의 데이터센터 IP 차단입니다. NAS(`https://stepersjmj.synology.me:8443/`) 또는 로컬 서버를 사용하세요.

### 로컬 Windows에서 yt-dlp 실행 실패
→ 프로젝트 루트에 `yt-dlp.exe` 있는지 확인. 없으면 [릴리즈 페이지](https://github.com/yt-dlp/yt-dlp/releases/latest)에서 `yt-dlp.exe` 다운로드.

### 일괄 다운로드에서 다수 항목이 "알 수 없는 서버 오류" 로 실패 (NAS)
→ HEVC 변환 작업이 몰려 리버스 프록시 타임아웃(기본 60초)을 초과했을 가능성. ① Synology 리버스 프록시 타임아웃을 600초로 연장([NAS_DEPLOYMENT.md](./NAS_DEPLOYMENT.md) 참고), ② 프론트/서버 코드가 최신인지 확인 (TikTok AVC 우선 선택 + 서버 동시 변환 제한이 적용된 버전).

### 다운로드한 mp4 가 재생 안 됨 (검은 화면 / 소리만 나옴)
→ HEVC 코덱 영상일 가능성. 서버에 ffmpeg 가 있으면 자동으로 AVC 변환됨 — 서버 기동 로그에서 `[ffmpeg] 경로` 감지 여부 확인. Render 무료 플랜은 ffmpeg 가 없어 변환이 생략되므로 NAS/로컬 사용 권장.

### 인스타그램 다운로드가 "알 수 없는 서버 오류" 로 실패
→ yt-dlp 구버전의 인스타그램 추출기 문제일 가능성 높음 (`Instagram sent an empty media response`). 서버 환경의 yt-dlp 를 최신으로 업데이트: 로컬은 `yt-dlp -U`, NAS 는 최신 바이너리 교체 후 재빌드, Render 는 재배포.

### NAS 배포 관련 이슈
→ **[NAS_DEPLOYMENT.md](./NAS_DEPLOYMENT.md)** 의 트러블슈팅 섹션 참고 (Docker 빌드/실행 DNS 이슈, 방화벽, 리버스 프록시 등).
