// A candidate, offer, or contract can concern a player, a team, or an award.
// Use one evidence segment at a time for relevance and issue tagging.
const ROLE = /(?:감독|사령탑|전력강화위원|전강위|지휘봉)/u;
const APPOINTMENT =
  /(?:선임|후임|차기|부임|공채|공모|공개\s*(?:채용|모집)|감독직|계약|내정|선발\s*절차|(?:새|정식)\s*(?:사령탑|감독)|임시.{0,28}정식|후보|러브콜|지원(?:자|서|설|했|\s*의사)|거론|도전|관심|복귀|한국행|하고파)/u;
const ROLE_APPOINTMENT =
  /(?:(?:감독|사령탑)(?:직|의|을|을\s*맡을)?\s*(?:선임|후임|후보|공채|공모|공개\s*(?:채용|모집)|내정|계약)|(?:차기|새)\s*(?:(?:축구|국가)?대표팀\s*)?(?:감독|사령탑))/u;
const NON_COACH_ROLE = /(?:영화\s*감독|감독상|영화제|작품상|연출상|감독(?:이|의)\s*(?:직접\s*)?러브콜)/u;
const OTHER_CANDIDATE =
  /(?:(?:우승|수상|최우수|득점왕|MVP|신인상|대선|총리|이적|영입|출전|엔트리|선발|골든볼|발롱도르)\s*후보|후보\s*(?:물질|엔트리|명단\s*발탁)|(?:공격수|수비수|미드필더|골키퍼|유망주|꿈나무|선수|이적|영입|이적료).{0,35}(?:계약|러브콜|후보)|(?:계약|러브콜|후보).{0,35}(?:공격수|수비수|미드필더|골키퍼|유망주|선수|이적|영입))/iu;
const TEAM =
  /(?:(?:한국|대한민국|韓)\s*(?:의\s*)?(?:(?:남자|여자|차기|새|올림픽|A|U-?\d+)\s*){0,3}(?:축구|국가대표|대표팀|국대|사령탑)|태극전사|태극호)/iu;
const INTERVIEW_ROLE = /(?:지도자|헤드\s*코치|대표팀\s*코치)/u;
const SPONSORSHIP = /(?:후원사?|스폰서|홍보대사|모금|응원전|기부금|지원금)/u;
const TEAM_APPLICATION =
  /(?:한국|대한민국|韓)\s*(?:남자|여자)?\s*(?:축구\s*)?(?:(?:국가|A)?대표팀|국대)\s*(?:(?:차기|새)?\s*(?:감독|사령탑)직?\s*(?:공모|공채|공개\s*모집)?)?\s*(?:에도?\s*)?지원(?:하|했|할|한|서|자|설|을?\s*결심|\s*의사)/iu;
const ASSOCIATION = /(?:대한\s*축구협회|\bKFA\b|축협|전력강화위원|전강위)/iu;
const TENURE =
  /(?:정식\s*(?:감독|사령탑|지휘봉)|(?:감독|사령탑).{0,24}(?:재계약|재신임|취임|계약\s*연장|거취|첫\s*발)|(?:임시|정식).{0,25}(?:지휘|동행)|공개\s*채용.{0,25}감독)/u;

// Interviews may mention the role in the headline and the application in
// the lead, or vice versa. A club's name can describe the coach's old job.
export function hasKoreanCoachApplication(...fields: string[]): boolean {
  return (
    fields.some((field) => TEAM_APPLICATION.test(field)) &&
    fields.some((field) => ROLE.test(field) || INTERVIEW_ROLE.test(field)) &&
    !fields.some((field) => SPONSORSHIP.test(field) || NON_COACH_ROLE.test(field))
  );
}

export function hasCoachProcess(segment: string): boolean {
  return (
    ROLE.test(segment) &&
    APPOINTMENT.test(segment) &&
    !NON_COACH_ROLE.test(segment) &&
    !hasOtherCandidacy(segment)
  );
}

export function hasOtherCandidacy(segment: string): boolean {
  return (
    (OTHER_CANDIDATE.test(segment) || /국가대표(?:에게|에)\s*러브콜/u.test(segment)) &&
    !ROLE_APPOINTMENT.test(segment)
  );
}

export function hasKoreanTeamAppointment(segment: string): boolean {
  return TEAM.test(segment) && hasCoachProcess(segment);
}

export function hasAssociationAppointment(segment: string): boolean {
  return ASSOCIATION.test(segment) && hasCoachProcess(segment);
}

// A statement about a hiring decision can also thank the federation.
// Only the appointment itself supplies evidence for retaining the report.
export function hasNationalCoachTransition(headline: string, lead: string): boolean {
  if (NON_COACH_ROLE.test(headline) || hasOtherCandidacy(headline)) return false;
  const domestic = /(?:대한\s*축구\s*협회|(?:한국|대한민국|韓)\s*(?:축구|대표팀|국가대표|정식\s*사령탑)|축구\s*대표팀)/u;
  if (!domestic.test(headline) && !domestic.test(lead)) return false;
  if (TENURE.test(headline)) return true;
  if (TEAM.test(headline) && ROLE.test(headline) && /^재계약\s*(?:협상|논의)/u.test(lead)) {
    return true;
  }
  return (
    ROLE.test(headline) &&
    /정식\s*(?:감독|사령탑|계약)|감독\s*(?:직|취임|선임|재계약)/u.test(lead)
  );
}
