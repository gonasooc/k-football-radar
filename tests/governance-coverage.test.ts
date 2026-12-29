import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { classifyItemText, getSearchQueries } from "../lib/classify";
import { issueSchema, personSchema, youtubeSearchQuerySchema } from "../lib/schema";
import {
  collectNaverNewsRun,
  getNaverSearchQueries,
  getNewsCandidateRelevanceTier,
  MAX_NAVER_SEARCH_QUERIES
} from "../scripts/collect-naver-news";

function policy(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`../data/${name}.json`, import.meta.url), "utf8"));
}

const issues = issueSchema.array().parse(policy("issues"));
const people = personSchema.array().parse(policy("people"));

function evaluate(title: string, summary = "") {
  const classification = classifyItemText({ title, summary, issues, people });
  return {
    ...classification,
    tier: getNewsCandidateRelevanceTier({ title, summary, classification })
  };
}

describe("governance coverage", () => {
  it("keeps highlighted words intact and drops unusable observations before dedupe", async (t) => {
    const backup = {
      NAVER_CLIENT_ID: process.env.NAVER_CLIENT_ID,
      NAVER_CLIENT_SECRET: process.env.NAVER_CLIENT_SECRET,
      NAVER_QUERY_DELAY_MS: process.env.NAVER_QUERY_DELAY_MS
    };
    t.after(() => {
      for (const [key, value] of Object.entries(backup)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    process.env.NAVER_CLIENT_ID = "test";
    process.env.NAVER_CLIENT_SECRET = "test";
    process.env.NAVER_QUERY_DELAY_MS = "0";
    const row = {
      title: "대한축구협회 이사회, 예산안 심의",
      description: "대한<b>축구</b>협회 내년도 예산이 확정됐다.",
      link: "https://news.example.org/report",
      pubDate: new Date().toUTCString()
    };
    t.mock.method(globalThis, "fetch", async () => Response.json({
      items: [
        row,
        { ...row, title: "<b> </b>", link: row.link + "/empty" },
        { ...row, title: row.title + " 예정", link: row.link + "/future", pubDate: "2099-01-01" },
        { ...row, title: row.title + " 상세", originallink: "https://user@news.example.org/other" }
      ]
    }));
    const result = await collectNaverNewsRun({ issues, people });
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].summary, "대한축구협회 내년도 예산이 확정됐다.");
    assert.ok(result.items[0].issueTags.includes("football-finance"));
  });

  it("separates the auditing authority and preserves actual ministry action", () => {
    for (const title of [
      "국회, 대한축구협회 국정감사 증인 채택",
      "감사원, 대한축구협회 예산 집행 감사 결과 공개",
      "감사 원이 대한 축구협회 보조금 집행 조사",
      "국감서 한국 축구 심판 제도 질의"
    ]) {
      const item = evaluate(title);
      assert.ok(item.issueTags.includes("public-oversight"), title);
      assert.ok(!item.issueTags.includes("mcst-audit"), title);
      assert.notEqual(item.tier, "reject", title);
    }
    const mixed = evaluate(
      "대한축구협회 국정감사 질의",
      "문체부 특정감사 결과 후속 조치도 논의했다."
    );
    assert.ok(mixed.issueTags.includes("mcst-audit"));
    assert.ok(mixed.issueTags.includes("public-oversight"));
    const agency = evaluate("감사원, 대한축구협회 감사 착수", "대한축구협회가 감사 대상에 올랐다.");
    assert.ok(!agency.issueTags.includes("mcst-audit"));
    assert.ok(!evaluate("대한축구협회 감사 원칙 수립").issueTags.includes("public-oversight"));
    assert.ok(!evaluate("대한축구협회 소식", "국회는 별도로 농구협회 국정감사를 진행했다.")
      .issueTags.includes("public-oversight"));
  });

  it("keeps budgets and league decisions without attaching unrelated tags", () => {
    const budget = evaluate(
      "대한축구협회 내년도 예산 확정",
      "체육진흥투표권 수입과 투표권 (기금)이 포함된다. 체육 진흥 투표권 배분도 논의했다."
    );
    assert.ok(budget.issueTags.includes("football-finance"));
    assert.ok(!budget.issueTags.includes("electoral-college"));
    assert.equal(budget.tier, "primary");
    assert.ok(evaluate("대한축구협회 선거인단 투표권 확대").issueTags.includes("electoral-college"));
    const league = evaluate("한국프로축구연맹 정기 이사회 결과 발표");
    assert.notEqual(league.tier, "reject");
    assert.ok(!league.issueTags.includes("kfa-executives"));
    assert.ok(!evaluate("야구협회 예산 의결", "대한축구협회는 별도 행사를 열었다.")
      .issueTags.includes("football-finance"));
    assert.notEqual(evaluate("협회 예산 논의", "대한축구협회 예산이 확정됐다.").tier, "primary");
  });

  it("does not turn a thank-you into an audit or lose an actual appointment", () => {
    for (const title of [
      "한국 축구를 향한 응원에 감사",
      "대한축구협회에 감사를 표한 선수",
      "한국 축구 팬들에게 감사 해",
      "대한 축구협회에 감사 드린다"
    ]) {
      const item = evaluate(title);
      assert.ok(!item.issueTags.includes("mcst-audit"), title);
      assert.ok(!item.matchedKeywords.includes("감사"), title);
      assert.equal(item.tier, "reject", title);
    }
    const coach = evaluate(
      "축구대표팀 감독 공식 기자회견",
      "한국 축구대표팀 감독이 정식 사령탑으로 취임했다. 대한축구협회의 신뢰에 감사하다고 밝혔다."
    );
    assert.equal(coach.tier, "secondary");
    assert.ok(!coach.issueTags.includes("mcst-audit"));
    const inspection = evaluate("문체부, 대한축구협회 특정감사 결과 발표", "팬들에게 감사드린다.");
    assert.ok(inspection.issueTags.includes("mcst-audit"));
    assert.notEqual(inspection.tier, "reject");
  });

  it("requires football context for a shared name, including coach inference", () => {
    const business = evaluate("기업 이사회 임원 인사", "구자철 의장이 이사회에서 감사 위원을 선임했다.");
    assert.ok(!business.personTags.includes("person_koo_ja_cheol"));
    assert.equal(business.tier, "reject");
    const football = evaluate("구자철, 한국 축구 유소년 육성 제도 개선 촉구");
    assert.ok(football.personTags.includes("person_koo_ja_cheol"));
    assert.notEqual(football.tier, "reject");
    assert.ok(!evaluate("구자철 회장, 영화감독 후보 발표").issueTags.includes("coach-appointment"));
  });

  it("preserves interviews and appointments when a quote precedes the decision", () => {
    const reports = [
      ["韓 임시 감독, 지원하지 않을 이유 없었다", "감독은 자신감을 보였다. 대한축구협회가 임시 감독을 공개 채용한 결과다."],
      ["한국 대표팀 감독, 시즌 뒤 거취는", "대한축구협회가 계약 연장을 논의한다."],
      ["대한축구협회 계약 선택의 배경", "협회의 신뢰에 감사했다. 임시 감독의 계약 조건이 달라졌다."],
      ["대표팀 감독 한국 입국 연기", "국제축구연맹이 축구 협회장 선거 제도에 우려를 표했다."]
    ];
    for (const [title, summary] of reports) {
      const item = evaluate(title, summary);
      assert.notEqual(item.tier, "reject", title);
      assert.ok(!item.issueTags.includes("mcst-audit"));
    }
  });

  it("keeps discovery coverage within both existing search budgets", () => {
    const queries = getSearchQueries({ issues, people });
    assert.ok(queries.length <= MAX_NAVER_SEARCH_QUERIES);
    assert.deepEqual(getNaverSearchQueries({ issues, people }), queries);
    for (const query of ["축구협회 국정감사", "감사원 축구협회", "대한축구협회 예산", "한국프로축구연맹 이사회"]) {
      assert.ok(queries.includes(query), query);
    }
    const youtube = youtubeSearchQuerySchema.array().parse(policy("youtube-queries"));
    assert.equal(youtube.filter((query) => query.enabled).length, 10);
  });
});
