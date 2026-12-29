import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import type { Issue, Person, Source } from "../lib/schema";
import { validateOfficialBoards } from "../scripts/official-board";
import {
  collectOfficialSourcesRun,
  extractOfficialCandidates,
  isAllowedOfficialCandidateUrl
} from "../scripts/collect-official";

function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(`../data/${name}.json`, import.meta.url), "utf8"));
}

const sources = fixture<Source[]>("sources").filter((source) =>
  source.type === "official" && source.enabled
);
const issues = fixture<Issue[]>("issues");
const people = fixture<Person[]>("people");
function board(id: string) {
  const source = sources.find((entry) => entry.id === id);
  assert.ok(source, id);
  return source;
}

function media(idx: number, title: string, date = "2026.01.15 (목)") {
  return `<a onclick="view_contents('${idx}','abcdef');">
    <div class="caption"><span class="date">${date}</span><p>${title}</p></div></a>`;
}

function notice(idx: number, title: string, date = "2026-01-15") {
  return `<tr id="location_view_${idx}" onclick="detail_view('${idx}');">
    <td data-notice="number">${idx}</td><td>${title}</td><td>KFA</td><td>${date}</td></tr>`;
}

function league(seq: number, title: string, page = 1) {
  return `<a href="/news_view.do?seq=${seq}&amp;category=notice&amp;orderBy=seq&amp;viewOption=album&amp;page=${page}">
    <strong class="name">${title}</strong>
    <div class="sort"><span>2026.01.15</span><span>조회수 82</span></div></a>`;
}

function ministry(href: string, title: string, subject = "") {
  return `<tr><td aria-label="수감기관">${subject}</td>
    <td class="tit_wrap"><a href="${href}"><p class="tit">${title}</p></a></td>
    <td aria-label="게시일">2026.01.15.</td></tr>`;
}

describe("configured official board listings", () => {
  it("requires an extractor and a valid HTTPS origin for every enabled official source", () => {
    const source = board("kfa_media");
    validateOfficialBoards(sources);
    assert.throws(() => validateOfficialBoards([{ ...source, id: "untested" }]), /untested/);
    assert.throws(() => validateOfficialBoards([{ ...source, url: "http://media.kfa.or.kr/" }]));
    assert.throws(() => validateOfficialBoards([{ ...source, url: "https://me@media.kfa.or.kr/" }]));
    validateOfficialBoards([{ ...source, id: "untested", enabled: false }]);
  });

  it("keeps only dated policy links, with the correct institution and detail parameters", async (t) => {
    const pages = new Map([
      ["kfa_media",
        media(12, "대한축구협회 내년도 예산안 확정") +
        media(13, "심판 정책 이행 결과 공개") +
        media(14, "올해의 선수 시상식 개최") +
        media(15, "대한축구협회장배 대회 결과") +
        media(20, "대한축구협회 후원사 초청 감사의 밤 개최") +
        media(21, "KFA, 후원 기업에 감사패 전달") +
        media(16, "대한축구협회 이사회 개최", "2026.02.30")],
      ["kfa_notice", "<table>" +
        notice(31, "대한축구협회장 선거 공고") +
        notice(32, "이사회 운영 지원 용역 공고") +
        notice(33, "임원 업무 지원 계약직 채용") +
        notice(34, "회장 선거 안내", "") +
        "</table>"],
      ["kleague_notice",
        league(41, "한국프로축구연맹 제3차 이사회 결과") +
        league(41, "한국프로축구연맹 제3차 이사회 결과", 2) +
        league(42, "K리그 유소년 육성 제도 개편") +
        league(43, "K리그 유소년 축구팀 지원") +
        league(44, "한국프로축구연맹 후원 행사에 이사회 참여")],
      ["mcst_press", "<table>" +
        ministry("pressView.jsp?pSeq=51", "한국 축구 혁신위원회 출범") +
        ministry("pressView.jsp?pSeq=52", "대한배구협회 특정감사") +
        "</table>"],
      ["mcst_audit", "<table>" +
        ministry("inspectionView.jsp?pSeq=61", "특정감사 결과", "대한축구협회") +
        ministry("inspectionView.jsp?pSeq=62", "종합감사 결과", "국립국악원") +
        "</table>"],
      ["mcst_explain", "<table>" +
        ministry("expPressView.jsp?pSeq=71", "&lt;대한축구협회 회장 선거&gt; 보도 정정") +
        ministry("pressView.jsp?pSeq=72", "대한축구협회 감사 결과에 대해 설명합니다") +
        "</table>"],
      ["sports_council", `<table><tr><td class="tit">
        <a href="javascript:bbsView('81');">대한축구협회 정관 개정안 승인</a>
        <ul><li>등록일 : 2026-01-15</li></ul></td></tr></table>`]
    ]);
    const configured = Array.from(pages.keys(), board);
    const fetchMock = t.mock.method(globalThis, "fetch", async (url: string) => {
      const source = configured.find((entry) => entry.url === url);
      assert.ok(source);
      return new Response(pages.get(source.id));
    });

    const run = await collectOfficialSourcesRun({ sources: configured, issues, people });
    assert.equal(fetchMock.mock.callCount(), configured.length);
    assert.equal(run.succeeded, configured.length);
    assert.equal(run.items.length, 9);
    assert.ok(run.items.every((item) => item.publishedAt === "2026-01-14T15:00:00.000Z"));
    const urls = run.items.map((item) => item.originalUrl).sort();
    assert.deepEqual(urls, [
      "https://media.kfa.or.kr/bbs/bbs.php?act=bbs_view&idx=12&con=abcdef",
      "https://media.kfa.or.kr/bbs/bbs.php?act=bbs_view&idx=13&con=abcdef",
      "https://www.kfa.or.kr/layer_popup/popup_live.php?act=notice_detail&idx=31",
      "https://www.kleague.com/news_view.do?seq=41&category=notice&orderBy=seq&viewOption=album&page=1",
      "https://www.kleague.com/news_view.do?seq=42&category=notice&orderBy=seq&viewOption=album&page=1",
      "https://www.mcst.go.kr/site/s_notice/press/pressView.jsp?pSeq=51",
      "https://www.mcst.go.kr/site/s_open/inspection/inspectionView.jsp?pSeq=61",
      "https://www.mcst.go.kr/site/s_notice/expPress/expPressView.jsp?pSeq=71",
      "https://www.sports.or.kr/sports/bbs/BMSR00001/view.do?boardId=81&menuNo=200024"
    ].sort());
    assert.ok(run.items.some((item) => item.title.startsWith("<대한축구협회 회장 선거>")));
    assert.ok(run.items.some((item) => item.issueTags.includes("youth-governance")));
    const audit = run.items.find((item) => item.url.includes("inspectionView.jsp"));
    assert.ok(audit);
    assert.ok(audit.issueTags.includes("mcst-audit"));
    assert.ok(audit.summary.includes("대한축구협회"));
    const leagueBoard = run.items.find((entry) => entry.url.includes("seq=41&"));
    assert.ok(leagueBoard);
    assert.equal(leagueBoard.issueTags.includes("kfa-executives"), false);
    assert.ok(leagueBoard.matchedKeywords.includes("이사회"));
  });

  it("keeps a stable league URL across paging and rejects injected handler arguments", () => {
    const source = board("kleague_notice");
    const title = "한국프로축구연맹 이사회 결과";
    const first = extractOfficialCandidates(league(17, title), source);
    const moved = extractOfficialCandidates(league(17, title, 2), source);
    assert.equal(first.length, 1);
    assert.deepEqual(moved, first);
    const injected = media(45, "대한축구협회 정관 개정").replace("'45'", "'45&idx=7'");
    assert.deepEqual(extractOfficialCandidates(injected, board("kfa_media")), []);
  });

  it("keeps national team coach recruitment separate from staff hiring and thanks", async (t) => {
    const source = board("kfa_notice");
    const title = "여자 국가대표팀 감독 공개 채용 공고";
    t.mock.method(globalThis, "fetch", async () => new Response(
      "<table>" + notice(101, title) + notice(102, "심판 정책 담당 직원 채용 공고") +
      notice(103, "한국 축구 팬들의 응원에 감사") + "</table>"
    ));
    const result = await collectOfficialSourcesRun({ sources: [source], issues, people });
    assert.deepEqual(result.items.map((item) => item.title), [title]);
  });

  it("requests the Korean archive and reports a 200 English fallback as a failed source", async (t) => {
    const source = board("kleague_notice");
    let serveFallback = false;
    t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
      const locale = new Headers(init.headers).get("accept-language");
      const title = !serveFallback && locale?.startsWith("ko")
        ? "한국프로축구연맹 제4차 이사회 결과"
        : "K League Round Preview";
      return new Response(league(18, title));
    });
    t.mock.method(console, "error", () => undefined);
    const input = { sources: [source], issues, people };
    const korean = await collectOfficialSourcesRun(input);
    assert.equal(korean.items.length, 1);
    serveFallback = true;
    const fallback = await collectOfficialSourcesRun(input);
    assert.equal(fallback.failed, 1);
    assert.equal(fallback.items.length, 0);
  });

  it("rejects impossible dates, future notices, unsafe detail links, and duplicate identifiers", () => {
    const source = board("kfa_notice");
    const html = "<table>" + [
      "", "날짜 없음", "2026-02-29", "2026-01-15 24:00", "2026-01-16",
      "2026-01-15 13:01", "2026-13-05", "2026-04-31"
    ].map((date, index) => notice(index + 1, "회장 선거 공고", date)).join("") +
      notice(91, "회장 선거 공고").replace("detail_view('91')", "detail_view('abc')") +
      notice(92, "회장 선거 공고").replace("location_view_92", "location_view_45") +
      "</table>";
    assert.deepEqual(extractOfficialCandidates(html, source, "2026-01-15T04:00:00Z"), []);

    for (const [id, candidate] of [
      ["kfa_notice", "/layer_popup/popup_live.php?act=notice&idx=31"],
      ["kfa_notice", "/layer_popup/popup_live.php?act=notice_detail&idx=31&idx=32"],
      ["kfa_media", "/bbs/bbs.php?act=bbs_view&idx=abc&con=xyz"],
      ["sports_council", "/sports/bbs/BMSR00001/view.do?menuNo=200024"],
      ["kleague_notice", "/news_view.do?seq=1"],
      ["mcst_audit", "inspectionView.jsp?pSeq=0"],
      ["mcst_audit", "inspectionView.jsp?pSeq=1&pSeq=2"],
      ["mcst_explain", "expPressView.jsp?pSeq=hello"],
      ["mcst_press", "https://other.example/site/s_notice/press/pressView.jsp?pSeq=31"],
      ["mcst_press", "http://www.mcst.go.kr/site/s_notice/press/pressView.jsp?pSeq=31"]
    ]) {
      const entry = board(id);
      assert.equal(isAllowedOfficialCandidateUrl(new URL(candidate, entry.url).href, entry), false);
    }
  });

  it("distinguishes a changed listing format from a valid page with no relevant titles", async (t) => {
    const mediaSource = board("kfa_media");
    t.mock.method(globalThis, "fetch", async (url: string) =>
      new Response(url === mediaSource.url ? media(19, "올해의 선수 선정") : "<html></html>")
    );
    t.mock.method(console, "error", () => undefined);
    const result = await collectOfficialSourcesRun({
      sources: [mediaSource, board("mcst_audit")],
      issues,
      people
    });
    assert.deepEqual(result, { items: [], attempted: 2, succeeded: 1, failed: 1 });
  });
});
