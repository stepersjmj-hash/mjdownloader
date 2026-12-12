# Reelsnap — NAS Docker 배포 가이드

Synology DS920+ (DSM 7.2, Container Manager) 기준 배포 절차. 다른 Synology 모델에도 대부분 동일하게 적용됩니다.

## 왜 NAS 인가?

**Render 무료 플랜의 한계**
- 15분 유휴 후 슬립 → 콜드스타트 30초+
- CPU 0.1코어 공유, 대역폭 제한
- 동시 요청 2~3개 초과 시 연결 끊김 (일괄 다운로드가 망가지는 근본 원인)

**NAS 전환 효과 (DS920+ / J4125 쿼드코어)**
- 슬립 없음, 콜드스타트 없음
- 전용 CPU + 집 인터넷 대역폭 전부 활용
- 일괄 다운로드 10개+ 동시 처리 여유

**단점**: 설정 복잡도 증가, 집 인터넷 업로드 속도가 외부 접속 시의 천장.

## 전제 조건

- Synology DSM 7.2 이상 + **Container Manager** 패키지 설치
- Synology DDNS (`xxx.synology.me`) 등록 + Let's Encrypt 인증서 발급 완료
- 공유기에서 HTTPS용 포트포워딩 이미 설정됨 (이 가이드는 `8443` 추가 필요)

## 핵심 설계 결정 (왜 이렇게 만들었는지)

### 1) `network_mode: host` 사용

일반 Docker bridge 네트워크에서 **컨테이너의 외부 DNS 해석이 실패**합니다. Synology Container Manager가 `dns:` compose 옵션을 무시하는 이슈 때문. 호스트 네트워크 모드로 전환해 NAS 네트워크 스택을 직접 사용하여 우회.

### 2) `yt-dlp_linux` 바이너리 수동 배치

DS920+ Container Manager는 **Docker 빌드 중 외부 네트워크도 제한**됩니다 (`apt-get update` 시 `deb.debian.org` 해석 실패). 이를 우회하려고:
- 빌드 중 네트워크 요청을 전부 배제 (`Dockerfile` 에 `apt-get`, `npm install` 없음)
- yt-dlp 바이너리를 로컬에서 미리 다운로드 후 이미지에 `COPY`
- `yt-dlp_linux` (PyInstaller 번들) 사용으로 Python 설치 불필요

### 3) `ffmpeg` 바이너리 수동 배치 (YouTube 720p+ 용)

YouTube는 720p 이상에서 영상/음성을 분리 스트림으로 제공하므로 병합에 ffmpeg 이 필요합니다. Instagram 및 YouTube 360p/오디오에는 불필요.
- johnvansickle 의 static build 바이너리 사용 (Python 의존성 없음)
- 이미지에 `COPY` 후 `chmod +x`

### 4) 베이스 이미지 `node:24-slim` (Node 24 고정)

yt-dlp 는 YouTube 서명(nsig) 챌린지를 풀기 위해 **JS 런타임**이 필요합니다. 없으면 화질과 무관하게 모든 YouTube 요청이 `This video is not available` 로 즉시 실패합니다 (인스타그램·틱톡은 정상이라 원인 파악이 어렵습니다).

- 이미지에 deno 를 넣으면 빌드 중 네트워크가 필요해지므로 **컨테이너에 이미 있는 node** 를 JS 런타임으로 씁니다 (`server.js` 가 `--js-runtimes deno --js-runtimes node --js-runtimes bun` 을 붙임 — 콤마 나열은 yt-dlp 가 인식하지 못하므로 플래그 반복이 필수).
- yt-dlp 는 node 를 `node --permission` 으로 띄우는데, 이 플래그가 정식으로 들어간 것이 **Node 24** 입니다. `node:20-slim` / `node:22-slim` 으로 내리면 YouTube 가 전부 실패합니다.

이 네 가지가 설계의 핵심입니다.

## 설치 절차

### 1. yt-dlp Linux 바이너리 다운로드

Windows 브라우저로 접속:
```
https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux
```

파일명을 **`yt-dlp`** (확장자 없음) 로 변경. 탐색기에서 확장자 표시를 켜두고 `.txt` 등이 붙지 않도록 확인.

> ⚠️ **재빌드할 때마다 최신으로 다시 받으세요.** 이 바이너리는 이미지에 통째로 굽히므로 자동 업데이트되지 않습니다. YouTube 는 추출 방식이 자주 바뀌어서, 오래된 yt-dlp 는 YouTube 부터 조용히 전부 실패합니다. 또한 `--js-runtimes` 옵션을 지원하는 버전(2025년 이후)이어야 YouTube 가 동작합니다.

### 2. ffmpeg Linux 바이너리 다운로드 (YouTube 720p+ 필요 시)

> Instagram 만 쓸 거면 이 단계 생략 가능. Dockerfile 은 ffmpeg 가 없어도 빌드되도록 설계됨 (YouTube 720p+ 만 비활성화).

**① 다운로드**

브라우저로 아래 URL 접속 → `ffmpeg-release-amd64-static.tar.xz` 자동 다운로드 (약 35MB):
```
https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-amd64-static.tar.xz
```

**② 2단계 압축 해제** (이 부분에서 자주 실수함 — 주의!)

`.tar.xz` 는 두 번 풀어야 내용물이 나옵니다. **7-Zip / Bandizip / WinRAR** 필요 (Windows 기본 압축 도구로는 `.tar.xz` 를 못 풂).

1. **1단계**: `ffmpeg-release-amd64-static.tar.xz` 를 7-Zip으로 풀기 → `ffmpeg-release-amd64-static.tar` 생성
2. **2단계**: 방금 나온 `.tar` 파일을 7-Zip으로 다시 풀기 → **`ffmpeg-7.X-amd64-static/`** 같은 폴더 생성

최종 폴더 안 구성:
```
ffmpeg-7.X-amd64-static/
├── ffmpeg           ← 이것만 필요 (약 80MB, 확장자 없음)
├── ffprobe          ← 불필요
├── qt-faststart     ← 불필요
├── model/           ← 불필요
├── readme.txt       ← 불필요
└── ...
```

**③ `ffmpeg` 바이너리 하나만** 프로젝트 루트로 복사:
- 전체 폴더를 옮기는 게 **아닙니다**
- `ffmpeg` 라는 이름의 **단일 실행 파일** 하나만 (확장자 없음)
- 최종 경로: `C:\Users\stepe\Desktop\mj\mjdownloader\ffmpeg`

**자주 하는 실수** (❌ 하지 말 것)
- ❌ `.tar.xz` 를 한 번만 풀고 `.tar` 파일을 업로드 → 압축 파일임
- ❌ `ffmpeg-7.X-amd64-static/` 폴더 통째로 업로드 → yt-dlp가 `/app/ffmpeg` 에서 실행 파일을 찾는데 폴더라 실패
- ❌ `ffmpeg.exe` 를 NAS에 업로드 → Windows 전용이라 Linux 컨테이너에서 실행 불가

**④ 업로드 후 검증** (컨테이너 터미널에서)
```bash
ls -la /app/ffmpeg
# 기대값:
# -rwxr-xr-x 1 reelsnap reelsnap 8xxxxxxx ... ffmpeg   ← 앞자리 '-' (파일), 크기 80MB 전후

/app/ffmpeg -version
# 기대값: ffmpeg version 7.x-static ... 등 정상 출력
```

폴더라서 `dr-xr-xr-x` 로 시작하거나, 크기가 수십 MB 안 되면 압축 해제/업로드 단계 재확인.

### 3. NAS에 소스 파일 업로드

Windows 탐색기에서 `\\NAS내부IP\docker` 접속 → `reelsnap` 폴더 생성 → 아래 파일 복사:

```
reelsnap/
├── Dockerfile
├── docker-compose.yml
├── .dockerignore
├── package.json
├── server.js
├── index.html
├── app.js
├── app_instagram.js
├── app_youtube.js
├── app_tiktok.js
├── style.css
├── yt-dlp                    ← 1단계에서 다운받은 Linux 바이너리
├── ffmpeg                    ← 2단계에서 다운받은 Linux 바이너리 (선택)
└── scripts/
    └── install-ytdlp.js
```

`.git`, `node_modules`, `yt-dlp.exe`, `ffmpeg.exe` 는 NAS에 올릴 필요 없음.

### 4. Container Manager에서 프로젝트 생성

1. **Container Manager → 프로젝트 → 생성**
2. 프로젝트 이름: `mjdownloader` (자유)
3. 경로: `/docker/reelsnap`
4. 원본: **docker-compose.yml 만들기** 선택
5. YAML 편집창에 아래 내용 붙여넣기:

```yaml
services:
  reelsnap:
    build: .
    container_name: reelsnap
    # Synology Container Manager 의 dns: 무시 이슈 우회.
    # 호스트 네트워크 모드로 NAS DNS/라우팅을 그대로 사용.
    network_mode: host
    restart: unless-stopped
    environment:
      - PORT=3100
```

6. 웹 포털 설정 **건너뛰기**
7. **완료** → 자동 빌드 + 실행 (첫 빌드 ~30초)

### 5. 동작 확인

**Container Manager → 컨테이너 → `reelsnap`** 상태 "실행 중" 확인.

컨테이너 더블클릭 → **터미널 → 생성 → `bash`** 입력 후:

```bash
# 1. DNS 설정 확인 (127.0.0.11 이면 host 모드 미적용)
cat /etc/resolv.conf

# 2. 인스타그램 도메인 해석 테스트
node -e "require('dns').lookup('www.instagram.com',(e,a)=>console.log(e||a))"
# → IP 주소 출력되면 정상

# 3. 서버 응답 테스트
node -e "require('http').get('http://127.0.0.1:3100/msec',r=>r.pipe(process.stdout))"
# → {"msec":...} JSON 출력되면 정상

# 4. YouTube 준비 상태 확인 (가장 중요)
node -e "require('http').get('http://127.0.0.1:3100/health',r=>r.pipe(process.stdout))"
# → "youtubeReady": true 이면 정상
```

`/health` 응답 예시:

```json
{
  "ok": true,
  "node": "v24.x.x",
  "ytdlp": "2026.xx.xx",
  "ffmpeg": "/app/ffmpeg",
  "jsRuntimesOption": true,
  "jsRuntimes": "node-24.x.x",
  "youtubeReady": true
}
```

`youtubeReady` 가 `false` 면 YouTube 다운로드가 전부 실패합니다. `hint` 필드에 원인이 적혀 있습니다:
- `jsRuntimesOption: false` → yt-dlp 가 구버전 (설치 절차 1번 다시)
- `jsRuntimes: "none"` → yt-dlp 가 node 를 인식하지 못함 (Dockerfile 베이스 이미지가 `node:24-slim` 인지 확인)

**LAN에서 브라우저 접속**: `http://NAS내부IP:3100` → Reelsnap 페이지 뜨면 성공. 진단은 `http://NAS내부IP:3100/health`.

### 6. Synology 방화벽 규칙 추가 (필요시)

LAN 접속이 타임아웃이면:

**DSM 제어판 → 보안 → 방화벽 → 규칙 편집 → 생성**
- 포트: **사용자 지정 → TCP 3100**
- 소스 IP: 모두 (또는 LAN 서브넷)
- 동작: **허용**
- 규칙을 거부 규칙보다 **위로 드래그**

## 외부 접속 설정

### 1. 리버스 프록시 규칙 추가

**DSM 제어판 → 로그인 포털 → 고급 탭 → 리버스 프록시 → 생성**

```
설명: Reelsnap

[소스]
프로토콜: HTTPS
호스트명: stepersjmj.synology.me
포트:    8443
HSTS 활성화: 체크

[대상]
프로토콜: HTTP
호스트명: localhost
포트:    3100
```

**사용자 정의 헤더 탭 → 생성 → WebSocket** 선택해 Upgrade/Connection 헤더 자동 추가.

**고급 설정 탭 → 프록시 읽기 시간 제한(proxy_read_timeout)** 을 **600초** 로 설정.
HEVC → AVC 변환이나 대용량 다운로드는 서버가 첫 응답을 보내기까지 1분 이상 걸릴 수 있는데,
기본값(60초)이면 프록시가 백엔드 응답을 기다리다 연결을 끊어 브라우저에 "알 수 없는 서버 오류" 로 표시됩니다.
- 프록시 **연결**/(요청)**보내기** 시간 제한은 기본값 그대로 둬도 됨 (접속·요청 전송은 순식간)
- DSM 버전에 따라 이 옵션이 UI 에 없으면 `/etc/nginx/sites-enabled/server.ReverseProxy.conf` 의
  `proxy_read_timeout` 값을 직접 조정 — DSM 업데이트 시 초기화될 수 있음에 유의

**저장**.

### 2. 인증서 재사용

Synology DDNS는 계정당 호스트명 1개만 허용. 서브도메인(`reelsnap.xxx.synology.me`) 대신 **같은 도메인의 다른 포트(`:8443`)** 로 분리했기 때문에 기존 `stepersjmj.synology.me` 인증서를 그대로 씁니다.

**제어판 → 보안 → 인증서** → 기존 `stepersjmj.synology.me` 인증서 선택 → **설정** → 새 리버스 프록시 항목이 이 인증서를 쓰도록 지정.

### 3. 공유기 포트포워딩

기존 443 포트포워딩과 **별개로** 8443 포트 추가:
```
외부 포트: 8443 → 내부 IP: NAS내부IP / 내부 포트: 8443 / TCP
```

공유기 관리 페이지 접속은 ISP별로 다름 (예: KT `http://172.30.1.254`).

### 4. 외부 접속 테스트

```
https://stepersjmj.synology.me:8443/
```

LTE/5G 등 집 외부 망에서 접속해서 Reelsnap 페이지가 뜨고 다운로드가 동작하는지 확인.

## 업데이트 방법

### 소스 코드 변경 반영

1. Windows에서 Git commit & push
2. NAS `/docker/reelsnap/` 폴더에 변경된 파일 덮어쓰기 (SMB 또는 File Station)
3. **Container Manager → 프로젝트 → mjdownloader → 빌드** 클릭 → 이미지 재생성 + 컨테이너 재시작

> `docker-compose.yml` 이 바뀐 경우(예: 하이쮸 `kids` 폴더 볼륨 `/volume1/web/site/mjimage/kids:/kids:ro`)는 빌드 전에
> 프로젝트 설정의 YAML 이 새 내용인지 확인. web 공유폴더가 `/volume1` 이 아니면 경로를 고친다.
> 컨테이너 사용자(`reelsnap`)가 그 폴더를 읽을 수 있어야 함 — `/kids/list` 가 `EACCES` 를 주면 DSM 에서 web 공유폴더(또는 kids 폴더)에 Everyone 읽기 권한.
>
> 하이쮸 '스피커로 듣기'(`kids-cast.js`) 허용 계정은 `/docker/reelsnap/config/kids-cast-allow.txt`(로그인 없이 쓸 PIN 은 같은 폴더 `kids-cast-pin.txt`)에 구글 메일을 한 줄씩 — **고쳐 올리기만 하면 바로 적용(빌드 불필요)**,
> config 폴더는 docker-compose 볼륨(`./config:/app/config:ro`, git·이미지에 안 들어감). 컨테이너 사용자(`reelsnap`)가 읽을 수 있어야 함(안 되면 config 폴더에 Everyone 읽기).
> `server.js` 와 함께 `kids-cast.js` 도 복사할 것.
> 스피커 찾기(mDNS)는 DSM 방화벽에 **랜 서브넷(192.168.22.0/24) 모든 포트 허용** 규칙이 있어야 됨(2026-12-10 해결 — 없으면 스피커 0개, Bonjour 5353 만으론 부족).
> 방화벽을 못 바꾸면 대신 `kids-cast-devices.txt`(`IP[:포트] 이름 [그룹]`, git 제외)로 목록을 줄 수 있음 — 이 경우 스피커 IP 가 바뀌면 파일을 고치고 다시 빌드.

### yt-dlp / ffmpeg 버전 업데이트

바이너리는 이미지에 내장되어 있으므로:

> 하이쮸 스피커·아침 루틴이 한 곡만 나오고 멈추거나 '오디오 내려받기 실패 (yt-dlp)' 가 뜨면 이것부터(2026-12-12: 2026.08.19 판이 일반 영상은 되는데 키즈 영상만 전부 실패).
> `/health` 는 정상으로 나오므로 `https://stepersjmj.synology.me:8443/audio?url=<영상 ID>` 로 직접 확인.

**yt-dlp** (YouTube 추출 오류 시 최우선 업데이트):
1. [최신 `yt-dlp_linux` 다운로드](https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux)
2. 파일명을 `yt-dlp` 로 변경
3. NAS `/docker/reelsnap/yt-dlp` 덮어쓰기
4. Container Manager에서 **빌드** 재실행
5. 재시작 후 `http://NAS내부IP:3100/health` 로 `youtubeReady: true` 확인

> 소스만 바꾸고 재빌드해도 yt-dlp 는 **옛날 파일 그대로** 남습니다. YouTube 관련 작업이면 3번을 반드시 같이 하세요.

**ffmpeg** (자주 업데이트할 필요 없음):
- johnvansickle static build 재다운로드 → `ffmpeg` 바이너리 교체 → 재빌드

## 트러블슈팅

### 빌드 실패: `Temporary failure resolving 'deb.debian.org'`
Synology Container Manager 빌드 네트워크 DNS 이슈. 현재 `Dockerfile` 은 빌드 중 네트워크 요청을 하지 않도록 설계돼 있어 이 에러는 나오면 안 됨. 만약 발생했다면 **구 버전 Dockerfile**이 쓰이고 있는 것 — 최신 `Dockerfile` 로 교체.

### 빌드 실패: `chmod: cannot access '/app/yt-dlp'`
프로젝트 루트에 `yt-dlp` Linux 바이너리가 없어서 발생. 1단계(바이너리 다운로드) 수행 후 `/docker/reelsnap/yt-dlp` 경로에 파일 있는지 확인.

### 실행 중 DNS 에러: `EAI_AGAIN` / `Temporary failure in name resolution`
Docker bridge 네트워크에서 외부 DNS 실패. `network_mode: host` 가 제대로 적용됐는지 확인:
```bash
sudo docker inspect reelsnap | grep NetworkMode
# → "NetworkMode": "host" 여야 정상
```
`bridge` 로 나오면 YAML이 구버전 — 수정 후 **컨테이너 삭제 → 재생성** (단순 재시작은 반영 안 됨).

### LAN 접속 불가 (ERR_CONNECTION_TIMED_OUT)
1. 컨테이너 상태 "실행 중" 확인
2. 컨테이너 내부에서 `node -e "require('http').get('http://127.0.0.1:3100/msec',r=>r.pipe(process.stdout))"` 실행 → JSON 응답 오면 서버는 정상
3. 이 경우 **Synology 방화벽에서 3100 포트 허용** 누락. 설치 절차 5단계 참고.

### Let's Encrypt 인증서 발급 시 "이 도메인 이름의 유효성을 검사할 수 없습니다"
Synology DDNS는 계정당 하나의 호스트명만 등록 가능. 서브도메인(`reelsnap.xxx.synology.me`) 이 자동 등록되지 않아 검증 실패. **포트 분리 방식**(`xxx.synology.me:8443`) 사용 → 기존 인증서 재사용으로 해결.

### YouTube 만 전부 실패 (인스타·틱톡은 정상)

증상: 화질과 무관하게 3~4초 만에 `yt-dlp 다운로드 실패`(HTTP 500) 가 뜨거나, 오디오는 **0바이트 파일**이 받아짐. 컨테이너 로그에는:

```
WARNING: [youtube] No supported JavaScript runtime could be found...
ERROR:   [youtube] <id>: This video is not available
```

원인은 둘 중 하나입니다. `/health` 로 구분하세요:

| `/health` 값 | 원인 | 해결 |
|---|---|---|
| `jsRuntimesOption: false` | yt-dlp 구버전 | `yt-dlp_linux` 최신 교체 후 재빌드 |
| `jsRuntimes: "none"` | Node 24 미만 | `Dockerfile` 이 `node:24-slim` 인지 확인 후 재빌드 |

둘 다 정상인데 실패하면 컨테이너 로그(`Container Manager → 컨테이너 → 로그`)의 `[yt-dlp]` 줄을 확인하세요.

### 일괄 다운로드가 여전히 실패하면
NAS URL이 아니라 Render URL로 접속하고 있을 가능성. URL이 `https://stepersjmj.synology.me:8443/` 인지 확인. 브라우저 북마크가 구 URL을 가리키고 있을 수도 있음.

## 참고 링크

- [yt-dlp 릴리즈 페이지](https://github.com/yt-dlp/yt-dlp/releases/latest)
- [Synology Container Manager 공식 문서](https://kb.synology.com/en-global/DSM/help/ContainerManager/docker_desc)
- [Docker Compose 레퍼런스 (네트워크 모드)](https://docs.docker.com/compose/compose-file/compose-file-v3/#network_mode)
