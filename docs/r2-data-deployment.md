# R2 데이터 배포

수집 데이터는 Git 이력에도 남기지만, 운영 앱은 Docker image 안의 `data/`가 아니라
Cloudflare R2의 최신 검증 스냅샷을 읽는다. 따라서 수집 결과가 바뀔 때 앱 image를
다시 만들지 않는다.

## 데이터 흐름

```text
GitHub Actions 수집
        ↓
data/ 갱신 및 validate:data
        ↓
Git commit / push
        ↓
전체 DataBundle 직렬화 및 원문 SHA-256 계산
        ↓
저장 인코딩(기본 무압축, 전환 후 Brotli)으로 R2 snapshots/<원문 SHA-256>.json 업로드
        ↓
HeadObject로 metadata·저장 크기 확인
        ↓
GetObject로 저장 bytes를 받아 풀고 원문 크기·SHA-256 확인
        ↓
R2 current.json 교체
        ↓
홈서버가 최대 60초 cache로 최신 snapshot 조회
```

`snapshots/<SHA-256>.json`은 내용이 바뀌지 않는 immutable object다. `current.json`은
현재 사용할 snapshot의 object key, 수집 시각, byte 수, SHA-256을 담는다. 새 snapshot
업로드와 확인이 끝난 뒤에만 `current.json`을 교체하므로 앱이 일부만 올라간 데이터를
읽지 않는다.

## 저장 압축

발행 스크립트(`scripts/publish-r2-data.ts`, 구현은 `scripts/r2-snapshot-upload.ts`)는
snapshot을 Brotli나 gzip으로 압축해 저장할 수 있다. 압축은 저장 형식만 바꾸며 v1 계약은
그대로다. 코드 기본값은 무압축(`identity`)이고, 운영자가 GitHub Variable로 켠다.

- object key는 그대로 `snapshots/<원문 SHA-256>.json`이다. key, `current.json`의
  `byteLength`, `sha256`은 모두 압축 전 UTF-8 JSON 기준이다. `current.json`은 압축하지
  않는다.
- Brotli는 text mode, quality 6, size hint로, gzip은 level 6으로 압축한다. 압축한
  object에는 `Content-Encoding`(`br` 또는 `gzip`)을 붙이고, `identity`면 붙이지 않는다.
  `Content-Type`, `Cache-Control`, `If-None-Match: *`는 인코딩과 관계없이 기존과 같다.
- object metadata에는 `sha256`, `collectedat`과 함께 원문 byte 수 `rawbytes`와 저장
  인코딩 `encoding`을 기록한다.
- 2026-12-09 로컬 측정(Node v22.12.0, 당시 저장소 `data/`, 발행·업로드 없이 직렬화와
  압축만 실행): 원문 4,714,447 bytes → Brotli 647,345 bytes(13.7%), gzip 918,374
  bytes(19.5%). 운영 snapshot 크기는 데이터에 따라 달라진다.

### 발행 전 검증

`current.json`을 바꾸기 전에 두 단계를 모두 통과해야 한다. 하나라도 실패하면
발행이 실패하고 `current.json`은 이전 snapshot을 계속 가리킨다.

1. HeadObject: `Metadata.sha256`이 원문 SHA-256과 같아야 한다. 저장된
   `Content-Encoding`은 `br`, `gzip`, `identity`(없음·빈 값 포함)만 허용한다. 그 밖의
   값은 거부한다. 나머지 기준은 아래 표처럼 새 업로드인지 412 재사용인지에 따라 다르다.
2. GetObject: CDN을 거치지 않고 S3 API로 저장 bytes를 받는다. GetObject의
   `Content-Encoding`도 같은 방식으로 정규화해 HeadObject와 같아야 한다. 헤더가 없으면
   `identity`로 보므로, HeadObject가 `br`인데 GetObject에 헤더가 없으면 실패한다. 받은
   길이가 HeadObject의 `ContentLength`와 같은지 확인하고, 저장 인코딩대로 푼 UTF-8 JSON의
   byte 수와 SHA-256이 manifest와 같은지 확인한다. body를 읽는 중 오류가 나도 실패한다.

| 경우 | 저장 인코딩 | `ContentLength` | `rawbytes` metadata |
| --- | --- | --- | --- |
| 새 업로드 | 이번에 올린 인코딩과 같아야 함 | 이번에 올린 byte 수 | 필수, 원문 byte 수 |
| 412 재사용 | `identity` | 원문 byte 수 | 있으면 원문 byte 수 |
| 412 재사용 | `br` 또는 `gzip` | 양의 정수 | 있으면 원문 byte 수 |

같은 SHA-256 key가 이미 있으면 PutObject가 412로 거절되고 기존 object를 덮어쓰지
않는다. 기존 object는 압축 도입 전 publisher가 `rawbytes` 없이 올린 무압축 object일 수
있고, 다른 인코딩이나 같은 인코딩의 다른 압축 수준(예: Brotli quality 9)으로 올라간
object일 수도 있다. 이런 압축 object의 크기는 미리 알 수 없으므로 HeadObject는 양의
정수만 확인하고, GetObject가 풀어 원문 크기와 SHA-256으로 검증한다.

### 인코딩 선택과 되돌리기

선택 환경변수 `R2_SNAPSHOT_ENCODING`으로 저장 인코딩을 고른다.

```text
R2_SNAPSHOT_ENCODING=identity  # 기본값. 값이 없거나 빈 문자열이어도 identity
R2_SNAPSHOT_ENCODING=br        # canary 통과 후 운영에서 켤 값
R2_SNAPSHOT_ENCODING=gzip
```

그 밖의 값이면 데이터를 읽거나 R2에 요청하기 전에 실패한다. 세 수집 workflow
(`collect.yml`, `collect-youtube.yml`, `backfill-youtube-tags.yml`)의 R2 발행 단계는
GitHub repository Variable `R2_SNAPSHOT_ENCODING`을 이 환경변수로 전달한다. Variable이
없으면 빈 문자열이 전달되어 `identity`로 발행한다. 따라서 코드를 병합해도 Variable을
만들기 전까지 저장 형식은 기존과 같다.

전환 순서:

1. R2 발행과 같은 자격 증명으로 `pnpm run canary:r2`를 실행해 통과를 확인한다(아래
   canary 절).
2. GitHub repository Variables에 `R2_SNAPSHOT_ENCODING=br`을 추가한다. 앱 재배포는
   필요 없다.
3. 다음 수집 workflow의 발행 로그에서 `stored ... bytes as br`과 raw bytes를 확인하고,
   `/api/health`의 수집 시각과 `data.stale: false`를 확인한다.

되돌릴 때는 Variable을 지우거나 `identity`로 바꾼다. 다음 발행부터 적용되며 앱 재배포는
필요 없다. 다만 인코딩을 바꿔도 이미 올라간 key의 저장 형식은 바뀌지 않는다. 같은 원문은
412로 기존 object를 재사용하므로, 새 인코딩은 원문이 바뀐 다음 snapshot부터 적용된다.

## 압축 전환 전 확인 (canary)

`R2_SNAPSHOT_ENCODING=br`을 켜기 전에 `pnpm run canary:r2`를 실행해 공개 도메인이 압축
object를 앱이 읽을 수 있게 전달하는지 확인한다. 이 명령은 운영 snapshot과 다른 작은
canary object를 `canary/` prefix에 압축해 올리고, 공개 URL로 받아 앱과 같은 snapshot
검증을 거친 뒤 기본적으로 object를 지운다. R2 발행과 같은 환경변수가 필요하다. 명령과
옵션은 `scripts/canary-r2-compression.ts`를 기준으로 한다.

2026-12-09 기준 미실행이다. 다음 사항은 실제 R2에서 아직 확인하지 않았다.

- 공개 도메인이 `Content-Encoding: br` object를 어떤 헤더로 전달하고, 앱의 Node
  `fetch`가 이를 풀어 원문 SHA-256 검증을 통과하는지. 로컬 확인(Node v22.12.0,
  undici 6.21.0)에서 `fetch`는 요청한 `Accept-Encoding`과 관계없이 응답의
  `Content-Encoding`대로 풀었다.
- S3 API GetObject가 저장된 압축 bytes를 그대로 돌려주는지. 발행 스크립트는 이 경로에
  의존한다. GetObject가 풀린 bytes를 돌려주면 발행은 길이 검증에서 실패하고
  `current.json`은 바뀌지 않으며, 오류 메시지에 그 가능성을 표시한다. 교차 검토에서
  canary에도 GetObject 확인을 넣기로 했다. 반영 여부는 canary 스크립트를 기준으로 한다.

## 외부 리소스

권장 이름은 다음과 같다.

```text
R2 bucket: k-football-radar-data
R2 custom domain: data.k-football-radar.app
```

R2 bucket은 공개 읽기를 custom domain에만 연결한다. GitHub Actions용 R2 S3 API
token은 이 bucket의 object 읽기와 쓰기만 허용한다. access key와 secret key는 로컬
파일이나 Git에 저장하지 않는다.

GitHub repository에는 다음 값을 등록한다.

```text
Variables:
  CLOUDFLARE_ACCOUNT_ID
  R2_BUCKET_NAME
  R2_SNAPSHOT_ENCODING   # 선택. 없으면 identity. canary 통과 후 br

Secrets:
  R2_ACCESS_KEY_ID
  R2_SECRET_ACCESS_KEY
```

홈서버의 ignored private 파일 `deploy/macos/production.env`에는 다음 값을 추가한다.

```text
K_FOOTBALL_RADAR_DATA_BASE_URL=https://data.k-football-radar.app
```

## 최초 전환 순서

1. R2 bucket을 만든다.
2. `data.k-football-radar.app` custom domain을 bucket에 연결한다.
3. `snapshots/` prefix에 오래된 object를 삭제하는 lifecycle rule을 설정한다. 기본
   보존 기간은 90일이다. `current.json`은 이 prefix 밖에 있어 삭제되지 않는다.
4. bucket 범위 R2 S3 API token을 만들고 GitHub Variables와 Secrets를 등록한다.
5. 마이그레이션 코드가 `main`에 반영된 뒤 수집 workflow를 수동 실행한다.
6. `https://data.k-football-radar.app/current.json`과 그 안의 snapshot URL이 정상
   응답하는지 확인한다.
7. 홈서버 `production.env`에 data base URL을 추가하고 앱을 한 번 배포한다.
8. 공개 `/api/health` 응답의 `data.source`가 `r2`이고 수집 시각이 R2
   `current.json`과 같은지 확인한다.

## 보존 기간

`snapshots/` lifecycle rule은 압축 도입 후에도 90일로 유지한다(2026-12-09 압축 계획의
결정). 이 문서 작성자의 판단으로는, 압축으로 object 크기가 줄어 저장 용량 때문에 기간을
줄일 이유가 없고 운영 설정도 바꾸지 않아도 된다.

lifecycle의 경과 기간은 object가 처음 업로드된 시각부터 센다. 412로 재사용하거나
`current.json`이 다시 가리켜도 기간은 새로 시작하지 않는다. 따라서 이전 snapshot으로
되돌릴 때는 그 snapshot의 업로드 시각을 확인한다. 90일에 가까운 snapshot은 되돌린 직후
삭제될 수 있고, 그러면 `current.json`이 없는 object를 가리키게 된다. 해당 Git 시점의
데이터를 다시 발행해도 원문이 같으면 같은 key가 된다. object가 남아 있으면 412로
재사용되어 기간이 이어지고, 이미 삭제됐으면 새로 업로드되어 그때부터 다시 센다.

## 런타임 동작

`lib/remote-data.ts`는 `current.json`을 확인한 뒤 가리키는 snapshot을 내려받는다.
byte 길이, SHA-256, object key, 수집 시각, Zod schema와 데이터 간 참조 무결성을 모두
검증한 값만 cache한다.

압축 저장을 켜도 앱 코드는 바뀌지 않는다. 공개 도메인 응답의 `Content-Encoding`은
`fetch`가 풀고, 앱은 풀린 원문의 byte 수와 SHA-256을 검증한다. 이 전달 경로는 위
canary로 확인한다.

정상 snapshot은 프로세스 안에서 60초 cache한다. 60초가 지난 뒤 들어오는 요청은 이미
가지고 있는 snapshot을 바로 받고, 갱신은 그 요청 뒤에서 따로 진행한다. 새 snapshot은
갱신이 끝난 다음 요청부터 보인다. 서비스할 snapshot이 아직 없는 프로세스의 첫 요청만
R2 응답을 기다린다. 갱신은 작은 `current.json`만 다시 확인하고 SHA-256이 달라졌을 때만
전체 snapshot을 다시 내려받으며, 30초 안에 응답이 없으면 중단한다.

cache 갱신 때 R2가 일시적으로 실패하면 마지막 정상 snapshot을 계속 제공하고 health
응답에 `stale: true`와 오류를 표시한다. 프로세스 시작 후 첫 R2 요청부터 실패하면
`/api/health`는 503을 반환한다.

## 수집 실패와 복구

- 수집 또는 `validate:data`가 실패하면 R2 발행 단계에 도달하지 않는다.
- snapshot 업로드가 실패하면 `current.json`을 바꾸지 않는다.
- 이미 존재하는 동일 SHA-256 snapshot은 덮어쓰지 않고 검증 후 재사용한다. 기존
  object가 무압축이거나 다른 인코딩이어도 GetObject로 풀어 원문 SHA-256을 확인한다.
- HeadObject 또는 GetObject 검증이 실패하면 `current.json`을 바꾸지 않는다.
- Git push는 성공했지만 R2 발행이 실패하면 workflow가 실패한다. 다음 수동 또는 예약
  실행은 현재 Git 데이터를 다시 발행할 수 있다.
- 잘못된 최신 snapshot을 되돌려야 하면 검증된 이전 snapshot을 가리키는
  `current.json`을 다시 발행한다. 이전 snapshot이 lifecycle로 삭제될 시점이 아닌지
  먼저 확인한다([보존 기간](#보존-기간) 참고).
- 압축 저장이 문제면 즉시 복구는 검증된 이전 snapshot을 가리키는 `current.json`
  재발행으로 한다. GitHub Variable `R2_SNAPSHOT_ENCODING`을 지우거나 `identity`로
  바꾸면 원문이 바뀐 다음 snapshot부터 무압축으로 발행한다. 같은 원문을 다시 발행하면
  412로 기존 `br` object를 재사용하므로 저장 형식이 바뀌지 않는다([인코딩 선택과 되돌리기](#인코딩-선택과-되돌리기)
  참고).

## 코드와 데이터 배포의 분리

```text
수집 데이터 변경 → GitHub Actions가 R2 발행 → 최대 약 60초 후 서비스 반영
앱 코드 변경     → Docker image build/select/deploy
```

운영 image에는 `data/`를 복사하지 않는다. 운영 환경에 `RADAR_DATA_BASE_URL`이 없으면
앱은 내장 데이터로 조용히 돌아가지 않고 데이터 설정 오류로 실패한다. 로컬 개발과
테스트는 기존 저장소의 `data/`를 사용한다.
