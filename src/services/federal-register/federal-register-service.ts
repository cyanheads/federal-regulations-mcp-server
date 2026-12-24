/**
 * @fileoverview FederalRegisterService — keyless client for the Federal Register
 * API v1 (federalregister.gov/api/v1). Backs document search (and resolving a
 * page cite on its publication day), single-document fetch (with the
 * cross-source docket/CFR handles), open-comment-window and public-inspection
 * listings, and decorative pending-part-rules lookups for CFR reads. Each
 * method runs the full fetch + parse pipeline through `runUpstream`, which
 * bounds every attempt by the request's shared budget and retries inside
 * it; `fetchWithTimeout` throws a classified `McpError` on a non-OK response, the
 * response parser detects HTML error pages and re-throws them as transient, and
 * `rethrowTransportFailure` re-codes the 5xx statuses the status→code map calls
 * `InternalError`. A transport failure that survives retry leaves as
 * `upstream_unavailable`; a 404 on a document lookup leaves as `not_found`; a
 * 400 naming the filters it rejected leaves as `invalid_filter`.
 * @module services/federal-register/federal-register-service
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
import { decodeNumericReference } from '@/services/character-references.js';
import { fieldErrors } from '@/services/field-errors.js';
import { requestBudget } from '@/services/request-budget.js';
import { type TextWindow, windowText } from '@/services/text-window.js';
import { rethrowTransportFailure, runUpstream } from '@/services/upstream-failure.js';
import { AgencyResolver } from './agency-resolver.js';
import { commentPeriodOpen, easternToday } from './comment-period.js';
import { FR_DOCUMENT_NUMBER_PATTERN, normalizeFrDocumentNumber } from './document-number.js';
import { renderGpoText } from './gpo-text.js';
import type {
  CfrReference,
  FrAgency,
  FrCitationParams,
  FrCitationResponse,
  FrDocumentClass,
  FrDocumentDetail,
  FrDocumentLink,
  FrDocumentTreatment,
  FrFacet,
  FrFilters,
  FrPrintedPages,
  FrPublicInspectionDocument,
  FrPublicInspectionParams,
  FrPublicInspectionResponse,
  FrSearchParams,
  FrSearchResponse,
  FrSearchResult,
  OpenCommentRule,
  OpenCommentsParams,
  OpenCommentsResponse,
  PendingPartRule,
  PendingPartRulesResult,
  RawFrDocument,
  RawFrPublicInspectionDocument,
  RawFrPublicInspectionResponse,
  RawFrSearchResponse,
  RegulationsGovHandles,
} from './types.js';
import { FR_MAX_ITEMS } from './types.js';

const TIMEOUT_MS = 15_000;
const BASE_DELAY_MS = 300;
/**
 * Single-attempt deadline for the decorative pending-part-rules lookup, matching
 * `EcfrService.hierarchyPath`. The caller already holds the codified text, so
 * a slow Federal Register lookup must not stall the response.
 */
const PENDING_RULES_TIMEOUT_MS = 8_000;
const PENDING_RULES_MAX_PER_PAGE = 100;
const PENDING_RULES_TTL_MS = 15 * 60_000;
const PENDING_RULES_CACHE_ENTRIES = 64;
const PENDING_RULE_FIELDS = ['document_number', 'citation', 'effective_on', 'title'] as const;
const NUMERIC_PART = /^\d+$/;

/** An empty Federal Register result can omit the results array entirely. */
const pendingRulesEnvelope = z.object({
  count: z.int().nonnegative(),
  results: z
    .array(
      z.object({
        citation: z.string().nullish(),
        document_number: z.string().trim().min(1),
        effective_on: z.iso.date(),
        title: z.string().nullish(),
      }),
    )
    .optional(),
});

/**
 * The Register accepts alternate sequence padding (2024-7773 → 2024-07773).
 * Keep every component. A lookup of 94-31556-02 can silently return 94-31556,
 * a different document from 94-31556-2.
 */
function sameDocumentNumber(requested: string, returned: unknown): boolean {
  const key = (id: string) => normalizeFrDocumentNumber(id).replace(/-0+(?=\d)/g, '-');
  return typeof returned === 'string' && key(returned) === key(requested);
}

const inspectionRecord = z.object({
  document_number: z.string().min(1),
  title: z.string().nullable().default(null),
  type: z.string().nullable().default(null),
  editorial_note: z.string().nullable().default(null),
  filed_at: z.iso.datetime({ offset: true }).nullable().default(null),
  publication_date: z.iso.date().nullable().default(null),
  docket_numbers: z.array(z.string()).nullable().default(null),
  agencies: z
    .array(
      z.object({
        name: z.string().nullable().default(null),
        raw_name: z.string().nullable().default(null),
        slug: z.string().nullable().default(null),
      }),
    )
    .nullable()
    .default(null),
  html_url: z.httpUrl().nullable().default(null),
  pdf_url: z.httpUrl().nullable().default(null),
  num_pages: z.int().nonnegative().nullable().default(null),
  raw_text_url: z.httpUrl().nullable().default(null),
});

const facetBuckets = z.record(
  z.string().trim().min(1),
  z.object({ name: z.string().min(1), count: z.int().nonnegative() }),
);
type FacetBuckets = z.infer<typeof facetBuckets>;
const periodBuckets = z.record(z.iso.date(), facetBuckets.valueType);

function invalidFacetResponse(): McpError {
  return serviceUnavailable('Invalid Federal Register facet response.', {
    reason: 'upstream_unavailable',
  });
}

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

/** Earliest Federal Register publication date (the API's monthly facet default start). */
const FR_EARLIEST_DATE = '1994-01-01';

function isPeriodFacet(facet: FrFacet) {
  return facet === 'monthly' || facet === 'quarterly' || facet === 'yearly';
}

function nextMonth(ym: string): string {
  const year = Number(ym.slice(0, 4));
  const month = Number(ym.slice(5, 7));
  return month === 12
    ? `${String(year + 1).padStart(4, '0')}-01`
    : `${String(year).padStart(4, '0')}-${String(month + 1).padStart(2, '0')}`;
}

function monthYearLabel(ym: string): string {
  return `${MONTH_NAMES[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;
}

/**
 * The sole `YYYY-MM` that can hold matches when `facets/monthly` returned `{}`
 * (a single-day window where FR's `cursor < end_date` stops immediately).
 */
function emptyMonthlyTarget(params: FrSearchParams): string | undefined {
  if (params.publishedAfter && params.publishedBefore) {
    const startYM = params.publishedAfter.slice(0, 7);
    return startYM === params.publishedBefore.slice(0, 7) ? startYM : undefined;
  }
  if (params.publishedAfter && params.publishedAfter.slice(0, 7) >= easternToday().slice(0, 7)) {
    return params.publishedAfter.slice(0, 7);
  }
  if (params.publishedBefore === FR_EARLIEST_DATE) {
    return FR_EARLIEST_DATE.slice(0, 7);
  }
  return undefined;
}

/**
 * Reconcile raw `facets/monthly` against `facets/yearly`. FR's monthly loop
 * stops at `cursor < end_date`, dropping at most the final month whenever
 * `day(start) >= day(end)` (and returning `{}` on a single-day window), and
 * keys buckets by the stepped day rather than day 1. Recover the final month
 * only when every per-year sum invariant holds; reject inconsistencies as
 * `upstream_unavailable` rather than guessing.
 */
function reconcileMonthlyFacets(
  rawMonthly: FacetBuckets,
  rawYearly: FacetBuckets,
  params: FrSearchParams,
): { facets: Array<{ key: string; name: string; count: number }>; totalCount: number } {
  const yearlyByYear = new Map<string, number>();
  let totalCount = 0;
  for (const [key, { count }] of Object.entries(rawYearly)) {
    const year = key.slice(0, 4);
    if (yearlyByYear.has(year)) throw invalidFacetResponse();
    yearlyByYear.set(year, count);
    totalCount += count;
  }

  const monthlyByYear = new Map<string, number>();
  const seenMonths = new Set<string>();
  const rows: Array<{ key: string; name: string; count: number }> = [];
  let monthlySum = 0;
  let lastRawYM: string | undefined;

  for (const [key, { name, count }] of Object.entries(rawMonthly)) {
    const ym = key.slice(0, 7);
    if (seenMonths.has(ym)) throw invalidFacetResponse();
    seenMonths.add(ym);
    if (lastRawYM === undefined || ym > lastRawYM) lastRawYM = ym;
    const year = key.slice(0, 4);
    monthlyByYear.set(year, (monthlyByYear.get(year) ?? 0) + count);
    monthlySum += count;
    if (count > 0) rows.push({ key: `${ym}-01`, name, count });
  }

  if (totalCount < monthlySum) throw invalidFacetResponse();

  const missing = totalCount - monthlySum;
  if (missing > 0) {
    const targetYM = lastRawYM !== undefined ? nextMonth(lastRawYM) : emptyMonthlyTarget(params);
    if (!targetYM) throw invalidFacetResponse();
    if (params.publishedBefore && targetYM > params.publishedBefore.slice(0, 7)) {
      throw invalidFacetResponse();
    }
    const targetYear = targetYM.slice(0, 4);
    monthlyByYear.set(targetYear, (monthlyByYear.get(targetYear) ?? 0) + missing);
    rows.push({ key: `${targetYM}-01`, name: monthYearLabel(targetYM), count: missing });
  }

  for (const year of new Set([...yearlyByYear.keys(), ...monthlyByYear.keys()])) {
    if ((yearlyByYear.get(year) ?? 0) !== (monthlyByYear.get(year) ?? 0)) {
      throw invalidFacetResponse();
    }
  }

  rows.sort((a, b) => a.key.localeCompare(b.key));
  return { facets: rows, totalCount };
}

/** Fields requested from the list/search endpoint. */
const SEARCH_FIELDS = [
  'document_number',
  'title',
  'type',
  'abstract',
  'publication_date',
  'agencies',
  'docket_ids',
  'regulation_id_numbers',
  'cfr_references',
  'comments_close_on',
  'effective_on',
  'html_url',
  'regulations_dot_gov_info',
  'comment_url',
  'citation',
  'start_page',
  'end_page',
  'significant',
  'subtype',
  'presidential_document_number',
  'signing_date',
  'president',
  'disposition_notes',
  'corrections',
  'correction_of',
] as const;

/** Detects an HTML error page returned with a non-error HTTP status. */
function looksLikeHtml(text: string): boolean {
  return /^\s*<(!DOCTYPE\s+html|html[\s>])/i.test(text);
}

/** The Federal Register rejects larger document pages with HTTP 400. */
const FR_MAX_PER_PAGE = 2000;

/** The fields the open-comment window renders. */
const OPEN_COMMENT_FIELDS = [
  'document_number',
  'title',
  'type',
  'agencies',
  'publication_date',
  'comments_close_on',
  'significant',
  'cfr_references',
  'docket_ids',
  'regulations_dot_gov_info',
  'comment_url',
] as const;

/** Orders document numbers by their numeric parts, so 2026-9999 sorts before 2026-17211. */
const documentNumberOrder = new Intl.Collator('en', { numeric: true }).compare;

/**
 * Decode a Cloudflare-obfuscated email address: the first byte of the hex
 * string is a key XORed into every byte after it.
 */
function decodeCfEmail(hex: string): string {
  const key = Number.parseInt(hex.slice(0, 2), 16);
  let email = '';
  for (let i = 2; i + 2 <= hex.length; i += 2) {
    email += String.fromCharCode(Number.parseInt(hex.slice(i, i + 2), 16) ^ key);
  }
  return email;
}

const NAMED_ENTITIES = new Map([
  ['amp', '&'],
  ['apos', "'"],
  ['gt', '>'],
  ['lt', '<'],
  ['quot', '"'],
]);

/**
 * Decode one character reference. Named references are the five XML predefines
 * the pattern admits; a numeric reference naming no Unicode scalar value (NUL, a
 * surrogate, past U+10FFFF) is left as written rather than turned into a lone
 * surrogate or thrown on.
 */
function decodeEntity(entity: string, dec?: string, hex?: string, name?: string): string {
  if (name) return NAMED_ENTITIES.get(name) ?? entity;
  if (dec) return decodeNumericReference(entity, dec, 10);
  return hex ? decodeNumericReference(entity, hex, 16) : entity;
}

/**
 * The Federal Register `raw_text_url` serves the rule body wrapped in a minimal
 * HTML envelope — `<html><head><title>…</title></head><body><pre>…actual text…
 * </pre></body></html>` — despite a `text/plain` content type. Extract the
 * `<pre>` block and reduce it to the plain-text body the schema promises.
 *
 * Inside the `<pre>`, the only markup is links (the GPO header link and URLs in
 * the text) and, served through Cloudflare, email addresses replaced by an
 * `[email protected]` placeholder with the address XOR-encoded in a
 * `data-cfemail` attribute — on a `<span>` inside a link, or on the `<a>`
 * itself. Obfuscated addresses are decoded, then link tags are dropped so each
 * link reduces to its text. GPO inline codes render as plain text without
 * changing the preformatted layout. Character references decode in one
 * pass, so an escaped one (`&amp;lt;`) stays literal. No pattern scans past the
 * next `<`, so a document of millions of characters with a stray unclosed tag
 * stays linear. Falls back to the raw payload if the expected wrapper isn't
 * present.
 */
function unwrapRawText(body: string): string {
  const match = body.match(/<pre[^>]*>([\s\S]*?)<\/pre>/i);
  const inner = match?.[1] ?? body;
  const withoutLinks = inner
    .replace(
      /<(a|span)\b[^>]*\bdata-cfemail="([0-9a-f]+)"[^>]*>[^<]*<\/\1>/gi,
      (_, _tag: string, hex: string) => decodeCfEmail(hex),
    )
    .replace(/<a\b[^>]*>|<\/a>/gi, '');
  return renderGpoText(withoutLinks, (text) =>
    text.replace(/&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|(amp|apos|gt|lt|quot));/g, decodeEntity),
  ).trim();
}

/** One window of the plain-text body, under the document's `fullText*` field names. */
function fullTextWindow(
  text: string,
  window: TextWindow,
): Pick<FrDocumentDetail, 'fullText' | 'fullTextOffset' | 'fullTextLength' | 'fullTextNextOffset'> {
  const cut = windowText(text, window);
  return {
    fullText: cut.text,
    fullTextOffset: cut.offset,
    fullTextLength: cut.length,
    ...(cut.nextOffset !== undefined && { fullTextNextOffset: cut.nextOffset }),
  };
}

export class FederalRegisterService {
  private readonly baseUrl: string;
  private readonly agencyResolver?: AgencyResolver;
  /** Bounded TTL cache of non-degraded pending-part-rules lookups, oldest first. */
  private readonly pendingRulesCache = new Map<
    string,
    { expiresAt: number; result: PendingPartRulesResult }
  >();

  constructor(_config: AppConfig, _storage: StorageService) {
    const config = getServerConfig();
    this.baseUrl = config.federalRegisterBaseUrl.replace(/\/$/, '');
    if (config.resolveAgencies)
      this.agencyResolver = new AgencyResolver(`${this.baseUrl}/agencies.json`);
  }

  private resolveAgencies(agencies: string[] | undefined, ctx: Context) {
    return agencies?.length ? this.agencyResolver?.resolve(agencies, ctx) : undefined;
  }

  /**
   * Search Federal Register documents by query, type, agency, date window, CFR
   * title/part, printed docket number, RIN, presidential-document identifiers,
   * significance, and effective-date window — all ANDed — in the given order.
   */
  async search(params: FrSearchParams, ctx: Context): Promise<FrSearchResponse> {
    const pending = this.resolveAgencies(params.agencies, ctx);
    const resolution = pending && (await pending);
    const search = filterConditions(params, resolution?.agencies ?? params.agencies);
    if (params.publishedAfter) {
      search.set('conditions[publication_date][gte]', params.publishedAfter);
    }
    if (params.publishedBefore) {
      search.set('conditions[publication_date][lte]', params.publishedBefore);
    }
    const onError = (err: unknown): never => {
      throw (
        filterRejection(
          err,
          {
            ...filterParameterNames(params),
            publication_date: rangeParameters(
              ['published_after', params.publishedAfter],
              ['published_before', params.publishedBefore],
            ),
          },
          this.agencyResolver !== undefined,
          resolution?.suggestions,
        ) ?? err
      );
    };
    const rewrites = resolution?.rewrites.length ? { agencyRewrites: resolution.rewrites } : {};
    if (params.facet) {
      const rawFacet = async (facet: FrFacet) => {
        const period = isPeriodFacet(facet);
        const data = await this.fetchJson<unknown>(
          `${this.baseUrl}/documents/facets/${facet}?${search}`,
          ctx,
          'FederalRegisterService.facets',
          [400],
        ).catch(onError);
        const parsed = (period ? periodBuckets : facetBuckets).safeParse(data);
        if (!parsed.success) throw invalidFacetResponse();
        return parsed.data;
      };
      const toRows = (data: FacetBuckets, period: boolean) =>
        Object.entries(data)
          .map(([key, value]) => ({ key, ...value }))
          .filter((row) => !period || row.count > 0)
          .sort((a, b) => (period ? 0 : b.count - a.count) || a.key.localeCompare(b.key));

      if (params.facet === 'monthly') {
        const [rawMonthly, rawYearly] = await Promise.all([
          rawFacet('monthly'),
          rawFacet('yearly'),
        ]);
        const { facets, totalCount } = reconcileMonthlyFacets(rawMonthly, rawYearly, params);
        return { results: [], facets, totalCount, ...rewrites };
      }
      // Only period buckets count every matching document exactly once.
      const period = isPeriodFacet(params.facet);
      const [rawPrimary, rawYears] = await Promise.all([
        rawFacet(params.facet),
        period ? undefined : rawFacet('yearly'),
      ]);
      const facets = toRows(rawPrimary, period);
      const totalCount = (rawYears ? Object.values(rawYears) : facets).reduce(
        (sum, row) => sum + row.count,
        0,
      );
      return { results: [], facets, totalCount, ...rewrites };
    }
    search.set('per_page', String(params.perPage));
    search.set('page', String(params.page));
    search.set('order', params.order);
    for (const field of SEARCH_FIELDS) search.append('fields[]', field);

    const url = `${this.baseUrl}/documents.json?${search.toString()}`;
    const raw = await this.fetchJson<RawFrSearchResponse>(
      url,
      ctx,
      'FederalRegisterService.search',
      [400],
    ).catch(onError);

    const today = easternToday();
    return {
      totalCount: raw.count ?? 0,
      results: (raw.results ?? []).map((doc) => normalizeSearchResult(doc, today)),
      ...rewrites,
    };
  }

  /**
   * The documents published on one day that are printed on `frPage`, ordered by
   * start page — how a CFR source-note cite ("89 FR 49102", with its date)
   * resolves to its rulemaking. The API has no citation or page condition and
   * full-text search does not match a cite, so this lists the whole day — one
   * request, since no day from 1994 on exceeds a few hundred documents — and
   * matches the page against each document's printed range. A document with no
   * recorded range (most of 1994) never matches.
   */
  async searchCitation(params: FrCitationParams, ctx: Context): Promise<FrCitationResponse> {
    const pending = this.resolveAgencies(params.agencies, ctx);
    const resolution = pending && (await pending);
    const search = filterConditions(params, resolution?.agencies ?? params.agencies);
    search.set('conditions[publication_date][is]', params.publicationDate);
    search.set('per_page', String(FR_MAX_PER_PAGE));
    search.set('order', 'oldest');
    for (const field of SEARCH_FIELDS) search.append('fields[]', field);

    const raw = await this.fetchJson<RawFrSearchResponse>(
      `${this.baseUrl}/documents.json?${search.toString()}`,
      ctx,
      'FederalRegisterService.searchCitation',
      [400],
    ).catch((err: unknown) => {
      throw (
        filterRejection(
          err,
          {
            ...filterParameterNames(params),
            publication_date: ['citation_date'],
          },
          this.agencyResolver !== undefined,
          resolution?.suggestions,
        ) ?? err
      );
    });

    const today = easternToday();
    const day = (raw.results ?? []).map((doc) => normalizeSearchResult(doc, today));
    const paged = day.filter(
      (d): d is FrSearchResult & { startPage: number; endPage: number } =>
        d.startPage !== null && d.endPage !== null,
    );
    const results = paged
      .filter((d) => d.startPage <= params.frPage && params.frPage <= d.endPage)
      .sort(
        (a, b) =>
          a.startPage - b.startPage || documentNumberOrder(a.documentNumber, b.documentNumber),
      );
    return {
      results,
      ...(resolution?.rewrites.length && { agencyRewrites: resolution.rewrites }),
      dayCount: day.length,
      pagedCount: paged.length,
      firstPage: paged.length ? Math.min(...paged.map((d) => d.startPage)) : null,
      lastPage: paged.length ? Math.max(...paged.map((d) => d.endPage)) : null,
    };
  }

  /** Fetch one document by FR number, optionally inlining one window of the plain-text body. */
  async getDocument(
    documentNumber: string,
    fullText: TextWindow | undefined,
    ctx: Context,
  ): Promise<FrDocumentDetail> {
    const search = new URLSearchParams();
    const detailFields = [
      ...SEARCH_FIELDS,
      'action',
      'dates',
      'body_html_url',
      'full_text_xml_url',
      'raw_text_url',
    ];
    for (const field of detailFields) search.append('fields[]', field);

    const url = `${this.baseUrl}/documents/${encodeURIComponent(documentNumber)}.json?${search.toString()}`;
    let detail: FrDocumentDetail;
    try {
      const raw = await this.fetchJson<RawFrDocument>(
        url,
        ctx,
        'FederalRegisterService.getDocument',
        [404],
      );
      if (!sameDocumentNumber(documentNumber, raw?.document_number))
        throw serviceUnavailable('Federal Register did not return the requested document number.', {
          reason: 'upstream_unavailable',
        });
      detail = normalizeDocumentDetail(raw, easternToday());
    } catch (err) {
      if (!(err instanceof McpError && err.code === JsonRpcErrorCode.NotFound)) throw err;
      ctx.signal.throwIfAborted();
      detail = await this.inspectionDetail(documentNumber, ctx);
    }

    if (fullText && detail.rawTextUrl) {
      const body = await this.fetchText(
        detail.rawTextUrl,
        ctx,
        'FederalRegisterService.getFullText',
      );
      const cleaned = body.replaceAll('\0', '');
      Object.assign(
        detail,
        fullTextWindow(detail.prePublication ? cleaned : unwrapRawText(cleaned), fullText),
      );
    }
    return detail;
  }

  private async inspectionDetail(documentNumber: string, ctx: Context): Promise<FrDocumentDetail> {
    const data = await this.fetchJson<unknown>(
      `${this.baseUrl}/public-inspection-documents/${encodeURIComponent(documentNumber)}.json`,
      ctx,
      'FederalRegisterService.inspectionDetail',
      [404],
    ).catch((err: unknown) => {
      ctx.signal.throwIfAborted();
      if (err instanceof McpError && err.code === JsonRpcErrorCode.NotFound) {
        throw notFound(
          `No Federal Register document found with number ${documentNumber}.`,
          { documentNumber, reason: 'not_found' },
          { cause: err },
        );
      }
      if (err instanceof McpError && typeof err.data?.status === 'number')
        throw serviceUnavailable(
          'Could not retrieve the public-inspection filing.',
          { reason: 'upstream_unavailable' },
          { cause: err },
        );
      throw err;
    });
    const parsed = inspectionRecord.safeParse(data);
    if (!parsed.success || !sameDocumentNumber(documentNumber, parsed.data.document_number))
      throw serviceUnavailable('Invalid Federal Register public-inspection record.', {
        reason: 'upstream_unavailable',
      });
    const row = normalizePublicInspectionDocument(parsed.data);
    const detail = normalizeDocumentDetail(
      {
        document_number: row.documentNumber,
        title: row.title,
        type: row.type,
        publication_date: row.publicationDate ?? '',
        docket_ids: row.docketNumbers,
        html_url: row.htmlUrl,
        raw_text_url: parsed.data.raw_text_url ?? null,
      },
      easternToday(),
    );
    return {
      ...detail,
      prePublication: true,
      agencies: row.agencies,
      editorialNote: row.editorialNote,
      filedAt: row.filedAt,
      pdfUrl: row.pdfUrl,
      numPages: row.numPages,
    };
  }

  /**
   * The whole window of documents open for public comment (comment_date ≥ today),
   * sorted by close date then document number.
   *
   * The Federal Register cannot order by comment date, so the window is fetched
   * whole — one request at the 2,000-row page maximum covers every window seen so
   * far — and sorted here. A larger window pages on in 2,000-row requests up to
   * the API's 10,000-item limit; past that the response is `truncated` and holds
   * the 10,000 most recently published matches.
   */
  async listOpenComments(
    params: OpenCommentsParams,
    asOf: string,
    ctx: Context,
  ): Promise<OpenCommentsResponse> {
    ctx.signal.throwIfAborted();
    const pending = this.resolveAgencies(params.agencies, ctx);
    const resolution = pending && (await pending);
    const search = new URLSearchParams();
    if (params.query) search.set('conditions[term]', params.query);
    for (const agency of resolution?.agencies ?? params.agencies ?? []) {
      search.append('conditions[agencies][]', agency);
    }
    for (const type of params.types) search.append('conditions[type][]', type);
    search.set('conditions[comment_date][gte]', asOf);
    if (params.closingBefore) {
      search.set('conditions[comment_date][lte]', params.closingBefore);
    }
    search.set('per_page', String(FR_MAX_PER_PAGE));
    search.set('order', 'newest');
    for (const field of OPEN_COMMENT_FIELDS) search.append('fields[]', field);

    const fetchPage = (page: number): Promise<RawFrSearchResponse> => {
      ctx.signal.throwIfAborted();
      const pageSearch = new URLSearchParams(search);
      pageSearch.set('page', String(page));
      return this.fetchJson<RawFrSearchResponse>(
        `${this.baseUrl}/documents.json?${pageSearch.toString()}`,
        ctx,
        'FederalRegisterService.listOpenComments',
        [400],
      ).catch((err: unknown) => {
        throw (
          filterRejection(
            err,
            // The window's lower bound is today's date, set here, so a rejected
            // comment_date is the caller's closing_before.
            { agencies: ['agencies'], comment_date: ['closing_before'], term: ['query'] },
            this.agencyResolver !== undefined,
            resolution?.suggestions,
          ) ?? err
        );
      });
    };

    const first = await fetchPage(1);
    const count = first.count ?? 0;
    const pages = Math.ceil(Math.min(count, FR_MAX_ITEMS) / FR_MAX_PER_PAGE);
    const rest = await Promise.all(
      Array.from({ length: Math.max(0, pages - 1) }, (_, i) => fetchPage(i + 2)),
    );

    ctx.signal.throwIfAborted();
    // Keyed by document number: a document published between two page requests
    // shifts the newest-first pages by one, and would otherwise repeat.
    const byNumber = new Map<string, OpenCommentRule>();
    for (const doc of [first, ...rest].flatMap((page) => page.results ?? [])) {
      if (!doc.comments_close_on) continue;
      const rule = normalizeOpenCommentRule(doc);
      byNumber.set(rule.documentNumber, rule);
    }
    // Filtering upstream would hide how many distinct open documents lack a determination.
    const results: OpenCommentRule[] = [];
    let undeterminedCount = 0;
    for (const rule of byNumber.values()) {
      if (params.significant !== undefined && rule.significant !== params.significant) {
        if (rule.significant === null) undeterminedCount++;
        continue;
      }
      results.push(rule);
    }
    results.sort(
      (a, b) =>
        a.commentsCloseOn.localeCompare(b.commentsCloseOn) ||
        documentNumberOrder(a.documentNumber, b.documentNumber),
    );
    return {
      results,
      truncated: count >= FR_MAX_ITEMS,
      ...(params.significant !== undefined && { undeterminedCount }),
      ...(resolution?.rewrites.length && { agencyRewrites: resolution.rewrites }),
    };
  }

  /**
   * Fetch the full Federal Register public-inspection list — `/current.json`
   * when no date is given, or `/public-inspection-documents.json?conditions[available_on]=YYYY-MM-DD`
   * for a specific day. Both endpoints return the whole day's filings (~100–200)
   * and ignore upstream filter/paging parameters, so filtering and paging happen
   * locally in the calling tool. Validate agencies before fetching filings
   * and expand descendants because filings can omit the parent department.
   */
  async listPublicInspection(
    params: FrPublicInspectionParams,
    ctx: Context,
  ): Promise<FrPublicInspectionResponse> {
    ctx.signal.throwIfAborted();
    const agencies = params.agencies;
    const resolution = agencies?.length
      ? await this.agencyResolver?.resolveForInspection(agencies, ctx)
      : undefined;
    ctx.signal.throwIfAborted();

    const url = params.date
      ? `${this.baseUrl}/public-inspection-documents.json?${new URLSearchParams({ 'conditions[available_on]': params.date }).toString()}`
      : `${this.baseUrl}/public-inspection-documents/current.json`;

    const raw = await this.fetchJson<RawFrPublicInspectionResponse>(
      url,
      ctx,
      'FederalRegisterService.listPublicInspection',
    );
    return {
      regularFilingsUpdatedAt: nonBlank(raw.regular_filings_updated_at),
      specialFilingsUpdatedAt: nonBlank(raw.special_filings_updated_at),
      results: (raw.results ?? []).map(normalizePublicInspectionDocument),
      ...(agencies?.length && {
        agencyFilter: resolution
          ? { slugs: resolution.slugs }
          : {
              slugs: new Set(agencies.map((value) => value.toLowerCase())),
              fallback: this.agencyResolver ? 'unavailable' : 'disabled',
            },
      }),
      ...(resolution?.rewrites.length && { agencyRewrites: resolution.rewrites }),
    };
  }

  /**
   * Best-effort decorative lookup for published Federal Register final rules on
   * a numeric CFR part whose effective date falls strictly after `afterDate`
   * (`conditions[effective_date][gte]=<afterDate + 1 day>`).
   *
   * Skips non-numeric parts (`!/^\d+$/`) with zero requests because the Federal
   * Register rejects alphanumeric `conditions[cfr][part]` values with HTTP 400.
   * Runs one attempt with no retries under a short timeout inside the request's
   * budget, caching successful responses in a bounded TTL cache keyed on
   * `(title, part, afterDate)`. Concurrent misses have independent deadlines.
   * Upstream, budget and parse failures yield an uncached notice. A caller's
   * cancellation propagates to the fetch and back to the caller.
   */
  async listPendingPartRules(
    title: number,
    part: string,
    afterDate: string,
    ctx: Context,
  ): Promise<PendingPartRulesResult> {
    ctx.signal.throwIfAborted();
    if (!NUMERIC_PART.test(part)) {
      return { rules: [], totalCount: 0, degraded: false };
    }

    const nextDay = nextCalendarDay(afterDate);
    if (!nextDay) {
      return {
        rules: [],
        totalCount: 0,
        degraded: true,
        notice: `Pending Federal Register final rules for ${title} CFR ${part} could not be checked: invalid reference date "${afterDate}".`,
      };
    }

    const key = `${title}/${part}/${afterDate}`;
    const cached = this.pendingRulesCache.get(key);
    if (cached && Date.now() < cached.expiresAt) return structuredClone(cached.result);
    if (cached) this.pendingRulesCache.delete(key);

    const budget = requestBudget(ctx);
    const degraded: PendingPartRulesResult = {
      rules: [],
      totalCount: 0,
      degraded: true,
      notice: pendingRulesDegradedNotice(title, part, nextDay),
    };
    if (budget.expired() || budget.signal.aborted) return degraded;
    const search = new URLSearchParams();
    search.append('conditions[type][]', 'RULE');
    search.set('conditions[cfr][title]', String(title));
    search.set('conditions[cfr][part]', part);
    search.set('conditions[effective_date][gte]', nextDay);
    search.set('per_page', String(PENDING_RULES_MAX_PER_PAGE));
    for (const field of PENDING_RULE_FIELDS) search.append('fields[]', field);

    const url = `${this.baseUrl}/documents.json?${search.toString()}`;
    const reqCtx = withExtra(ctx, { operation: 'FederalRegisterService.listPendingPartRules' });

    let parsed: unknown;
    try {
      const response = await fetchWithTimeout(
        url,
        budget.attemptMs(PENDING_RULES_TIMEOUT_MS),
        reqCtx,
        {
          signal: budget.signal,
          expectedStatuses: [400, 404, 429],
        },
      );
      const text = await response.text();
      budget.signal.throwIfAborted();
      if (looksLikeHtml(text)) return degraded;
      parsed = JSON.parse(text);
    } catch {
      ctx.signal.throwIfAborted();
      return degraded;
    }
    const envelope = pendingRulesEnvelope.safeParse(parsed);
    if (!envelope.success) return degraded;
    const { count: totalCount, results = [] } = envelope.data;
    if (results.length !== Math.min(totalCount, PENDING_RULES_MAX_PER_PAGE)) return degraded;

    const rules: PendingPartRule[] = [];
    for (const doc of results) {
      if (doc.effective_on <= afterDate) return degraded;
      rules.push({
        documentNumber: doc.document_number,
        citation: nonBlank(doc.citation),
        effectiveOn: doc.effective_on,
        title: doc.title?.trim() || '(untitled)',
      });
    }
    rules.sort(
      (a, b) =>
        a.effectiveOn.localeCompare(b.effectiveOn) ||
        documentNumberOrder(a.documentNumber, b.documentNumber),
    );

    const notice =
      totalCount > PENDING_RULES_MAX_PER_PAGE
        ? `Showing the first ${rules.length} of ${totalCount.toLocaleString('en-US')} published final rules on ${title} CFR ${part} taking effect after ${afterDate}; call regulations_search_rules with type ["RULE"], cfr_title ${title}, cfr_part "${part}", and effective_after "${nextDay}" for the complete list.`
        : undefined;
    const result: PendingPartRulesResult = {
      rules,
      totalCount,
      degraded: false,
      ...(notice && { notice }),
    };

    this.pendingRulesCache.set(key, {
      result: structuredClone(result),
      expiresAt: Date.now() + PENDING_RULES_TTL_MS,
    });
    for (const oldest of this.pendingRulesCache.keys()) {
      if (this.pendingRulesCache.size <= PENDING_RULES_CACHE_ENTRIES) break;
      this.pendingRulesCache.delete(oldest);
    }
    return result;
  }

  /** Fetch + parse JSON with retry; HTML error pages become transient errors. */
  private fetchJson<T>(
    url: string,
    ctx: Context,
    operation: string,
    expectedStatuses?: number[],
  ): Promise<T> {
    const reqCtx = withExtra(ctx, { operation });
    return runUpstream(
      ctx,
      requestBudget(ctx),
      { operation, context: reqCtx, attemptMs: TIMEOUT_MS, baseDelayMs: BASE_DELAY_MS },
      async (deadlineMs, signal) => {
        const response = await fetchWithTimeout(url, deadlineMs, reqCtx, {
          signal,
          ...(expectedStatuses && { expectedStatuses }),
        }).catch(rethrowTransportFailure);
        // Reading the body is part of the attempt, so it runs under the same
        // signal: a peer that sends headers and then stalls the stream is the
        // same failure as one that never answers, and the deadline has to reach
        // both.
        const text = await response.text();
        if (looksLikeHtml(text)) {
          throw serviceUnavailable(
            'Federal Register returned an HTML error page instead of JSON — likely momentarily unavailable.',
          );
        }
        try {
          return JSON.parse(text) as T;
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          throw serviceUnavailable(
            'Federal Register returned malformed JSON.',
            { reason: 'upstream_unavailable' },
            { cause: error },
          );
        }
      },
    );
  }

  /**
   * Fetch plain text (the document body) with retry.
   *
   * Every status this leg answers with is a transport failure. The URL is one the
   * Federal Register just published in the document's own metadata, so no status
   * it returns names a caller mistake — the document number was resolved by the
   * fetch before it. A 404 here is the upstream contradicting itself, and the
   * `NotFound` it maps to reads as "no such document" on a tool whose only
   * declared `not_found` means exactly that.
   */
  private fetchText(url: string, ctx: Context, operation: string): Promise<string> {
    const reqCtx = withExtra(ctx, { operation });
    return runUpstream(
      ctx,
      requestBudget(ctx),
      { operation, context: reqCtx, attemptMs: TIMEOUT_MS, baseDelayMs: BASE_DELAY_MS },
      async (deadlineMs, signal) => {
        const response = await fetchWithTimeout(url, deadlineMs, reqCtx, { signal }).catch(
          rethrowBodyFailure,
        );
        return response.text();
      },
    );
  }
}

/**
 * Re-raise a document-body fetch failure as a transport failure, so
 * {@link withUpstreamReason} stamps it `upstream_unavailable` instead of letting
 * the status→code map answer for a lookup this leg never performed. Keyed on
 * `data.status`, which only a real HTTP response sets — a caller abort and a
 * timeout keep their own classification.
 */
function rethrowBodyFailure(error: unknown): never {
  if (error instanceof McpError && typeof error.data?.status === 'number') {
    throw serviceUnavailable(
      `Federal Register served HTTP ${error.data.status} for the document body URL it published.`,
      { ...error.data },
      { cause: error },
    );
  }
  throw error;
}

/**
 * The search conditions every document query shares — full text, type, agency,
 * CFR title and part, printed docket number, RIN, the presidential-document
 * conditions, significance, and the effective-date window — as a fresh query
 * string for the caller to add its publication date, paging, and field
 * parameters to.
 *
 * `significant` goes out as `1` or `0`: the FR reads only `1` as true, so
 * `true`, `yes`, or `2` would each ask for documents flagged not significant.
 */
function filterConditions(params: FrFilters, agencies: string[] | undefined): URLSearchParams {
  const search = new URLSearchParams();
  if (params.query) search.set('conditions[term]', params.query);
  for (const type of params.types ?? []) search.append('conditions[type][]', type);
  for (const agency of agencies ?? []) search.append('conditions[agencies][]', agency);
  if (params.cfrTitle !== undefined) search.set('conditions[cfr][title]', String(params.cfrTitle));
  if (params.cfrPart) search.set('conditions[cfr][part]', params.cfrPart);
  if (params.docketId) search.set('conditions[docket_id]', params.docketId);
  if (params.rin) search.set('conditions[regulation_id_number]', params.rin);
  if (params.executiveOrderNumber !== undefined) {
    search.append('conditions[executive_order_numbers][]', String(params.executiveOrderNumber));
  }
  for (const type of params.presidentialDocumentTypes ?? []) {
    search.append('conditions[presidential_document_type][]', type);
  }
  if (params.president) search.set('conditions[president]', params.president);
  if (params.signedAfter) search.set('conditions[signing_date][gte]', params.signedAfter);
  if (params.signedBefore) search.set('conditions[signing_date][lte]', params.signedBefore);
  if (params.significant !== undefined) {
    search.set('conditions[significant]', params.significant ? '1' : '0');
  }
  if (params.effectiveAfter) search.set('conditions[effective_date][gte]', params.effectiveAfter);
  if (params.effectiveBefore) search.set('conditions[effective_date][lte]', params.effectiveBefore);
  return search;
}

/**
 * The tool parameters behind one date condition: the bounds that were set, or
 * both names when neither was (the FR rejecting a window nobody sent).
 */
function rangeParameters(
  after: [name: string, value: string | undefined],
  before: [name: string, value: string | undefined],
): string[] {
  const set = [after, before].filter(([, value]) => value).map(([name]) => name);
  return set.length ? set : [after[0], before[0]];
}

/**
 * The tool parameter behind each condition {@link filterConditions} sends, keyed
 * by the field name a Federal Register 400 reports it under. The FR reports
 * title and part errors both as `cfr`; the title is range-checked before it is
 * sent, so a `cfr` rejection with a part set is about the part.
 */
function filterParameterNames(params: FrFilters): Record<string, string[]> {
  return {
    agencies: ['agencies'],
    term: ['query'],
    cfr: params.cfrPart ? ['cfr_part'] : ['cfr_title'],
    docket_id: ['docket_id'],
    regulation_id_number: ['rin'],
    executive_order_numbers: ['executive_order_number'],
    presidential_document_type: ['presidential_document_type'],
    president: ['president'],
    signing_date: rangeParameters(
      ['signed_after', params.signedAfter],
      ['signed_before', params.signedBefore],
    ),
    significant: ['significant'],
    effective_date: rangeParameters(
      ['effective_after', params.effectiveAfter],
      ['effective_before', params.effectiveBefore],
    ),
  };
}

const DATE_RECOVERY = 'Dates must be real calendar days in YYYY-MM-DD form.';

/** What to do about a rejected Federal Register field, keyed by the FR's own name. */
const FIELD_RECOVERY = new Map(
  Object.entries({
    agencies:
      'Each `agencies` value must be a Federal Register agency slug — lowercase kebab-case such as "environmental-protection-agency", not a name or acronym. Read one off agencies[].slug in any regulations_search_rules or regulations_list_open_comments result (search by query without the agencies filter to find it). One unrecognized slug fails the whole request.',
    publication_date: DATE_RECOVERY,
    comment_date: DATE_RECOVERY,
    signing_date: DATE_RECOVERY,
    effective_date: DATE_RECOVERY,
    cfr: '`cfr_part` takes a whole part number or a range of them ("141", "140-143"). A part with a letter in it ("1203a") cannot be filtered on — drop cfr_part to filter on cfr_title alone, or search by query.',
    president:
      '`president` takes a lowercase slug: william-j-clinton, george-w-bush, barack-obama, donald-trump, or joe-biden — the presidential.president.slug a result carries.',
  }),
);

/**
 * Read a Federal Register 400 into a declared `invalid_filter` failure.
 *
 * The body names each rejected condition — `{"errors":{"agencies":"invalid
 * value"}}` — by the FR's field name, which is not always the parameter the
 * caller set (`publication_date` is `published_after`/`published_before`,
 * `comment_date` is `closing_before`), so `params` maps one to the other; a
 * field it has no entry for is named as the FR spells it. Only the field names
 * and their messages are carried forward: the thrown error's `data.body` holds
 * the raw upstream payload and is left behind. Returns null for anything that
 * is not a 400 with a non-empty `errors` object, so that error propagates as it
 * was classified.
 */
function filterRejection(
  err: unknown,
  params: Record<string, string[]>,
  resolveAgencies: boolean,
  suggestions?: () => string,
): McpError | null {
  if (!(err instanceof McpError) || err.data?.status !== 400) return null;
  const entries = fieldErrors(err.data.body);
  if (entries.length === 0) return null;

  const parameterNames = new Map(Object.entries(params));
  const rejected = entries.map(([field, value]) => {
    const parameters = parameterNames.get(field) ?? [field];
    const detail = Array.isArray(value) ? value.join('; ') : value;
    return {
      field,
      parameters,
      text: `${parameters.map((p) => `\`${p}\``).join('/')}: ${detail}`,
    };
  });
  const hints = [
    ...new Set(
      rejected.map(({ field }) =>
        field === 'agencies' && resolveAgencies
          ? 'Use a Federal Register agency slug in lowercase kebab-case, such as "environmental-protection-agency" (read one off agencies[].slug in a result). Exact catalog names and unambiguous acronyms can also resolve when the agency catalog is available.'
          : (FIELD_RECOVERY.get(field) ?? 'Correct or drop the named parameter and retry.'),
      ),
    ),
  ];
  const base = `The Federal Register rejected the request — ${rejected.map((r) => r.text).join('; ')}`;
  const related = rejected.some((r) => r.field === 'agencies') ? (suggestions?.() ?? '') : '';
  const message = related ? `${base.endsWith('.') ? base : `${base}.`}${related}` : base;
  return validationError(
    message,
    {
      reason: 'invalid_filter',
      parameters: rejected.flatMap((r) => r.parameters),
      // Per-field, so sharper than the tool's declared recovery for the same reason.
      recovery: { hint: hints.join(' ') },
    },
    { cause: err },
  );
}

/**
 * Map raw FR `agencies[]` → one `{ name, slug }` per issuing agency.
 *
 * Read from the objects themselves, never zipped against `agency_names`, which
 * is not index-aligned with them (it repeats parent departments). An entry the
 * FR carries by `raw_name` alone has no filterable slug, so `slug` is null; an
 * entry with no name at all is dropped, and an entry repeated verbatim is kept
 * once.
 */
function normalizeAgencies(raw: RawFrDocument['agencies']): FrAgency[] {
  const agencies: FrAgency[] = [];
  const seen = new Set<string>();
  for (const entry of raw ?? []) {
    const name = entry?.name ?? entry?.raw_name;
    if (!name) continue;
    const slug = entry.slug ?? null;
    const key = `${name}\u0000${slug}`;
    if (seen.has(key)) continue;
    seen.add(key);
    agencies.push({ name, slug });
  }
  return agencies;
}

/**
 * Map raw FR `cfr_references` (sparse) → domain `CfrReference[]`. The FR serves
 * the part as a string on documents from 2020 on and as a number on most older
 * ones (every one from 2001 through 2019); both become the string eCFR takes.
 */
function normalizeCfrReferences(raw: RawFrDocument['cfr_references']): CfrReference[] {
  const refs: CfrReference[] = [];
  for (const ref of raw ?? []) {
    const part = typeof ref?.part === 'number' ? String(ref.part) : ref?.part;
    if (typeof ref?.title === 'number' && typeof part === 'string' && part.length > 0) {
      refs.push({ title: ref.title, part });
    }
  }
  return refs;
}

const checkTime = z.iso.datetime({ offset: true });

/** The Regulations.gov IDs, comment count, and comment URL a document carries, null when absent. */
function regulationsGovHandles(doc: RawFrDocument): RegulationsGovHandles {
  const rdg = doc.regulations_dot_gov_info ?? {};
  return {
    regulationsGovDocketId: rdg.docket_id ?? null,
    regulationsGovDocumentId: rdg.document_id ?? null,
    commentCountCheckedAt: checkTime.safeParse(rdg.checked_regulationsdotgov_at).data ?? null,
    commentCount: typeof rdg.comments_count === 'number' ? rdg.comments_count : null,
    commentUrl: doc.comment_url ?? null,
  };
}

/** The citation and page range a document is printed at; the FR writes 0 for an unrecorded page. */
function printedPages(doc: RawFrDocument): FrPrintedPages {
  const page = (n: number | null | undefined) => (typeof n === 'number' && n > 0 ? n : null);
  return {
    citation: doc.citation ?? null,
    startPage: page(doc.start_page),
    endPage: page(doc.end_page),
  };
}

/** An upstream string with blank read as absent. */
function nonBlank(value: string | null | undefined): string | null {
  return value?.trim() ? value : null;
}

/**
 * Significance and the presidential-document identifiers. `presidential` is read
 * only on a presidential document: the FR sets `president` on every document
 * (whoever was in office at publication), which on a rule would imply an
 * authorship it does not have.
 */
function documentClass(doc: RawFrDocument): FrDocumentClass {
  const president = doc.president;
  return {
    significant: typeof doc.significant === 'boolean' ? doc.significant : null,
    presidential:
      doc.type === 'Presidential Document'
        ? {
            type: nonBlank(doc.subtype),
            number: nonBlank(doc.presidential_document_number),
            signingDate: nonBlank(doc.signing_date),
            president:
              president?.name && president.identifier
                ? { name: president.name, slug: president.identifier }
                : null,
          }
        : null,
  };
}

/** Preserve the API URL even if its final segment isn't a usable FR number. */
function documentLink(url: string): FrDocumentLink {
  const number = URL.parse(url)
    ?.pathname.split('/')
    .at(-1)
    ?.replace(/\.json$/, '');
  return {
    url,
    documentNumber:
      number && FR_DOCUMENT_NUMBER_PATTERN.test(number) ? normalizeFrDocumentNumber(number) : null,
  };
}

/** An omitted list leaves coverage unknown. An empty list means FR lists no corrections. */
function documentTreatment(doc: RawFrDocument): FrDocumentTreatment {
  return {
    dispositionNotes: nonBlank(doc.disposition_notes),
    corrections: doc.corrections?.map(documentLink) ?? null,
    correctionOf: doc.correction_of ? documentLink(doc.correction_of) : null,
  };
}

/** `today` is the Eastern date `commentPeriodOpen` is judged against. */
function normalizeSearchResult(doc: RawFrDocument, today: string): FrSearchResult {
  const commentsCloseOn = doc.comments_close_on ?? null;
  return {
    documentNumber: doc.document_number ?? '',
    title: doc.title ?? '(untitled)',
    type: doc.type ?? 'Unknown',
    abstract: doc.abstract == null ? null : renderGpoText(doc.abstract),
    publicationDate: doc.publication_date ?? '',
    agencies: normalizeAgencies(doc.agencies),
    docketIds: doc.docket_ids ?? [],
    ...regulationsGovHandles(doc),
    regulationIdNumbers: doc.regulation_id_numbers ?? [],
    cfrReferences: normalizeCfrReferences(doc.cfr_references),
    commentsCloseOn,
    commentPeriodOpen: commentPeriodOpen(commentsCloseOn, today),
    effectiveOn: doc.effective_on ?? null,
    ...documentClass(doc),
    ...documentTreatment(doc),
    ...printedPages(doc),
    htmlUrl: doc.html_url ?? '',
  };
}

/** `today` is the Eastern date `commentPeriodOpen` is judged against. */
function normalizeDocumentDetail(doc: RawFrDocument, today: string): FrDocumentDetail {
  const commentsCloseOn = doc.comments_close_on ?? null;
  const { regulationsGovDocketId, ...handles } = regulationsGovHandles(doc);
  const supportingDocumentsCount = doc.regulations_dot_gov_info?.supporting_documents_count;
  const supportingDocuments = (doc.regulations_dot_gov_info?.supporting_documents ?? [])
    .filter(
      (d): d is { title: string; document_id: string } =>
        typeof d?.document_id === 'string' && d.document_id.length > 0,
    )
    .map((d) => ({ title: d.title ?? '(untitled)', documentId: d.document_id }));

  return {
    documentNumber: doc.document_number ?? '',
    title: doc.title ?? '(untitled)',
    type: doc.type ?? 'Unknown',
    abstract: doc.abstract == null ? null : renderGpoText(doc.abstract),
    prePublication: false,
    filedAt: null,
    editorialNote: null,
    pdfUrl: null,
    numPages: null,
    action: doc.action == null ? null : renderGpoText(doc.action),
    dates: doc.dates == null ? null : renderGpoText(doc.dates),
    publicationDate: doc.publication_date ?? '',
    ...printedPages(doc),
    effectiveOn: doc.effective_on ?? null,
    ...documentClass(doc),
    ...documentTreatment(doc),
    commentsCloseOn,
    commentPeriodOpen: commentPeriodOpen(commentsCloseOn, today),
    agencies: normalizeAgencies(doc.agencies),
    regulationIdNumbers: doc.regulation_id_numbers ?? [],
    cfrReferences: normalizeCfrReferences(doc.cfr_references),
    docketIds: doc.docket_ids ?? [],
    docketId: regulationsGovDocketId,
    ...handles,
    supportingDocuments,
    supportingDocumentsCount:
      typeof supportingDocumentsCount === 'number' ? supportingDocumentsCount : null,
    bodyHtmlUrl: doc.body_html_url ?? '',
    rawTextUrl: doc.raw_text_url ?? '',
    htmlUrl: doc.html_url ?? '',
  };
}

function normalizeOpenCommentRule(doc: RawFrDocument): OpenCommentRule {
  return {
    documentNumber: doc.document_number ?? '',
    title: doc.title ?? '(untitled)',
    type: doc.type ?? 'Unknown',
    agencies: normalizeAgencies(doc.agencies),
    publicationDate: doc.publication_date ?? '',
    commentsCloseOn: doc.comments_close_on ?? '',
    significant: documentClass(doc).significant,
    cfrReferences: normalizeCfrReferences(doc.cfr_references),
    docketIds: doc.docket_ids ?? [],
    ...regulationsGovHandles(doc),
  };
}

function normalizePublicInspectionDocument(
  doc: RawFrPublicInspectionDocument,
): FrPublicInspectionDocument {
  return {
    documentNumber: doc.document_number ?? '',
    title: doc.title?.trim() || '(untitled)',
    type: nonBlank(doc.type) ?? 'Unknown',
    agencies: normalizeAgencies(doc.agencies),
    filingType: nonBlank(doc.filing_type),
    editorialNote: nonBlank(doc.editorial_note),
    filedAt: nonBlank(doc.filed_at),
    publicationDate: nonBlank(doc.publication_date),
    docketNumbers: (doc.docket_numbers ?? []).filter(
      (d): d is string => typeof d === 'string' && d.trim().length > 0,
    ),
    pdfUrl: nonBlank(doc.pdf_url),
    htmlUrl: nonBlank(doc.html_url),
    numPages:
      typeof doc.num_pages === 'number' && Number.isFinite(doc.num_pages) ? doc.num_pages : null,
  };
}

/** Add one calendar day to a valid `YYYY-MM-DD` string in UTC; null if invalid. */
function nextCalendarDay(isoDate: string): string | null {
  const ms = Date.parse(`${isoDate}T00:00:00Z`);
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== isoDate) return null;
  return new Date(ms + 86_400_000).toISOString().slice(0, 10);
}

/** Caller-facing degradation notice when the best-effort pending-rules check fails. */
function pendingRulesDegradedNotice(title: number, part: string, effectiveAfter: string): string {
  return `Pending Federal Register final rules on ${title} CFR ${part} taking effect on or after ${effectiveAfter} could not be checked: the Federal Register lookup failed. Call regulations_search_rules with type ["RULE"], cfr_title ${title}, cfr_part "${part}", and effective_after "${effectiveAfter}" to check manually.`;
}

// --- Init/accessor pattern ---

let _service: FederalRegisterService | undefined;

export function initFederalRegisterService(config: AppConfig, storage: StorageService): void {
  _service = new FederalRegisterService(config, storage);
}

export function getFederalRegisterService(): FederalRegisterService {
  if (!_service) {
    throw new Error(
      'FederalRegisterService not initialized — call initFederalRegisterService() in setup()',
    );
  }
  return _service;
}
