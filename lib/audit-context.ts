// ‘감사’ can describe an inspection or words of thanks. Use the same
// evidence for issue labels and for the news / video relevance gate.
export const EXPLICIT_AUDIT_CONTEXT_PATTERN =
  /(?:문체부|문화체육관광부)\s*(?:의\s*)?(?:특별\s*|특정\s*)?감사|(?:특별|특정|국정|종합|실지)\s*감사|감사\s*(?:착수|결과|발표|보고서|처분|요구|지적|조사|후속\s*조치|재심의|수감)|감사를?\s*(?:받|벌이|실시|진행|요구|청구)/u;

const GRATITUDE_CONTEXT_PATTERNS = [
  /감사\s*(?:합니다|하(?:다|고|며|는\s*마음)|했(?:다|고)|함을|드(?:립|려|리|린|렸)|해|한\s*(?:마음|뜻|인사))/u,
  /진심으로\s*감사|감사\s*(?:인사|패|를?\s*(?:표|전)(?:했|한|하|합|해)|의\s*(?:말|뜻|마음|인사)|마음)/u,
  /(?:기회|응원|지원|성원)을?\s*주신.{0,30}(?:감사|고맙)/u,
  /(?:(?:응원|성원|신뢰|도움|배려|격려)에|(?:팬|국민|선수|관계자)들?(?:께|에게)도?)\s*(?:깊은\s*)?감사/u
];

export function hasGratitudeContext(text: string): boolean {
  return GRATITUDE_CONTEXT_PATTERNS.some((pattern) => pattern.test(text));
}

// News highlights sometimes split 감사원. Don't treat 감사 원칙 or
// 감사 원문 as a reference to the national audit agency.
export const AUDIT_BOARD_PATTERN = /감사\s*원(?!칙|문|인|활|법)/u;
export const PARLIAMENTARY_AUDIT_PATTERN = /국정\s*감사|(?<![가-힣])국감(?!독|정)/u;

export function hasOtherAuditAuthority(text: string): boolean {
  return AUDIT_BOARD_PATTERN.test(text) || PARLIAMENTARY_AUDIT_PATTERN.test(text);
}
