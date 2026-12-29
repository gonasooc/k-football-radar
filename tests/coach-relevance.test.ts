import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { classifyItemText } from "../lib/classify";
import type { Issue, Person, RadarItem, YouTubeSearchQuery } from "../lib/schema";
import {
  getNaverSearchQueries,
  reclassifyAndFilterNewsItemsForCollection
} from "../scripts/collect-naver-news";
import { reclassifyAndFilterYouTubeItemsForCollection } from "../scripts/collect-youtube";

function read<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(`../data/${name}.json`, import.meta.url), "utf8"));
}

const issues = read<Issue[]>("issues");
const people = read<Person[]>("people");
type Article = [title: string, summary?: string];

function reclassify(articles: Article[], type: "news" | "youtube") {
  const items: RadarItem[] = articles.map(([title, summary = ""], index) => {
    const url = "https://example.org/archive/" + index;
    return {
      id: String(index),
      type,
      sourceType: type,
      title,
      summary,
      url,
      originalUrl: url,
      publisher: "테스트",
      isOfficial: false,
      collectedAt: "2026-01-15T04:00:00Z",
      publishedAt: "2026-01-15T03:00:00Z",
      relevanceScore: 60,
      matchedKeywords: ["전력강화위원회"],
      issueTags: ["coach-appointment"],
      personTags: [],
      discoveryQueries: ["대표팀 감독 선임"],
      youtube: type === "youtube" ? {
        videoId: String(index),
        channelId: "test-channel",
        thumbnail: { url, width: 320, height: 180 },
        durationSeconds: 200,
        tags: ["대한축구협회", "감독 후보"]
      } : undefined
    };
  });
  return type === "news"
    ? reclassifyAndFilterNewsItemsForCollection({ items, issues, people })
    : reclassifyAndFilterYouTubeItemsForCollection({ items, issues, people });
}

const unrelated: Article[] = [
  ["한국 감독, 국제 영화제 감독상 후보로 지목", "한국 영화 세 편이 경쟁 부문에 올랐다."],
  ["韓 배우, 첫 주연작 감독 러브콜에 화답"],
  ["한국인 감독 후보 물망에 오른 신인 영화인"],
  ["한국인 최초 영화감독상 후보", "한국 축구를 주제로 한 영화였다."],
  ["한국 축구 꿈나무, 독일 명문구단 감독 러브콜"],
  ["韓 국대, 감독이 직접 러브콜"],
  ["한국 축구 대표팀 감독, 국가대표 후보 엔트리 공개"],
  ["한국 신약 후보물질 임상 본격화", "해외 제약사의 러브콜도 이어졌다."],
  ["한국당 대표 후보 등록 마감"],
  ["한국 경제 이끌 차기 총리 후보"],
  ["한국 대표팀 우승 후보, 브라질 감독도 인정"],
  ["한국 축구대표팀 감독, 강력한 우승 후보로 프랑스 지목"],
  ["한국 축구 국가대표 공격수에 유럽 명문 감독 러브콜"],
  ["韓 수비수 이적 후보지 공개…소속팀 감독도 인정"],
  ["한국 대표팀 감독이 점찍은 영입 후보"],
  ["한국프로축구연맹, 이번 시즌 우승 후보 설문 공개"],
  ["한국 축구대표팀 경기 소식. 영화제 감독 후보 명단 공개"],
  ["한국 축구 팬들이 선정한 골든볼 후보", "시상식에서 감독의 소감을 밝혔다."],
  ["도시 대표 정비…지역 축구협회 회장 선거"],
  ["유럽축구협회 회장 선거 후보 등록"],
  ["강남구축구협회 회장 선거 후보 등록"],
  ["일본 축구협회, 대표팀 감독 선임 후보 검토"],
  ["한국인 지도자, 일본 대표팀 감독 후보로 부상"],
  ["한국 감독 후보 등록", "대한농구협회가 새 사령탑을 공개 모집한다."]
];

const relevant: Article[] = [
  ["한국 축구 대표팀 감독 공채 접수 시작"],
  ["한국 대표팀 감독 계약 조건 공개"],
  ["대한민국 대표팀 감독 선임 절차 개편"],
  ["韓 차기 사령탑 후보, 계약 조건 공개"],
  ["한국 대표팀 감독 공개 모집에 유럽 지도자 지원"],
  ["대한축구협회, 대표팀 감독 후보 발표"],
  ["벤투 감독 복귀하나…축협에 한국 사령탑 도전 의사"],
  ["축구협회장 선거인단 확대 논의"],
  ["문체부, 대한축구협회 특별감사 착수"],
  ["국회 청문회에서 축구협회 운영 책임 질의"],
  ["K-축구혁신위원회가 논의할 제도 개편안"],
  ["대한축구협회와 FIFA 공동TF 가동"],
  ["KFA와 FIFA, 공동 TF 구성"],
  ["한국프로축구연맹 제4차 이사회 결과 발표"],
  ["한국행 의향 밝힌 전 일본 대표팀 감독", "대한축구협회는 한국 축구 대표팀 감독 후보로 검토 중이다."],
  ["현영민 전력강화위원장, 대표팀 감독 선임 결과 발표"],
  ["국가대표팀 감독 공채 접수", "한국 축구 대표팀이 새 사령탑을 찾고 있다."],
  ["한 달 만에 발표한 일정", "대한축구협회가 대표팀 감독 선임 절차를 공개했다."]
];

describe("domestic appointment evidence", () => {
  for (const type of ["news", "youtube"] as const) {
    it(`rejects unrelated subjects despite stale tags or queries for ${type}`, () => {
      assert.deepEqual(reclassify(unrelated, type).map((item) => item.title), []);
    });

    it(`preserves Korean governance and coach appointment coverage for ${type}`, () => {
      const kept = reclassify(relevant, type);
      assert.deepEqual(kept.map((item) => item.title), relevant.map(([title]) => title));
      assert.equal(kept.at(-1)?.relevanceTier, "secondary");
      if (type === "youtube") {
        assert.ok(kept.every((item) => item.relevanceTier === "secondary"));
      }
      for (const item of kept.slice(0, 3)) {
        assert.ok(item.issueTags.includes("coach-appointment"), item.title);
      }
    });
  }

  it("does not use a team's title chances as an appointment keyword", () => {
    const result = classifyItemText({
      title: "한국 축구 대표팀 감독, 아시안컵 우승 후보로 개최국 지목",
      issues,
      people
    });
    assert.ok(!result.issueTags.includes("coach-appointment"));
  });

  it("keeps new discovery terms within the existing budgets", () => {
    const naver = getNaverSearchQueries({ issues, people });
    assert.ok(naver.includes("한국 축구 대표팀 감독 공채"));
    assert.ok(naver.includes("한국 대표팀 감독 계약"));
    assert.ok(naver.length <= 100);
    const youtube = read<YouTubeSearchQuery[]>("youtube-queries").filter((entry) => entry.enabled);
    assert.equal(youtube.length, 10);
    assert.ok(youtube.some((entry) => entry.query.includes("한국프로축구연맹 이사회")));
  });
});
