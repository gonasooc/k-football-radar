import * as cheerio from "cheerio";

import type { Source } from "../lib/schema";

export type OfficialCandidate = {
  title: string;
  url: string;
  publishedAt: string;
  auditSubject?: string;
};

type BoardRow = {
  title: string;
  date: string;
  url: string | null;
  auditSubject?: string;
};

type Board = {
  path: string;
  params: Record<string, RegExp>;
  extract: ($: cheerio.CheerioAPI, base: string) => BoardRow[];
};

const POSITIVE_ID = /^[1-9]\d*$/u;
const BOARDS = new Map<string, Board>([
  ["kfa_media", {
    path: "/bbs/bbs.php",
    params: { act: /^bbs_view$/u, idx: POSITIVE_ID, con: /^[a-z0-9_-]+$/iu },
    extract: extractKfaMedia
  }],
  ["kfa_notice", {
    path: "/layer_popup/popup_live.php",
    params: { act: /^notice_detail$/u, idx: POSITIVE_ID },
    extract: extractKfaNotices
  }],
  ["kleague_notice", {
    path: "/news_view.do",
    params: {
      seq: POSITIVE_ID,
      category: /^notice$/u,
      orderBy: /^seq$/u,
      viewOption: /^(?:album|list)$/u,
      page: POSITIVE_ID
    },
    extract: extractLeagueNotices
  }],
  ["mcst_press", {
    path: "/site/s_notice/press/pressView.jsp",
    params: { pSeq: POSITIVE_ID },
    extract: extractMinistryRows
  }],
  ["mcst_audit", {
    path: "/site/s_open/inspection/inspectionView.jsp",
    params: { pSeq: POSITIVE_ID },
    extract: extractMinistryRows
  }],
  ["mcst_explain", {
    path: "/site/s_notice/expPress/expPressView.jsp",
    params: { pSeq: POSITIVE_ID },
    extract: extractMinistryRows
  }],
  ["sports_council", {
    path: "/sports/bbs/BMSR00001/view.do",
    params: { boardId: POSITIVE_ID, menuNo: /^200024$/u },
    extract: extractCouncilRows
  }]
]);

export function isAllowedOfficialResponseUrl(
  responseUrl: string,
  sourceUrl: string
): boolean {
  try {
    const source = new URL(sourceUrl);
    const response = new URL(responseUrl || sourceUrl);
    return (
      source.protocol === "https:" &&
      response.origin === source.origin &&
      response.protocol === "https:" &&
      !source.username && !source.password &&
      !response.username && !response.password
    );
  } catch {
    return false;
  }
}

export function resolveSourceUrl(href: string, baseUrl: string): string | null {
  try {
    const url = new URL(href, baseUrl);
    if (!href.trim() || !isAllowedOfficialResponseUrl(url.href, baseUrl)) {
      return null;
    }
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

// Rebuild the destination using only the board's own detail parameters.
// This also gives mobile/desktop copies and decorated links a common identity.
function detailUrl(value: string, source: Source, board: Board): string | null {
  if (!isAllowedOfficialResponseUrl(value, source.url) || !value) return null;
  const url = new URL(value);
  if (url.pathname !== board.path) return null;
  const result = new URL(board.path, source.url);
  for (const [key, pattern] of Object.entries(board.params)) {
    const values = url.searchParams.getAll(key);
    if (values.length !== 1 || !pattern.test(values[0])) return null;
    result.searchParams.set(key, values[0]);
  }
  if (source.id === "kleague_notice") {
    // A bare seq returns 404. Use the same working list settings even
    // after a post moves to a later page.
    result.searchParams.set("page", "1");
    result.searchParams.set("viewOption", "album");
  }
  return result.href;
}

export function isAllowedOfficialCandidateUrl(
  candidateUrl: string,
  source: Source
): boolean {
  const board = BOARDS.get(source.id);
  return Boolean(board && detailUrl(candidateUrl, source, board));
}

export function parseOfficialDate(value: string, fallback = new Date().toISOString()): string {
  const match = value.trim().match(
    /^(\d{4})\s*([.-])\s*(\d{1,2})\s*\2\s*(\d{1,2})\.?(?:\s*\([월화수목금토일](?:요일)?\))?(?:\s+(\d{1,2}):(\d{2}))?$/u
  );
  if (!match) return fallback;
  const [, year, , month, day, hour = "0", minute = "00"] = match;
  const dayInKorea = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  const local = `${dayInKorea}T${hour.padStart(2, "0")}:${minute}:00`;
  // Date would silently carry February 30 or 24:00 into the following day.
  const clock = new Date(`${local}Z`);
  if (Number.isNaN(clock.getTime()) || !clock.toISOString().startsWith(local)) {
    return fallback;
  }
  return new Date(`${local}+09:00`).toISOString();
}

export function resolveKfaMediaUrl(onclick: string, baseUrl: string): string | null {
  const match = onclick.trim().match(
    /^(?:javascript:\s*)?view_contents\(\s*(['"])([1-9]\d*)\1\s*,\s*(['"])([a-zA-Z0-9_-]+)\3\s*\)\s*;?$/u
  );
  return match
    ? resolveSourceUrl(`/bbs/bbs.php?act=bbs_view&idx=${match[2]}&con=${match[4]}`, baseUrl)
    : null;
}

export function resolveSportsCouncilUrl(href: string, baseUrl: string): string | null {
  const match = href.trim().match(
    /^(?:javascript:\s*)?bbsView\(\s*(['"]?)([1-9]\d*)\1\s*\)\s*;?$/u
  );
  return resolveSourceUrl(
    match ? `/sports/bbs/BMSR00001/view.do?boardId=${match[2]}&menuNo=200024` : href,
    baseUrl
  );
}

// These are already DOM text/attribute values. Stripping HTML a second time
// would erase escaped <article titles> on the ministry's corrections board.
function clean(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

function extractKfaMedia($: cheerio.CheerioAPI, base: string): BoardRow[] {
  return $("a[onclick*='view_contents']").toArray().map((element) => {
    const card = $(element);
    const caption = card.find(".caption").first();
    return {
      url: resolveKfaMediaUrl(card.attr("onclick") ?? "", base),
      title: caption.find("p").first().text(),
      date: caption.find(".date").first().text()
    };
  });
}

function extractKfaNotices($: cheerio.CheerioAPI, base: string): BoardRow[] {
  return $("tr[onclick*='detail_view']").toArray().map((element) => {
    const row = $(element);
    const cells = row.children("td");
    const match = row.attr("onclick")?.trim().match(
      /^(?:javascript:\s*)?detail_view\(\s*(['"]?)([1-9]\d*)\1\s*\)\s*;?$/u
    );
    const idx = match?.[2];
    const rowId = row.attr("id");
    return {
      // Use the standalone share page. /live/live.php returns a modal fragment.
      url: idx && (!rowId || rowId === `location_view_${idx}`)
        ? resolveSourceUrl(`/layer_popup/popup_live.php?act=notice_detail&idx=${idx}`, base)
        : null,
      title: cells.eq(1).text(),
      date: cells.last().text()
    };
  });
}

function extractLeagueNotices($: cheerio.CheerioAPI, base: string): BoardRow[] {
  return $("a[href*='news_view.do']").toArray().map((element) => {
    const card = $(element);
    return {
      url: resolveSourceUrl(card.attr("href") ?? "", base),
      title: card.find(".name").first().text(),
      date: card.find(".sort span").first().text()
    };
  });
}

function extractMinistryRows($: cheerio.CheerioAPI, base: string): BoardRow[] {
  return $("td.tit_wrap a[href]").toArray().map((element) => {
    const link = $(element);
    const row = link.closest("tr");
    const body = link.find(".tit").first().clone();
    body.find(".krds-badge").remove();
    return {
      url: resolveSourceUrl(link.attr("href") ?? "", base),
      title: link.attr("title")?.trim() || body.text() || link.text(),
      date: row.find("td[aria-label='게시일']").first().text(),
      auditSubject: clean(row.find("td[aria-label='수감기관']").first().text())
    };
  });
}

function extractCouncilRows($: cheerio.CheerioAPI, base: string): BoardRow[] {
  return $("td.tit a[href]").toArray().map((element) => {
    const link = $(element);
    const row = link.closest("tr");
    const mobile = row.find("li").toArray()
      .map((item) => clean($(item).text()))
      .find((text) => /^등록일\s*[:：]/u.test(text));
    return {
      url: resolveSportsCouncilUrl(link.attr("href") ?? "", base),
      title: link.text(),
      date: mobile?.replace(/^등록일\s*[:：]\s*/u, "") || row.find("td.pc").last().text()
    };
  });
}

export function extractOfficialCandidates(
  html: string,
  source: Source,
  collectedAt = new Date().toISOString()
): OfficialCandidate[] {
  const board = BOARDS.get(source.id);
  if (!board) return [];
  const cutoff = Date.parse(collectedAt);
  const seen = new Set<string>();
  const result: OfficialCandidate[] = [];
  for (const row of board.extract(cheerio.load(html), source.url)) {
    if (!row.url) continue;
    const url = detailUrl(row.url, source, board);
    const title = clean(row.title);
    const publishedAt = parseOfficialDate(clean(row.date), "");
    if (!url || !title || !publishedAt || !Number.isFinite(cutoff) ||
      Date.parse(publishedAt) > cutoff || seen.has(url)) {
      continue;
    }
    seen.add(url);
    result.push({
      title,
      url,
      publishedAt,
      ...(source.id === "mcst_audit" && row.auditSubject ? { auditSubject: row.auditSubject } : {})
    });
  }
  return result;
}

export function hasOfficialBoard(sourceId: string): boolean {
  return BOARDS.has(sourceId);
}

export function validateOfficialBoards(sources: readonly Source[]): void {
  for (const source of sources) {
    if (source.type !== "official" || !source.enabled) continue;
    if (!hasOfficialBoard(source.id) || !isAllowedOfficialResponseUrl(source.url, source.url)) {
      throw new Error(`Unsupported official board or invalid HTTPS listing: ${source.id}`);
    }
  }
}
