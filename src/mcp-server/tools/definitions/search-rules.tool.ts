/**
 * @fileoverview regulations_search_rules — the 80% entry point. Searches the
 * Federal Register for proposed rules, final rules, notices, and presidential
 * documents, filterable by agency, document type, date range, topic, CFR title
 * and part, printed docket number, RIN, significance, effective date, and the
 * presidential-document identifiers, ranked by relevance or date; or
 * resolves a page cite and its date to the documents printed on that page.
 * Keyless (Federal Register API).
 * @module mcp-server/tools/definitions/search-rules.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { normalizePart } from '@/services/ecfr/cite.js';
import { getFederalRegisterService } from '@/services/federal-register/federal-register-service.js';
import {
  type AgencyResolution,
  FR_FACETS,
  FR_MAX_ITEMS,
  type FrCitationResponse,
  type FrSearchParams,
  type FrSearchResult,
  PRESIDENTIAL_DOCUMENT_TYPES,
} from '@/services/federal-register/types.js';
import { normalizeInputs } from '@/services/printed-inputs.js';
import { agencyNotice } from './agency-notice.js';
import { isoDate } from './date-input.js';
import { documentTreatmentFields, formatDocumentTreatment } from './document-treatment.js';
import {
  escapePipes,
  formatAgencies,
  formatCommentPeriod,
  formatCount,
  formatPresidential,
  formatPrintedPages,
  formatSignificant,
} from './format-utils.js';
import { FIRST_FR_API_VOLUME, frCitation, parseFrCitation } from './fr-citation.js';
import { federalRegisterPageCeiling, pageSpan } from './paging.js';
import { presidentialSchema } from './presidential-schema.js';
import { clampSize, joinNotices, perPageInput, type SizeLimit } from './size-limit.js';

/** Server page sizes for ordinary and local citation searches. */
const PER_PAGE: SizeLimit = { name: 'per_page', min: 2, max: 500, default: 20 };

/** What narrows a search, apart from its order and paging. */
type SearchFilters = Omit<FrSearchParams, 'order' | 'page' | 'perPage'>;

/** The filters a search sent, by the parameter names the caller used. */
function describeFilters(f: SearchFilters): string[] {
  return [
    f.query && `query "${f.query}"`,
    f.types && `type ${f.types.join('/')}`,
    f.agencies && `agencies ${f.agencies.join(', ')}`,
    f.publishedAfter && `published_after ${f.publishedAfter}`,
    f.publishedBefore && `published_before ${f.publishedBefore}`,
    f.cfrTitle !== undefined && `cfr_title ${f.cfrTitle}`,
    f.cfrPart && `cfr_part ${f.cfrPart}`,
    f.docketId && `docket_id ${f.docketId}`,
    f.rin && `rin ${f.rin}`,
    f.executiveOrderNumber !== undefined && `executive_order_number ${f.executiveOrderNumber}`,
    f.presidentialDocumentTypes &&
      `presidential_document_type ${f.presidentialDocumentTypes.join('/')}`,
    f.president && `president ${f.president}`,
    f.signedAfter && `signed_after ${f.signedAfter}`,
    f.signedBefore && `signed_before ${f.signedBefore}`,
    f.significant !== undefined && `significant ${f.significant}`,
    f.effectiveAfter && `effective_after ${f.effectiveAfter}`,
    f.effectiveBefore && `effective_before ${f.effectiveBefore}`,
  ].filter((part): part is string => typeof part === 'string');
}

/** Presidential-only filters the caller set, by parameter name. */
function presidentialFilters(f: SearchFilters): string[] {
  return [
    f.executiveOrderNumber !== undefined && 'executive_order_number',
    f.presidentialDocumentTypes && 'presidential_document_type',
    f.president && 'president',
    f.signedAfter && 'signed_after',
    f.signedBefore && 'signed_before',
  ].filter((part): part is string => typeof part === 'string');
}

/**
 * Why a filter combination can only answer empty, or undefined when it can
 * match: a presidential filter with a type that leaves out PRESDOCU, or
 * significant scoped to presidential documents, which carry no determination.
 */
function typeConflict(f: SearchFilters): string | undefined {
  const presidential = presidentialFilters(f);
  const types = f.types;
  if (presidential.length && types && !types.includes('PRESDOCU')) {
    return `The presidential filters (${presidential.join(', ')}) match only presidential documents, but type ${types.join('/')} leaves out PRESDOCU.`;
  }
  if (f.significant === undefined) return;
  if (types?.every((t) => t === 'PRESDOCU')) {
    return 'significant matches only documents with a significance determination, and the Federal Register records none on presidential documents (type PRESDOCU).';
  }
  return presidential.length
    ? `significant matches only documents with a significance determination, but the presidential filters (${presidential.join(', ')}) limit the search to presidential documents, which carry none.`
    : undefined;
}

/** The empty-result notice, naming every filter that narrowed the search. */
function emptyNotice(f: SearchFilters): string {
  const active = describeFilters(f);
  const idHint =
    f.docketId || f.rin
      ? " docket_id and rin match a complete docket number or RIN, and docket_id takes the numbers the Federal Register prints (a result's docketIds), which are not always Regulations.gov docket IDs."
      : '';
  return `No Federal Register documents matched${active.length ? ` ${active.join(', ')}` : ''}. Broaden or drop a filter, or widen the date range.${idHint}`;
}

/**
 * Why no document on the cited day is printed on the cited page: the day had
 * no documents, its documents carry no page ranges (most of 1994), or the page
 * falls outside — or between — the ranges it has.
 */
function citationNotice(
  cite: string,
  date: string,
  page: number,
  day: FrCitationResponse,
  filters: SearchFilters,
): string {
  const active = describeFilters(filters);
  const matching = active.length ? ` matching ${active.join(', ')}` : '';
  if (day.dayCount === 0) {
    return `No Federal Register documents were published on ${date}${matching}. Check citation_date against the date the source note prints beside ${cite}.`;
  }
  if (day.firstPage === null || day.lastPage === null) {
    return `The Federal Register records no page ranges for the ${day.dayCount} documents published on ${date}${matching}, so ${cite} cannot be matched to one (most of volume 59 has none). List that day with published_after and published_before both ${date} instead of citation.`;
  }
  const unpaged =
    day.dayCount > day.pagedCount
      ? ` (${day.dayCount - day.pagedCount} more carry no page range)`
      : '';
  const span = `No document published on ${date}${matching} spans ${cite}: that day's ${day.pagedCount} documents run pages ${day.firstPage}–${day.lastPage}${unpaged}`;
  return page >= day.firstPage && page <= day.lastPage
    ? `${span}, and page ${page} lies between two of them.`
    : `${span}. Check the page and date against the source note.`;
}

export const searchRulesTool = tool('regulations_search_rules', {
  title: 'regulations_search_rules',
  description:
    'Search the Federal Register — the daily journal of US proposed rules, final rules, notices, and presidential documents (1994–present) — filtering by full-text query, document type, agency slug, publication date range, affected CFR title and part, printed docket number, RIN, EO 12866 significance, effective date range, and for presidential documents the executive order number, subtype, president, and signing date range, all combined. A page cite from a CFR source note ("89 FR 49102", with its date) resolves to the documents printed on that page. The primary discovery entry point: results carry the document number (open with regulations_get_document), its citation and page range, each issuing agency with its filterable slug, printed docket numbers, Regulations.gov docket and document IDs, comment count and comment URL, whether the comment period is open, RINs, significance, presidential-document identifiers, disposition notes, correction links, and affected CFR parts that chain into the comment and codified-text tools. A query ranks by relevance unless order says otherwise; filter-only browsing lists newest first. The Federal Register stops counting at 10,000 and requires page × applied per_page ≤ 10,000. Narrow larger searches with published_after/published_before.',
  annotations: { readOnlyHint: true, openWorldHint: true },
  input: z.object({
    facet: z
      .enum(FR_FACETS)
      .optional()
      .describe(
        'Return counts only. Agency and topic buckets can overlap or omit matches. Type omits uncategorized documents. Period totals cover all matches. Ignores page, per_page and order. Incompatible with citation.',
      ),
    query: z
      .string()
      .optional()
      .describe(
        'Full-text search across document title and body. Omit to browse by filters alone (e.g. all EPA proposed rules in a date range).',
      ),
    type: z
      .array(z.enum(['PRORULE', 'RULE', 'NOTICE', 'PRESDOCU']))
      .optional()
      .describe(
        'Document types to include. PRORULE=Proposed Rule, RULE=Final Rule, NOTICE=Notice, PRESDOCU=Presidential Document. Omit for all types.',
      ),
    agencies: z
      .array(z.string())
      .optional()
      .describe(
        'Federal Register agency slugs such as "environmental-protection-agency". By default, catalog names, unique variants such as "Department of Energy" (including optional country prefixes and "&" for "and"), and acronyms such as "EPA" also resolve case-insensitively. A shared acronym resolves only when it has a sole top-level match. If a value fails, use agencies[].slug from a result. One unrecognized value fails the whole request.',
      ),
    published_after: z
      .union([z.literal(''), isoDate()])
      .optional()
      .describe(
        'Earliest publication date, ISO 8601 (YYYY-MM-DD), a real calendar day. Combine with published_before to window large result sets — the Federal Register only serves pages ending within the first 10,000 matches.',
      ),
    published_before: z
      .union([z.literal(''), isoDate()])
      .optional()
      .describe('Latest publication date, ISO 8601 (YYYY-MM-DD), a real calendar day.'),
    cfr_title: z
      .number()
      .int()
      .min(1)
      .max(50)
      .optional()
      .describe(
        'Only documents whose affected CFR parts (cfrReferences) fall in this title (1–50) — such as the title regulations_get_cfr_section just read. Alone it filters to the title; with cfr_part, to that part.',
      ),
    cfr_part: z
      .string()
      .optional()
      .describe(
        'Only documents whose cfrReferences list this part of cfr_title: a part number ("141") or a range ("140-143"), such as the part regulations_get_cfr_section just read; a "Part" or "pt." prefix is dropped. Requires cfr_title. A part with a letter in it ("1203a") cannot be filtered on. Unlike a query of "40 CFR 141", which matches documents that mention the part, this matches the documents whose CFR references list it.',
      ),
    docket_id: z
      .string()
      .optional()
      .describe(
        'Only documents carrying this docket number as the Federal Register prints it — a docketIds entry from a result here or from regulations_get_document, with or without a wrapper such as "Docket No.". A leading docket label is removed only for a single ID with a letter and hyphen. Lists a docket\'s Federal Register documents with no REGULATIONS_GOV_API_KEY. A Regulations.gov docket ID matches only where the Federal Register prints it. Pass the complete number: a fragment ("FAA-2026") matches every docket that contains it.',
      ),
    rin: z
      .string()
      .optional()
      .describe(
        'Only documents carrying this Regulation Identifier Number — a regulationIdNumbers entry such as "2040-AG18", which follows one rulemaking from proposal to final rule. A leading "RIN" label is removed from a complete number. Pass the complete RIN: a fragment ("2040") matches every RIN that contains it.',
      ),
    executive_order_number: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        'Only the executive order with this number (14192), as presidential.number on a result carries it. A full-text query on the number instead matches every document that cites the order.',
      ),
    presidential_document_type: z
      .array(z.enum(PRESIDENTIAL_DOCUMENT_TYPES))
      .optional()
      .describe(
        'Only presidential documents of these subtypes. notice is a presidential notice, not type NOTICE.',
      ),
    president: z
      .string()
      .optional()
      .describe(
        'Only presidential documents issued by this president, by slug: william-j-clinton, george-w-bush, barack-obama, donald-trump, joe-biden (presidential.president.slug on a result). An unknown slug fails the request.',
      ),
    signed_after: z
      .union([z.literal(''), isoDate()])
      .optional()
      .describe(
        'Earliest signing date of a presidential document (YYYY-MM-DD). Signing precedes publication by days to weeks, so this window differs from published_after/published_before.',
      ),
    signed_before: z
      .union([z.literal(''), isoDate()])
      .optional()
      .describe('Latest signing date of a presidential document (YYYY-MM-DD).'),
    significant: z
      .boolean()
      .optional()
      .describe(
        'Pass true for documents flagged significant under EO 12866 or false for those flagged not significant. Documents with no determination match neither, including all presidential documents, most notices and some rules.',
      ),
    effective_after: z
      .union([z.literal(''), isoDate()])
      .optional()
      .describe('Earliest effective date (YYYY-MM-DD) — documents taking effect on or after it.'),
    effective_before: z
      .union([z.literal(''), isoDate()])
      .optional()
      .describe('Latest effective date (YYYY-MM-DD).'),
    citation: z
      .union([z.literal(''), frCitation()])
      .optional()
      .describe(
        'A Federal Register page cite, "89 FR 49102" (volume FR page) — such as one from the source note that ends a regulations_get_cfr_section bodyText. Returns the documents printed on that page, usually one and sometimes a few sharing it, ordered by start page. Requires citation_date and replaces published_after/published_before. Volume 59 (1994) onward.',
      ),
    citation_date: z
      .union([z.literal(''), isoDate()])
      .optional()
      .describe(
        'The publication date printed beside the cite in the source note (YYYY-MM-DD) — "89 FR 49102, June 11, 2024" is 2024-06-11. Required with citation; its year is the volume + 1935.',
      ),
    order: z
      .enum(['relevance', 'newest', 'oldest'])
      .optional()
      .describe(
        'Result order. Defaults to relevance with a query, newest without one. relevance without a query falls back to newest first; oldest lists the earliest publications first. Ignored with citation, whose matches come in page order.',
      ),
    per_page: perPageInput(PER_PAGE, (bounds) => `Results per page (${bounds}).`),
    page: z
      .number()
      .int()
      .min(1)
      .optional()
      .default(1)
      .describe(
        'Page number (default 1). Outside citation lookups the last possible page is floor(10,000 / applied per_page), or 500 at the default size. Follow nextPage through totalPages. Narrow with published_after/published_before to reach later matches.',
      ),
  }),
  inputAliases: { limit: 'per_page', agency: 'agencies', document_type: 'type' },
  output: z.object({
    facets: z
      .array(
        z
          .object({
            key: z.string().describe('Facet identifier, agency slug or period start date.'),
            name: z.string().describe('Federal Register bucket label.'),
            count: z.number().describe('Matching documents in this bucket.'),
          })
          .describe('One Federal Register facet bucket.'),
      )
      .optional()
      .describe('Buckets for the requested facet. Zero-count periods are omitted.'),
    results: z
      .array(
        z
          .object({
            documentNumber: z
              .string()
              .describe('Federal Register document number — chains into regulations_get_document.'),
            title: z.string().describe('Document title.'),
            type: z
              .string()
              .describe('Document type: Proposed Rule, Rule, Notice, or Presidential Document.'),
            abstract: z
              .string()
              .nullable()
              .describe('Abstract summary with _x subscripts and ^x superscripts, or null.'),
            publicationDate: z.string().describe('Publication date (ISO 8601).'),
            citation: z
              .string()
              .nullable()
              .describe(
                'Where the document starts in the Federal Register ("89 FR 49101"); null when none is recorded, as for most of 1994.',
              ),
            startPage: z
              .number()
              .nullable()
              .describe(
                'First Federal Register page the document is printed on; null when unrecorded.',
              ),
            endPage: z
              .number()
              .nullable()
              .describe(
                'Last Federal Register page the document is printed on; null when unrecorded.',
              ),
            agencies: z
              .array(
                z
                  .object({
                    name: z.string().describe('Agency name.'),
                    slug: z
                      .string()
                      .nullable()
                      .describe(
                        'Federal Register agency slug for the agencies filter, or null when the Federal Register supplies only the name.',
                      ),
                  })
                  .describe('One issuing agency.'),
              )
              .describe('Issuing agencies.'),
            docketIds: z
              .array(z.string())
              .describe(
                'Docket numbers as the Federal Register prints them — an agency\'s own number ("REG-101355-26"), or an ID inside a wrapper ("Docket No. FAA-2026-8449"). Pass one back as the docket_id filter. Not always a Regulations.gov ID: for regulations_get_docket / regulations_find_comments use regulationsGovDocketId.',
              ),
            regulationsGovDocketId: z
              .string()
              .nullable()
              .describe(
                "Regulations.gov docket ID — chains into regulations_get_docket / regulations_find_comments(docket_id). Null when the Federal Register supplies none. An <AGENCY>_FRDOC_0001 docket (EPA_FRDOC_0001 holds thousands of documents) is Regulations.gov's catch-all for Federal Register documents outside a rulemaking docket, so this document's comments come from regulationsGovDocumentId instead.",
              ),
            regulationsGovDocumentId: z
              .string()
              .nullable()
              .describe(
                'Regulations.gov document ID — pass as document_object_id to regulations_find_comments for the comments filed on this document. Null when absent.',
              ),
            commentCountCheckedAt: z
              .string()
              .nullable()
              .describe(
                'ISO 8601 time the Federal Register checked Regulations.gov, or null when unknown.',
              ),
            commentCount: z
              .number()
              .nullable()
              .describe(
                'Comments Regulations.gov received on this document as of commentCountCheckedAt, as the Federal Register reports it; null when the count is unavailable. Can exceed the comment records regulations_find_comments lists.',
              ),
            commentUrl: z
              .string()
              .nullable()
              .describe(
                'Regulations.gov page for submitting a comment on this document, as the Federal Register lists it. Null when it lists none, as it usually stops doing once the comment period closes.',
              ),
            regulationIdNumbers: z
              .array(z.string())
              .describe('Regulation Identifier Number(s) (RIN).'),
            cfrReferences: z
              .array(
                z
                  .object({
                    title: z.number().describe('CFR title number.'),
                    part: z.string().describe('CFR part.'),
                  })
                  .describe('A single affected CFR title + part.'),
              )
              .describe('Affected CFR parts — chain into regulations_get_cfr_section.'),
            commentsCloseOn: z
              .string()
              .nullable()
              .describe(
                'Last day of the comment period this document printed (ISO 8601), inclusive, in Eastern time; null when it prints none. A later extension published as its own document is not reflected here.',
              ),
            commentPeriodOpen: z
              .boolean()
              .nullable()
              .describe(
                'Whether that comment period is open today: true through 11:59 PM Eastern on commentsCloseOn, false after it, null when commentsCloseOn is null.',
              ),
            effectiveOn: z.string().nullable().describe('Effective date (ISO 8601), or null.'),
            significant: z
              .boolean()
              .nullable()
              .describe(
                'Whether the Federal Register flags the document significant under EO 12866. A null means no determination is recorded, as for all presidential documents, most notices and some rules.',
              ),
            presidential: presidentialSchema(),
            ...documentTreatmentFields(),
            htmlUrl: z.string().describe('Federal Register web URL for the document.'),
          })
          .describe('One matching Federal Register document.'),
      )
      .describe('Matching Federal Register documents (this page).'),
  }),
  enrichment: {
    totalCount: z
      .number()
      .describe(
        'Matches before pagination. Facet totals include all periods. For ordinary searches the Federal Register stops counting at 10,000, so 10,000 means at least that many.',
      ),
    totalPages: z
      .number()
      .describe(
        'Reachable pages at this per_page, at most floor(10,000 / applied per_page) outside local citation lookups. Zero for facets or when nothing matched.',
      ),
    nextPage: z
      .number()
      .optional()
      .describe('Page to request next — present only when a later page holds matches.'),
    truncated: z
      .boolean()
      .optional()
      .describe(
        'True on every page when the count reaches the 10,000 reporting limit or exceeds what the reachable pages hold.',
      ),
    shown: z.number().optional().describe('Results returned on this page.'),
    cap: z
      .number()
      .optional()
      .describe(
        'Maximum reachable matches at this page size (floor(10,000 / applied per_page) × applied per_page). Set with truncated.',
      ),
    notice: z
      .string()
      .optional()
      .describe(
        'Agency filter rewrites and guidance when per_page was above its ceiling, nothing matched, the page is past the end, or matches lie beyond the last page.',
      ),
  },
  enrichmentTrailer: {
    notice: { render: (value) => (value === undefined ? '' : `> ${escapeMarkdownInline(value)}`) },
    totalPages: { label: 'Total pages' },
    nextPage: { label: 'Next page' },
  },
  errors: [
    {
      reason: 'facet_with_citation',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A facet was combined with a printed citation.',
      recovery:
        'Drop facet to look up the cited page or drop citation and citation_date to count matches.',
    },
    {
      reason: 'page_out_of_window',
      code: JsonRpcErrorCode.ValidationError,
      when: 'An ordinary search requests a page ending beyond the first 10,000 items.',
      recovery:
        'Use the last page named in the error or an earlier page, or narrow with published_after and published_before and restart at page 1.',
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Federal Register returned a 5xx, timed out, or served an HTML error page.',
      recovery: 'Retry after a brief wait; the Federal Register API may be momentarily down.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_filter',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The Federal Register rejected a filter value or an agency acronym matched multiple agencies without a unique top-level match.',
      recovery:
        'Correct the parameter the message names: agencies takes Federal Register slugs in lowercase kebab-case (e.g. "environmental-protection-agency"; read one off agencies[].slug in a result), president takes a slug such as "donald-trump", dates must be real YYYY-MM-DD days, and cfr_part takes a part number or a range such as "140-143".',
      severity: 'notice',
      thrownBy: 'service',
    },
    {
      reason: 'type_conflict',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A presidential filter (executive_order_number, presidential_document_type, president, signed_after/signed_before) was combined with a type that leaves out PRESDOCU, or significant with a search limited to presidential documents, which carry no significance determination.',
      recovery:
        'Add PRESDOCU to type (or omit type) for the presidential filters; drop significant when searching presidential documents.',
    },
    {
      reason: 'date_range_inverted',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The start of a date range is later than its end.',
      recovery:
        'Swap the two dates so the start falls on or before the end; passing the same date for both selects that single day.',
    },
    {
      reason: 'title_required_for_part',
      code: JsonRpcErrorCode.ValidationError,
      when: 'cfr_part was given with no cfr_title. Part numbers repeat across titles, and the Federal Register rejects a part filter that names no title.',
      recovery:
        'Add the title the part belongs to (e.g. cfr_title 40 with cfr_part 141), or drop cfr_part to search every title.',
    },
    {
      reason: 'citation_incomplete',
      code: JsonRpcErrorCode.ValidationError,
      when: 'citation or citation_date was given without the other, or together with published_after/published_before.',
      recovery:
        'Pass citation ("89 FR 49102") and citation_date (the date the source note prints beside it, e.g. 2024-06-11) together, and drop published_after and published_before, which a cite replaces.',
    },
    {
      reason: 'citation_out_of_range',
      code: JsonRpcErrorCode.ValidationError,
      when: "The cite's volume predates the Federal Register API (before volume 59, 1994), or citation_date falls in a different year from the volume.",
      recovery:
        'Pair the cite with the date its source note prints beside it: volume N is published in year N + 1935 (89 FR is 2024). Cites before volume 59 (1994) predate the Federal Register API and cannot be resolved.',
    },
  ],

  async handler(raw, ctx) {
    const { input, labelNotice } = normalizeInputs(raw, ctx);
    const publishedAfter = input.published_after || undefined;
    const publishedBefore = input.published_before || undefined;
    // The schema pattern guarantees a non-empty citation parses.
    const citation = input.citation ? parseFrCitation(input.citation) : null;
    const citationDate = input.citation_date || undefined;
    if (input.facet && citation)
      throw ctx.fail('facet_with_citation', 'Facets cannot count a locally matched citation page.');
    if (citation || citationDate) {
      if (!citation || !citationDate || publishedAfter || publishedBefore) {
        throw ctx.fail(
          'citation_incomplete',
          !citation
            ? 'citation_date names the day a cite was published, but no citation was given.'
            : !citationDate
              ? `citation ${input.citation?.trim()} needs citation_date, the publication date its source note prints beside it.`
              : 'A cite resolves on its own publication day (citation_date), so published_after and published_before do not apply.',
        );
      }
      const year = citation.volume + 1935;
      if (citation.volume < FIRST_FR_API_VOLUME || citationDate.slice(0, 4) !== String(year)) {
        throw ctx.fail(
          'citation_out_of_range',
          citation.volume < FIRST_FR_API_VOLUME
            ? `Volume ${citation.volume} (${year}) predates the Federal Register API, which starts at volume ${FIRST_FR_API_VOLUME} (1994).`
            : `Volume ${citation.volume} was published in ${year}, but citation_date ${citationDate} is in ${citationDate.slice(0, 4)}.`,
        );
      }
    }
    const signedAfter = input.signed_after || undefined;
    const signedBefore = input.signed_before || undefined;
    const effectiveAfter = input.effective_after || undefined;
    const effectiveBefore = input.effective_before || undefined;
    // An inverted window can only answer empty; it reads as "nothing matched".
    for (const [afterName, after, beforeName, before] of [
      ['published_after', publishedAfter, 'published_before', publishedBefore],
      ['signed_after', signedAfter, 'signed_before', signedBefore],
      ['effective_after', effectiveAfter, 'effective_before', effectiveBefore],
    ] as const) {
      if (after && before && after > before) {
        throw ctx.fail(
          'date_range_inverted',
          `${afterName} (${after}) is later than ${beforeName} (${before}), so no document can fall in the window.`,
        );
      }
    }

    const cfrPart = normalizePart(input.cfr_part);
    if (cfrPart && input.cfr_title === undefined) {
      throw ctx.fail(
        'title_required_for_part',
        `cfr_part ${cfrPart} names no cfr_title, and part numbers repeat across titles.`,
      );
    }

    const query = input.query || undefined;
    const filters = {
      query,
      types: input.type?.length ? input.type : undefined,
      agencies: input.agencies?.length ? input.agencies : undefined,
      cfrTitle: input.cfr_title,
      cfrPart,
      docketId: input.docket_id?.trim() || undefined,
      rin: input.rin?.trim() || undefined,
      executiveOrderNumber: input.executive_order_number,
      presidentialDocumentTypes: input.presidential_document_type?.length
        ? input.presidential_document_type
        : undefined,
      president: input.president?.trim() || undefined,
      signedAfter,
      signedBefore,
      significant: input.significant,
      effectiveAfter,
      effectiveBefore,
    };
    // Each conflicting combination answers 0 upstream; refuse it before the request.
    const conflict = typeConflict(filters);
    if (conflict) throw ctx.fail('type_conflict', conflict);

    const size = clampSize(input.per_page, PER_PAGE, 'regulations_search_rules', ctx);
    const perPage = size.value;
    const ceiling = federalRegisterPageCeiling(perPage);
    if (!input.facet && !citation && input.page > ceiling) {
      throw ctx.fail(
        'page_out_of_window',
        `Page ${input.page} exceeds the Federal Register window. At applied per_page ${perPage}, the last page is ${ceiling}.`,
      );
    }
    const service = getFederalRegisterService();
    let total: number;
    let results: FrSearchResult[];
    let noMatch: string;
    let agencyRewrites: AgencyResolution['agencyRewrites'];
    if (citation && citationDate) {
      // A page holds a handful of documents at most; they are paged here.
      const day = await service.searchCitation(
        { ...filters, publicationDate: citationDate, frPage: citation.page },
        ctx,
      );
      const start = (input.page - 1) * perPage;
      total = day.results.length;
      agencyRewrites = day.agencyRewrites;
      results = day.results.slice(start, start + perPage);
      const cite = `${citation.volume} FR ${citation.page}`;
      noMatch = citationNotice(cite, citationDate, citation.page, day, filters);
    } else {
      const found = await service.search(
        {
          ...filters,
          facet: input.facet,
          publishedAfter,
          publishedBefore,
          order: input.order ?? (query ? 'relevance' : 'newest'),
          perPage,
          page: input.page,
        },
        ctx,
      );
      total = found.totalCount;
      agencyRewrites = found.agencyRewrites;
      results = found.results;
      noMatch = emptyNotice({ ...filters, publishedAfter, publishedBefore });
      if (found.facets) {
        ctx.enrich.total(total);
        ctx.enrich({ totalPages: 0 });
        ctx.enrich.notice(
          joinNotices(
            'Facet counts ignore page, per_page and order.',
            total === 0 ? noMatch : undefined,
            labelNotice,
            agencyNotice(agencyRewrites, 'regulations_search_rules', ctx),
          ),
        );
        return { results, facets: found.facets };
      }
    }

    const span = pageSpan({
      total,
      perPage,
      page: input.page,
      ceiling: citation ? Math.ceil(total / perPage) : ceiling,
    });
    ctx.enrich.total(total);
    ctx.enrich({
      totalPages: span.totalPages,
      ...(span.nextPage !== undefined && { nextPage: span.nextPage }),
    });

    const rewriteNotice = joinNotices(
      labelNotice,
      agencyNotice(agencyRewrites, 'regulations_search_rules', ctx),
    );
    if (total === 0) {
      ctx.enrich.notice(joinNotices(size.notice, noMatch, rewriteNotice));
    } else if (span.pastEnd) {
      ctx.enrich.notice(
        joinNotices(
          size.notice,
          `Page ${input.page} is past the end: ${formatCount(total)} documents matched, so the last page is ${span.totalPages} at per_page ${perPage}.`,
          rewriteNotice,
        ),
      );
    } else if (span.truncated || (!citation && total >= FR_MAX_ITEMS)) {
      const matched =
        total >= FR_MAX_ITEMS
          ? `At least ${formatCount(FR_MAX_ITEMS)} documents matched (the Federal Register stops counting at ${formatCount(FR_MAX_ITEMS)}).`
          : `${formatCount(total)} documents matched.`;
      const guidance = joinNotices(
        size.notice,
        `${matched} At per_page ${perPage}, the Federal Register serves ${ceiling} pages covering the first ${formatCount(span.reachable)} matches.`,
        'Narrow with published_after / published_before (or type, agencies, query, cfr_title / cfr_part, docket_id, rin, significant, effective_after / effective_before; for presidential documents, president, presidential_document_type, signed_after / signed_before) to check for further matches.',
        rewriteNotice,
      );
      ctx.enrich.truncated({ shown: results.length, cap: span.reachable, guidance });
    } else if (rewriteNotice) {
      ctx.enrich.notice(joinNotices(size.notice, rewriteNotice));
    }

    return { results };
  },

  format: (result) => {
    const lines: string[] = [];
    if (result.facets) {
      lines.push('| Key | Name | Count |', '|---|---|---|');
      for (const row of result.facets)
        lines.push(
          `| ${escapePipes(row.key)} | ${escapePipes(row.name)} | ${formatCount(row.count)} |`,
        );
      if (!result.results.length) return [{ type: 'text', text: lines.join('\n') }];
      lines.push('');
    }
    lines.push(
      '| FR Number | Type | Title | Agency | Published | Comments Close |',
      '|---|---|---|---|---|---|',
    );
    for (const r of result.results) {
      const cite = r.cfrReferences.map((c) => `${c.title} CFR ${c.part}`).join(', ');
      lines.push(
        `| ${r.documentNumber} | ${r.type} | ${escapePipes(r.title)} | ${escapePipes(formatAgencies(r.agencies))} | ${r.publicationDate} | ${formatCommentPeriod(r.commentsCloseOn, r.commentPeriodOpen)} |`,
      );
      const tail: string[] = [];
      const printed = formatPrintedPages(r);
      if (printed) tail.push(`citation: ${printed}`);
      if (r.docketIds.length) tail.push(`printed dockets: ${r.docketIds.join('; ')}`);
      if (r.regulationsGovDocketId) {
        tail.push(`Regulations.gov docket: ${r.regulationsGovDocketId}`);
      }
      if (r.regulationsGovDocumentId) {
        tail.push(`Regulations.gov document: ${r.regulationsGovDocumentId}`);
      }
      if (r.commentCount !== null) tail.push(`comments: ${r.commentCount}`);
      if (r.commentCountCheckedAt) tail.push(`count checked: ${r.commentCountCheckedAt}`);
      if (cite) tail.push(`CFR: ${cite}`);
      if (r.regulationIdNumbers.length) tail.push(`RIN: ${r.regulationIdNumbers.join(', ')}`);
      if (r.presidential) tail.push(`presidential: ${formatPresidential(r.presidential)}`);
      const significance = formatSignificant(r.significant);
      if (significance) tail.push(significance);
      if (r.abstract) tail.push(`abstract: ${r.abstract}`);
      if (r.effectiveOn) tail.push(`effective: ${r.effectiveOn}`);
      const commentLink = r.commentUrl
        ? ` · comment at: ${markdownLink(r.commentUrl, r.commentUrl)}`
        : '';
      const metadata = [escapePipes(tail.join(' · ')), ...formatDocumentTreatment(r)].filter(
        Boolean,
      );
      lines.push(
        `| | | ${metadata.join(' · ')}${commentLink} · ${markdownLink(r.htmlUrl, r.htmlUrl)} | | | |`,
      );
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
