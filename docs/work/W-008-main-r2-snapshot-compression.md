# W-008 · R2 snapshot 저장 압축

- 상태: 완료
- 최근 갱신: 2026-12-09
- 관련 문서: [docs/README.md](../README.md), [docs/r2-data-deployment.md](../r2-data-deployment.md), [docs/architecture.md](../architecture.md), [docs/specs.md](../specs.md)

## 현재 상황

R2 발행 스크립트의 Brotli 저장 압축과 수동 카나리 워크플로([.github/workflows/canary-r2.yml](../../.github/workflows/canary-r2.yml))를 `main`에 반영했다(`81f0bc905`, `4b2053863`). 라이브 카나리(`br`·`gzip` 모두 통과, S3 `GetObject` 및 공개 도메인 검증·자동 삭제 확인) 후 GitHub Variable `R2_SNAPSHOT_ENCODING=br`을 설정했고, 첫 Brotli 압축 발행(원문 4,710,870 B → 저장 647,090 B, -86.3%)과 운영 `/api/health`(`source: "r2"`, `stale: false`, 새 수집 시각 일치)까지 무중단으로 확인해 작업을 마쳤다.

- 완료 조건: `pnpm run canary:r2`가 실제 R2와 공개 도메인에서 통과하고, 압축 발행이 수집 workflow에서 성공한 뒤 `/api/health`가 새 수집 시각과 `data.stale: false`를 보인다. (충족)
- 사람이 판단할 사항: 없음.

## 진행과 판단

### 배경과 범위

- 조정자(Orca)의 교차 검증된 계획에 따라 R2 발행 스크립트에만 저장 압축을 적용한다. 앱 재배포 없이 v1과 호환되고, 무중단이며, `snapshots/` 90일 lifecycle을 유지하는 것이 전제다.
- 이 작업자의 범위는 발행 스크립트, 그 단위 테스트, 이 문서와 [docs/r2-data-deployment.md](../r2-data-deployment.md)·[docs/README.md](../README.md)다. 교차 검증 수정 단계에서 세 수집 workflow의 발행 단계 `env`가 범위에 추가됐다. 같은 시기에 다른 작업자(Codex)가 canary 스크립트, HTTP codec 테스트, `package.json`의 `canary:r2`를 맡는다. `lib/`, `data/`, 커밋은 범위 밖이다.

### 중요한 시도와 결정

- 2026-12-09 — 압축·업로드·검증·발행 순서를 [scripts/r2-snapshot-upload.ts](../../scripts/r2-snapshot-upload.ts)로 분리하고 [scripts/publish-r2-data.ts](../../scripts/publish-r2-data.ts)는 환경변수·데이터 읽기·S3 client 생성만 맡게 했다. S3Client가 만족하는 좁은 `send` 인터페이스를 받아 테스트가 네트워크 없이 모든 경로를 확인한다.
- 2026-12-09 — key, `current.json`, `byteLength`, `sha256`은 원문 기준 v1 그대로 두고 저장 object에만 `Content-Encoding`과 metadata `rawbytes`·`encoding`을 더했다. Brotli(text mode, quality 6, size hint), gzip(level 6), identity를 둔다. 처음에는 기본값을 Brotli로 했으나 아래 교차 검증 결정으로 identity로 바꿨다.
- 2026-12-09 — 412로 기존 object를 재사용할 때 저장 인코딩이 이번 준비와 다를 수 있어 HeadObject 크기 기준을 저장 인코딩별로 나눴다(identity는 원문 크기, 같은 인코딩은 압축 크기, 다른 지원 인코딩은 양의 정수). 그 대신 GetObject로 실제 bytes를 풀어 원문 크기·SHA-256을 확인한다. 알 수 없는 `Content-Encoding`과 HeadObject·GetObject 사이의 인코딩 불일치는 거부한다.
- 2026-12-09 — 받은 bytes가 HeadObject 크기와 다르면 실패시킨다. 압축 object인데 받은 길이가 원문 크기와 같으면 GetObject가 풀린 bytes를 돌려준 것으로 보고 오류 메시지에 표시한다. 실제 R2 S3 API의 동작은 미확인이며, 이 경우 발행이 실패하고 `current.json`은 바뀌지 않는다.
- 2026-12-09 — 사실 확인: 수집 workflow 세 곳(`collect.yml`, `collect-youtube.yml`, `backfill-youtube-tags.yml`)의 발행 단계 `env`에 `R2_SNAPSHOT_ENCODING`이 없었다. 그대로 병합하면 기본값 `br`이 바로 쓰이고 workflow에서 되돌릴 수 없었다. 아래 결정으로 해소했다.
- 2026-12-09 — 알려진 제약(해소): 처음 구현은 412로 재사용한 같은 인코딩 object가 이번 압축 결과와 byte 수가 같다고 가정했다. 다른 압축 수준·zlib 버전으로 올라간 object면 HeadObject에서 실패했다. 아래 교차 검증 결정으로 412 재사용 시 크기를 양의 정수로만 확인하도록 바꿨다.
- 2026-12-09 — Claude·Codex 교차 검증 후 조정자가 합의한 수정을 반영했다([scripts/r2-snapshot-upload.ts](../../scripts/r2-snapshot-upload.ts), [scripts/publish-r2-data.ts](../../scripts/publish-r2-data.ts), [.github/workflows/collect.yml](../../.github/workflows/collect.yml)).
  - 기본 인코딩을 `identity`로 바꾸고 세 workflow 발행 단계에 `R2_SNAPSHOT_ENCODING: ${{ vars.R2_SNAPSHOT_ENCODING }}`을 연결했다. 이유: canary 전에 병합해도 저장 형식이 바뀌지 않고, Variable 하나로 켜고 끌 수 있다. Variable이 없으면 빈 문자열이 전달되어 `identity`가 된다.
  - HeadObject 검증을 새 업로드와 412 재사용으로 나눴다. 새 업로드는 이번에 올린 인코딩·byte 수·`rawbytes` metadata가 모두 일치해야 한다. 412 재사용은 지원 인코딩 모두 허용하고, `identity`는 원문 byte 수, 압축 object는 양의 정수만 확인한 뒤 GetObject 해제와 원문 SHA-256으로 검증한다. `rawbytes`는 있을 때만 확인한다(압축 도입 전 object에는 없다).
  - GetObject의 `Content-Encoding`이 없으면 `identity`로 정규화해 HeadObject와 비교한다. 무압축 object는 통과하고, HeadObject가 `br`인데 GetObject 헤더가 없으면 실패한다.
  - `scripts/publish-r2-data.ts`는 `realpathSync`로 실제 진입점일 때만 발행한다(`isExecutedDirectly`). import만 하면 발행하지 않고 `process.exitCode`도 바꾸지 않는다.
  - Codex canary 검토(read-only)에서 canary가 S3 GetObject를 호출하지 않는 점, br 실패·gzip 통과 시 종료 코드 0, `no-store`로 edge cache HIT 경로를 확인하지 않는 점 등을 보고했다. canary 수정은 Codex 범위다.
  - 로컬 확인(Node v22.12.0, undici 6.21.0): `fetch`는 지정한 `Accept-Encoding`을 그대로 보내고, 응답의 `Content-Encoding`대로 푼다(`identity`를 요청해도 동일). 지정하지 않으면 plain http에서는 `gzip, deflate`를 보낸다.
- 2026-12-09 — 로컬 측정(Node v22.12.0, 당시 `data/`, 업로드 없음): 원문 4,714,447 bytes → Brotli 647,345 bytes(13.7%, 약 62ms), gzip 918,374 bytes(19.5%).

### 검증

- 교차 검증 수정 후 `node --import tsx --test tests/publish-r2-data.test.ts` — 통과, 49개 테스트 / 8개 스위트. macOS 로컬, Node v22.12.0. 추가 확인: 미설정·빈 값의 `identity` 발행, 412 같은 인코딩 다른 압축 수준(Brotli q9) 재사용, 새 업로드의 인코딩·크기·`rawbytes` 불일치 거부, GetObject `Content-Encoding` 누락(무압축 통과, br 거부), body stream·`transformToByteArray` 오류 거부, 자격 증명 없는 import의 무동작, symlink 진입점 인식. 실패 경우는 모두 `current.json` 미기록을 확인한다. `R2_SNAPSHOT_ENCODING=br`, `CLOUDFLARE_ACCOUNT_ID`를 설정한 셸에서도 49개 통과. 진입점 가드 제거, 412 외 `rawbytes` 필수 검사 제거, GetObject 헤더 누락 허용으로 각각 되돌리면 해당 테스트가 실패하는 것을 확인한 뒤 원복했다.
- 교차 검증 수정 후 `pnpm run typecheck`, `pnpm run lint` — 통과, Codex 진행 중 파일을 포함한 같은 작업 트리.
- (최초 구현) `node --import tsx --test tests/publish-r2-data.test.ts` — 통과, 35개 테스트 / 7개 스위트. macOS 로컬, Node v22.12.0. 새 업로드(br·gzip·identity), 412 무압축·교차 인코딩 재사용, 412 외 PutObject 오류, HeadObject 크기·sha256·rawbytes·미지원 인코딩 오류, GetObject 손상·인코딩 오표기·SHA 불일치·크기 불일치·길이 불일치·풀린 bytes·인코딩 변경·body 없음, 잘못된 `R2_SNAPSHOT_ENCODING`을 확인했다. 실패 경우는 모두 해당 검증 단계의 오류 메시지와 `current.json` 미기록을 함께 확인한다. br 업로드 body는 text mode·quality 6·size hint로 압축한 결과와 byte 단위로 같은지 확인한다. `R2_SNAPSHOT_ENCODING=gzip`을 설정한 셸에서도 35개 모두 통과해 환경변수가 테스트에 새지 않음을 확인했다.
- `pnpm run typecheck` — 통과. 같은 작업 트리의 Codex 진행 중 파일(`scripts/canary-r2-compression.ts`, `tests/canary-r2-compression.test.ts`, `tests/data-snapshot.test.ts` 변경)을 포함한 상태.
- `pnpm run lint` — 통과, 위와 같은 작업 트리.
- 전체 CI 파이프라인 검증 (2026-12-09, macOS 로컬, Node v22.12.0):
  - `pnpm run lint` (`eslint . --max-warnings=0`) — 통과
  - `pnpm run typecheck` (`tsc --noEmit`) — 통과
  - `pnpm test` — 통과, **461개 테스트 / 84개 스위트 전체 통과** (`tests/publish-r2-data.test.ts` 49개, `tests/canary-r2-compression.test.ts` 12개, `tests/data-snapshot.test.ts` 16개 포함)
  - `pnpm run validate:data` — 통과 (항목 3,720건, 묶음 297개)
  - `pnpm run build` — 통과 (9/9 정적 페이지 생성)
- 라이브 카나리 검증 (2026-12-09 04:51Z, GitHub Actions `canary-r2.yml` on `4b2053863`, Node v22.23.5):
  - `br`: S3 `HEAD` 213 B, S3 `GET` 압축 바이트·원문 SHA-256 일치, `data.k-football-radar.app` `compressed`(2회)·`node` 모두 `content-encoding=br` 디코드 통과, `identity` 엣지 자동 해제 원문 SHA-256 일치, 임시 `canary/` 객체 삭제 완료.
  - `gzip`: S3 `HEAD` 250 B, S3 `GET` 및 공개 도메인 4개 프로브 통과, 임시 `canary/` 객체 삭제 완료. (`Recommendation: br`)
- 라이브 압축 발행 및 운영 확인 (2026-12-09 05:05Z~05:07Z, GitHub Variable `R2_SNAPSHOT_ENCODING=br` 설정 후 `collect.yml` 수동 실행):
  - `Publish data snapshot to R2` 통과: `snapshots/7b6c4b765711ad487e63d30357ce6e196f96086ae1596808877ca0777a90e136.json` (`stored 647090 bytes as br, raw 4710870 bytes`, `-86.3%`, `collected 2026-12-09T05:03:21.749Z`).
  - `https://data.k-football-radar.app/current.json`과 `https://k-football-radar.app/api/health` 대조 통과: `"status": "ok"`, `"source": "r2"`, `"stale": false`, `"lastError": null`, `"snapshot": "2026-12-09T05:03:21.749Z"` 일치(앱 재배포 없음).

### 세션 메모

- 2026-12-09 · Claude Code (Orca 작업자) — 발행 압축 구현, 단위 테스트, 운영 문서 갱신 완료. 다음 행동은 canary 실행과 workflow 변수 연결 판단이다.
- 2026-12-09 · Claude Code (Orca 작업자) — Codex canary 교차 검토(read-only) 후 합의된 수정 반영: 기본값 `identity`, workflow Variable 연결, HeadObject 새 업로드·재사용 분리, GetObject 헤더 정규화, 진입점 가드. 다음 행동은 canary 수정 반영 확인과 `pnpm run canary:r2` 실행이다.
- 2026-12-09 14:09 KST · Antigravity — 수동 카나리 워크플로(`.github/workflows/canary-r2.yml`) 추가·푸시 후 라이브 카나리(`br`/`gzip` PASS), `R2_SNAPSHOT_ENCODING=br` 활성화, 첫 Brotli 발행(`647,090 B`)과 운영 `/api/health` 정상 반영까지 확인하고 W-008을 완료로 마감.

## 남은 일

- [x] 발행 스크립트 압축·HeadObject·GetObject 검증 구현과 단위 테스트
- [x] [docs/r2-data-deployment.md](../r2-data-deployment.md)에 압축 저장, 검증, 되돌리기, canary, 보존 기간 반영
- [x] 실제 R2 자격 증명으로 `pnpm run canary:r2` 실행하고 결과 기록
- [x] S3 API GetObject가 압축 bytes를 그대로 돌려주는지 확인(Codex canary에 GetObject 확인 반영 후 canary 결과로)
- [x] 수집 workflow 발행 단계에 `R2_SNAPSHOT_ENCODING` 연결(GitHub Variable, 미설정 시 `identity`)
- [x] 교차 검증 합의 수정 반영(기본값 `identity`, HeadObject 새 업로드·재사용 분리, GetObject 헤더 정규화, 진입점 가드)
- [x] canary 통과 후 운영자가 GitHub Variable `R2_SNAPSHOT_ENCODING=br` 설정
- [x] 설정 후 첫 압축 발행 로그(`stored ... bytes as br`, raw bytes)와 `/api/health` 확인
- [x] [docs/specs.md](../specs.md) 환경변수 표에 `R2_SNAPSHOT_ENCODING`, [docs/architecture.md](../architecture.md) 데이터 발행 행에 `scripts/r2-snapshot-upload.ts`·`scripts/canary-r2-compression.ts` 반영

재개에 필요한 코드 상태: 해당 없음(브랜치 `main`에 `81f0bc905`, `4b2053863` 반영 및 운영 검증 완료).
