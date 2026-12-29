import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import type { Issue, Person, RadarItem } from "../lib/schema";
import { reclassifyAndFilterNewsItemsForCollection } from "../scripts/collect-naver-news";
import { reclassifyAndFilterYouTubeItemsForCollection } from "../scripts/collect-youtube";

const issues: Issue[] = JSON.parse(
  readFileSync(new URL("../data/issues.json", import.meta.url), "utf8")
);
const people: Person[] = JSON.parse(
  readFileSync(new URL("../data/people.json", import.meta.url), "utf8")
);

type Example = [title: string, summary?: string];

const outsideScope: Example[] = [
  ["대한 미식 축구협회 회장 선거인단 확정"],
  ["대한미식축구협회, 플래그풋볼 국가대표팀 감독 선임"],
  ["한국 대표팀 감독 선임 확정", "대한 미식축구협회가 플래그 풋볼 대표팀 지도자를 선임했다."],
  ["한인축구협회 회장 선거 후보 등록"],
  ["버지니아축구협회장 재선", "버지니아주 알렉산드리아에서 대의원 선거를 마쳤다."],
  ["재미대한축구협회 회장 선거인단 확정"],
  ["지역구 체육회장 선거 후보 소개", "대한축구협회 이사를 지낸 축구협회장이 출마했다."],
  ["지역 체육회 공약 발표", "전 축구협회장이 풋살장 건립을 공약으로 내걸었다."],
  ["축구협회 회장 선거 공고", "교민 사회에서 활동하는 한인체육회 산하 단체다."],
  ["지역 축구협회, 새 자치구 출범 앞두고 정관 개정"],
  ["지역 축구협회장 선거, FIFA 규정 참고", "지역 대의원들이 투표한다."],
  ["축구협회장 선출 일정 변경", "행정구역 개편에 따라 구청 체육단체 운영 방식이 바뀐다."],
  ["시체육회장 선거에 축구협회장 출마", "시 체육회 대의원들이 투표한다."],
  ["전 축구협회장, 풋살장 운영 논란 해명"],
  ["구청장, 풋살장 건립 관련 발언", "전직 군 축구협회장이 체육시설 확충을 요구했다."],
  ["해외 구단 감독 인터뷰", "한국 대표팀 지원금 모금 행사를 소개한다."],
  ["해외 구단 감독 교체. 한국 대표팀 지원하…"],
  ["해외 구단 감독 교체! 한국 대표팀 지원하…"],
  ["韓 국가대표에 러브콜…감독이 선택한 유럽행", "구단의 선수 영입 소식이다."],
  ["해외 구단 감독 후보", "한국 대표팀을 지원하는 후원사와의 광고 계약이다."],
  ["한국 대표팀 지원하겠다는 후원사", "전지훈련 예산 일부를 지원한다고 밝혔다."],
  ["한국 대표팀 지원하겠다는 홍보대사", "해외 구단 감독도 응원전에 나섰다."],
  ["해외 구단 감독 선임 발표", "과거 한국 대표팀 지원 여부에 대한 인터뷰를 언급했다."]
];

const nationalCoverage: Example[] = [
  ["해외 구단 감독 후보로 거론된 지도자 인터뷰", "그는 한국 대표팀 지원하…"],
  ["유럽 구단을 떠난 감독의 선택…한국 대표팀 지원하..."],
  ["유럽 구단 사령탑 “다음 행선지?”…한국 축구 대표팀에 지원할 것"],
  ["한국 대표팀 감독 “아직 결론은…”", "재계약 협상은 다음 달에 열린다."],
  ["일본 대표팀 감독 출신 “도전한 것은 사실”", "한국 대표팀 감독 공개 모집에 지원서를 냈다."],
  ["시도축구협회장들, 대한축구협회 선거제도 개선안 반대"],
  ["FIFA의 제동…정부와 축구협회장 선거 문제", "선수와 지도자, 지역 축구협회 등 구성원의 투표권을 논의한다."],
  ["스페인 대표팀 출신 한국 축구대표팀 감독은 누구", "한국 축구대표팀 정식 감독 선임 과정을 돌아본다."],
  ["정식 감독으로 다시 한국 땅 밟았다", "대표팀 을 맡게 된 감독이 입국했다. 전력강화위원회의 평가를 거쳤다."],
  ["한국 대표팀 지원하…", "해외 구단을 지휘한 감독의 인터뷰 전문이다."],
  ["인터뷰에서 밝힌 속내 '한국 대표팀 지원하…'", "새로운 도전을 택했다. 해외 구단을 지휘한 감독의 입장을 들었다."],
  ["해외 구단을 맡았던 지도자 인터뷰", "한국 대표팀 감독직에 지원하겠다는 의사를 밝혔다."],
  ["한국 축구 대표팀 임시 감독, 정식 감독으로 전환"],
  ["임시 지휘봉에서 정식 감독으로 전환", "대한축구협회가 한국 국가대표팀의 감독을 발표했다."],
  ["해외 구단 감독의 새 행선지는", "인터뷰가 공개됐다. 이 감독은 한국 대표팀 지원하…"],
  ["축협, 임시 사령탑에서 정식 감독으로 전환"],
  ["한국 대표팀 감독과 재계약 조건 협의"],
  ["대한축구협회와 국제축구연맹 공동 TF 출범"],
  ["축협과 FIFA, 공동 TF 발족"],
  ["위원회 출범", "대한축구협회와 FIFA가 공동 태스크포스를 구성했다."],
  ["축구협회 정관 개정 확정", "대한축구협회가 전국 규정을 정비해 시 체육회에도 적용한다."],
  ["반드시 축구협회 개혁해야 한다", "국회가 대표팀 운영 책임을 따졌다."],
  ["전북축구협회장, 정몽규 옹호 발언 논란", "K-축구혁신위원회가 새 제도를 논의한다."]
];

function makeItem(type: "news" | "youtube", [title, summary = ""]: Example, index: number): RadarItem {
  const url = "https://example.org/news/" + index;
  return {
    id: String(index),
    title,
    summary,
    type,
    sourceType: type,
    isOfficial: false,
    publisher: "테스트",
    url,
    originalUrl: url,
    publishedAt: "2026-02-01T03:00:00.000Z",
    collectedAt: "2026-02-01T04:00:00.000Z",
    matchedKeywords: [],
    issueTags: [],
    personTags: [],
    relevanceScore: 0,
    discoveryQueries: ["대한축구협회"],
    youtube: type === "youtube" ? {
      videoId: String(index),
      channelId: "other",
      thumbnail: { url, width: 320, height: 180 },
      durationSeconds: 250,
      tags: ["대한축구협회", "회장 선거", "감독 선임"]
    } : undefined
  };
}

describe("association subject and coach interviews", () => {
  for (const type of ["news", "youtube"] as const) {
    it(`distinguishes national decisions from local and other-sport subjects in ${type}`, () => {
      const items = [...outsideScope, ...nationalCoverage].map((example, index) =>
        makeItem(type, example, index)
      );
      const kept = type === "news"
        ? reclassifyAndFilterNewsItemsForCollection({ items, issues, people })
        : reclassifyAndFilterYouTubeItemsForCollection({ items, issues, people });

      assert.deepEqual(kept.map((item) => item.title), nationalCoverage.map(([title]) => title));
      assert.equal(kept[0].relevanceTier, "secondary");
      if (type === "youtube") {
        assert.ok(kept.every((item) => item.relevanceTier === "secondary"));
      }
    });
  }
});
