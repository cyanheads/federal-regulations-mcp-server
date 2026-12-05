/**
 * @fileoverview Domain and raw types for the eCFR service (titles, structure,
 * versioner full text, search). Raw types mirror the real API payloads.
 * @module services/ecfr/types
 */

/** A title entry from `/versioner/v1/titles.json`. */
export interface EcfrTitle {
  latestAmendedOn: string | null;
  latestIssueDate: string | null;
  name: string;
  number: number;
  reserved: boolean;
  upToDateAsOf: string | null;
}

/** Raw title object from the API. */
export interface RawEcfrTitle {
  latest_amended_on?: string | null;
  latest_issue_date?: string | null;
  name?: string;
  number?: number;
  reserved?: boolean;
  up_to_date_as_of?: string | null;
}

/** A node in a CFR structure tree (title → chapter → … → section). */
export interface EcfrStructureNode {
  /**
   * The appendix identifier to pass back as `regulations_get_cfr_section`'s
   * `appendix` input; null on every other node type.
   */
  appendix: string | null;
  cfrCite: string | null;
  /**
   * On a part listed by a division filter, the label of the chapter it sits
   * under ("Chapter XVII—Occupational Safety and Health Administration,
   * Department of Labor"); null when the part sits directly under a subtitle
   * or title, and on every non-part node.
   */
  chapter: string | null;
  description: string | null;
  identifier: string;
  label: string;
  reserved: boolean;
  /**
   * On a part listed by a division filter, the label of the subchapter it sits
   * under ("Subchapter D—Water Programs"); null when no subchapter encloses it,
   * and on every non-part node.
   */
  subchapter: string | null;
  /**
   * On a node listed from inside a part, the heading of the subject group it
   * sits under; null when it sits in none, and on every node listed above a part.
   */
  subjectGroup: string | null;
  /**
   * On a node listed from inside a part, the label of the subpart it sits under
   * ("Subpart A—General"); null when the part has no subpart around it, and on
   * every node listed above a part.
   */
  subpart: string | null;
  /**
   * On a part listed by a division filter, the label of the subtitle it sits
   * under ("Subtitle B—Regulations Relating to Labor"); null when the title has
   * no subtitles, and on every non-part node.
   */
  subtitle: string | null;
  type: string;
}

/** Optional division filters narrowing a title's structure walk to matching parts. */
export interface EcfrDivisionFilter {
  chapter?: string | undefined;
  subchapter?: string | undefined;
  subtitle?: string | undefined;
}

/** Division identifiers a title publishes above part level, in document order. */
export interface EcfrAvailableDivisions {
  chapters: string[];
  subchapters: string[];
  subtitles: string[];
}

/** Parts matching a division filter, plus match status and available identifiers for notices. */
export interface EcfrDivisionPartsResult {
  availableDivisions: EcfrAvailableDivisions;
  /** True when at least one division in the tree matched the filter, even if it holds no parts. */
  matched: boolean;
  nodes: EcfrStructureNode[];
}

/** Raw structure node (recursive `children`). */
export interface RawEcfrStructureNode {
  children?: RawEcfrStructureNode[];
  /** True when eCFR minted the identifier itself (subject groups); the label names the level. */
  generated_id?: boolean;
  identifier?: string;
  label?: string;
  label_description?: string | null;
  reserved?: boolean;
  type?: string;
}

/** One section parsed from versioner XML. */
export interface EcfrSection {
  /**
   * The Authority note governing this section from inside its part — its
   * subject group's, else its subpart's, else one written at part level after
   * the part's first subpart — with the "Authority:" label dropped. Null when
   * none does, and the part's own Authority applies.
   */
  authority: string | null;
  bodyText: string;
  heading: string;
  /**
   * The part this section sits in, read from its enclosing `<DIV5 TYPE="PART">`.
   * Null when the fragment has no part wrapper — a section-filtered versioner
   * response returns the bare `<DIV8>`, and the caller already knows the part it
   * asked for. Never derived from the section number: a part whose sections are
   * numbered without a dot (14 CFR 241 numbers them `Section 25`, `Sec. 1-1`)
   * has nothing to cut on, and cutting anyway files the row under a part that
   * regulates something else entirely.
   */
  part: string | null;
  /**
   * Pending-amendment markers from `<XREF>` elements in the section XML, in
   * document order, deduplicated, with tags stripped and entities decoded.
   * Absent when the section carries none.
   */
  pendingAmendments?: string[];
  section: string;
  /** The Source note governing this section from inside its part, on the same terms as `authority`. */
  sourceNote: string | null;
}

/**
 * A part's own heading and notes, read from the preamble of its
 * `<DIV5 TYPE="PART">`: the Authority and Source every section in it takes
 * unless a subpart or subject group states its own, and its editorial, general,
 * and OMB-approval notes.
 */
export interface EcfrPartNotes {
  /** "Authority:" text with the label dropped; null when the part states none. */
  authority: string | null;
  /** The part's `<HEAD>` ("PART 141—NATIONAL PRIMARY DRINKING WATER REGULATIONS"); empty when it has none. */
  heading: string;
  /** Part-level `<EDNOTE>`, `<NOTE>`, and `<APPRO>` text, labels dropped, in document order. */
  notes: string[];
  part: string | null;
  /** "Source:" text with the label dropped; null when the part states none. */
  sourceNote: string | null;
}

/**
 * One appendix parsed from versioner XML — a `<DIV9 TYPE="APPENDIX">` node.
 *
 * `appendix` is the identifier eCFR writes verbatim, and it is free-form prose,
 * not a letter: "Appendix A-1 to Part 50", "Appendix A to Subpart C of Part 4",
 * "Schedule I to Part 789", "Special Federal Aviation Regulation No. 88". It is
 * the only string the versioner's `appendix=` filter accepts, so it travels
 * unmodified from browse output to a read call.
 */
export interface EcfrAppendix {
  appendix: string;
  bodyText: string;
  heading: string;
  /**
   * The part this appendix hangs off. Most appendices attach to a part or to a
   * subpart inside one; a handful attach to a chapter, subchapter, or subtitle
   * and have no part at all, which is null here.
   */
  part: string | null;
  /**
   * Pending-amendment markers from `<XREF>` elements in the appendix XML, in
   * document order, deduplicated, with tags stripped and entities decoded.
   * Absent when the appendix carries none.
   */
  pendingAmendments?: string[];
}

/** An appendix named but not inlined — the follow-up handle on a whole-part read. */
export interface EcfrAppendixSummary {
  appendix: string;
  heading: string;
}

/** Sections, appendices, and each part's notes parsed out of one versioner XML document. */
export interface EcfrXmlContent {
  appendices: EcfrAppendix[];
  /** One entry per `<DIV5 TYPE="PART">` the document holds — none on a section- or appendix-filtered response. */
  parts: EcfrPartNotes[];
  sections: EcfrSection[];
}

/**
 * One section of a whole-part read, without its text: where it starts in the
 * part's body, and the handles that read it on its own.
 */
export interface EcfrSectionIndexEntry {
  /** The subpart- or subject-group-level Authority governing the section; absent when the part's applies. */
  authority?: string;
  cfrCite: string;
  heading: string;
  /** Offset in the whole part's body where this section's heading starts. */
  offset: number;
  section: string;
  /** The subpart- or subject-group-level Source governing the section; absent when the part's applies. */
  sourceNote?: string;
}

/** Result of a codified-text fetch (a section, or a whole part). */
export interface EcfrSectionResult {
  /** Appendices in the part, named only — present on a whole-part fetch. */
  appendices?: EcfrAppendixSummary[];
  /** The part's Authority — present on a whole-part fetch, null when it states none. */
  authority?: string | null;
  /** The whole text — one section's, or every section of a part in order. */
  bodyText: string;
  date: string;
  heading: string;
  /** The part's editorial, general, and OMB-approval notes — present on a whole-part fetch. */
  notes?: string[];
  part: string;
  /**
   * Pending-amendment markers from `<XREF>` elements — for a single section,
   * the section's own markers; for a whole part, each section's markers tagged
   * with its section identifier (`§ <section>: <text>`), deduplicated. Absent
   * when none are present.
   */
  pendingAmendments?: string[];
  /** The identifier the text was read under; null for a whole part. */
  section: string | null;
  /** Index of the part's sections — present on a whole-part fetch. */
  sections?: EcfrSectionIndexEntry[];
  /** The part's Source — present on a whole-part fetch, null when it states none. */
  sourceNote?: string | null;
  title: number;
}

/** Result of an appendix text fetch. */
export interface EcfrAppendixResult {
  appendix: string;
  bodyText: string;
  date: string;
  heading: string;
  part: string | null;
  /** Pending-amendment markers from `<XREF>` elements in the appendix XML. Absent when none. */
  pendingAmendments?: string[];
  title: number;
}

/**
 * One version of a section or appendix, from the versioner's
 * `/versions/title-{n}.json` listing. Each row marks a day the node's text
 * changed: `date` is the day the version took effect, which is the day
 * `regulations_get_cfr_section` reads it at, and `issueDate` is the eCFR issue
 * that published it, which can be later.
 */
export interface EcfrVersion {
  cfrCite: string;
  date: string;
  /** The node's name as eCFR writes it ("§ 141.61 Maximum contaminant levels…"), plain text. */
  heading: string;
  identifier: string;
  issueDate: string;
  part: string;
  /** True on the row that removed the node; reading at its `date` finds nothing. */
  removed: boolean;
  /** Subpart identifier ("G"); null when the node sits in none. */
  subpart: string | null;
  /** False on an editorial re-issue that eCFR flags as making no substantive change. */
  substantive: boolean;
  type: string;
}

/** What a versions listing is filtered to within its title. */
export interface EcfrVersionScope {
  /** Keep versions published by an eCFR issue on or after this day (`issue_date[gte]`). */
  changedSince?: string | undefined;
  part?: string | undefined;
  section?: string | undefined;
}

/** One window of a versions listing, with the count and latest date of the whole filtered set. */
export interface EcfrVersionPage {
  /** `meta.latest_amendment_date` — the newest `date` across the whole filtered set; null when it is empty. */
  latestAmendmentDate: string | null;
  totalCount: number;
  versions: EcfrVersion[];
}

/**
 * Raw versions row. Every field but `subpart` is present on every row sampled
 * (4,790 across five parts and three titles). `amendment_date` repeats `date` on
 * all of them, so it is not read.
 */
export interface RawEcfrVersion {
  amendment_date: string;
  date: string;
  identifier: string;
  issue_date: string;
  name: string;
  part: string;
  removed: boolean;
  subpart: string | null;
  substantive: boolean;
  title: string;
  type: string;
}

/**
 * Raw versions envelope. `result_count` is a numeric string; the latest dates are
 * absent when no row matched, and `page` / `per_page` / `total_pages` appear
 * only once the set runs past one 1,000-row page.
 */
export interface RawEcfrVersionsResponse {
  content_versions?: RawEcfrVersion[];
  meta?: {
    latest_amendment_date?: string;
    latest_issue_date?: string;
    result_count?: string;
  } | null;
}

/**
 * One search hit, from the live eCFR search API or the local mirror.
 *
 * `hierarchyPath` differs by provenance: a live hit pairs the part's label with
 * the name eCFR returns for it ("Part 51 — Requirements for Preparation,
 * Adoption, and Submittal of Implementation Plans"), while a mirror hit is
 * structural only, because the mirror stores no level names.
 */
export interface EcfrSearchHit {
  /**
   * The appendix identifier to pass back as `regulations_get_cfr_section`'s
   * `appendix` input, when the hit is an appendix rather than a section. Always
   * null on a mirror hit — the index holds section text only.
   */
  appendix: string | null;
  cfrCite: string;
  excerpt: string;
  heading: string;
  hierarchyPath: string;
  part: string;
  section: string | null;
  title: number;
}

/**
 * One page of search results, one row per section or appendix.
 *
 * The live index holds one hit per section *version*, so the live path collapses
 * repeats and `totalCount` can only count distinct sections once it has read the
 * whole hit list. Until then it is eCFR's own hit count, which counts versions —
 * `countBasis` says which one a response carries.
 */
export interface EcfrSearchPage {
  /** What `totalCount` counts: distinct sections, or every indexed version of them. */
  countBasis: 'sections' | 'section_versions';
  /** True when at least one more result follows this page. */
  hasMore: boolean;
  results: EcfrSearchHit[];
  totalCount: number;
  /**
   * True when the live index reported its 10,000-hit ceiling — the true count
   * may be higher, and hits past the 10,000th are unreachable. Always false on
   * the mirror.
   */
  windowCapped: boolean;
  /**
   * True when this page reached the last hit the live index serves (its
   * 10,000th) while more matches exist past it.
   */
  windowEnd: boolean;
}

/**
 * Raw live-search result item.
 *
 * Every hit carries two parallel heading maps, and they hold different things:
 * `hierarchy_headings` is each level's structural *label* ("Part 51", "§ 51.190",
 * "Appendix C to Part 58"), while `headings` is its human *name* ("Requirements
 * for Preparation, Adoption, and Submittal of Implementation Plans", "Ambient air
 * quality monitoring requirements."). Matched terms come back wrapped in
 * `<strong>` inside `headings` and `full_text_excerpt`.
 *
 * Not every hit is a section: an `Appendix` hit leaves `hierarchy.section` null
 * and identifies itself through `hierarchy.appendix`.
 */
export interface RawEcfrSearchResult {
  full_text_excerpt?: string | null;
  headings?: RawEcfrSearchLevels | null;
  hierarchy?: (Omit<RawEcfrSearchLevels, 'title'> & { title?: string | number | null }) | null;
  hierarchy_headings?: RawEcfrSearchLevels | null;
  score?: number | null;
  /** Node kind — `Section`, `Appendix`, `Part`, … */
  type?: string | null;
}

/** The hierarchy levels each of a search hit's three parallel maps is keyed by. */
interface RawEcfrSearchLevels {
  appendix?: string | null;
  chapter?: string | null;
  part?: string | null;
  section?: string | null;
  subchapter?: string | null;
  subpart?: string | null;
  title?: string | null;
}

/** Raw live-search envelope. */
export interface RawEcfrSearchResponse {
  meta?: {
    total_count?: number;
    total_pages?: number;
  } | null;
  results?: RawEcfrSearchResult[];
}
