// A generic 축구협회 in a biography can refer to a different body from the
// one holding an election. Use the subject of the event as well as the name.
const OTHER_FOOTBALL_CODE =
  /(?:미식\s*축구|(?:아메리칸|플래그)\s*풋볼|\b(?:flag|american)\s*football\b)/iu;
const NATIONAL_FOOTBALL_BODY =
  /(?:(?<![가-힣])대한\s*축구\s*협회|K-?\s*축구\s*혁신|한국\s*프로축구연맹|Korea(?:n)?\s+Football\s+Association)/iu;
const OVERSEAS_KOREAN_BODY =
  /(?:재외|재미|재일|재중|한인|교민|동포)\s*(?:대한|한국)?\s*축구\s*협회/u;
const FORMER_AFFILIATION =
  /대한\s*축구\s*협회\s*(?:출신|(?:이사(?!회)|위원|국장|임원|실장|회장|부회장)(?:을|를)?\s*(?:역임|지낸|거친|이었|였))/u;
const DIASPORA_BODY =
  /(?:(?:한인|교민|동포|재외|해외)\s*(?:사회|단체|체육회|연합회|커뮤니티|축구\s*협회)|(?:재외|해외|한인|교민|동포).{0,18}축구\s*협회)/u;
const MUNICIPAL_BODY =
  /(?<![가-힣])(?:[가-힣]{2,10}(?:자치구|자치도|광역시|군|구)|시|군|구|도|지역|지방)\s*축구\s*협회/u;
const MUNICIPAL_AFFAIRS =
  /(?:[시군구도]\s*체육회(?:장)?|(?:행정|자치)구|행정\s*구역|구청장|군청|신설\s*구|지역\s*체육회|풋살\s*장|생활\s*체육\s*시설)/u;

// A state association may omit '한인' in the headline. Require its own
// name again as an administrative area instead of guessing from a suffix.
function hasStateAssociation(text: string): boolean {
  for (const [, name] of text.matchAll(/(?<![가-힣])([가-힣]{2,12})\s*축구\s*협회/gu)) {
    if (text.includes(`${name}주 `) || text.includes(`${name}주에서`)) {
      return true;
    }
  }
  return false;
}

export function hasOtherAssociationSubject(title: string, summary: string): boolean {
  const fields = [title, summary];
  if (fields.some((field) => OVERSEAS_KOREAN_BODY.test(field))) return true;
  if (
    fields.some((field) =>
      NATIONAL_FOOTBALL_BODY.test(field) && !FORMER_AFFILIATION.test(field)
    )
  ) {
    return false;
  }
  if (fields.some((field) => OTHER_FOOTBALL_CODE.test(field))) return true;
  if (!fields.some((field) => /(?:축구\s*협회|축협\s*회장)/u.test(field))) return false;

  // Regional associations can be constituents in a national election.
  // Their presence in the description alone doesn't make it a local vote.
  if (
    /(?:\bFIFA\b|국제\s*축구\s*연맹)/iu.test(title) &&
    /(?:정부|혁신위|전국|한국\s*축구)/u.test(title) &&
    /(?<![가-힣])축구\s*협회\s*(?:회?장\s*)?선거/u.test(title) &&
    !MUNICIPAL_BODY.test(title)
  ) {
    return false;
  }

  return hasStateAssociation(`${title} ${summary}`) || fields.some((field) =>
    DIASPORA_BODY.test(field) ||
    MUNICIPAL_BODY.test(field) ||
    MUNICIPAL_AFFAIRS.test(field)
  );
}
