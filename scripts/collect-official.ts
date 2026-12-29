import crypto from "node:crypto";
import { pathToFileURL } from "node:url";

import { hasGratitudeContext, EXPLICIT_AUDIT_CONTEXT_PATTERN } from "../lib/audit-context";
import { classifyItemText, hasExplicitNonKoreanNationalBody } from "../lib/classify";
import { dedupeItems } from "../lib/dedupe";
import { hasLocalFootballAssociationContext } from "../lib/korean-localities";
import { normalizePublisher, truncateSummary } from "../lib/normalize";
import type { Issue, Person, RadarItem, Source } from "../lib/schema";
import { persistCollectionRun, type CollectorRunResult } from "./collection-run";
import { readIssues, readItems, readPeople, readSources } from "./data-io";
import {
  extractOfficialCandidates,
  hasOfficialBoard,
  isAllowedOfficialResponseUrl
} from "./official-board";

export {
  extractOfficialCandidates,
  isAllowedOfficialCandidateUrl,
  isAllowedOfficialResponseUrl,
  parseOfficialDate,
  resolveKfaMediaUrl,
  resolveSourceUrl,
  resolveSportsCouncilUrl
} from "./official-board";

type OfficialCandidateClassification = {
  issueTags: string[];
  personTags: string[];
  matchedKeywords: string[];
  relevanceScore: number;
  labels: string[];
};

const MAX_OFFICIAL_ITEMS_PER_SOURCE = 20;
export const OFFICIAL_SOURCE_TIMEOUT_MS = 10000;
export const OFFICIAL_SOURCE_MAX_ATTEMPTS = 3;
export const OFFICIAL_SOURCE_RETRY_BASE_DELAY_MS = 1000;

type OfficialSourceRetryOptions = {
  maxAttempts?: number;
  baseDelayMs?: number;
  wait?: (delayMs: number) => Promise<void>;
  random?: () => number;
};

class OfficialSourceRequestError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = "OfficialSourceRequestError";
  }
}

const FOOTBALL_CONTEXT_KEYWORDS = [
  "대한축구협회",
  "대한축구협회장",
  "축구협회",
  "축구협회장",
  "KFA",
  "K-축구혁신위원회",
  "축구혁신위",
  "축구",
  "축구 혁신",
  "한국 축구",
  "한국축구"
];

function stableItemId(url: string): string {
  return `item_${crypto.createHash("sha1").update(url).digest("hex").slice(0, 16)}`;
}

export function getOfficialSourceTimeoutMs(
  value = process.env.OFFICIAL_SOURCE_TIMEOUT_MS
): number {
  if (!value) {
    return OFFICIAL_SOURCE_TIMEOUT_MS;
  }

  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 1000 || parsed > 30000) {
    return OFFICIAL_SOURCE_TIMEOUT_MS;
  }

  return parsed;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function wait(delayMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

function isRetryableOfficialStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function getOfficialRetryDelayMs({
  failedAttempt,
  baseDelayMs,
  random
}: {
  failedAttempt: number;
  baseDelayMs: number;
  random: () => number;
}): number {
  const exponentialDelay = baseDelayMs * 2 ** (failedAttempt - 1);
  const jitter = Math.floor(baseDelayMs * 0.25 * random());
  return exponentialDelay + jitter;
}

const FOOTBALL_BOARDS = new Set(["kfa_media", "kfa_notice", "kleague_notice"]);
const NATIONAL_FOOTBALL_TARGET =
  /(?:대한\s*축구\s*협회|\bKFA\b|K\s*리그|(?:한국\s*)?프로\s*축구\s*연맹|(?:한국|대한민국|K-?|케이-?)\s*축구|축구\s*(?:혁신|국가대표|대표팀)|(?<![가-힣])축구협회)/iu;
const NON_POLICY_NOTICE = [
  /(?:야구|농구|배구|배드민턴|탁구|빙상|태권도|미식\s*축구|플래그\s*풋볼)/u,
  /(?:입찰|용역|사업자\s*선정|구인|직원\s*모집)/u,
  /(?:후원(?:사)?\s*(?:행사|협약|계약|초청)|스폰서|시상|수상|공로상|올해의\s*(?:선수|감독)|감사\s*(?:패|장|인사|행사|드립니다|합니다|의\s*(?:뜻|밤|마음)))/u,
  /(?:대회\s*(?:결과|개최|참가|우승)|경기\s*결과|우승|전승|득점왕|경품|이벤트|팬\s*미팅)/u
];
const OFFICIAL_POLICY = [
  /(?:회장\s*(?:선거|선출|선임|사임|사퇴|퇴임|후보|직무)|보궐\s*선거|선거\s*(?:인단|관리|운영|공고|규정)|후보자?\s*등록|직선제)/u,
  /(?:정관|대의원|이사회|임시\s*총회|정기\s*총회|집행부|임원\s*(?:선임|선출|사퇴|구성)|예산(?:안)?|결산안|재무제표|재정\s*(?:공시|계획|보고))/u,
  /(?:감사|조사\s*결과|징계|청문회|시정\s*(?:명령|요구|조치)|정정|해명|혁신|개혁|쇄신|거버넌스|공동\s*(?:TF|태스크포스))/iu,
  /(?:전력강화위|감독\s*(?:선임|모집|공모|공채|재?계약|공개\s*(?:채용|모집))|심판\s*(?:정책|제도|운영\s*개선))/u,
  /(?:(?:유소년|지도자|육성).{0,24}?(?:제도|정책|규정|자격|시스템|체계)|(?:제도|규정|규약|시스템)\s*(?:개선|개정|개편|변경))/u
];

type OfficialDecisionInput = {
  classification: OfficialCandidateClassification;
  sourceId: string;
  title?: string;
  auditSubject?: string;
};

function getOfficialDecision({
  classification,
  sourceId,
  title,
  auditSubject = ""
}: OfficialDecisionInput): { keep: boolean; keyword?: string } {
  if (title !== undefined && hasOfficialBoard(sourceId)) {
    // An inspection table may identify the subject in a separate cell.
    const subject = auditSubject || title;
    if (
      NON_POLICY_NOTICE.some((pattern) => pattern.test(title)) ||
      (title.includes("채용") && !/대표팀.{0,14}감독\s*공개\s*채용/u.test(title)) ||
      (hasGratitudeContext(title) && !EXPLICIT_AUDIT_CONTEXT_PATTERN.test(title)) ||
      (!FOOTBALL_BOARDS.has(sourceId) &&
        (!NATIONAL_FOOTBALL_TARGET.test(subject) ||
          hasLocalFootballAssociationContext(subject) ||
          hasExplicitNonKoreanNationalBody(subject)))
    ) {
      return { keep: false };
    }
    const policy = OFFICIAL_POLICY.find((pattern) => pattern.test(title));
    const keyword = policy?.exec(title)?.[0] ??
      (sourceId === "mcst_explain" ? title.match(/설명|사실관계|바로잡/u)?.[0] : undefined);
    return { keep: Boolean(keyword), keyword };
  }

  // Preserve the classification-only interface for existing callers.
  const hasTag = classification.issueTags.length > 0 || classification.personTags.length > 0;
  const hasFootballContext = FOOTBALL_BOARDS.has(sourceId) ||
    classification.matchedKeywords.some((keyword) => FOOTBALL_CONTEXT_KEYWORDS.includes(keyword));
  return { keep: hasTag && hasFootballContext };
}

export function shouldKeepOfficialCandidate(input: OfficialDecisionInput): boolean {
  return getOfficialDecision(input).keep;
}

async function fetchOfficialSourceHtml(source: Source): Promise<string> {
  let response: Response;
  try {
    response = await fetch(source.url, {
      headers: {
        "User-Agent": "KoreaFootballRadar/0.1 metadata monitor",
        // The league serves a different archive for the fetch default (*).
        "Accept-Language": "ko-KR,ko;q=0.9"
      },
      signal: AbortSignal.timeout(getOfficialSourceTimeoutMs())
    });
  } catch (error) {
    throw new OfficialSourceRequestError(
      `${source.name} request failed: ${describeError(error)}`,
      true,
      { cause: error }
    );
  }

  if (!response.ok) {
    throw new OfficialSourceRequestError(
      `${source.name} responded ${response.status}`,
      isRetryableOfficialStatus(response.status)
    );
  }
  if (!isAllowedOfficialResponseUrl(response.url, source.url)) {
    throw new OfficialSourceRequestError(
      `${source.name} redirected outside its configured HTTPS origin`,
      false
    );
  }

  try {
    return await response.text();
  } catch (error) {
    throw new OfficialSourceRequestError(
      `${source.name} response body failed: ${describeError(error)}`,
      true,
      { cause: error }
    );
  }
}

async function fetchOfficialSourceHtmlWithRetry(
  source: Source,
  options: OfficialSourceRetryOptions = {}
): Promise<string> {
  const maxAttempts = Math.max(
    1,
    Math.floor(options.maxAttempts ?? OFFICIAL_SOURCE_MAX_ATTEMPTS)
  );
  const baseDelayMs = Math.max(
    0,
    options.baseDelayMs ?? OFFICIAL_SOURCE_RETRY_BASE_DELAY_MS
  );
  const waitForRetry = options.wait ?? wait;
  const random = options.random ?? Math.random;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fetchOfficialSourceHtml(source);
    } catch (error) {
      const shouldRetry =
        error instanceof OfficialSourceRequestError && error.retryable;
      if (!shouldRetry || attempt === maxAttempts) {
        throw error;
      }

      const delayMs = getOfficialRetryDelayMs({
        failedAttempt: attempt,
        baseDelayMs,
        random
      });
      console.warn(
        `Official collector retrying ${source.name} (${attempt + 1}/${maxAttempts}) ` +
          `in ${delayMs}ms: ${describeError(error)}`
      );
      if (delayMs > 0) {
        await waitForRetry(delayMs);
      }
    }
  }

  throw new Error(`${source.name} retry loop completed unexpectedly`);
}

async function collectOfficialSource({
  source,
  issues,
  people,
  retryOptions
}: {
  source: Source;
  issues: Issue[];
  people: Person[];
  retryOptions?: OfficialSourceRetryOptions;
}): Promise<RadarItem[]> {
  if (!isAllowedOfficialResponseUrl(source.url, source.url)) {
    throw new Error(`${source.name} has an invalid source URL`);
  }

  const html = await fetchOfficialSourceHtmlWithRetry(source, retryOptions);
  const collectedAt = new Date().toISOString();
  const items: RadarItem[] = [];

  const candidates = extractOfficialCandidates(html, source, collectedAt);
  // No governance news is normal. No recognizable dated rows on a known
  // board indicates a response/markup problem and must surface as a failure.
  if (hasOfficialBoard(source.id) && candidates.length === 0) {
    throw new Error(`${source.name} returned no valid dated board rows`);
  }
  if (source.id === "kleague_notice" &&
      !candidates.some(({ title }) => /[가-힣]/u.test(title))) {
    throw new Error(`${source.name} returned no Korean board titles`);
  }

  for (const candidate of candidates) {
    if (items.length >= MAX_OFFICIAL_ITEMS_PER_SOURCE) {
      break;
    }
    const classification = classifyItemText({
      title: candidate.auditSubject && !candidate.title.includes(candidate.auditSubject)
        ? `${candidate.auditSubject} ${candidate.title}`
        : candidate.title,
      issues,
      people,
      isOfficial: true
    });

    const { keep, keyword } = getOfficialDecision({
      sourceId: source.id,
      title: candidate.title,
      auditSubject: candidate.auditSubject,
      classification
    });
    if (!keep) continue;
    const summary = candidate.auditSubject
      ? `수감기관은 ${candidate.auditSubject}입니다.`
      : `${source.name}에서 감지된 공식자료 링크입니다.`;

    items.push({
      id: stableItemId(candidate.url),
      type: "official",
      title: candidate.title,
      summary: truncateSummary(summary),
      url: candidate.url,
      originalUrl: candidate.url,
      publisher: source.name || normalizePublisher(candidate.url),
      publishedAt: candidate.publishedAt,
      collectedAt,
      matchedKeywords: keyword
        ? [...new Set([...classification.matchedKeywords, keyword])]
        : classification.matchedKeywords,
      issueTags: classification.issueTags,
      personTags: classification.personTags,
      sourceType: "official",
      isOfficial: true,
      relevanceScore: classification.relevanceScore,
      labels: classification.labels
    });
  }

  return items;
}

export async function collectOfficialSources({
  sources,
  issues,
  people
}: {
  sources: Source[];
  issues: Issue[];
  people: Person[];
}): Promise<RadarItem[]> {
  return (await collectOfficialSourcesRun({ sources, issues, people })).items;
}

export async function collectOfficialSourcesRun({
  sources,
  issues,
  people,
  retryOptions
}: {
  sources: Source[];
  issues: Issue[];
  people: Person[];
  retryOptions?: OfficialSourceRetryOptions;
}): Promise<CollectorRunResult> {
  const enabledSources = sources.filter((item) => item.enabled && item.type === "official");
  const sourceResults = await Promise.allSettled(
    enabledSources.map((source) =>
      collectOfficialSource({ source, issues, people, retryOptions })
    )
  );
  const collected: RadarItem[] = [];
  let succeeded = 0;

  for (const [index, result] of sourceResults.entries()) {
    if (result.status === "fulfilled") {
      collected.push(...result.value);
      succeeded += 1;
    } else {
      const source = enabledSources[index];
      console.error(
        `Official collector skipped ${source.name}: ${describeError(result.reason)}`
      );
    }
  }

  return {
    items: dedupeItems(collected),
    attempted: enabledSources.length,
    succeeded,
    failed: enabledSources.length - succeeded
  };
}

async function run(): Promise<void> {
  const [items, sources, issues, people] = await Promise.all([
    readItems(),
    readSources(),
    readIssues(),
    readPeople()
  ]);
  const result = await collectOfficialSourcesRun({ sources, issues, people });
  const update = await persistCollectionRun({
    existingItems: items,
    results: [result],
    collectorResults: [{ id: "official", result }]
  });
  console.log(
    `Official collector merged ${result.items.length} candidate items (${result.succeeded}/${result.attempted} sources succeeded, status ${update.state.lastRunStatus})`
  );
  if (update.state.lastRunStatus === "failed") {
    throw new Error("Official collector did not complete any source");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
