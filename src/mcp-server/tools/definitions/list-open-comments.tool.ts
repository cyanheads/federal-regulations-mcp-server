/**
 * @fileoverview regulations_list_open_comments — documents currently open for
 * public comment (proposed rules and comment-requesting final rules by default,
 * notices on request), filterable by agency and topic. "What can I still weigh in
 * on?" Runs on the Federal Register's open-comment window (keyless), fetched
 * whole, sorted by closing date, and paged locally. Each row's Regulations.gov
 * IDs, comment count, and comment URL come from the FR document's own embedded
 * Regulations.gov info, so the tool is fully functional without a key.
 * @module mcp-server/tools/definitions/list-open-comments.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { easternToday } from '@/services/federal-register/comment-period.js';
import { getFederalRegisterService } from '@/services/federal-register/federal-register-service.js';
import type { OpenCommentType } from '@/services/federal-register/types.js';
import { normalizeInputs } from '@/services/printed-inputs.js';
import { getRegulationsGovService } from '@/services/regulations-gov/regulations-gov-service.js';
import { agencyNotice } from './agency-notice.js';
import { isoDate } from './date-input.js';
import { escapePipes, formatAgencies, formatCount, formatSignificant } from './format-utils.js';
import { clampSize, perPageInput, type SizeLimit } from './size-limit.js';

/** per_page bounds; pages are cut locally from the fetched window. */
const PER_PAGE: SizeLimit = { name: 'per_page', min: 1, max: 1500, default: 20 };

/** The most documents the Federal Register serves for one query. */
const FR_ITEM_LIMIT = 10_000;

/** Proposed rules plus the final rules (direct final, interim final) that request comment. */
const DEFAULT_TYPES: readonly OpenCommentType[] = ['PRORULE', 'RULE'];

/** Whole days from `asOf` (YYYY-MM-DD) to `close` (YYYY-MM-DD); negative clamped to 0. */
function daysBetween(asOf: string, close: string): number {
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const c = Date.parse(`${close}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(c)) return 0;
  return Math.max(0, Math.round((c - a) / 86_400_000));
}

export const listOpenCommentsTool = tool('regulations_list_open_comments', {
  title: 'regulations_list_open_comments',
  description:
    'List Federal Register documents open for public comment, soonest deadline first across the whole fetched window. Filter by document type, agency slug, topic, closing date or EO 12866 significance. Defaults to proposed rules and final rules that take comment (including direct final and interim final rules). Add NOTICE for the much larger set of notices with comment periods. Each row includes significance, affected CFR parts and any Regulations.gov docket and document IDs, comment count and comment URL embedded in the Federal Register record. No key required. Open a document with regulations_get_document or read comments with regulations_find_comments (which, like regulations_get_docket, needs REGULATIONS_GOV_API_KEY).',
  annotations: { readOnlyHint: true, openWorldHint: true },
  input: z.object({
    query: z
      .string()
      .optional()
      .describe(
        'Full-text filter across open documents. Omit to apply only the other filters, including the default document types.',
      ),
    type: z
      .array(z.enum(['PRORULE', 'RULE', 'NOTICE']))
      .optional()
      .describe(
        'Document types to include: PRORULE (proposed rules), RULE (final rules that request comment, including direct final and interim final rules), NOTICE (information-collection and other notices with comment periods — a much larger set). Default, and when empty: ["PRORULE", "RULE"].',
      ),
    agencies: z
      .array(z.string())
      .optional()
      .describe(
        'Federal Register agency slugs such as "environmental-protection-agency". By default, catalog names, unique variants such as "Department of Energy" (including optional country prefixes and "&" for "and"), and acronyms such as "EPA" also resolve case-insensitively. A shared acronym resolves only when it has a sole top-level match. If a value fails, use agencies[].slug from a result. One unrecognized value fails the whole request.',
      ),
    significant: z
      .boolean()
      .optional()
      .describe(
        'Pass true for documents flagged significant under EO 12866 or false for those flagged not significant. Omit to include rules and notices with no determination. The notice counts these exclusions in the fetched window.',
      ),
    closing_before: z
      .union([z.literal(''), isoDate()])
      .optional()
      .describe(
        'Only documents whose comment period closes on or before this date, ISO 8601 (YYYY-MM-DD), a real calendar day. Use to find deadlines you need to act on soon.',
      ),
    per_page: perPageInput(PER_PAGE, (bounds) => `Documents per page (${bounds}).`),
    page: z
      .number()
      .int()
      .min(1)
      .max(FR_ITEM_LIMIT)
      .optional()
      .default(1)
      .describe(
        'Page number, default 1. Pages run over the whole open window in closing-date order; totalPages and nextPage in the response say how far it goes.',
      ),
  }),
  inputAliases: { limit: 'per_page', agency: 'agencies', document_type: 'type' },
  output: z.object({
    asOf: z
      .string()
      .describe(
        'The cutoff for open periods and days remaining — the current date in US Eastern time (ISO 8601). A comment period stays open through 11:59 PM Eastern on its close date.',
      ),
    keyed: z
      .boolean()
      .describe(
        'Whether REGULATIONS_GOV_API_KEY is set, which decides whether regulations_get_docket and regulations_find_comments can follow up on a row. Every row field is filled either way.',
      ),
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
              .describe(
                'Document type — "Proposed Rule", "Rule", or "Notice"; "Unknown" when unlisted.',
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
            publicationDate: z.string().describe('Publication date (ISO 8601).'),
            significant: z
              .boolean()
              .nullable()
              .describe(
                'Whether the Federal Register flags the document significant under EO 12866. A rule or notice with no recorded determination has null.',
              ),
            cfrReferences: z
              .array(
                z
                  .object({
                    title: z.number().describe('CFR title number.'),
                    part: z.string().describe('CFR part.'),
                  })
                  .describe('One affected CFR part.'),
              )
              .describe('Affected CFR parts, empty when none are listed.'),
            commentsCloseOn: z
              .string()
              .describe('Last day of the comment period (ISO 8601), inclusive, in Eastern time.'),
            daysRemaining: z
              .number()
              .describe(
                'Whole days from asOf to commentsCloseOn; 0 means comments close at the end of today.',
              ),
            docketIds: z
              .array(z.string())
              .describe(
                'Docket numbers as the Federal Register prints them — an agency\'s own number ("REG-101355-26"), or an ID inside a wrapper ("Docket No. FAA-2026-8449"). Pass one to regulations_search_rules as docket_id. Not always a Regulations.gov ID: for regulations_get_docket / regulations_find_comments use regulationsGovDocketId.',
              ),
            regulationsGovDocketId: z
              .string()
              .nullable()
              .describe(
                "Regulations.gov docket ID — chains into regulations_get_docket / regulations_find_comments(docket_id). Null when the Federal Register supplies no ID. An <AGENCY>_FRDOC_0001 docket (EPA_FRDOC_0001 holds thousands of documents) is Regulations.gov's catch-all for Federal Register documents outside a rulemaking docket, so use regulationsGovDocumentId for this document's comments instead.",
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
                'Comments Regulations.gov received on this document as of commentCountCheckedAt, or null when the Federal Register supplies no count. Can exceed the comment records regulations_find_comments lists.',
              ),
            commentUrl: z
              .string()
              .nullable()
              .describe(
                'Regulations.gov page for submitting a comment on this document, as the Federal Register lists it; null when it lists none.',
              ),
          })
          .describe('One document open for comment.'),
      )
      .describe(
        'Documents open for comment on this page, closing soonest first; documents closing the same day are ordered by document number.',
      ),
  }),
  enrichment: {
    totalCount: z
      .number()
      .describe('Documents open for comment matching the filters — the window the pages run over.'),
    totalPages: z.number().describe('Pages in the window at this per_page.'),
    nextPage: z
      .number()
      .optional()
      .describe('Page to request next — present only when documents remain past this page.'),
    truncated: z
      .boolean()
      .optional()
      .describe(
        'True when the Federal Register reported its limit of 10,000 most recently published matches before local significance filtering.',
      ),
    shown: z.number().optional().describe('Documents returned on this page.'),
    cap: z.number().optional().describe('The Federal Register document limit that was reached.'),
    notice: z
      .string()
      .optional()
      .describe(
        'Agency filter rewrites, exclusions for missing significance determinations and guidance when per_page was above its ceiling, nothing matched, the page is past the end, or the window was truncated.',
      ),
  },
  enrichmentTrailer: {
    notice: { render: (value) => (value === undefined ? '' : `> ${escapeMarkdownInline(value)}`) },
    totalPages: { label: 'Total pages' },
    nextPage: { label: 'Next page' },
  },
  errors: [
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Federal Register returned a 5xx, timed out, or served an HTML error page.',
      recovery: 'Retry after a brief wait; the Federal Register API may be momentarily down.',
    },
    {
      reason: 'invalid_filter',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The Federal Register rejected a filter value or an agency acronym matched multiple agencies without a unique top-level match.',
      recovery:
        'Correct the parameter the message names: agencies takes Federal Register slugs in lowercase kebab-case (e.g. "environmental-protection-agency"; read one off agencies[].slug in a result), and closing_before must be a real YYYY-MM-DD day.',
      severity: 'notice',
      thrownBy: 'service',
    },
  ],

  async handler(raw, ctx) {
    const { input } = normalizeInputs(raw, ctx);
    const fr = getFederalRegisterService();
    const keyed = getRegulationsGovService().hasKey();
    // A period runs through its close day in Eastern time, so the window opens on
    // the Eastern date: the UTC one drops close-day documents from 8 PM EDT on.
    const asOf = easternToday();
    const types = input.type?.length ? [...new Set(input.type)] : DEFAULT_TYPES;

    const window = await fr.listOpenComments(
      {
        query: input.query || undefined,
        agencies: input.agencies?.length ? input.agencies : undefined,
        closingBefore: input.closing_before || undefined,
        significant: input.significant,
        types,
      },
      asOf,
      ctx,
    );

    const size = clampSize(input.per_page, PER_PAGE, 'regulations_list_open_comments', ctx);
    const perPage = size.value;
    const totalCount = window.results.length;
    const totalPages = Math.ceil(totalCount / perPage);
    const start = (input.page - 1) * perPage;
    const page = window.results.slice(start, start + perPage);
    ctx.enrich.total(totalCount);
    ctx.enrich({
      totalPages,
      ...(input.page < totalPages && { nextPage: input.page + 1 }),
    });

    // One notice: enrich.truncated() rewrites `notice`, so every source is
    // composed here and written once.
    const notices: string[] = size.notice ? [size.notice] : [];
    if (window.undeterminedCount !== undefined) {
      const n = window.undeterminedCount;
      notices.push(
        `The significant filter excluded ${formatCount(n)} open document${n === 1 ? '' : 's'} with no significance determination in the fetched window.`,
      );
    }
    if (totalCount === 0) {
      notices.push(
        `No documents are open for comment matching the filters in the fetched window. Drop ${input.significant === undefined ? '' : 'significant, '}query, agencies, or closing_before${types.includes('NOTICE') ? '' : ', or add NOTICE to type'}.`,
      );
    } else if (page.length === 0) {
      notices.push(
        `Page ${input.page} is past the end: ${totalCount} ${totalCount === 1 ? 'document is' : 'documents are'} open, so the last page is ${totalPages} at per_page ${perPage}.`,
      );
    }
    if (window.truncated) {
      notices.push(
        `The Federal Register returned its ${formatCount(FR_ITEM_LIMIT)}-document maximum before local filtering. Only the most recently published documents were fetched, so earlier deadlines may be missing. Narrow by type, agencies, query, or closing_before.`,
      );
    }
    const rewriteNotice = agencyNotice(
      window.agencyRewrites,
      'regulations_list_open_comments',
      ctx,
    );
    if (rewriteNotice) notices.push(rewriteNotice);
    const notice = notices.join(' ');
    if (window.truncated) {
      ctx.enrich.truncated({ shown: page.length, cap: FR_ITEM_LIMIT, guidance: notice });
    } else if (notice) {
      ctx.enrich.notice(notice);
    }

    const results = page.map((r) => ({
      ...r,
      daysRemaining: daysBetween(asOf, r.commentsCloseOn),
    }));
    return { asOf, keyed, results };
  },

  format: (result) => {
    const lines = [
      `**Documents open for comment** (as of ${result.asOf} · keyed: ${result.keyed ? 'yes' : 'no — regulations_get_docket and regulations_find_comments need REGULATIONS_GOV_API_KEY'})`,
      '',
    ];
    lines.push(
      '| Title | Type | Agency | Published | Closes | Days Left | Comments | Docket | Regulations.gov | Significance | Affected CFR parts |',
    );
    lines.push('|---|---|---|---|---|---|---|---|---|---|---|');
    for (const r of result.results) {
      // `; ` because one docket ID can itself carry commas ("FAR Case 2026-003, Docket No. …").
      const docket = r.docketIds.length ? r.docketIds.join('; ') : '—';
      const count = r.commentCount != null ? String(r.commentCount) : '—';
      const regulationsGov = [
        r.regulationsGovDocketId && `docket ${r.regulationsGovDocketId}`,
        r.regulationsGovDocumentId && `document ${r.regulationsGovDocumentId}`,
      ].filter(Boolean);
      const commentLink = r.commentUrl
        ? ` · comment at ${markdownLink(r.commentUrl, r.commentUrl)}`
        : '';
      const significance = formatSignificant(r.significant) ?? 'no determination';
      const parts = r.cfrReferences.map((c) => `${c.title} CFR ${c.part}`).join(', ');
      lines.push(
        `| ${escapePipes(r.title)} [FR ${r.documentNumber}] | ${r.type} | ${escapePipes(formatAgencies(r.agencies))} | ${r.publicationDate} | ${r.commentsCloseOn} | ${r.daysRemaining} | ${count}${r.commentCountCheckedAt ? ` (checked ${r.commentCountCheckedAt})` : ''} | ${escapePipes(docket)} | ${escapePipes(regulationsGov.join(' · ') || '—')}${commentLink} | ${significance} | ${escapePipes(parts || '—')} |`,
      );
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
