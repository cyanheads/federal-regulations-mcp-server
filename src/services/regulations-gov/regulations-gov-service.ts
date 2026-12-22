/**
 * @fileoverview RegulationsGovService — keyed client for the Regulations.gov v4
 * API (api.regulations.gov/v4, `X-Api-Key`). Backs `search_dockets`,
 * `get_docket`, and `find_comments`. JSON:API responses are
 * unwrapped to flat domain objects. The key is optional at the service level
 * (`hasKey()` lets keyless tools degrade or throw `auth_required`, which a key
 * the API rejects raises too); 429s carry a distinct `rate_limited` signal via
 * `Retry-After`, and a 400 that names an unusable resource ID joins the 404s on
 * the `not_found` path. Those branches read the live `Response`, so requests go
 * through `fetchUpstream` rather than the framework's `fetchWithTimeout`, which
 * throws every non-2xx before a caller can inspect it; the wrapper keeps the
 * branching and still classifies a connect-level failure as a transport failure.
 * The deadline the wrapper does not impose comes from `runUpstream`, which bounds
 * each attempt and draws every one of them down the request's shared budget.
 * Comment bodies are HTML-stripped and attachment-primary submissions flagged.
 * @module services/regulations-gov/regulations-gov-service
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import {
  internalError,
  JsonRpcErrorCode,
  McpError,
  notFound,
  rateLimited,
  unauthorized,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { httpErrorFromResponse, withExtra } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { decodeCharacterReferences } from '@/services/character-references.js';
import { requestBudget } from '@/services/request-budget.js';
import {
  fetchUpstream,
  rethrowTransportFailure,
  retryTransportOnly,
  runUpstream,
} from '@/services/upstream-failure.js';
import { type CommentCursor, cursorUnavailable } from './comment-cursor.js';
import type {
  Attachment,
  CommentDetailResult,
  CommentListResult,
  CommentSummary,
  DocketResult,
  DocketSearchResult,
  DocketSummary,
  DocumentDetailResult,
  FileFormat,
  JsonApiList,
  JsonApiResource,
  JsonApiSingle,
  RawAttachmentAttributes,
  RawCommentAttributes,
  RawDocketAttributes,
  RawDocketSummaryAttributes,
  RawDocumentAttributes,
  RawFileFormat,
  RegDocument,
  ResolvedDocument,
} from './types.js';

const BASE_DELAY_MS = 1500;
/**
 * Per-attempt deadline. Matches the Federal Register leg rather than eCFR's
 * looser one: every Regulations.gov response here is a page of JSON:API metadata
 * capped at 250 records, not a bulk document, so an attempt still running at 15s
 * is a peer that is not going to answer.
 */
const TIMEOUT_MS = 15_000;

const errorEnvelope = z.object({ errors: z.array(z.unknown()) });
const errorTitle = z.object({ title: z.string() });

/**
 * Parameters for a docket search (`GET /v4/dockets`). `sort` is omitted so
 * Regulations.gov's relevance ranking stands.
 */
export interface DocketSearchParams {
  agencyId?: string | undefined;
  docketType?: 'Rulemaking' | 'Nonrulemaking' | undefined;
  page: number;
  perPage: number;
  searchTerm: string;
}

/**
 * Parameters for a docket fetch. A `searchTerm` narrows the documents by
 * Regulations.gov full-text search and leaves them in its relevance order;
 * without one they list newest first.
 */
export interface DocketParams {
  docketId: string;
  documentTypes?: string[] | undefined;
  page: number;
  perPage: number;
  searchTerm?: string | undefined;
  subtype?: string | undefined;
}

/**
 * A comment list query targets either a document object ID or a docket ID, and
 * optionally narrows it by comment text and an inclusive posted-date window
 * (`YYYY-MM-DD`; the API answers a datetime with a 400).
 */
export interface CommentListParams {
  cursor?: CommentCursor | undefined;
  filter: { commentOnId: string } | { docketId: string };
  page: number;
  perPage: number;
  postedAfter?: string | undefined;
  postedBefore?: string | undefined;
  searchTerm?: string | undefined;
}

export class RegulationsGovService {
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;

  constructor(_config: AppConfig, _storage: StorageService) {
    const cfg = getServerConfig();
    this.baseUrl = cfg.regulationsGovBaseUrl.replace(/\/$/, '');
    this.apiKey = cfg.regulationsGovApiKey;
  }

  /** Whether a Regulations.gov API key is configured. */
  hasKey(): boolean {
    return typeof this.apiKey === 'string' && this.apiKey.length > 0;
  }

  /** Search dockets by full-text term, optionally narrowed by agency and docket type. */
  async searchDockets(params: DocketSearchParams, ctx: Context): Promise<DocketSearchResult> {
    const search = new URLSearchParams({
      'filter[searchTerm]': params.searchTerm,
      'page[size]': String(params.perPage),
      'page[number]': String(params.page),
    });
    if (params.agencyId) search.set('filter[agencyId]', params.agencyId);
    if (params.docketType) search.set('filter[docketType]', params.docketType);
    const url = `${this.baseUrl}/dockets?${search.toString()}`;
    const raw = await this.fetchJson<JsonApiList<RawDocketSummaryAttributes>>(
      url,
      ctx,
      'RegulationsGovService.searchDockets',
    );

    const dockets: DocketSummary[] = (raw.data ?? [])
      .map((d) => normalizeDocketSummary(d))
      .filter((d): d is DocketSummary => d !== null);

    return { totalCount: raw.meta?.totalElements ?? dockets.length, dockets };
  }

  /** Fetch a docket's metadata plus the documents filed in it. */
  async getDocket(params: DocketParams, ctx: Context): Promise<DocketResult> {
    const docketUrl = `${this.baseUrl}/dockets/${encodeURIComponent(params.docketId)}`;
    const docketRaw = await this.fetchJson<JsonApiSingle<RawDocketAttributes>>(
      docketUrl,
      ctx,
      'RegulationsGovService.getDocket',
    );
    const attrs = docketRaw.data?.attributes ?? {};

    const docSearch = new URLSearchParams({
      'filter[docketId]': params.docketId,
      'page[size]': String(params.perPage),
      'page[number]': String(params.page),
    });
    // A sort overrides relevance: under -postedDate the best match can fall off page 1.
    if (params.searchTerm) docSearch.set('filter[searchTerm]', params.searchTerm);
    else docSearch.set('sort', '-postedDate');
    if (params.subtype) docSearch.set('filter[subtype]', params.subtype);
    for (const type of params.documentTypes ?? []) {
      docSearch.append('filter[documentType]', type);
    }
    const docsUrl = `${this.baseUrl}/documents?${docSearch.toString()}`;
    const docsRaw = await this.fetchJson<JsonApiList<RawDocumentAttributes>>(
      docsUrl,
      ctx,
      'RegulationsGovService.getDocketDocuments',
    );

    const documents: RegDocument[] = (docsRaw.data ?? [])
      .map((d) => normalizeDocument(d))
      .filter((d): d is RegDocument => d !== null);
    const buckets = docsRaw.meta?.aggregations?.subtype;

    return {
      docketId: params.docketId,
      title: attrs.title ?? '(untitled docket)',
      docketType: attrs.docketType ?? null,
      agencyId: attrs.agencyId ?? null,
      rin: attrs.rin ?? null,
      abstract: attrs.dkAbstract ?? null,
      modifyDate: attrs.modifyDate ?? null,
      objectId: attrs.objectId ?? null,
      documentCount: docsRaw.meta?.totalElements ?? documents.length,
      ...(buckets && {
        subtypeCounts: buckets.map(({ label, docCount }) => ({ subtype: label, count: docCount })),
      }),
      documents,
    };
  }

  /**
   * Whether Regulations.gov holds a docket with this ID. `filter[docketId]`
   * answers an ID it does not know with zero results rather than an error, so an
   * empty docket listing is ambiguous until the single-docket endpoint settles
   * it: both of its "no such record" answers (404, and the 400 for an ID it
   * cannot parse) mean missing, and every other failure propagates.
   */
  async docketExists(docketId: string, ctx: Context): Promise<boolean> {
    const url = `${this.baseUrl}/dockets/${encodeURIComponent(docketId)}`;
    try {
      await this.fetchJson<JsonApiSingle<RawDocketAttributes>>(
        url,
        ctx,
        'RegulationsGovService.docketExists',
      );
      return true;
    } catch (err) {
      if (err instanceof McpError && err.code === JsonRpcErrorCode.NotFound) return false;
      throw err;
    }
  }

  /** List comments on a document (by object ID) or a docket (by docket ID). */
  async listComments(params: CommentListParams, ctx: Context): Promise<CommentListResult> {
    const { cursor } = params;
    const search = new URLSearchParams({
      'page[size]': String(params.perPage),
      'page[number]': String(cursor?.page ?? params.page),
      sort: cursor ? 'lastModifiedDate,documentId' : '-postedDate',
    });
    if (cursor?.since) search.set('filter[lastModifiedDate][ge]', cursor.since);
    if ('commentOnId' in params.filter) {
      search.set('filter[commentOnId]', params.filter.commentOnId);
    } else {
      search.set('filter[docketId]', params.filter.docketId);
    }
    if (params.searchTerm) search.set('filter[searchTerm]', params.searchTerm);
    if (params.postedAfter) search.set('filter[postedDate][ge]', params.postedAfter);
    if (params.postedBefore) search.set('filter[postedDate][le]', params.postedBefore);
    const url = `${this.baseUrl}/comments?${search.toString()}`;
    const raw = await this.fetchJson<JsonApiList<RawCommentAttributes>>(
      url,
      ctx,
      'RegulationsGovService.listComments',
      cursor,
    );

    // Check every cursor row before normalization can discard an absent ID.
    const { skip, ...progress } = cursor?.advance(raw, params.perPage) ?? { skip: 0 };
    const rows = raw.data ?? [];
    const comments: CommentSummary[] = (skip ? rows.slice(skip) : rows)
      .map(normalizeCommentSummary)
      .filter((c) => c !== null);

    return { totalCount: raw.meta?.totalElements ?? comments.length, comments, ...progress };
  }

  /** Fetch one comment's full detail and attachments by comment ID. */
  async getComment(commentId: string, ctx: Context): Promise<CommentDetailResult> {
    const url = `${this.baseUrl}/comments/${encodeURIComponent(commentId)}?include=attachments`;
    const raw = await this.fetchJson<JsonApiSingle<RawCommentAttributes>>(
      url,
      ctx,
      'RegulationsGovService.getComment',
    );
    return normalizeCommentDetail(commentId, raw);
  }

  /**
   * Resolve a Federal Register document number to the Regulations.gov document
   * carrying it, through the exact-match `filter[frDocNum]`. Null when no
   * document carries that number — a text search would instead rank documents
   * that merely quote it. The filter is case-sensitive (`e9-25990` matches
   * nothing), so callers pass the number normalized. When several documents
   * carry one number, the first with an object ID is taken.
   */
  async resolveFrDocument(
    frDocumentNumber: string,
    ctx: Context,
  ): Promise<ResolvedDocument | null> {
    const search = new URLSearchParams({
      'filter[frDocNum]': frDocumentNumber,
      'page[size]': '5',
      'page[number]': '1',
    });
    const url = `${this.baseUrl}/documents?${search.toString()}`;
    const raw = await this.fetchJson<JsonApiList<RawDocumentAttributes>>(
      url,
      ctx,
      'RegulationsGovService.resolveFrDocument',
    );
    for (const d of raw.data ?? []) {
      const resolved = toResolvedDocument(d);
      if (resolved) return resolved;
    }
    return null;
  }

  /**
   * Resolve a Regulations.gov document ID (`EPA-HQ-OW-2022-0114-0027`) to the
   * object ID comments are filed against, through the single-document endpoint.
   * A document that does not exist leaves as `not_found`.
   */
  async resolveDocument(documentId: string, ctx: Context): Promise<ResolvedDocument> {
    const url = `${this.baseUrl}/documents/${encodeURIComponent(documentId)}`;
    const missing = (cause?: unknown) =>
      notFound(
        `No Regulations.gov document ${documentId} to list comments on.`,
        { documentId, reason: 'not_found' },
        { cause },
      );
    let raw: JsonApiSingle<RawDocumentAttributes>;
    try {
      raw = await this.fetchJson<JsonApiSingle<RawDocumentAttributes>>(
        url,
        ctx,
        'RegulationsGovService.resolveDocument',
      );
    } catch (err) {
      // The shared 404 text names a docket example; this lookup has one ID to name.
      if (err instanceof McpError && err.code === JsonRpcErrorCode.NotFound) throw missing(err);
      throw err;
    }
    const resolved = raw.data ? toResolvedDocument(raw.data) : null;
    if (!resolved) throw missing();
    return resolved;
  }

  /**
   * Fetch one document's detail by document ID — its main file in each format
   * and its attachments, which the `/documents` list never carries. A document
   * that does not exist leaves as `not_found` naming the ID.
   */
  async getDocument(documentId: string, ctx: Context): Promise<DocumentDetailResult> {
    const url = `${this.baseUrl}/documents/${encodeURIComponent(documentId)}?include=attachments`;
    let raw: JsonApiSingle<RawDocumentAttributes>;
    try {
      raw = await this.fetchJson<JsonApiSingle<RawDocumentAttributes>>(
        url,
        ctx,
        'RegulationsGovService.getDocument',
      );
    } catch (err) {
      // The shared 404 text names a docket example; this lookup has one ID to name.
      if (err instanceof McpError && err.code === JsonRpcErrorCode.NotFound) {
        throw notFound(
          `Regulations.gov has no document ${documentId}.`,
          { documentId, reason: 'not_found' },
          { cause: err },
        );
      }
      throw err;
    }
    return normalizeDocumentDetail(documentId, raw);
  }

  /**
   * Fetch + parse JSON with key header and retry; maps 401/403 → auth_required,
   * 429 → rate_limited, and both flavours of "no such record" (404, and the 400
   * Regulations.gov issues for an ID it cannot parse) → not_found. Whatever
   * survives retry as a transport failure leaves as upstream_unavailable.
   *
   * The request goes through `fetchUpstream` rather than bare `fetch` so a
   * connect-level failure — one that never produces a `Response`, so none of the
   * status branches below can see it — is classified as a transport failure
   * instead of reaching the caller as an unclassified `InternalError`. The
   * branches themselves need the live `Response` (the 400 discrimination reads
   * the body, the 429 reads `Retry-After`), which is why this is not
   * `fetchWithTimeout`: that helper turns every non-2xx into a thrown `McpError`
   * before the caller sees it, and its `expectedStatuses` option only lowers the
   * log severity of that throw.
   *
   * Keeping the raw `Response` used to mean keeping no deadline either — this
   * leg was bounded by `ctx.signal` alone, so an upstream that accepted the
   * connection and then said nothing held the request open for as long as it
   * pleased, once per retry. `runUpstream` supplies the deadline the branching
   * ruled out, as a signal composed into the request rather than a helper that
   * consumes the response: every branch below still reads a live `Response`, and
   * both the fetch and the `.json()` that follows it are inside the deadline.
   *
   * Retry is scoped to `retryTransportOnly`: a 429 on the shared hourly key is
   * deterministic for the rest of the window, and expressing that here rather
   * than through `data.retryable` keeps the flag — which is also the caller's own
   * backoff hint — from contradicting the contract the keyed tools declare.
   */
  private fetchJson<T>(
    url: string,
    ctx: Context,
    operation: string,
    cursor?: CommentCursor,
  ): Promise<T> {
    const key = this.apiKey;
    if (!key) {
      // Unreachable in normal operation: the keyed tools gate on hasKey() and
      // throw auth_required before any service call. An invariant violation here
      // is a programmer error (a caller bypassed the gate), not an operational one.
      throw internalError('RegulationsGovService called without an API key.', { operation });
    }
    const reqCtx = withExtra(ctx, { operation });
    return runUpstream(
      ctx,
      requestBudget(ctx),
      {
        operation,
        context: reqCtx,
        attemptMs: TIMEOUT_MS,
        baseDelayMs: BASE_DELAY_MS,
        isTransient: retryTransportOnly,
      },
      async (_deadlineMs, signal) => {
        const response = await fetchUpstream(
          url,
          {
            headers: { 'X-Api-Key': key, Accept: 'application/vnd.api+json' },
            signal,
          },
          { service: 'Regulations.gov', operation },
        );
        if (!response.ok) {
          if (response.status === 429) {
            const retryAfter = response.headers.get('retry-after');
            // Surface rate_limited so the agent backs off, rather than
            // retry-storming the shared key's hourly limit. The fail-fast lives
            // in this call's `isTransient`, not in `data.retryable` — that key
            // is also the caller's own backoff hint, and the keyed tools declare this
            // failure retryable.
            throw rateLimited('Regulations.gov rate limit hit (1,000 requests/hour per key).', {
              reason: 'rate_limited',
              ...(retryAfter ? { retryAfter } : {}),
              ...rateLimitRecovery(ctx, retryAfter),
            });
          }
          if (response.status === 401 || response.status === 403) {
            // The same failure the hasKey() gate names, one step further on: a
            // key that is configured but rejected. api.data.gov answers both
            // with 403 (API_KEY_INVALID / API_KEY_MISSING) and reserves 401 for
            // the same class, and the caller's move is identical either way —
            // supply a working key. Raised as Unauthorized because that is the
            // code the keyed tools declare auth_required against; a Forbidden here
            // would answer with a code its own contract contradicts. The
            // upstream body is deliberately not captured: a rejected-credential
            // response is the one place an upstream echoes what it was sent.
            throw unauthorized(
              `Regulations.gov rejected the configured API key (HTTP ${response.status}).`,
              { operation, reason: 'auth_required' },
            );
          }
          if (response.status === 404) {
            // Translate the bare 404 into an actionable not_found so the tool's
            // contract recovery surfaces, rather than "returned HTTP 404".
            throw notFound(
              'No matching docket, document, or comment found on Regulations.gov. Verify the ID (e.g. "EPA-HQ-OAR-2025-0194" for a docket).',
              { operation, reason: 'not_found' },
            );
          }
          if (response.status === 400) {
            // 400 is overloaded upstream: a resource ID the API cannot parse
            // ("Invalid ID: …") sits alongside genuine caller mistakes ("Invalid
            // filter field name: …", "Page size parameter must be …"). Only the
            // first is a missing record, so discriminate on the body's own text
            // rather than on the status. Clone first — httpErrorFromResponse
            // consumes the body for the fall-through case.
            const invalidId = await readInvalidIdTitle(cursor ? response : response.clone());
            signal.throwIfAborted();
            if (invalidId) {
              if (cursor)
                throw notFound('Regulations.gov rejected the comment list target ID.', {
                  operation,
                  reason: 'not_found',
                });
              throw notFound(
                `No matching docket, document, or comment found on Regulations.gov for "${invalidId}". Verify the ID (e.g. "EPA-HQ-OAR-2025-0194" for a docket, "EPA-HQ-OAR-2025-0194-0001" for a document, "EPA-HQ-OAR-2025-0194-31102" for a comment).`,
                { operation, reason: 'not_found' },
              );
            }
            if (cursor)
              throw cursorUnavailable('Regulations.gov rejected the comment cursor query.');
          }
          const failure = await httpErrorFromResponse(response, {
            service: 'Regulations.gov',
            data: { operation },
          });
          if (failure instanceof McpError && failure.code === JsonRpcErrorCode.InvalidParams) {
            throw validationError(failure.message, { ...failure.data }, { cause: failure });
          }
          rethrowTransportFailure(failure);
        }
        return (await response.json()) as T;
      },
    );
  }
}

/**
 * The declared `rate_limited` hint, carrying the wait Regulations.gov asked for
 * when it sent one.
 *
 * `Retry-After` already reaches the JSON surface as `data.retryAfter`, but never
 * reaches a client reading `content[]`, which sees the `Recovery:` line and
 * nothing else — so the number is folded into the hint each tool declares rather
 * than replacing it. Adds nothing when the header is absent, or when the calling
 * definition declares no `rate_limited` recovery: the handler factory then fills
 * the declared hint on its own.
 */
function rateLimitRecovery(ctx: Context, retryAfter: string | null) {
  if (!retryAfter) return {};
  const declared = ctx.recoveryFor('rate_limited');
  if (!('recovery' in declared)) return declared;
  return {
    recovery: { hint: `${declared.recovery.hint} Regulations.gov asked for ${retryAfter}s.` },
  };
}

/**
 * The offending ID from a Regulations.gov 400 whose body reports an unusable
 * resource ID, or null for every other 400. The API answers a single-resource
 * lookup it cannot parse with `{"errors":[{"status":"400","title":"Invalid ID:
 * <id>"}]}`; a malformed request (bad filter name, out-of-range page size)
 * carries a different title and is domain validation rather than malformed
 * JSON-RPC parameters.
 */
async function readInvalidIdTitle(response: Response): Promise<string | null> {
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  const body = errorEnvelope.safeParse(parsed);
  if (!body.success) return null;
  const prefix = 'Invalid ID:';
  for (const error of body.data.errors) {
    const item = errorTitle.safeParse(error);
    if (item.success && item.data.title.startsWith(prefix))
      return item.data.title.slice(prefix.length).trim() || null;
  }
  return null;
}

function matchPassage(html: string | null | undefined) {
  const text = html && stripHtml(html).replace(/\s+/g, ' ');
  return text ? { highlightedContent: text } : {};
}

function normalizeDocketSummary(
  d: JsonApiResource<RawDocketSummaryAttributes>,
): DocketSummary | null {
  const a = d.attributes;
  const docketId = d.id || a?.docketId;
  if (!docketId) return null;
  return {
    docketId,
    title: a?.title ?? '(untitled docket)',
    docketType: a?.docketType ?? null,
    agencyId: a?.agencyId ?? null,
    lastModifiedDate: a?.lastModifiedDate ?? null,
    ...matchPassage(a?.highlightedContent),
  };
}

function normalizeDocument(d: JsonApiResource<RawDocumentAttributes>): RegDocument | null {
  const a = d.attributes;
  if (!d.id || !a?.objectId) return null;
  return {
    documentId: d.id,
    objectId: a.objectId,
    title: a.title ?? '(untitled)',
    documentType: a.documentType ?? 'Unknown',
    postedDate: a.postedDate ?? '',
    frDocNum: a.frDocNum ?? null,
    ...documentClassification(a),
    withdrawn: a.withdrawn ?? false,
  };
}

/** A document's comment-query handles, or null when it carries no object ID. */
function toResolvedDocument(d: JsonApiResource<RawDocumentAttributes>): ResolvedDocument | null {
  const objectId = d.attributes?.objectId;
  if (!d.id || !objectId) return null;
  return { documentId: d.id, objectId, docketId: d.attributes?.docketId ?? null };
}

function normalizeCommentSummary(c: JsonApiResource<RawCommentAttributes>): CommentSummary | null {
  const a = c.attributes;
  if (!c.id) return null;
  return {
    commentId: c.id,
    title: a?.title ?? '(untitled comment)',
    documentType: a?.documentType ?? 'Public Submission',
    postedDate: a?.postedDate ?? '',
    agencyId: a?.agencyId ?? null,
    objectId: a?.objectId ?? '',
    withdrawn: a?.withdrawn ?? false,
    ...matchPassage(a?.highlightedContent),
  };
}

/**
 * Collect attachments from a JSON:API `included[]` block, in upload order
 * (`docOrder`; one without it goes last). An attachment whose file is withheld
 * is kept with no formats and the reason Regulations.gov gives, so a caller can
 * tell it exists.
 */
function collectAttachments(
  included: Array<JsonApiResource<RawAttachmentAttributes>> | undefined,
): Attachment[] {
  // No docOrder sorts last; ∞ − ∞ is NaN, so `|| 0` keeps such ties in arrival order.
  const uploadOrder = (r: JsonApiResource<RawAttachmentAttributes>) =>
    r.attributes?.docOrder ?? Number.POSITIVE_INFINITY;
  return (included ?? [])
    .filter((r) => r.type === 'attachments')
    .sort((a, b) => uploadOrder(a) - uploadOrder(b) || 0)
    .map((r) => ({
      title: r.attributes?.title ?? '(untitled attachment)',
      formats: collectFormats(r.attributes?.fileFormats),
      restrictReasonType: r.attributes?.restrictReasonType ?? null,
    }));
}

/** The downloadable files of a document or attachment; a format entry with no URL is no file. */
function collectFormats(fileFormats: RawFileFormat[] | null | undefined): FileFormat[] {
  return (fileFormats ?? [])
    .filter(
      (f): f is RawFileFormat & { fileUrl: string } =>
        typeof f?.fileUrl === 'string' && f.fileUrl.length > 0,
    )
    .map((f) => ({
      format: f.format ?? 'unknown',
      fileUrl: f.fileUrl,
      size: typeof f.size === 'number' ? f.size : null,
    }));
}

function documentClassification(a: RawDocumentAttributes) {
  return {
    subtype: a.subtype ?? null,
    commentEndDate: a.commentEndDate ?? null,
    commentPeriodOpen: a.openForComment ?? null,
  };
}

function normalizeDocumentDetail(
  documentId: string,
  raw: JsonApiSingle<RawDocumentAttributes>,
): DocumentDetailResult {
  const a = raw.data?.attributes ?? {};
  return {
    documentId,
    docketId: a.docketId ?? null,
    title: a.title ?? null,
    documentType: a.documentType ?? null,
    ...documentClassification(a),
    reasonWithdrawn: a.reasonWithdrawn ?? null,
    postedDate: a.postedDate ?? null,
    frDocNum: a.frDocNum ?? null,
    objectId: a.objectId ?? null,
    withdrawn: a.withdrawn ?? null,
    abstract: a.docAbstract ?? null,
    pageCount: typeof a.pageCount === 'number' && a.pageCount > 0 ? a.pageCount : null,
    fileFormats: collectFormats(a.fileFormats),
    attachments: collectAttachments(raw.included),
    restrictReasonType: a.restrictReasonType ?? null,
  };
}

/**
 * Reduce comment HTML (a body, or a search hit's `highlightedContent`) to text:
 * line-breaking tags become newlines, every other tag goes, then character
 * references decode in one pass — tags first, so an escaped `&lt;b&gt;` survives
 * as the text `<b>`. A tag opens as HTML opens one — `<` then a letter, `/`,
 * `!`, or `?` — and never spans another `<`, so a less-than sign in the text
 * ("levels < 4 ppt", "<4 ppt") is kept rather than read as the start of a tag
 * running to the next `>`, and a run of openers with no closer stays linear. A
 * non-breaking space collapses like any other space.
 */
function stripHtml(html: string): string {
  const text = html
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li)\s*>/gi, '\n')
    .replace(/<[A-Za-z/!?][^<>]*>/g, '');
  return decodeCharacterReferences(text)
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * A submitter name or rulemaking title: capitalized/numeric tokens (or
 * parenthesized acronyms) joined by single spaces, with a closed set of
 * lowercase connectors. Tokens never contain spaces or newlines, keeping
 * matching linear-time.
 */
const NAME_OR_TITLE =
  /^(?:the )?(?:[\p{Lu}\d][\p{L}\p{M}\p{N}'’&/-]*|\([\p{Lu}\d]+\))(?: (?:[\p{Lu}\d][\p{L}\p{M}\p{N}'’&/-]*|\([\p{Lu}\d]+\)|and|of|the|for|de|in|regarding))*$/u;

/**
 * Docket-reference cover line prefix: `"See attached file regarding Docket ID:
 * <docket-id>"` (optional leading `"please"`, optional `"the"`, plural or
 * `(s)` noun, ID marker punctuation, and either end-of-body or `"; <title>"`).
 */
const DOCKET_REF_COVER =
  /^(?:please )?see (?:the )?attached (?:file|document|comment)(?:s|\(s\))? regarding docket(?: id)?(?:: ?| ?# ?| (?:no\.? )?)[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)+(\.?$|; ?)/i;

/**
 * Recognize complete cover notes. When an introduction names a submitter,
 * docket, or topic, accept a name or title as its remainder and leave prose
 * inline.
 */
function isStubBody(text: string | null): boolean {
  if (!text) return true;
  const trimmed = text.trim();
  if (trimmed.length === 0) return true;
  if (
    /^(please\s+)?see\s+(the\s+)?attach(ed|ment\(s\)|ments?)(\s+(file|document|comment)s?(\(s\))?)?\.?$/i.test(
      trimmed,
    ) ||
    /^(?:please )?see (?:the )?(?:files?|documents?|comments?) attached\.?$/i.test(trimmed)
  ) {
    return true;
  }

  const docketRef = DOCKET_REF_COVER.exec(trimmed);
  if (docketRef) {
    if (!docketRef[1]?.startsWith(';')) return true;
    const remainder = trimmed.slice(docketRef[0].length).replace(/\.$/, '');
    return NAME_OR_TITLE.test(remainder);
  }

  const introduction =
    /^(?:(?:please )?see (?:the )?attached (?:comments? from|documents? with comments and editorial corrections submitted by)|attached is (?:a |the )?comment letter by) /i.exec(
      trimmed,
    );
  if (!introduction) return false;

  const description = trimmed.slice(introduction[0].length).replace(/\.$/, '');
  return NAME_OR_TITLE.test(description);
}

function normalizeCommentDetail(
  commentId: string,
  raw: JsonApiSingle<RawCommentAttributes>,
): CommentDetailResult {
  const a = raw.data?.attributes ?? {};
  const attachments = collectAttachments(raw.included);
  const bodyText =
    typeof a.comment === 'string' && a.comment.length > 0 ? stripHtml(a.comment) : null;
  const submitterName = [a.firstName, a.lastName]
    .filter((s): s is string => typeof s === 'string' && s.length > 0)
    .join(' ');

  return {
    commentId,
    title: a.title ?? '(untitled comment)',
    docketId: a.docketId ?? null,
    commentOnDocumentId: a.commentOnDocumentId ?? null,
    postedDate: a.postedDate ?? '',
    receivedDate: a.receiveDate ?? null,
    postmarkDate: a.postmarkDate ?? null,
    duplicateComments: typeof a.duplicateComments === 'number' ? a.duplicateComments : null,
    submitterName: submitterName.length > 0 ? submitterName : null,
    organization: a.organization ?? null,
    abstract: a.docAbstract ?? null,
    govAgency: a.govAgency ?? null,
    govAgencyType: a.govAgencyType ?? null,
    reasonWithdrawn: a.reasonWithdrawn ?? null,
    subtype: a.subtype ?? null,
    category: a.category ?? null,
    bodyText,
    attachmentOnly: attachments.length > 0 && isStubBody(bodyText),
    attachments,
    withdrawn: a.withdrawn ?? false,
    restrictReason: a.restrictReason ?? null,
  };
}

// --- Init/accessor pattern ---

let _service: RegulationsGovService | undefined;

export function initRegulationsGovService(config: AppConfig, storage: StorageService): void {
  _service = new RegulationsGovService(config, storage);
}

export function getRegulationsGovService(): RegulationsGovService {
  if (!_service) {
    throw new Error(
      'RegulationsGovService not initialized — call initRegulationsGovService() in setup()',
    );
  }
  return _service;
}
