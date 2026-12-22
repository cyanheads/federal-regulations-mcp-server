/**
 * @fileoverview EcfrService — keyless client for the eCFR API (ecfr.gov/api):
 * the versioner (titles, structure, ancestry, full-text XML), corrections and search.
 * Backs `browse_cfr` and `get_cfr_section`, and supplies the title list + XML the
 * eCFR mirror ingester walks. Section XML is parsed by `./xml.ts`. `runUpstream`
 * wraps the full fetch + parse pipeline in a retry loop bounded by the request's
 * shared budget; HTML error pages become transient errors, the 5xx statuses the
 * status→code map calls `InternalError` are re-coded, and a transport failure
 * that survives retry leaves as `upstream_unavailable`. The one leg that keeps
 * its own long deadline is the bulk whole-title read, which the mirror ingest
 * runs out of band with no client waiting on it. Search scopes through
 * `hierarchy[title]` / `hierarchy[part]`, and a hit's path names the part it
 * sits in.
 * @module services/ecfr/ecfr-service
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import {
  JsonRpcErrorCode,
  McpError,
  notFound,
  serviceUnavailable,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { fetchWithTimeout, withExtra } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { decodeCharacterReferences } from '@/services/character-references.js';
import { fieldErrors } from '@/services/field-errors.js';
import { requestBudget } from '@/services/request-budget.js';
import {
  rethrowTransportFailure,
  runUpstream,
  type UpstreamSpec,
} from '@/services/upstream-failure.js';
import { appendixCite, sectionCite } from './cite.js';
import { correctionsDocument, type TitleCorrections } from './corrections.js';
import type {
  EcfrAppendixResult,
  EcfrAvailableDivisions,
  EcfrDivisionFilter,
  EcfrDivisionResult,
  EcfrSearchHit,
  EcfrSearchPage,
  EcfrSectionResult,
  EcfrStructureNode,
  EcfrTitle,
  EcfrVersion,
  EcfrVersionPage,
  EcfrVersionScope,
  RawEcfrSearchResponse,
  RawEcfrSearchResult,
  RawEcfrStructureNode,
  RawEcfrTitle,
  RawEcfrVersion,
  RawEcfrVersionsResponse,
} from './types.js';
import { parseCfrXml } from './xml.js';

const TIMEOUT_MS = 20_000;
const XML_TIMEOUT_MS = 60_000;
/** Bulk whole-title XML can be ~150 MB (Title 40); allow up to 10 minutes. */
const FULL_TITLE_TIMEOUT_MS = 600_000;
const BASE_DELAY_MS = 400;
/**
 * The ancestry read's one attempt. It runs once the text is in hand, so all of
 * its cost lands on an answer that is already final. Sampled healthy calls
 * (titles 12–40, three dates, section, part, and appendix lookups) answered in
 * 0.23–0.42 s; 8 s clears that tail and the versioner's ~5 s slow band, and caps
 * what a hung lookup adds at 8 s rather than the request's whole budget.
 */
const READ_DETAIL_TIMEOUT_MS = 8_000;
const CORRECTIONS_TTL_MS = 24 * 60 * 60_000;
/** What a read says when its path holds only the levels the cite itself names. */
const CITED_LEVELS_NOTICE =
  "hierarchyPath lists only the cited levels (title, part, section or appendix): eCFR's hierarchy lookup failed, so the chapter, subchapter, and subpart are missing. Retry the call for the full path.";
/** The titles document advances at most once a day; re-read it at most this often. */
const TITLES_TTL_MS = 15 * 60_000;
const INDEX_DATE = z.iso.date();

/**
 * Parsed structure documents held at once. Title 40's runs to 9.4 MB of JSON, so
 * the bound is what keeps a walk across several titles from holding them all.
 */
const STRUCTURE_CACHE_ENTRIES = 4;

/** eCFR retains point-in-time versions back to roughly this date. */
export const ECFR_EARLIEST_DATE = '2017-01-01';

/**
 * Earliest date the search index accepts — confirmed against the endpoint, which
 * rejects everything before it with "The first date content is available is
 * 1/03/2017." Uniform across titles; the versioner's own floor is looser, which
 * is why {@link ECFR_EARLIEST_DATE} is a separate value.
 */
const ECFR_SEARCH_EARLIEST_DATE = '2017-01-03';

/**
 * How many hits the live search pages through for one query. A page reaching
 * past it answers 400 "can only paginate through 10,000 results", and
 * `total_count` stops at it, so a reported 10,000 is a floor, not a count.
 */
export const ECFR_SEARCH_WINDOW = 10_000;

/**
 * Hits read per live search request while collapsing versions. Large enough that
 * a default first page normally takes one request (~1 s, ~190 KB
 * compressed), and a divisor of {@link ECFR_SEARCH_WINDOW}, so the reads end
 * exactly at the window rather than asking for a page that straddles it.
 */
const SEARCH_CHUNK = 1_000;

/** What a whole-part body puts between one section and the next. */
const PART_BODY_SEPARATOR = '\n\n';

/**
 * Rows per page of the versioner's versions listing. Fixed upstream: `per_page`
 * answers 400 "unpermitted parameter", so only `page` selects a window.
 */
export const ECFR_VERSIONS_PAGE_ROWS = 1_000;

/** Prefix patterns stripped from caller-supplied division identifiers. */
const DIVISION_PREFIX: Record<'subtitle' | 'chapter' | 'subchapter', RegExp> = {
  subtitle: /^(?:subtitles?|subt\.?)\s+/i,
  chapter: /^(?:chapters?|ch(?:ap)?\.?)\s+/i,
  subchapter: /^(?:subchapters?|subch\.?)\s+/i,
};

/**
 * Canonicalize a caller-supplied subtitle, chapter, or subchapter identifier,
 * or `undefined` when blank. Trims surrounding whitespace and strips an
 * optional spelled-out or abbreviated level prefix ("Subtitle", "Subt.",
 * "Chapter", "Ch.", "Subchapter", "Subch."). Case is preserved for notices and
 * matched case-insensitively during the structure walk.
 */
export function normalizeDivision(
  kind: 'subtitle' | 'chapter' | 'subchapter',
  value: string | undefined,
): string | undefined {
  return value?.trim().replace(DIVISION_PREFIX[kind], '').trim() || undefined;
}

/**
 * Normalize a bundle of optional division filters. Returns `undefined` when
 * every field is absent or blank so callers can branch on presence cleanly.
 */
export function normalizeDivisionFilter(input: EcfrDivisionFilter): EcfrDivisionFilter | undefined {
  const subtitle = normalizeDivision('subtitle', input.subtitle);
  const chapter = normalizeDivision('chapter', input.chapter);
  const subchapter = normalizeDivision('subchapter', input.subchapter);
  if (!subtitle && !chapter && !subchapter) return undefined;
  return {
    ...(subtitle && { subtitle }),
    ...(chapter && { chapter }),
    ...(subchapter && { subchapter }),
  };
}

/**
 * The message for a date outside the versioner's window for a title. Shared by
 * the read tools' own bound check and the versioner's past-date 404 below, so a
 * caller reads the same sentence whichever of the two caught it.
 */
export function outsideCoverageMessage(title: number, date: string, upToDate: string): string {
  return `Date ${date} is outside eCFR's coverage for title ${title}, which runs ${ECFR_EARLIEST_DATE} through ${upToDate}.`;
}

/**
 * Raise `date_out_of_range` when a versioner 404 is its past-date refusal. The
 * versioner answers a date past a title's `up_to_date_as_of` and a location that
 * does not exist with the same status, and only the body tells them apart:
 * `{"error":"The requested date 2030-01-01 is past the title's most recent issue
 * date of 2026-09-18, …"}` against `{"error":"No matching content found."}`.
 * The read tools check the bound before any text request, so this catches the
 * window moving between that check and the read. Any other 404 returns.
 */
function throwIfPastCoverage(err: McpError, title: number, date: string): void {
  const body = err.data?.body;
  const upToDate =
    typeof body === 'string'
      ? body.match(/past the title's most recent issue date of (\d{4}-\d{2}-\d{2})/)?.[1]
      : undefined;
  if (!upToDate) return;
  throw validationError(
    outsideCoverageMessage(title, date, upToDate),
    { reason: 'date_out_of_range', title, date },
    { cause: err },
  );
}

function looksLikeHtml(text: string): boolean {
  return /^\s*<(!DOCTYPE\s+html|html[\s>])/i.test(text);
}

/** The parts of the titles document the service reads. */
interface TitlesDocument {
  /** `meta.date` — the day eCFR serves as "now"; null when the document omits it. */
  indexDate: string | null;
  titles: EcfrTitle[];
}

/** A location a read names: a part, a section in it, or an appendix. */
export interface CfrLocation {
  appendix?: string | undefined;
  part?: string | undefined;
  section?: string | undefined;
}

/** A read's hierarchy path, and what to tell the caller when ancestry could not supply it. */
export interface HierarchyPath {
  /** Set when `path` holds only the levels the cite names. */
  notice?: string;
  path: string;
  subjectGroup?: string;
  /** Raw identifiers for correction matching, independent of the displayed heading. */
  subpart?: string;
}

/** Node types that carry a citable identifier into get_cfr_section. */
const CITABLE_TYPES = new Set(['part', 'section']);

export class EcfrService {
  private readonly baseUrl: string;
  private titlesCache: { doc: TitlesDocument; expiresAt: number } | undefined;
  private readonly correctionsCache = new Map<
    number,
    { records: TitleCorrections; expiresAt: number }
  >();
  /** Parsed structure documents by `title/date`, oldest first; see {@link EcfrService.structureDocument}. */
  private readonly structureCache = new Map<
    string,
    { expiresAt: number; root: RawEcfrStructureNode }
  >();

  constructor(_config: AppConfig, _storage: StorageService) {
    this.baseUrl = getServerConfig().ecfrBaseUrl.replace(/\/$/, '');
  }

  /**
   * The titles document (`/versioner/v1/titles.json`), which carries every date
   * bound the other reads need: each title's latest issue and up-to-date dates,
   * and the index date in `meta`. It advances at most once a day, so one read
   * serves every call for a few minutes rather than costing one request each.
   */
  private async titlesDocument(ctx: Context): Promise<TitlesDocument> {
    if (this.titlesCache && Date.now() < this.titlesCache.expiresAt) {
      return this.titlesCache.doc;
    }
    const raw = await this.fetchJson<{ meta?: { date?: string }; titles?: RawEcfrTitle[] }>(
      `${this.baseUrl}/versioner/v1/titles.json`,
      ctx,
      'EcfrService.titles',
    );
    const doc: TitlesDocument = {
      indexDate: INDEX_DATE.safeParse(raw.meta?.date).data ?? null,
      titles: (raw.titles ?? [])
        .filter((t): t is RawEcfrTitle & { number: number } => typeof t.number === 'number')
        .map((t) => ({
          number: t.number,
          name: t.name ?? `Title ${t.number}`,
          latestAmendedOn: t.latest_amended_on ?? null,
          latestIssueDate: t.latest_issue_date ?? null,
          upToDateAsOf: t.up_to_date_as_of ?? null,
          reserved: t.reserved ?? false,
        })),
    };
    // A document with no index date is an upstream fault, not a day's answer;
    // caching it would fail every current-date read until the entry expired.
    if (doc.indexDate) this.titlesCache = { doc, expiresAt: Date.now() + TITLES_TTL_MS };
    return doc;
  }

  /** List the CFR titles (`/versioner/v1/titles.json`). */
  async listTitles(ctx: Context): Promise<EcfrTitle[]> {
    return structuredClone((await this.titlesDocument(ctx)).titles);
  }

  /**
   * The latest issue date for a title — the point-in-time the versioner serves
   * as "current". Falls back to today when the title can't be resolved.
   */
  async latestIssueDate(title: number, ctx: Context): Promise<string> {
    return (await this.titleIssueDate(title, ctx)) ?? today();
  }

  /**
   * A title's latest issue as the titles document states it — its
   * `latest_issue_date`, or its `up_to_date_as_of` when it names no issue, the
   * same value the mirror ingest stamps on the title's rows. Null when the
   * document does not name the title: unlike {@link EcfrService.latestIssueDate},
   * nothing stands in for it.
   */
  async titleIssueDate(title: number, ctx: Context): Promise<string | null> {
    const match = (await this.titlesDocument(ctx)).titles.find((t) => t.number === title);
    return match?.latestIssueDate ?? match?.upToDateAsOf ?? null;
  }

  /**
   * Whether text taken from a title at `issueDate` is still its current text —
   * true when that is the title's latest issue or later. No date, or a titles
   * document that does not name the title, is not current. A titles document
   * that cannot be read throws rather than answering: every current read needs
   * it anyway, so a live fallback would fail on the same document.
   */
  async isLatestIssue(
    title: number,
    issueDate: string | undefined,
    ctx: Context,
  ): Promise<boolean> {
    if (!issueDate) return false;
    const latest = await this.titleIssueDate(title, ctx);
    return latest !== null && issueDate >= latest;
  }

  /**
   * The last date the versioner serves a title at — its `up_to_date_as_of`, not
   * its `latest_issue_date`. A title whose latest issue is weeks old still reads
   * at every day up to this one, and 404s the day after it. Null when the titles
   * list does not name the title, which leaves the read to answer for itself.
   */
  async upToDateAsOf(title: number, ctx: Context): Promise<string | null> {
    const { titles } = await this.titlesDocument(ctx);
    return titles.find((t) => t.number === title)?.upToDateAsOf ?? null;
  }

  /**
   * The date eCFR currently serves as "now" (`meta.date` on the titles document).
   * The search API rejects any date past it, so a "current" search must pin to
   * this value rather than to the caller's clock. Cached with the titles list.
   *
   * A titles document that answers 200 without one is an upstream failure like
   * any other, but it is raised here rather than inside the fetch, past the reach
   * of `withUpstreamReason` — so it stamps its own reason.
   */
  async currentDate(ctx: Context): Promise<string> {
    return (await this.datedTitles(ctx)).date;
  }

  /** Only callers that need the index date require it. Individual title bounds stand alone. */
  private async datedTitles(ctx: Context): Promise<{ date: string; titles: EcfrTitle[] }> {
    const { indexDate, titles } = await this.titlesDocument(ctx);
    if (!indexDate) {
      throw serviceUnavailable('eCFR did not report a current index date.', {
        url: `${this.baseUrl}/versioner/v1/titles.json`,
        reason: 'upstream_unavailable',
      });
    }
    return { date: indexDate, titles };
  }

  /**
   * Browse a title's structure tree. With no `part`, returns the title's direct
   * children. With a `part`, returns every section and appendix in it, in
   * document order, each naming the subpart and subject group it sits under —
   * the part's own children are mostly subparts and subject groups, which have
   * no read path, so one level down would list nothing a caller can open. The
   * structure document already holds every leaf, so this costs no extra request.
   * Each citable node carries an assembled cite. The document is read once per
   * title and date and reused, so paging through a part, or listing the title
   * and then a part of it, costs one upstream read.
   *
   * Both ways this can name nothing — a title the versioner publishes no tree
   * for, and a part absent from the tree it does publish — carry the browse
   * tool's declared `title_not_found` reason, so the answer says which of the
   * two happened and where a valid cite comes from.
   */
  async browseStructure(
    title: number,
    part: string | undefined,
    date: string,
    ctx: Context,
  ): Promise<EcfrStructureNode[]> {
    const root = await this.loadStructure(title, date, ctx);

    if (!part) return (root.children ?? []).map((child) => normalizeNode(child, title));

    const partNode = findPartNode(root, part);
    if (!partNode) {
      throw notFound(`Part ${part} not found in CFR title ${title} as of ${date}.`, {
        title,
        part,
        date,
        reason: 'title_not_found',
      });
    }
    return partLeaves(partNode, title, { ...OUTSIDE_PART, part });
  }

  /**
   * List parts and appendices outside parts under the requested divisions in
   * document order, reusing the cached title structure. Each node carries its
   * enclosing division labels, cite when available, and reserved flag.
   *
   * Reports whether any division matched (`matched`) alongside the title's
   * available division identifiers (skipping reserved placeholder IDs such as
   * `"0"`), so callers can distinguish an unmatched filter from a matched
   * reserved/empty division.
   */
  async browseDivision(
    title: number,
    filter: EcfrDivisionFilter,
    date: string,
    ctx: Context,
  ): Promise<EcfrDivisionResult> {
    const root = await this.loadStructure(title, date, ctx);
    const availableDivisions = collectAvailableDivisions(root);
    const normalized = normalizeDivisionFilter(filter);
    if (!normalized) {
      return { nodes: [], matched: false, availableDivisions };
    }
    const { nodes, matched } = collectDivisionNodes(root, title, normalized);
    return { nodes, matched, availableDivisions };
  }

  /** Load a title's cached structure tree, mapping 404s to `date_out_of_range` or `title_not_found`. */
  private async loadStructure(
    title: number,
    date: string,
    ctx: Context,
  ): Promise<RawEcfrStructureNode> {
    try {
      return await this.structureDocument(title, date, ctx);
    } catch (err) {
      // The versioner 404s a title it holds no tree for at that date — a
      // reserved title, or a date before its coverage. A date past its coverage
      // 404s too, but says so in the body, and that is a different answer.
      if (!(err instanceof McpError) || err.code !== JsonRpcErrorCode.NotFound) throw err;
      throwIfPastCoverage(err, title, date);
      throw notFound(
        `CFR title ${title} has no published structure as of ${date}.`,
        { title, date, reason: 'title_not_found' },
        { cause: err },
      );
    }
  }

  /**
   * A title's structure document at `date`, parsed, from the cache when it holds
   * one. The whole document is kept, not one part's listing, because consecutive
   * pages of a part and the parts of one title all slice the same tree — 40 CFR
   * 63 alone pages 3,120 nodes out of a 9.4 MB document.
   *
   * The key is the resolved date, and an undated browse resolves its date from
   * the titles document, so a title's new issue changes the key and is read
   * fresh. Entries also lapse after {@link TITLES_TTL_MS}, the titles document's
   * own horizon, and the oldest gives way once {@link STRUCTURE_CACHE_ENTRIES}
   * are held. A read that fails — a 404 included — throws before anything is
   * stored, so the next call asks again.
   */
  private async structureDocument(
    title: number,
    date: string,
    ctx: Context,
  ): Promise<RawEcfrStructureNode> {
    const key = `${title}/${date}`;
    const held = this.structureCache.get(key);
    if (held && Date.now() < held.expiresAt) return held.root;
    this.structureCache.delete(key);

    const root = await this.fetchJson<RawEcfrStructureNode>(
      `${this.baseUrl}/versioner/v1/structure/${date}/title-${title}.json`,
      ctx,
      'EcfrService.browseStructure',
      [404],
    );
    this.structureCache.set(key, { root, expiresAt: Date.now() + TITLES_TTL_MS });
    for (const oldest of this.structureCache.keys()) {
      if (this.structureCache.size <= STRUCTURE_CACHE_ENTRIES) break;
      this.structureCache.delete(oldest);
    }
    return root;
  }

  /** The titles and their index date must come from the same snapshot, even at cache expiry. */
  async listTitleNodes(ctx: Context): Promise<{ date: string; nodes: EcfrStructureNode[] }> {
    const { date, titles } = await this.datedTitles(ctx);
    const nodes = titles.map((t) => ({
      type: 'title',
      identifier: String(t.number),
      label: `Title ${t.number}—${t.name}`,
      description: t.name,
      reserved: t.reserved,
      cfrCite: null,
      appendix: null,
      subtitle: null,
      chapter: null,
      subchapter: null,
      subpart: null,
      subjectGroup: null,
    }));
    return { date, nodes };
  }

  /**
   * List the versions of a title's sections and appendices
   * (`/versioner/v1/versions/title-{n}.json`), rows `start` through
   * `start + count - 1` of the filtered set, in eCFR's own order: document order
   * by identifier, oldest first within each.
   *
   * eCFR pages the listing at a fixed {@link ECFR_VERSIONS_PAGE_ROWS} rows, so
   * a window can span three upstream pages. Read them sequentially inside the
   * request's shared budget, stopping at the first short page.
   * The count and latest amendment date
   * describe the whole filtered set whatever page answered.
   *
   * `part` and `section` match exactly (case aside); a section written with a
   * marker eCFR cannot parse (`§ 141.61`) answers 404, which reads the same as
   * one that matches nothing: an empty set. `changedSince` filters on the issue
   * that published each version (`issue_date[gte]`).
   */
  async listVersions(
    title: number,
    scope: EcfrVersionScope,
    start: number,
    count: number,
    ctx: Context,
  ): Promise<EcfrVersionPage> {
    const firstPage = Math.floor(start / ECFR_VERSIONS_PAGE_ROWS) + 1;
    const lastPage = Math.floor((start + count - 1) / ECFR_VERSIONS_PAGE_ROWS) + 1;
    const rows: RawEcfrVersion[] = [];
    let meta: RawEcfrVersionsResponse['meta'];
    for (let page = firstPage; page <= lastPage; page++) {
      const raw = await this.versionsPage(title, scope, page, ctx);
      meta ??= raw.meta;
      const pageRows = raw.content_versions ?? [];
      rows.push(...pageRows);
      if (pageRows.length < ECFR_VERSIONS_PAGE_ROWS) break;
    }

    const totalCount = Number(meta?.result_count);
    if (!Number.isInteger(totalCount)) {
      throw serviceUnavailable('eCFR returned a versions listing with no result count.', {
        reason: 'upstream_unavailable',
      });
    }
    const offset = start - (firstPage - 1) * ECFR_VERSIONS_PAGE_ROWS;
    return {
      versions: rows.slice(offset, offset + count).map((row) => normalizeVersion(row, title)),
      totalCount,
      latestAmendmentDate: meta?.latest_amendment_date ?? null,
    };
  }

  /** Read one {@link ECFR_VERSIONS_PAGE_ROWS}-row page of the raw versions listing. */
  private async versionsPage(
    title: number,
    scope: EcfrVersionScope,
    page: number,
    ctx: Context,
  ): Promise<RawEcfrVersionsResponse> {
    const search = new URLSearchParams();
    if (scope.part) search.set('part', scope.part);
    if (scope.section) search.set('section', scope.section);
    if (scope.changedSince) search.set('issue_date[gte]', scope.changedSince);
    search.set('page', String(page));
    const url = `${this.baseUrl}/versioner/v1/versions/title-${title}.json?${search.toString()}`;
    try {
      return await this.fetchJson<RawEcfrVersionsResponse>(
        url,
        ctx,
        'EcfrService.listVersions',
        [404],
      );
    } catch (err) {
      if (!(err instanceof McpError) || err.code !== JsonRpcErrorCode.NotFound) throw err;
      return { content_versions: [], meta: { result_count: '0' } };
    }
  }

  /**
   * Fetch codified text for a section (or whole part) from the versioner
   * `/full/{date}/title-{n}.xml` endpoint, parsed into plain text.
   *
   * Returns null when no such location exists at that date, rather than throwing
   * — the same contract {@link EcfrService.getAppendixText} keeps, and for the
   * same reason: a cite that does not resolve is the expected failure here, and
   * the recovery a caller needs for it (verify the cite through the browse
   * surface) belongs to the read tool, which owns the declared `not_found`.
   * A date past the title's coverage is not a missing location and throws
   * `date_out_of_range`; transport failures still throw.
   *
   * A section read reports the identifier the versioner returned, which is the
   * one a caller can hand back. A whole-part read returns the part's full body
   * and an index of its sections: each one's identifier, heading, cite, and the
   * offset its heading starts at in that body. The index carries no text — the
   * body already does.
   *
   * A whole-part read also carries the part's own heading ("PART 141—…"), its
   * Authority and Source, and its part-level notes, and each index entry carries
   * the Authority or Source a subpart or subject group states for it. They come
   * from the part's `<DIV5>` preamble and the levels inside it, which only a
   * whole-part response holds: a section-filtered one is a bare `<DIV8>`, so a
   * single-section read carries none of them rather than a corpus-dependent few.
   */
  async getSectionText(
    title: number,
    part: string,
    section: string | undefined,
    date: string,
    ctx: Context,
  ): Promise<EcfrSectionResult | null> {
    const search = new URLSearchParams({ part });
    if (section) search.set('section', section);
    const url = `${this.baseUrl}/versioner/v1/full/${date}/title-${title}.xml?${search.toString()}`;

    let xml: string;
    try {
      xml = await this.fetchXml(url, ctx, 'EcfrService.getSectionText', {
        expectedStatuses: [404],
      });
    } catch (err) {
      // The versioner 404s for a nonexistent part/section — no such location,
      // not a fetch failure — and for a date past the title's coverage.
      if (!(err instanceof McpError) || err.code !== JsonRpcErrorCode.NotFound) throw err;
      throwIfPastCoverage(err, title, date);
      return null;
    }
    const { sections, appendices, parts } = parseCfrXml(xml);

    // A part that exists always has sections; none means the cite named nothing.
    const [first] = sections;
    if (!first) return null;

    if (section) {
      const match = sections.find((s) => s.section === section) ?? first;
      return {
        title,
        part,
        section: match.section,
        heading: match.heading,
        date,
        bodyText: match.bodyText,
        ...(match.pendingAmendments?.length && { pendingAmendments: match.pendingAmendments }),
      };
    }

    let offset = 0;
    const index = sections.map((s) => {
      const entry = {
        section: s.section,
        heading: s.heading,
        cfrCite: sectionCite(title, part, s.section),
        offset,
        ...(s.authority && { authority: s.authority }),
        ...(s.sourceNote && { sourceNote: s.sourceNote }),
      };
      offset += s.heading.length + 1 + s.bodyText.length + PART_BODY_SEPARATOR.length;
      return entry;
    });
    const seenPending = new Set<string>();
    const pendingAmendments: string[] = [];
    for (const s of sections) {
      if (!s.pendingAmendments) continue;
      const prefix = s.section ? `§ ${s.section}: ` : '';
      for (const note of s.pendingAmendments) {
        const tagged = `${prefix}${note}`;
        if (seenPending.has(tagged)) continue;
        seenPending.add(tagged);
        pendingAmendments.push(tagged);
      }
    }
    const preamble = parts.find((p) => p.part === part) ?? parts[0];

    return {
      title,
      part,
      section: null,
      heading: preamble?.heading || `Part ${part}`,
      authority: preamble?.authority ?? null,
      sourceNote: preamble?.sourceNote ?? null,
      notes: preamble?.notes ?? [],
      date,
      bodyText: sections.map((s) => `${s.heading}\n${s.bodyText}`).join(PART_BODY_SEPARATOR),
      sections: index,
      ...(pendingAmendments.length > 0 && { pendingAmendments }),
      // Named, not inlined. A part's appendices routinely outweigh its sections
      // several times over — 40 CFR 50's run to nine times the section text, 12
      // CFR 1026's to three and a half — so folding them into every whole-part
      // read would multiply the response for callers who wanted the sections.
      // The identifiers are what a caller needs to read one on purpose.
      ...(appendices.length > 0 && {
        appendices: appendices.map((a) => ({ appendix: a.appendix, heading: a.heading })),
      }),
    };
  }

  /**
   * Fetch one appendix's codified text from the versioner. The `appendix` filter
   * takes the identifier verbatim as eCFR writes it ("Appendix A-1 to Part 50")
   * and rejects any short form of it, so the string has to be the one browse
   * emitted.
   *
   * `part` is optional but disambiguating: an identifier is unique within a part,
   * not within a title (14 CFR carries seven appendices named "Special Federal
   * Aviation Regulation No. 97", one per part it applies to), and without a part
   * eCFR picks one of them. A part that does not hold the appendix 404s rather
   * than silently widening.
   *
   * Returns null when no such appendix exists at that date, rather than throwing:
   * an identifier that does not resolve is the expected failure here — a short
   * form matches nothing — and the recovery a caller needs for it is the read
   * tool's, not this method's.
   */
  async getAppendixText(
    title: number,
    part: string | undefined,
    appendix: string,
    date: string,
    ctx: Context,
  ): Promise<EcfrAppendixResult | null> {
    const search = new URLSearchParams({ appendix });
    if (part) search.set('part', part);
    const url = `${this.baseUrl}/versioner/v1/full/${date}/title-${title}.xml?${search.toString()}`;

    let xml: string;
    try {
      xml = await this.fetchXml(url, ctx, 'EcfrService.getAppendixText', {
        expectedStatuses: [404],
      });
    } catch (err) {
      if (!(err instanceof McpError) || err.code !== JsonRpcErrorCode.NotFound) throw err;
      throwIfPastCoverage(err, title, date);
      return null;
    }

    const found = parseCfrXml(xml).appendices[0];
    if (!found) return null;

    return {
      title,
      part: found.part ?? part ?? null,
      appendix: found.appendix,
      heading: found.heading,
      date,
      bodyText: found.bodyText,
      ...(found.pendingAmendments?.length && { pendingAmendments: found.pendingAmendments }),
    };
  }

  /**
   * Fetch a whole title's full XML (no part/section filter) — the bulk payload
   * the mirror ingester walks. Long deadline: Title 40 alone is ~150 MB.
   *
   * Ingest is not a request, and the exemption that says so belongs to the
   * ingest context rather than to this method: the mirror claims its context for
   * `ingestBudget` where it builds it, so the 10-minute deadline below is what
   * every attempt actually gets. Claiming it here as well would put a second
   * unbounded-budget switch on a public method, where a caller that did have a
   * client waiting would silently take a request out from under its own clock.
   */
  fetchFullTitleXml(title: number, date: string, ctx: Context): Promise<string> {
    const url = `${this.baseUrl}/versioner/v1/full/${date}/title-${title}.xml`;
    return this.fetchXml(url, ctx, 'EcfrService.fetchFullTitleXml', {
      attemptMs: FULL_TITLE_TIMEOUT_MS,
    });
  }

  /** A failed or invalid list leaves the read intact and the next call free to retry. */
  async titleCorrections(title: number, ctx: Context): Promise<TitleCorrections | undefined> {
    ctx.signal.throwIfAborted();
    const cached = this.correctionsCache.get(title);
    if (cached && Date.now() < cached.expiresAt) return cached.records;
    let raw: unknown;
    try {
      raw = await this.fetchJson<unknown>(
        `${this.baseUrl}/admin/v1/corrections/title/${title}.json`,
        ctx,
        'EcfrService.titleCorrections',
        undefined,
        { attemptMs: READ_DETAIL_TIMEOUT_MS, maxRetries: 0 },
      );
    } catch (error) {
      if (ctx.signal.aborted || (error instanceof Error && error.name === 'AbortError'))
        throw error;
      if (
        !(error instanceof McpError || error instanceof SyntaxError || error instanceof TypeError)
      )
        throw error;
      return undefined;
    }
    ctx.signal.throwIfAborted();
    const parsed = correctionsDocument.safeParse(raw);
    if (!parsed.success) return undefined;
    const records = parsed.data.ecfr_corrections;
    this.correctionsCache.set(title, { records, expiresAt: Date.now() + CORRECTIONS_TTL_MS });
    return records;
  }

  /**
   * Resolve a cite's full hierarchy path via the ancestry endpoint. `target`
   * names the deepest level being read — a section, an appendix, or neither for
   * a whole part. The endpoint accepts all three filters, so an appendix path
   * runs down to the appendix itself rather than stopping at its part.
   *
   * Every caller already holds the text it read, so the path decorates a final
   * answer: one attempt, under {@link READ_DETAIL_TIMEOUT_MS} or what the request's
   * budget has left if that is less. When it yields no path — any failure, a 404
   * included, since the read just proved the location exists — the path falls
   * back to the levels the cite names, with a notice that the rest are missing.
   * A caller's cancellation is the one failure that propagates. Only the request
   * is guarded: labelling what it returned is this server's own code, and a
   * defect there throws.
   */
  async hierarchyPath(
    title: number,
    target: CfrLocation,
    date: string,
    ctx: Context,
  ): Promise<HierarchyPath> {
    const { appendix, part, section } = target;
    const search = new URLSearchParams();
    if (part) search.set('part', part);
    if (section) search.set('section', section);
    if (appendix) search.set('appendix', appendix);
    const url = `${this.baseUrl}/versioner/v1/ancestry/${date}/title-${title}.json?${search.toString()}`;
    let ancestors: RawEcfrStructureNode[] = [];
    try {
      const raw = await this.fetchJson<{ ancestors?: RawEcfrStructureNode[] }>(
        url,
        ctx,
        'EcfrService.hierarchyPath',
        [404],
        { attemptMs: READ_DETAIL_TIMEOUT_MS, maxRetries: 0 },
      );
      ancestors = raw.ancestors ?? [];
    } catch (err) {
      if (ctx.signal.aborted) throw err;
    }
    const labels = ancestors.map(labelForAncestor).filter((s): s is string => s !== null);
    if (labels.length > 0) {
      const subpart = ancestors.find((node) => node.type === 'subpart')?.identifier;
      const subjectGroup = ancestors.find((node) => node.type === 'subject_group')?.identifier;
      return {
        path: labels.join(' › '),
        ...(subpart && { subpart }),
        ...(subjectGroup && { subjectGroup }),
      };
    }
    return { path: citedLevels(title, target), notice: CITED_LEVELS_NOTICE };
  }

  /**
   * Full-text search the live eCFR (`/search/v1/results`), one page of distinct
   * sections and appendices.
   *
   * The index holds every *version* of every section, so an undated query mixes
   * superseded text with current text. `date` selects the versions in effect on
   * that day — callers pass either the caller's historical date or {@link
   * EcfrService.currentDate} for "now", never nothing. Even dated, it answers
   * one hit per version: every amendment and cross-reference change to a
   * section is its own hit, all reporting `ends_on: null`, and no parameter
   * restricts the answer to one hit per section (`meta.description` itself
   * reads "Changes to sections matching …"). So the hits are read in relevance
   * order, {@link SEARCH_CHUNK} at a time, and each section is kept once, where
   * its best-scoring version ranked. A page is a slice of that collapsed list,
   * which keeps paging coherent: a section repeated three pages apart upstream
   * appears once, and no page shrinks because repeats were dropped from it.
   *
   * eCFR pages through its first {@link ECFR_SEARCH_WINDOW} hits and no further
   * — a page reaching past that answers 400, and `total_count` stops at the
   * ceiling. A page whose first row lies past what those hits hold is refused as
   * `page_out_of_window`, before any request when the arithmetic alone rules it
   * out and after the reachable hits are read otherwise.
   *
   * Title scope goes through `hierarchy[title]`; `conditions[title]` is rejected
   * outright by the endpoint. `part` narrows further via `hierarchy[part]`, which
   * eCFR accepts only alongside `hierarchy[title]` — without it the endpoint
   * answers 400 `{"title":["must be specified if specifying hierarchy"]}`.
   * Callers are expected to have required a title already; the rejection is
   * passed through verbatim if one slips past. Part matching is exact and
   * case-sensitive ("1203a" hits, "1203A" and "058" silently match nothing).
   */
  async search(
    query: string,
    title: number | undefined,
    part: string | undefined,
    page: number,
    perPage: number,
    date: string,
    ctx: Context,
  ): Promise<EcfrSearchPage> {
    const start = (page - 1) * perPage;
    if (start >= ECFR_SEARCH_WINDOW) {
      throw validationError(
        `eCFR search pages through its first ${ECFR_SEARCH_WINDOW.toLocaleString('en-US')} hits only, and page ${page} at per_page ${perPage} starts past them.`,
        { reason: 'page_out_of_window', page, perPage },
      );
    }

    // One row past the page is read too, so whether another page follows is
    // known rather than guessed.
    const wanted = start + perPage + 1;
    const sections = new Map<string, EcfrSearchHit>();
    let upstreamTotal = 0;
    let read = 0;
    let listEnd = false;
    for (let chunk = 1; chunk <= ECFR_SEARCH_WINDOW / SEARCH_CHUNK; chunk++) {
      const raw = await this.searchChunk(query, title, part, chunk, date, ctx);
      const hits = raw.results ?? [];
      upstreamTotal = raw.meta?.total_count ?? read + hits.length;
      read += hits.length;
      for (const hit of hits.map(normalizeSearchHit)) {
        if (!sections.has(hit.cfrCite)) sections.set(hit.cfrCite, hit);
      }
      if (hits.length < SEARCH_CHUNK || read >= upstreamTotal) {
        listEnd = true;
        break;
      }
      if (sections.size >= wanted) break;
    }

    const windowCapped = upstreamTotal >= ECFR_SEARCH_WINDOW;
    // Every hit there is has been read only when the list ended short of the
    // ceiling; at the ceiling, eCFR simply stops serving.
    const complete = listEnd && !windowCapped;
    const distinct = [...sections.values()];
    const windowEnd = !complete && distinct.length < wanted;

    if (windowEnd && start >= distinct.length && distinct.length > 0) {
      const lastPage = Math.ceil(distinct.length / perPage);
      throw validationError(
        `The ${ECFR_SEARCH_WINDOW.toLocaleString('en-US')} hits eCFR serves for this search hold ${distinct.length} sections — page ${lastPage} is the last at per_page ${perPage}, and page ${page} lies past it.`,
        {
          reason: 'page_out_of_window',
          page,
          perPage,
          lastPage,
          recovery: {
            hint: `Request page ${lastPage} or earlier, or narrow the search — a title or part filter, or a longer phrase — to bring its matches under ${ECFR_SEARCH_WINDOW.toLocaleString('en-US')}.`,
          },
        },
      );
    }

    return {
      results: distinct.slice(start, start + perPage),
      totalCount: complete ? distinct.length : upstreamTotal,
      countBasis: complete ? 'sections' : 'section_versions',
      hasMore: distinct.length > start + perPage,
      windowCapped,
      windowEnd,
    };
  }

  /** Read one {@link SEARCH_CHUNK}-hit page of the raw live search. */
  private async searchChunk(
    query: string,
    title: number | undefined,
    part: string | undefined,
    chunk: number,
    date: string,
    ctx: Context,
  ): Promise<RawEcfrSearchResponse> {
    const search = new URLSearchParams({
      query,
      per_page: String(SEARCH_CHUNK),
      page: String(chunk),
      date,
    });
    if (typeof title === 'number') search.set('hierarchy[title]', String(title));
    if (part) search.set('hierarchy[part]', part);
    const url = `${this.baseUrl}/search/v1/results?${search.toString()}`;

    try {
      return await this.fetchJson<RawEcfrSearchResponse>(url, ctx, 'EcfrService.search', [400]);
    } catch (err) {
      const rejection = err instanceof McpError ? searchRejection(err) : null;
      if (!rejection) throw err;
      // eCFR states its earliest indexed date when the date is too early, but says
      // only "not currently available" when it is too late — so the window is
      // spelled out here, with both ends, rather than left to the caller to guess.
      if (rejection.fields.includes('date')) {
        const latest = await this.currentDate(ctx).catch(() => null);
        throw validationError(
          `${rejection.detail} The search index covers ${ECFR_SEARCH_EARLIEST_DATE} through ${latest ?? "eCFR's current index date"}.`,
          { reason: 'date_out_of_range', date },
        );
      }
      // The reads stay inside the window by construction, so this is eCFR
      // moving its ceiling rather than a request this service meant to make.
      if (/paginate through/i.test(rejection.detail)) {
        throw validationError(rejection.detail, { reason: 'page_out_of_window' });
      }
      throw validationError(rejection.detail, { date, title: title ?? null, part: part ?? null });
    }
  }

  private fetchJson<T>(
    url: string,
    ctx: Context,
    operation: string,
    expectedStatuses?: number[],
    leg: Pick<UpstreamSpec, 'attemptMs' | 'maxRetries'> = { attemptMs: TIMEOUT_MS },
  ): Promise<T> {
    const reqCtx = withExtra(ctx, { operation });
    return runUpstream(
      ctx,
      requestBudget(ctx),
      { operation, context: reqCtx, baseDelayMs: BASE_DELAY_MS, ...leg },
      async (deadlineMs, signal) => {
        const response = await fetchWithTimeout(url, deadlineMs, reqCtx, {
          signal,
          ...(expectedStatuses && { expectedStatuses }),
        }).catch(rethrowTransportFailure);
        const text = await response.text();
        if (looksLikeHtml(text)) {
          throw serviceUnavailable(
            'eCFR returned an HTML error page instead of JSON — likely momentarily unavailable.',
          );
        }
        return JSON.parse(text) as T;
      },
    );
  }

  /**
   * The budget is always the one the context already carries — a request's 45
   * seconds, or the ingest's unbounded clock on a context the mirror claimed.
   * `attemptMs` is the only thing a caller varies, and it is a ceiling: the
   * budget still clamps it to whatever the request has left.
   *
   * Reading the body counts against the deadline like the fetch does — a title's
   * XML runs to ~157 MB, so the stream is where the time actually goes.
   */
  private fetchXml(
    url: string,
    ctx: Context,
    operation: string,
    options: {
      attemptMs?: number;
      expectedStatuses?: number[];
    } = {},
  ): Promise<string> {
    const reqCtx = withExtra(ctx, { operation });
    const { attemptMs = XML_TIMEOUT_MS, expectedStatuses } = options;
    return runUpstream(
      ctx,
      requestBudget(ctx),
      { operation, context: reqCtx, attemptMs, baseDelayMs: BASE_DELAY_MS },
      async (deadlineMs, signal) => {
        const response = await fetchWithTimeout(url, deadlineMs, reqCtx, {
          signal,
          ...(expectedStatuses && { expectedStatuses }),
        }).catch(rethrowTransportFailure);
        const text = await response.text();
        if (looksLikeHtml(text)) {
          throw serviceUnavailable(
            'eCFR returned an HTML error page instead of XML — likely momentarily unavailable.',
          );
        }
        return text;
      },
    );
  }
}

/**
 * Read an eCFR search rejection into one sentence plus the parameters it faulted.
 * A 400 from `/search/v1/results` carries `{"errors":{"<param>":["…"]}}`. Returns
 * null for anything else, so the original error propagates untouched.
 */
function searchRejection(err: McpError): { detail: string; fields: string[] } | null {
  if (err.code !== JsonRpcErrorCode.InvalidParams) return null;
  const entries = fieldErrors(err.data?.body);
  if (entries.length === 0) return null;
  const messages = entries.flatMap(([field, value]) =>
    (Array.isArray(value) ? value : [value]).map((m) => `${field}: ${m}`),
  );
  return {
    detail: `eCFR rejected the search — ${messages.join('; ')}`,
    fields: entries.map(([f]) => f),
  };
}

/**
 * Build the cite a node hands to `regulations_get_cfr_section`. A part cites as
 * `${title} CFR ${identifier}`; a section cites through {@link sectionCite}, so
 * one numbered without its part ("01" in 14 CFR 241) names the part rather than
 * reading as another one; an appendix cites in eCFR's own form, which leads with
 * the identifier the read call needs. Every other level has no read path and
 * stays null.
 */
function buildCite(type: string, identifier: string, title: number, part?: string): string | null {
  if (!identifier) return null;
  if (type === 'appendix') return appendixCite(identifier, title);
  if (type === 'section' && part) return sectionCite(title, part, identifier);
  return CITABLE_TYPES.has(type) ? `${title} CFR ${identifier}` : null;
}

/** Enclosing divisions above a part, or subpart and subject group inside one. */
interface Placement {
  chapter: string | null;
  /** The part's identifier; absent above a part. */
  part?: string;
  subchapter: string | null;
  subjectGroup: string | null;
  subpart: string | null;
  subtitle: string | null;
}

const OUTSIDE_PART: Placement = {
  subtitle: null,
  chapter: null,
  subchapter: null,
  subpart: null,
  subjectGroup: null,
};

/**
 * Labels are plain text. eCFR writes inline markup into structure labels
 * ("Enhanced Treatment for <em>Cryptosporidium</em>", "PM<sub>2.5</sub>"), but
 * never into identifiers, which stay verbatim — an appendix identifier is the
 * exact string the versioner's `appendix=` filter takes.
 */
function normalizeNode(
  node: RawEcfrStructureNode,
  title: number,
  placement: Placement = OUTSIDE_PART,
): EcfrStructureNode {
  const type = node.type ?? 'unknown';
  const identifier =
    typeof node.identifier === 'string' && node.identifier.trim() ? node.identifier : '';
  const label = plainText(node.label ?? '') || identifier;
  const description = node.label_description ? plainText(node.label_description) : null;
  return {
    type,
    identifier,
    label,
    description,
    reserved: node.reserved ?? false,
    cfrCite: buildCite(type, identifier, title, placement.part),
    appendix: type === 'appendix' && identifier ? identifier : null,
    subtitle: placement.subtitle,
    chapter: placement.chapter,
    subchapter: placement.subchapter,
    subpart: placement.subpart,
    subjectGroup: placement.subjectGroup,
  };
}

/**
 * The matchable identifier of a division node (`subtitle`, `chapter`, or
 * `subchapter`), or `null` when it is absent, minted (`generated_id`), or a
 * reserved placeholder such as Title 1's `"0"` for `"Chapter V [Reserved]"`.
 */
function divisionIdentifier(node: RawEcfrStructureNode): string | null {
  const id = node.identifier?.trim();
  if (!id || node.generated_id || (node.reserved && id === '0')) return null;
  return id;
}

/** Plain-text label for an enclosing division (`subtitle`, `chapter`, `subchapter`). */
function divisionLabel(node: RawEcfrStructureNode): string | null {
  return plainText(node.label ?? '') || node.identifier?.trim() || null;
}

/** Enclosing division identifiers and labels above part level. */
interface DivisionWalkState {
  chapterId: string | null;
  chapterLabel: string | null;
  subchapterId: string | null;
  subchapterLabel: string | null;
  subtitleId: string | null;
  subtitleLabel: string | null;
}

const EMPTY_DIVISION_STATE: DivisionWalkState = {
  subtitleId: null,
  subtitleLabel: null,
  chapterId: null,
  chapterLabel: null,
  subchapterId: null,
  subchapterLabel: null,
};

function matchesDivision(state: DivisionWalkState, filter: EcfrDivisionFilter): boolean {
  if (filter.subtitle && state.subtitleId?.toLowerCase() !== filter.subtitle.toLowerCase()) {
    return false;
  }
  if (filter.chapter && state.chapterId?.toLowerCase() !== filter.chapter.toLowerCase()) {
    return false;
  }
  if (filter.subchapter && state.subchapterId?.toLowerCase() !== filter.subchapter.toLowerCase()) {
    return false;
  }
  return true;
}

/** Collect every unique non-placeholder subtitle, chapter, and subchapter ID in document order. */
function collectAvailableDivisions(root: RawEcfrStructureNode): EcfrAvailableDivisions {
  const subtitles = new Set<string>();
  const chapters = new Set<string>();
  const subchapters = new Set<string>();

  const walk = (node: RawEcfrStructureNode): void => {
    for (const child of node.children ?? []) {
      if (child.type === 'part' || child.type === 'appendix') continue;
      if (child.type === 'subtitle') {
        const id = divisionIdentifier(child);
        if (id) subtitles.add(id);
      } else if (child.type === 'chapter') {
        const id = divisionIdentifier(child);
        if (id) chapters.add(id);
      } else if (child.type === 'subchapter') {
        const id = divisionIdentifier(child);
        if (id) subchapters.add(id);
      }
      walk(child);
    }
  };

  walk(root);
  return {
    subtitles: [...subtitles],
    chapters: [...chapters],
    subchapters: [...subchapters],
  };
}

/**
 * Walk a title's structure tree above part level in document order and collect
 * matching parts and appendices. Stop at each part so its own appendices
 * appear only in that part's listing.
 */
function collectDivisionNodes(
  root: RawEcfrStructureNode,
  title: number,
  filter: EcfrDivisionFilter,
): { matched: boolean; nodes: EcfrStructureNode[] } {
  const nodes: EcfrStructureNode[] = [];
  let matched = false;

  const walk = (node: RawEcfrStructureNode, state: DivisionWalkState): void => {
    for (const child of node.children ?? []) {
      if (child.type === 'part' || child.type === 'appendix') {
        if (matchesDivision(state, filter)) {
          matched = true;
          nodes.push(
            normalizeNode(child, title, {
              ...OUTSIDE_PART,
              subtitle: state.subtitleLabel,
              chapter: state.chapterLabel,
              subchapter: state.subchapterLabel,
            }),
          );
        }
        continue;
      }

      if (child.type === 'subtitle') {
        const next: DivisionWalkState = {
          subtitleId: divisionIdentifier(child),
          subtitleLabel: divisionLabel(child),
          chapterId: null,
          chapterLabel: null,
          subchapterId: null,
          subchapterLabel: null,
        };
        if (matchesDivision(next, filter)) matched = true;
        walk(child, next);
        continue;
      }

      if (child.type === 'chapter') {
        const next: DivisionWalkState = {
          ...state,
          chapterId: divisionIdentifier(child),
          chapterLabel: divisionLabel(child),
          subchapterId: null,
          subchapterLabel: null,
        };
        if (matchesDivision(next, filter)) matched = true;
        walk(child, next);
        continue;
      }

      if (child.type === 'subchapter') {
        const next: DivisionWalkState = {
          ...state,
          subchapterId: divisionIdentifier(child),
          subchapterLabel: divisionLabel(child),
        };
        if (matchesDivision(next, filter)) matched = true;
        walk(child, next);
        continue;
      }

      walk(child, state);
    }
  };

  walk(root, EMPTY_DIVISION_STATE);
  return { matched, nodes };
}

/** Node types a part listing returns — the two levels a read call can open. */
const LEAF_TYPES = new Set(['section', 'appendix']);

/**
 * Every section and appendix beneath a part, in document order. Within a part
 * eCFR nests no deeper than subpart › subject group › leaf, and a subject group
 * can also sit directly under the part, but the walk descends through any
 * container rather than assuming that. A subject group has no identifier of its
 * own — eCFR mints one (`generated_id`) — so it is named by its heading. `hed1`
 * headings and childless containers (a reserved subpart) hold nothing to list.
 */
function partLeaves(
  node: RawEcfrStructureNode,
  title: number,
  placement: Placement,
): EcfrStructureNode[] {
  return (node.children ?? []).flatMap((child) => {
    if (child.type && LEAF_TYPES.has(child.type)) return [normalizeNode(child, title, placement)];
    if (child.type === 'subpart') {
      return partLeaves(child, title, {
        ...placement,
        subpart: plainText(child.label ?? '') || null,
        subjectGroup: null,
      });
    }
    if (child.type === 'subject_group') {
      const heading = plainText(child.label_description || child.label || '') || null;
      return partLeaves(child, title, { ...placement, subjectGroup: heading });
    }
    return partLeaves(child, title, placement);
  });
}

/** Depth-first search for a part node by identifier within a structure tree. */
function findPartNode(root: RawEcfrStructureNode, part: string): RawEcfrStructureNode | null {
  if (root.type === 'part' && root.identifier === part) return root;
  for (const child of root.children ?? []) {
    const found = findPartNode(child, part);
    if (found) return found;
  }
  return null;
}

/** The path a cite names on its own: title, part, then the section or appendix read. */
function citedLevels(title: number, { appendix, part, section }: CfrLocation): string {
  return [`Title ${title}`, part && `Part ${part}`, section && `§ ${section}`, appendix]
    .filter((level): level is string => Boolean(level))
    .join(' › ');
}

function labelForAncestor(node: RawEcfrStructureNode): string | null {
  if (!node.type || !node.identifier) return null;
  const typeLabel = node.type.charAt(0).toUpperCase() + node.type.slice(1);
  // A subject group has no identifier of its own; eCFR mints one and flags it.
  // Printing the mint ("Subject_group ECFR5092393aaea23ae") tells a reader
  // nothing, so the level is named by its heading instead.
  if (node.generated_id) return node.label_description || node.label || null;
  if (node.type === 'section') return `§ ${node.identifier}`;
  // An appendix identifier is already a full phrase naming its own level
  // ("Appendix A-1 to Part 50"); prefixing the type reads as a stutter.
  if (node.type === 'appendix') return node.identifier;
  return `${typeLabel} ${node.identifier}`;
}

/**
 * Reduce eCFR's inline markup to plain text: drop the tags, keep their text,
 * decode character references, collapse whitespace. The search API wraps
 * matched terms in `<strong>` in `full_text_excerpt` and the `headings.*`
 * values; structure labels carry `<em>`, `<sub>`, `<sup>`, `<span>` and escaped
 * `&lt;` / `&amp;`. Tags go before references are decoded, so an escaped `&lt;10`
 * survives as the text `<10` rather than being read as the start of a tag. An
 * unknown name is left as written.
 *
 * A tag opens as HTML opens one — `<` then a letter, `/`, `!`, or `?` — and never
 * spans another `<`, so a stray `<` stays text and a run of openers with no `>`
 * is scanned once rather than rescanned to the end from each.
 */
function plainText(text: string): string {
  return decodeCharacterReferences(text.replace(/<[A-Za-z/!?][^<>]*>/g, ''))
    .replace(/\s+/g, ' ')
    .trim();
}

/** First value that survives tag-stripping, or null when every candidate is empty. */
function firstHeading(...candidates: (string | null | undefined)[]): string | null {
  for (const candidate of candidates) {
    const cleaned = plainText(candidate ?? '');
    if (cleaned) return cleaned;
  }
  return null;
}

/** Only appendices can be cited without a part. A dotless section cannot supply it. */
function requirePart(part: string | null): string {
  if (!part) {
    throw serviceUnavailable('eCFR omitted the part needed to cite a result.', {
      reason: 'upstream_unavailable',
    });
  }
  return part;
}

function normalizeSearchHit(r: RawEcfrSearchResult): EcfrSearchHit {
  const h = r.hierarchy ?? {};
  const labels = r.hierarchy_headings ?? {};
  const names = r.headings ?? {};
  const title = typeof h.title === 'number' ? h.title : Number.parseInt(String(h.title ?? '0'), 10);
  const part = h.part || null;
  const section = h.section ?? null;
  const appendix = h.appendix ?? null;

  const pathSegments: string[] = [];
  if (h.title) pathSegments.push(`Title ${h.title}`);
  for (const level of [labels.chapter, labels.subchapter]) {
    const label = plainText(level ?? '');
    if (label) pathSegments.push(label);
  }
  // The part is the one level whose number tells a reader nothing and whose name
  // decides whether a hit is worth opening, so it carries both. The other levels
  // stay bare: chapter and subchapter numbers are not caller-supplied anywhere,
  // and naming every level runs the path past 300 characters per hit.
  const partLabel = plainText(labels.part ?? '');
  if (part && partLabel) {
    const partName = plainText(names.part ?? '');
    pathSegments.push(partName ? `${partLabel} — ${partName}` : partLabel);
  }
  if (section) pathSegments.push(`§ ${section}`);
  else if (appendix) pathSegments.push(plainText(appendix));

  // `headings` names the node ("Ambient air quality monitoring requirements.");
  // `hierarchy_headings` only labels it ("§ 51.190"), which `cfrCite` already
  // says. Take the name at the most specific level present, and fall back to the
  // structural label only when eCFR omits the name.
  const heading =
    firstHeading(
      names.section,
      names.appendix,
      names.part,
      labels.section,
      labels.appendix,
      labels.part,
    ) ?? '(untitled)';
  // An appendix hit used to cite its parent part, which reads as an invitation
  // to fetch a part whose sections do not contain the matched text. It cites
  // itself now, in the same form the appendix read path takes.
  const resolvedTitle = Number.isNaN(title) ? 0 : title;
  const cfrCite = section
    ? sectionCite(resolvedTitle, requirePart(part), section)
    : appendix
      ? appendixCite(plainText(appendix), resolvedTitle)
      : `${resolvedTitle} CFR ${requirePart(part)}`;

  return {
    title: resolvedTitle,
    part,
    section,
    appendix: appendix ? plainText(appendix) : null,
    heading,
    hierarchyPath: pathSegments.join(' › '),
    excerpt: plainText(r.full_text_excerpt ?? ''),
    cfrCite,
  };
}

/** Today's date as YYYY-MM-DD (UTC). */
function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * A versions row as a caller reads it. The cite is the one a structure node of
 * the same identifier carries, so it round-trips into the read tool; eCFR's
 * `name` pads the section number with runs of spaces, which plain text collapses.
 */
function normalizeVersion(row: RawEcfrVersion, title: number): EcfrVersion {
  const part = row.part || null;
  return {
    type: row.type,
    identifier: row.identifier,
    heading: plainText(row.name),
    part,
    subpart: row.subpart ?? null,
    cfrCite:
      row.type === 'appendix'
        ? appendixCite(row.identifier, title)
        : sectionCite(title, requirePart(part), row.identifier),
    date: row.date,
    issueDate: row.issue_date,
    substantive: row.substantive,
    removed: row.removed,
  };
}

// --- Init/accessor pattern ---

let _service: EcfrService | undefined;

export function initEcfrService(config: AppConfig, storage: StorageService): void {
  _service = new EcfrService(config, storage);
}

export function getEcfrService(): EcfrService {
  if (!_service) {
    throw new Error('EcfrService not initialized — call initEcfrService() in setup()');
  }
  return _service;
}
