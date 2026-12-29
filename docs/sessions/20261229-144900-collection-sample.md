# 세션 기록 · 수집 관련도 고정 표본

- 일시: 2026-12-29 14:49 KST
- 작업 문서: [docs/work/W-009-main-collection-quality.md](../work/W-009-main-collection-quality.md)
- 작성자: Codex
- 코드 상태: `main`의 `9a0236384`에서 표본을 고정했다.

## 선정 기준

공개된 저장 자료에서 대표팀 감독 공채·지원·계약과 협회장 선거, 정관, 국회·감사와 FIFA 공동 논의가 주제인 뉴스 32건과 영상 13건을 골랐다. 반드시 제외할 표본은 영화상·정치·기업·의약품·선수 이적·우승 후보, 지역 단체와 타 종목에 관한 뉴스 70건과 영상 20건이다. 일부러 오탐을 집중시킨 표본이다. 기사와 영상의 제목·요약은 복제하지 않고 고정 커밋의 항목 ID만 남겼다.

## 재현

해당 Git 이력이 있는 저장소 루트에서 실행한다. 현재 코드와 정책으로 고정 자료를 한 번씩 판정한다. 검색·저장·발행은 없다. 원본을 읽지 못하면 누락한 채 채점하지 않고 중단한다.

```bash
node --import tsx --input-type=module <<'JS'
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readIssues, readPeople, readYouTubeChannelPolicy } from "./scripts/data-io.ts";
import { reclassifyAndFilterNewsItemsForCollection as news } from "./scripts/collect-naver-news.ts";
import { reclassifyAndFilterYouTubeItemsForCollection as video } from "./scripts/collect-youtube.ts";

const keep = `
  item_dda7e3873ec9eca0 item_4ca0a57c8f39513c item_4264a00be206d644 item_ecdfc9b26a3bb59a item_29b39d4818c00c4c
  item_4489a20e579217cd item_7722454d04fd71f2 item_a7f6dd7892efac9e item_ee0192db472a2996 item_6116357c2422ad4b
  item_aabedd543eaae144 item_fe51b4aa689329fa item_e33beb4c2d5834f0 item_57cb32d39a410d5f item_f0f238f581898b6f
  item_20391519a44d5200 item_4524b4a989fcd495 item_f475968bee6c662d item_33c59565721eb5f6 item_abe8b452f79dca38
  item_4433a1b96ae9ca79 item_6ac3b4781be912ec item_c26088022970fc9a item_f58b8452f470e783 item_39ecd62e9b28390a
  item_99a74dc9699de639 item_613015334acc73bc item_e07c485692d70fc4 item_bb70a81fb68c5bac item_267b40d31db36371
  item_a13b3d727868e489 item_53880961259fa613 youtube_RPgjkViSW_w youtube_BY8PlgatLyo youtube_ofBVZUhJmdk
  youtube_vWeYwUBRK68 youtube_fGOkvVMpKe4 youtube_3EKhWxUxrpo youtube_YvVYazzTkn4 youtube_fEL6Q8k9MAA
  youtube_dCPyPBIDqHQ youtube_ZJsMIx54W0Q youtube_RMgaGcaSa9g youtube_6p16GiJdUs4 youtube_jCnxS5Uxk5g
`.trim().split(/\s+/);
const reject = `
  item_28b1008acc236fdf item_895cddb2ce9f0840 item_51c37d04eaaf7f2c item_bd9b0e67da7c2053 item_95ba6dc85d4a7a97
  youtube_UmAP2OR9wCs youtube_EsNZs8LTq68 youtube_qEvuoPWn3NQ youtube_C7zzp5bwIJA youtube_CO767BFE1Ec
  item_79532b73d457f7f1 item_2d927e6bf8efb5e4 item_e6d878a9e41b712e item_8767c0e31a71bcc7 item_19b9c59393d7ef1e
  item_a4697a673c313285 item_b4b425abfd5965ce item_62077856e3728a43 item_5ed5b5f292b4cdeb youtube_Zc6vBEnBUMQ
  youtube_A6siZUXnbus item_19f09f9e3ec9f0d6 item_d6b998d8a464cab6 item_ab1d34e3815991e5 item_f1d416a2b9cf93a5
  item_2e5578d195cec70f item_5bfc22df3d4407e9 item_edb893ad142ffd97 item_8a50c5fcb485d479 item_6322ae1da35c7d43
  item_d0d4aa2e05f8db5e item_157ad3f39f88ff54 item_aa83895be4fc5540 item_0d1c61dbf3625475 item_e489e5b7bd801740
  item_776a57d677142566 item_9b0e9bfec1a7fe47 youtube_Moi53nyX2Vg youtube_lNK34hxooy4 youtube_FGPvlgDxiUc
  youtube_IA6HUdokVhg item_34b7fc7887820a69 item_80192e9264aaf56d item_6ea1d3a94d62dc91 item_403cfebfda572d23
  item_7182eeb949a69b02 item_5714439063bd3f33 youtube_SEVfjFTBd94 youtube_IEKJid9cCv4 item_3517a675554421fa
  item_77aaa7c9f6ac6ee6 item_9a6966515d126564 youtube_Nxo0GMCHfE0 item_68c627115800bd8b item_5ef23797eb5e4b2f
  youtube_IJ1JFsQ-bjo item_9d7b6a986faca1da item_9f4a450df25c6d2c item_5c17989842c2b35f youtube_d-vhuzzYdqY
  item_f336ee5f6688ee22 item_e504a823e134d9e1 youtube_t97aAONOvYM item_984d73de06e1f4f4 item_7a1bef94329cd396
  item_a070c43b97550cf4 item_ecdd2cac6df599d9 item_fd28980a7ef8da61 item_dd0574ae96128cc2 item_7c406537f37c223f
  youtube_8UFRqnk7F_c youtube_lZ24RT7ftUw item_fd73e647ba2c6bf4 item_02f41e4c948bf082 item_db90c8476d7ac2b6
  item_47098f97c3ed2c38 item_7994219e4960f523 item_8e3a2fe5d04851b3 item_70e51046c86c674d item_72c7d700d70e24da
  item_0d7fb71610162e2d item_c3c91cec284d1092 item_9ad6795d825a34dc item_de0df145e0755f61 item_73a7ac27b7880063
  item_31d318fb4e752969 item_9d430a9906dd406b item_2e4c9f693ce4f9ee item_6827ad09f3d14fbe youtube_nBrhtbbB1Pk
`.trim().split(/\s+/);

const rev = "9a0236384063039464bd6daf66a00b8bf8415e88";
const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
const files = git("ls-tree", "-r", "--name-only", rev, "data/items").trim().split("\n");
const wanted = new Set([...keep, ...reject]);
const items = files.filter(file => /\d{4}-\d{2}-\d{2}\.json$/.test(file))
  .flatMap(file => JSON.parse(git("show", rev + ":" + file)))
  .filter(item => wanted.has(item.id));
assert.equal(keep.length, 45);
assert.equal(reject.length, 90);
assert.equal(wanted.size, 135);
assert.equal(items.length, wanted.size);
assert.deepEqual(new Set(items.map(item => item.id)), wanted);
const policy = { issues: await readIssues(), people: await readPeople(), channelPolicy: await readYouTubeChannelPolicy() };
const result = video({ ...policy, items: news({ ...policy, items }) });
const ids = new Set(result.map(item => item.id));
assert.equal(ids.size, result.length);
assert.ok([...ids].every(id => wanted.has(id)));
console.log({ 보존: keep.filter(id => ids.has(id)).length, 오탐: reject.filter(id => ids.has(id)).length });
JS
```

## 검증 범위

뉴스·영상 관련도만 비교한다. 공식 게시판의 경로, 표시 언어, 게시일, 중복, 대상 기관과 부분 실패는 [tests/official-boards.test.ts](../../tests/official-boards.test.ts)와 [tests/official-url.test.ts](../../tests/official-url.test.ts)에서 확인한다. 공개 게시판 내용은 바뀌므로 실조회 결과와 재현용 행은 작업 문서에서 구분했다.
