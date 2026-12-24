/**
 * @fileoverview regulations_find_comments — fetch public comments on a Federal
 * Register document or a Regulations.gov docket, or one comment's full detail and
 * attachments. The unique corpus of what citizens and organizations submitted.
 * Key-gated. Exactly one of the four targeting parameters selects the mode; the
 * handler counts the supplied targets before doing any work, so neither zero nor
 * two can resolve by branch order. A document named by document ID or FR number
 * resolves to its object ID first, and one that resolves to nothing is not_found
 * rather than an empty list; a docket that lists no comments is looked up itself,
 * so one Regulations.gov does not hold is not_found too. Docket, document, and
 * comment IDs are sent uppercase. List mode narrows by comment text and posted date,
 * validated before any request. Flags when a comment's substance lives in an
 * attachment rather than inline text, surfacing the attachment download URLs.
 * @module mcp-server/tools/definitions/find-comments.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import {
  frDocumentNumber,
  normalizeFrDocumentNumber,
} from '@/services/federal-register/document-number.js';
import { normalizeInputs } from '@/services/printed-inputs.js';
import { openCommentCursor } from '@/services/regulations-gov/comment-cursor.js';
import { getRegulationsGovService } from '@/services/regulations-gov/regulations-gov-service.js';
import type { ResolvedDocument } from '@/services/regulations-gov/types.js';
import { isoDate } from './date-input.js';
import { escapePipes, formatAttachment, formatCount } from './format-utils.js';
import { pageSpan, REGULATIONS_GOV_PAGE_CEILING, raisePerPageAdvice } from './paging.js';
import { clampSize, joinNotices, perPageInput, type SizeLimit } from './size-limit.js';

/** per_page bounds; Regulations.gov serves pages of 5 to 250. */
const PER_PAGE: SizeLimit = { name: 'per_page', min: 5, max: 250, default: 25 };

/**
 * The four mutually exclusive targeting parameters, in the order the error
 * message lists them. `comment_id` selects detail mode; the other three each
 * select a list scope. A parameter present but empty or whitespace-only counts
 * as absent — form-based clients send `""` for a field the caller left untouched.
 */
const TARGET_PARAMS = [
  'docket_id',
  'document_object_id',
  'fr_document_number',
  'comment_id',
] as const;

type TargetParam = (typeof TARGET_PARAMS)[number];

/**
 * A Regulations.gov object ID: 16 hex characters (`0900006485883ec6`). Document
 * IDs are docket-prefixed (`EPA-HQ-OW-2022-0114-0027`), so the two never collide.
 * Matched in either case and sent lowercase: `filter[commentOnId]` matches
 * nothing for the uppercase form.
 */
const OBJECT_ID = /^[0-9a-f]{16}$/i;

/**
 * The characters Regulations.gov docket, document, comment, and object IDs are
 * made of. A value with any other character names no record, and sent anyway it
 * misleads: in a URL path `..` resolves to the API root and an encoded `/` draws
 * a 403 that reads as a rejected key; as a filter, whitespace draws a 500. So it
 * answers not_found without a request.
 */
const REGULATIONS_GOV_ID = /^[A-Za-z0-9_-]+$/;

/**
 * A target ID in the one case Regulations.gov serves it. Docket, document, and
 * comment IDs carry no lowercase letter, and the single-record endpoints answer
 * one with HTTP 400 `Invalid ID`, so they go up uppercased; an object ID is the
 * reverse, matched by `filter[commentOnId]` only in lowercase. An FR number is
 * not a Regulations.gov ID and keeps its own normalization.
 */
function canonicalTarget(param: TargetParam, value: string): string {
  if (param === 'fr_document_number') return normalizeFrDocumentNumber(value);
  if (param === 'document_object_id' && OBJECT_ID.test(value)) return value.toLowerCase();
  return value.toUpperCase();
}

/** The recovery for a docket_id Regulations.gov holds no docket for. */
const UNKNOWN_DOCKET_RECOVERY =
  "Pass the Regulations.gov docket ID — regulationsGovDocketId on a regulations_search_rules or regulations_list_open_comments row, or docketId from regulations_get_document — not an entry of the printed docketIds, which are often the agency's own numbers.";

/** What each ID-valued target must be, for the not_found a malformed one answers. */
const NOT_AN_ID: Record<Exclude<TargetParam, 'fr_document_number'>, string> = {
  docket_id: 'a Regulations.gov docket ID, so there are no comments to list',
  document_object_id:
    'a Regulations.gov object ID or document ID, so there is no document to list comments on',
  comment_id: 'a Regulations.gov comment ID, so there is no comment to read',
};

/** The active list filters as a phrase appended to the target ("matching "PFOA", posted …"). */
function filterPhrase(filters: {
  searchTerm: string | undefined;
  postedAfter: string | undefined;
  postedBefore: string | undefined;
}): string {
  const parts: string[] = [];
  if (filters.searchTerm) parts.push(`matching "${filters.searchTerm}"`);
  if (filters.postedAfter && filters.postedBefore) {
    parts.push(`posted ${filters.postedAfter} through ${filters.postedBefore}`);
  } else if (filters.postedAfter) {
    parts.push(`posted on or after ${filters.postedAfter}`);
  } else if (filters.postedBefore) {
    parts.push(`posted on or before ${filters.postedBefore}`);
  }
  return parts.join(', ');
}

export const findCommentsTool = tool('regulations_find_comments', {
  title: 'regulations_find_comments',
  description:
    "Fetch public comments on a Federal Register document or a Regulations.gov docket. Provide exactly one target: docket_id (all comments in a docket), document_object_id (one document by object ID or document ID), fr_document_number (resolves the FR number to its Regulations.gov document), or comment_id (one comment's full detail and attachments). Filter lists by search_term for matching passages and posted_after/posted_before for posted dates. Lists default to newest posted first and omit full bodies and attachment details. Use cursor to walk beyond 40 pages in modification order. Call with comment_id to read the body, submission classification and attachment download URLs. When attachments exist and the body is empty or just a cover note, attachmentOnly is true. Requires REGULATIONS_GOV_API_KEY (free at https://api.data.gov/signup/).",
  annotations: { readOnlyHint: true, openWorldHint: true },
  input: z
    .object({
      docket_id: z
        .string()
        .optional()
        .describe(
          'Fetch all comments in a docket by Regulations.gov docket ID (e.g. "EPA-HQ-OAR-2025-0194") — regulationsGovDocketId on a regulations_search_rules or regulations_list_open_comments row, or docketId from regulations_get_document, not an entry of the printed docketIds. Broadest scope. Exactly one of docket_id / document_object_id / fr_document_number / comment_id is required — supplying two is rejected, not resolved by precedence.',
        ),
      document_object_id: z
        .string()
        .optional()
        .describe(
          'Fetch comments on one specific Regulations.gov document, by either handle: its object ID, 16 hex characters (e.g. "0900006485883ec6", the objectId in regulations_get_docket\'s documents), or its document ID (e.g. "EPA-HQ-OW-2022-0114-0027", the regulationsGovDocumentId from regulations_get_document). Comments usually attach to the docket\'s primary (proposed-rule) document. Mutually exclusive with the other three targeting parameters.',
        ),
      fr_document_number: z
        .union([
          z.literal(''),
          frDocumentNumber().describe(
            'Federal Register document number (e.g. "2023-05471", "E9-25990", or with a leading "FR Doc." / "FR Doc No:" prefix).',
          ),
        ])
        .optional()
        .describe(
          'Convenience: fetch comments on the Regulations.gov document carrying a Federal Register number (e.g. "2023-05471"; older numbers like "E9-25990" and leading printed prefixes such as "FR Doc." or "FR Doc No:" are accepted too). A Regulations.gov document ID ("EPA-HQ-OW-2022-0114-0027") is not an FR number; pass it as document_object_id. Saves a get_document → get_docket hop. A document that is not on Regulations.gov — a presidential document, for one — answers not_found. Mutually exclusive with the other three targeting parameters.',
        ),
      comment_id: z
        .string()
        .optional()
        .describe(
          'Fetch one comment\'s full detail and attachments by its Regulations.gov comment ID (e.g. "EPA-HQ-OAR-2025-0194-31102"). Use to read a single comment\'s body after finding it in a list. Mutually exclusive with the other three targeting parameters — pass it alone, not alongside the docket it came from — and takes none of the list filters.',
        ),
      search_term: z
        .string()
        .optional()
        .describe(
          'List mode: keep only comments whose text matches, as Regulations.gov full-text search reads it — stemmed, so "flaring" also matches "flare" and "flares". Each hit then carries highlightedContent, the passages that matched.',
        ),
      posted_after: z
        .union([z.literal(''), isoDate()])
        .optional()
        .describe(
          'List mode: earliest posted date, inclusive, ISO 8601 (YYYY-MM-DD), a real calendar day. Repeat it on every cursor call.',
        ),
      posted_before: z
        .union([z.literal(''), isoDate()])
        .optional()
        .describe(
          'List mode: latest posted date, inclusive, ISO 8601 (YYYY-MM-DD), a real calendar day. The same date as posted_after selects that one day.',
        ),
      per_page: perPageInput(
        PER_PAGE,
        (bounds) =>
          `Comments per page (${bounds}). Keep the same effective size throughout a cursor walk.`,
      ),
      cursor: z
        .string()
        .optional()
        .describe(
          'List mode only. Start with "*" then pass nextCursor unchanged with the same target, filters and per_page. Each call reads one page sorted by lastModifiedDate then documentId. Overlap can leave a short or empty page. Continue while nextCursor is present. Edits during a walk can cause skips or duplicates. Blank means ordinary paging.',
        ),
      page: z
        .number()
        .int()
        .min(1)
        .meta({ maximum: REGULATIONS_GOV_PAGE_CEILING })
        .optional()
        .default(1)
        .describe(
          'Page number (1–40, default 1) for newest-posted order. Use totalPages and nextPage up to 40 pages (10,000 comments at per_page 250). With cursor, omit page or use 1.',
        ),
    })
    .refine(
      (input) => Boolean(input.cursor?.trim()) || input.page <= REGULATIONS_GOV_PAGE_CEILING,
      {
        path: ['page'],
        message: `page must be at most ${REGULATIONS_GOV_PAGE_CEILING}.`,
      },
    ),
  inputAliases: { limit: 'per_page', query: 'search_term' },
  output: z.object({
    mode: z.enum(['list', 'detail']).describe('Which mode produced this result.'),
    // --- list mode ---
    target: z
      .string()
      .optional()
      .describe(
        'What was queried — the docket, document, or FR document, with any search_term and posted-date filters (list mode).',
      ),
    comments: z
      .array(
        z
          .object({
            commentId: z.string().describe('Comment ID — chains into comment_id for full detail.'),
            title: z.string().describe('Comment title (e.g. "Comment from Gates, Andrew").'),
            documentType: z.string().describe('Document type (e.g. "Public Submission").'),
            postedDate: z.string().describe('Posted date.'),
            agencyId: z.string().nullable().describe('Agency ID, or null.'),
            objectId: z.string().describe('Comment object ID.'),
            withdrawn: z.boolean().describe('True when the comment was withdrawn.'),
            highlightedContent: z
              .string()
              .optional()
              .describe(
                'The passages of the comment text that matched search_term, as plain text — present only when search_term was given.',
              ),
          })
          .describe('One comment summary.'),
      )
      .optional()
      .describe(
        'Comments matching the target, this page (list mode). Bodies/attachments require comment_id detail mode.',
      ),
    // --- detail mode ---
    commentId: z.string().optional().describe('Comment ID (detail mode).'),
    title: z.string().optional().describe('Comment title (detail mode).'),
    docketId: z.string().nullable().optional().describe('Docket ID, or null (detail mode).'),
    commentOnDocumentId: z
      .string()
      .nullable()
      .optional()
      .describe('Document the comment was filed on, or null (detail mode).'),
    postedDate: z.string().optional().describe('Posted date (detail mode).'),
    receivedDate: z
      .string()
      .nullable()
      .optional()
      .describe(
        'Date Regulations.gov received the comment, or null when not recorded (detail mode).',
      ),
    postmarkDate: z
      .string()
      .nullable()
      .optional()
      .describe(
        'Postmark on a mailed submission, or null — many agencies record none (detail mode).',
      ),
    abstract: z
      .string()
      .nullable()
      .optional()
      .describe('Agency abstract, which may state a campaign’s size, or null (detail mode).'),
    govAgency: z
      .string()
      .nullable()
      .optional()
      .describe('Government agency submitting the comment, or null (detail mode).'),
    govAgencyType: z
      .string()
      .nullable()
      .optional()
      .describe('Type of submitting government, such as State or Tribal, or null (detail mode).'),
    reasonWithdrawn: z
      .string()
      .nullable()
      .optional()
      .describe('Reason for withdrawal, or null (detail mode).'),
    duplicateComments: z
      .number()
      .nullable()
      .optional()
      .describe(
        'Reported duplicate count, or null (detail mode). Even 0 or 1 can accompany a mass-mail campaign. Check subtype and abstract for the agency’s campaign description and copy count.',
      ),
    submitterName: z
      .string()
      .nullable()
      .optional()
      .describe('Submitter name when public, or null (detail mode).'),
    organization: z
      .string()
      .nullable()
      .optional()
      .describe('Submitter organization, or null (detail mode).'),
    subtype: z
      .string()
      .nullable()
      .optional()
      .describe('Regulations.gov submission subtype, or null when unavailable (detail mode).'),
    category: z
      .string()
      .nullable()
      .optional()
      .describe('Agency-configured commenter category, or null when unavailable (detail mode).'),
    bodyText: z
      .string()
      .nullable()
      .optional()
      .describe(
        'Comment body, HTML-stripped. May be a cover note when content is in attachments; null when no body was supplied (detail mode).',
      ),
    attachmentOnly: z
      .boolean()
      .optional()
      .describe(
        'True when attachments exist and the body is empty or just a cover note (detail mode).',
      ),
    attachments: z
      .array(
        z
          .object({
            title: z.string().describe('Attachment title.'),
            formats: z
              .array(
                z
                  .object({
                    format: z.string().describe('File format (e.g. "pdf").'),
                    fileUrl: z.string().describe('Download URL.'),
                    size: z.number().nullable().describe('File size in bytes, or null.'),
                  })
                  .describe('One downloadable file format.'),
              )
              .describe(
                'Available file formats for the attachment; empty when the file is withheld.',
              ),
            restrictReasonType: z
              .string()
              .nullable()
              .describe(
                'Why the file is withheld (e.g. "Copyrighted"), or null when Regulations.gov gives no reason.',
              ),
          })
          .describe('One attachment with its available formats.'),
      )
      .optional()
      .describe(
        'Attachments in upload order, withheld ones included — substance lives here when attachmentOnly is true (detail mode).',
      ),
    withdrawn: z
      .boolean()
      .optional()
      .describe('True when the comment was withdrawn (detail mode).'),
    restrictReason: z
      .string()
      .nullable()
      .optional()
      .describe('Reason the comment is restricted, or null (detail mode).'),
  }),
  enrichment: {
    totalCount: z
      .number()
      .optional()
      .describe('Total comments matching the target (initial count for cursor walks).'),
    nextCursor: z
      .string()
      .optional()
      .describe('Pass as cursor with the same list inputs to continue, even after an empty page.'),
    totalPages: z
      .number()
      .optional()
      .describe(
        'Ordinary lists only. Pages at this per_page, at most the 40 Regulations.gov serves, or 0 when none matched.',
      ),
    nextPage: z
      .number()
      .optional()
      .describe('Next page in an ordinary list, present only when a later page holds comments.'),
    truncated: z
      .boolean()
      .optional()
      .describe(
        'True when ordinary paging cannot reach all matches, or a cursor walk stopped with incomplete coverage.',
      ),
    shown: z.number().optional().describe('Comments on this page of a truncated ordinary list.'),
    cap: z
      .number()
      .optional()
      .describe(
        'Reachable comments (40 × per_page) when ordinary paging is truncated. Omitted for cursor walks.',
      ),
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance when per_page exceeds its ceiling, no comments matched, a page is past the end, paging or a cursor cannot reach every comment, or a comment’s substance is in its attachments.',
      ),
  },
  enrichmentTrailer: {
    notice: { render: (value) => (value === undefined ? '' : `> ${escapeMarkdownInline(value)}`) },
    totalPages: { label: 'Total pages' },
    nextPage: { label: 'Next page' },
    nextCursor: { render: (value) => (value === undefined ? '' : `**Next cursor:** \`${value}\``) },
  },
  errors: [
    {
      reason: 'auth_required',
      code: JsonRpcErrorCode.Unauthorized,
      when: 'REGULATIONS_GOV_API_KEY is not configured, or Regulations.gov rejected the key that is.',
      recovery:
        'Set the REGULATIONS_GOV_API_KEY env var to a working key (free at https://api.data.gov/signup/). The Federal Register and eCFR tools work without it.',
    },
    {
      reason: 'target_required',
      code: JsonRpcErrorCode.ValidationError,
      when: 'None of docket_id / document_object_id / fr_document_number / comment_id was given.',
      recovery:
        'Provide one targeting parameter — a docket ID, a document object ID, an FR document number, or a comment ID.',
    },
    {
      reason: 'multiple_targets',
      code: JsonRpcErrorCode.ValidationError,
      when: 'More than one of docket_id / document_object_id / fr_document_number / comment_id was given.',
      recovery:
        'Keep the single target you meant and drop the rest: comment_id reads one comment in detail, the other three list a set. To read a comment found in a docket listing, call again with comment_id alone.',
    },
    {
      reason: 'filter_requires_list_mode',
      code: JsonRpcErrorCode.ValidationError,
      when: 'search_term, posted_after, posted_before or cursor was given with comment_id, which takes no list filters.',
      recovery:
        'Drop the filters to read the comment by comment_id, or replace comment_id with docket_id, document_object_id, or fr_document_number to list the comments the filters match.',
    },
    {
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The cursor is malformed, belongs to another query or page size, or accompanies page above 1.',
      recovery:
        'Omit page and repeat the same target, filters and per_page with the previous nextCursor as cursor, or restart with cursor "*".',
    },
    {
      reason: 'cursor_unavailable',
      code: JsonRpcErrorCode.SerializationError,
      when: 'Regulations.gov rejected the cursor query or returned inconsistent or missing boundary data.',
      recovery:
        'Restart with cursor "*" or omit cursor and narrow the posted-date range for page navigation.',
      thrownBy: 'service',
    },
    {
      reason: 'date_range_inverted',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The start of a date range is later than its end.',
      recovery:
        'Swap the two dates so the start falls on or before the end; passing the same date for both selects that single day.',
    },
    {
      reason: 'not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The target docket, document, or comment does not exist on Regulations.gov (a docket_id that lists no comments is looked up to tell), or no Regulations.gov document carries the FR number.',
      recovery:
        'Verify the ID or number — a document ID looks like "EPA-HQ-OW-2022-0114-0027", an object ID like "0900006485883ec6", and a docket ID ("EPA-HQ-OW-2022-0114") goes in docket_id. A missing regulationsGovDocumentId from regulations_get_document leaves coverage unknown. If fr_document_number finds no match and the document names a docketId, list that docket with docket_id instead.',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'Regulations.gov returned 429.',
      retryable: true,
      recovery: 'Wait and retry — the per-key hourly limit (1,000/hr) was hit.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Regulations.gov returned a 5xx, timed out, or could not be reached at all.',
      recovery: 'Retry after a brief wait.',
      thrownBy: 'service',
    },
  ],

  async handler(raw, ctx) {
    const { input, labelNotice } = normalizeInputs(raw, ctx);
    const service = getRegulationsGovService();
    if (!service.hasKey()) {
      // Stated rather than left to the contract's `when`, which now covers a
      // rejected key too — this branch is only the absent one.
      throw ctx.fail('auth_required', 'REGULATIONS_GOV_API_KEY is not configured.');
    }

    // Resolve which single parameter targets the query before doing any work.
    // Two targets is a caller-state bug — picking one by branch order would
    // answer a question nobody asked, and hide the mistake behind a success.
    // Values are trimmed first, as Regulations.gov trims a padded filter value.
    const given = TARGET_PARAMS.map((name) => [name, input[name]?.trim()] as const).filter(
      (entry): entry is readonly [TargetParam, string] => Boolean(entry[1]),
    );

    const targeted = given[0];
    if (!targeted) {
      throw ctx.fail('target_required');
    }
    if (given.length > 1) {
      throw ctx.fail(
        'multiple_targets',
        `regulations_find_comments takes exactly one targeting parameter; ${given.length} were given (${given.map(([name]) => name).join(', ')}).`,
      );
    }
    const [targetParam, givenValue] = targeted;
    if (targetParam !== 'fr_document_number' && !REGULATIONS_GOV_ID.test(givenValue)) {
      throw ctx.fail('not_found', `"${givenValue}" is not ${NOT_AN_ID[targetParam]}.`);
    }
    const targetValue = canonicalTarget(targetParam, givenValue);

    /**
     * The list filters, validated before any request: a filter on detail mode
     * would be silently ignored, and an inverted window can only answer empty.
     */
    const filters = {
      searchTerm: input.search_term?.trim() || undefined,
      postedAfter: input.posted_after || undefined,
      postedBefore: input.posted_before || undefined,
    };
    const token = input.cursor?.trim() || undefined;
    const activeFilters = Object.entries({
      cursor: targetParam === 'comment_id' ? token : undefined,
      search_term: filters.searchTerm,
      posted_after: filters.postedAfter,
      posted_before: filters.postedBefore,
    })
      .filter(([, value]) => value !== undefined)
      .map(([name]) => name);
    if (targetParam === 'comment_id' && activeFilters.length > 0) {
      throw ctx.fail(
        'filter_requires_list_mode',
        `comment_id reads one comment and takes no filters; ${activeFilters.join(', ')} ${activeFilters.length === 1 ? 'was' : 'were'} given.`,
      );
    }
    if (filters.postedAfter && filters.postedBefore && filters.postedAfter > filters.postedBefore) {
      throw ctx.fail(
        'date_range_inverted',
        `posted_after (${filters.postedAfter}) is later than posted_before (${filters.postedBefore}), so no comment can fall in the window.`,
      );
    }

    // Detail mode: one comment by ID.
    if (targetParam === 'comment_id') {
      const detail = await service.getComment(targetValue, ctx);
      if (detail.attachmentOnly) {
        const withheld = detail.attachments.filter((a) => a.formats.length === 0).length;
        ctx.enrich.notice(
          `The substance of this comment is in ${detail.attachments.length} attachment(s) — see the attachment download URLs.${withheld ? ` ${withheld} of them have no downloadable file (see restrictReasonType).` : ''}`,
        );
      }
      return { mode: 'detail' as const, ...detail };
    }

    /**
     * List mode: turn the one target into an upstream filter. A document named
     * by ID or FR number resolves first, and keeps its docket for the empty notice.
     */
    const size = clampSize(input.per_page, PER_PAGE, 'regulations_find_comments', ctx);
    const inputNotice = joinNotices(size.notice, labelNotice);
    if (labelNotice) ctx.enrich.notice(inputNotice);
    const perPage = size.value;
    const cursor = token
      ? openCommentCursor(
          token,
          JSON.stringify([targetParam, targetValue, filters, perPage]),
          REGULATIONS_GOV_PAGE_CEILING,
        )
      : undefined;
    if (cursor === null || (cursor && input.page !== 1)) throw ctx.fail('invalid_cursor');

    let commentOnId: string | undefined;
    let resolved: ResolvedDocument | undefined;
    let base: string;
    if (targetParam === 'document_object_id') {
      if (OBJECT_ID.test(targetValue)) {
        commentOnId = targetValue;
        base = `document ${commentOnId}`;
      } else {
        resolved = await service.resolveDocument(targetValue, ctx);
        commentOnId = resolved.objectId;
        base = `Regulations.gov document ${resolved.documentId}`;
      }
    } else if (targetParam === 'fr_document_number') {
      const number = targetValue;
      const found = await service.resolveFrDocument(number, ctx);
      if (!found) {
        throw ctx.fail(
          'not_found',
          `No Regulations.gov document carries Federal Register number ${number}, so there are no comments to pull.`,
          { frDocumentNumber: number },
        );
      }
      resolved = found;
      commentOnId = found.objectId;
      base = `FR document ${number} (Regulations.gov document ${found.documentId})`;
    } else {
      base = `docket ${targetValue}`;
    }
    const narrowing = filterPhrase(filters);
    const target = narrowing ? `${base} ${narrowing}` : base;

    const result = await service.listComments(
      {
        filter: commentOnId ? { commentOnId } : { docketId: targetValue },
        ...filters,
        cursor,
        perPage,
        page: input.page,
      },
      ctx,
    );
    const total = result.totalCount;
    if (
      total === 0 &&
      targetParam === 'docket_id' &&
      !(await service.docketExists(targetValue, ctx))
    ) {
      throw ctx.fail(
        'not_found',
        `Regulations.gov has no docket ${targetValue}, so there are no comments to list.`,
        { docketId: targetValue, recovery: { hint: UNKNOWN_DOCKET_RECOVERY } },
      );
    }
    const span = pageSpan({
      total,
      perPage,
      page: input.page,
      ceiling: REGULATIONS_GOV_PAGE_CEILING,
    });
    ctx.enrich.total(total);
    if (!cursor) {
      ctx.enrich({
        totalPages: span.totalPages,
        ...(span.nextPage !== undefined && { nextPage: span.nextPage }),
      });
    }

    if (total === 0) {
      const loosen =
        activeFilters.length > 0
          ? `Loosen or drop ${activeFilters.join(' / ')} to see comments outside the filter.`
          : undefined;
      // The docket was confirmed to exist above; under a filter, loosening is the whole advice.
      const widen = resolved?.docketId
        ? `A rulemaking's comments are often filed on another of its documents, usually the proposed rule — widen to the whole docket with docket_id "${resolved.docketId}".`
        : targetParam === 'docket_id'
          ? loosen
            ? undefined
            : 'The docket exists, but no comments have been posted to it — check that its comment period has opened.'
          : "Comments often attach to the docket's primary document — widen to the docket this object ID was listed in with docket_id, or check the comment period has opened.";
      ctx.enrich.notice(
        joinNotices(inputNotice, `No comments found for ${target}.`, loosen, widen),
      );
    } else if (cursor) {
      if (result.nextCursor) ctx.enrich({ nextCursor: result.nextCursor });
      if (result.stalled) {
        ctx.enrich({ truncated: true });
        ctx.enrich.notice(
          joinNotices(
            inputNotice,
            `Incomplete coverage. One modification second fills all ${REGULATIONS_GOV_PAGE_CEILING} pages, so the cursor cannot advance.`,
            perPage < PER_PAGE.max
              ? `Restart with cursor "*" and per_page ${PER_PAGE.max}.`
              : undefined,
          ),
        );
      }
    } else if (span.pastEnd) {
      ctx.enrich.notice(
        joinNotices(
          inputNotice,
          `Page ${input.page} is past the end: ${formatCount(total)} comments matched, so the last page is ${span.totalPages} at per_page ${perPage}.`,
        ),
      );
    } else if (span.truncated) {
      const raise = raisePerPageAdvice({
        total,
        perPage,
        maxPerPage: PER_PAGE.max,
        ceiling: REGULATIONS_GOV_PAGE_CEILING,
      });
      const guidance = [
        inputNotice,
        `Only ${formatCount(span.reachable)} of ${formatCount(total)} comments are reachable: Regulations.gov serves ${REGULATIONS_GOV_PAGE_CEILING} pages of ${perPage}.`,
        raise,
        'Restart with cursor "*" and omit page to walk the same set in modification order. To narrow the set, use posted_after / posted_before or search_term.',
      ]
        .filter(Boolean)
        .join(' ');
      ctx.enrich.truncated({ shown: result.comments.length, cap: span.reachable, guidance });
    }

    return { mode: 'list' as const, target, comments: result.comments };
  },

  format: (result) => {
    const lines: string[] = [];

    // Render by field presence (not `mode`): a real payload is one mode only, so
    // detail keys on the top-level commentId and list keys on comments[].
    if (result.commentId !== undefined) {
      const attachments = result.attachments ?? [];
      lines.push(
        `**${escapeMarkdownInline(result.title ?? '(untitled comment)')}** (${result.mode} mode)`,
      );
      lines.push(
        `Comment \`${result.commentId ?? '—'}\` · posted ${result.postedDate ?? '—'} · received ${result.receivedDate ?? '—'} · postmarked ${result.postmarkDate ?? '—'}`,
      );
      lines.push(
        `Submitter: ${escapeMarkdownInline(result.submitterName ?? '—')} · organization: ${escapeMarkdownInline(result.organization ?? '—')} · subtype: ${escapeMarkdownInline(result.subtype ?? '—')} · category: ${escapeMarkdownInline(result.category ?? '—')}`,
      );
      lines.push(
        `Docket: ${result.docketId ?? '—'} · on document: ${result.commentOnDocumentId ?? '—'}`,
      );
      lines.push(
        `attachmentOnly: ${result.attachmentOnly ? 'yes' : 'no'} · withdrawn: ${result.withdrawn ? 'yes' : 'no'} · restrictReason: ${escapeMarkdownInline(result.restrictReason ?? 'none')} · duplicateComments: ${result.duplicateComments ?? '—'}`,
      );
      if (result.govAgency != null)
        lines.push(`govAgency: ${escapeMarkdownInline(result.govAgency)}`);
      if (result.govAgencyType != null)
        lines.push(`govAgencyType: ${escapeMarkdownInline(result.govAgencyType)}`);
      if (result.reasonWithdrawn != null)
        lines.push(`reasonWithdrawn: ${escapeMarkdownInline(result.reasonWithdrawn)}`);
      if (result.abstract != null) lines.push(`Abstract: ${escapeMarkdownInline(result.abstract)}`);
      lines.push('');
      if (result.duplicateComments != null && result.duplicateComments > 1) {
        lines.push(
          `> This is a mass-mail campaign record standing for ${formatCount(result.duplicateComments)} identical submissions.`,
        );
      }
      if (result.attachmentOnly) {
        lines.push(`> The substance of this comment is in ${attachments.length} attachment(s):`);
      }
      lines.push(
        result.bodyText == null ? '_(no inline body text)_' : escapeMarkdownInline(result.bodyText),
      );
      if (attachments.length) {
        lines.push('\n## Attachments');
        for (const a of attachments) lines.push(formatAttachment(a));
      }
      lines.push('');
    }

    if (result.comments !== undefined) {
      lines.push(
        `**Comments on ${escapeMarkdownInline(result.target ?? 'target')}** (${result.mode} mode)`,
      );
      lines.push('');
      lines.push(
        '| Commenter | Type | Posted | Agency | Object ID | Comment ID (→ comment_id for body) |',
      );
      lines.push('|---|---|---|---|---|---|');
      for (const c of result.comments ?? []) {
        const wd = c.withdrawn ? ' (withdrawn)' : '';
        lines.push(
          `| ${escapePipes(c.title)}${wd} | ${c.documentType} | ${c.postedDate} | ${c.agencyId ?? '—'} | ${c.objectId} | \`${c.commentId}\` |`,
        );
        if (c.highlightedContent) {
          lines.push(`| ↳ Match: ${escapePipes(c.highlightedContent)} | | | | | |`);
        }
      }
      lines.push(
        '\n_Comment bodies and attachments are only available via detail mode (pass comment_id)._',
      );
    }

    return [{ type: 'text', text: lines.join('\n').trim() }];
  },
});
