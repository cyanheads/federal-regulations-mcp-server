/**
 * @fileoverview regulations_search_dockets — search Regulations.gov dockets by
 * full-text term, agency acronym, and docket type (Rulemaking or Nonrulemaking).
 * Discovers citizen petitions and nonrulemaking dockets that never publish in
 * the Federal Register, as well as rulemaking dockets. Key-gated: returns an
 * actionable auth_required error when REGULATIONS_GOV_API_KEY is absent, and
 * the same one when the configured key is rejected. Returned docketId values
 * chain into regulations_get_docket and regulations_find_comments.
 * @module mcp-server/tools/definitions/search-dockets.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { normalizeInputs } from '@/services/printed-inputs.js';
import { getRegulationsGovService } from '@/services/regulations-gov/regulations-gov-service.js';
import { escapePipes, formatCount } from './format-utils.js';
import { pageSpan, REGULATIONS_GOV_PAGE_CEILING, raisePerPageAdvice } from './paging.js';
import { clampSize, joinNotices, perPageInput, type SizeLimit } from './size-limit.js';

/** per_page bounds; Regulations.gov serves pages of 5 to 250. */
const PER_PAGE: SizeLimit = { name: 'per_page', min: 5, max: 250, default: 25 };

/** The active filters as a list of parameter phrases for notices. */
function describeFilters(filters: {
  agencyId: string | undefined;
  docketType: 'Rulemaking' | 'Nonrulemaking' | undefined;
  searchTerm: string;
}): string[] {
  return [
    `search_term "${filters.searchTerm}"`,
    filters.agencyId && `agency_id ${filters.agencyId}`,
    filters.docketType && `docket_type ${filters.docketType}`,
  ].filter((part): part is string => typeof part === 'string');
}

export const searchDocketsTool = tool('regulations_search_dockets', {
  title: 'regulations_search_dockets',
  description:
    'Search Regulations.gov dockets by full-text search_term, optionally narrowed by agency_id (acronym such as "FDA" or "EPA") and docket_type ("Rulemaking" or "Nonrulemaking"), ranked by Regulations.gov relevance. Discovers citizen petitions, nonrulemaking dockets, and pre-rule folders that never publish in the Federal Register, alongside rulemaking dockets. Returned docketId values chain into regulations_get_docket (for documents and files) and regulations_find_comments (for public comments). Regulations.gov serves 40 pages (up to 10,000 dockets at per_page 250). Requires REGULATIONS_GOV_API_KEY (free at https://api.data.gov/signup/); the Federal Register and eCFR tools work without it.',
  annotations: { readOnlyHint: true, openWorldHint: true },
  input: z.object({
    search_term: z
      .string()
      .trim()
      .min(1)
      .describe(
        'Full-text search terms for Regulations.gov dockets (required, non-empty). Results stay in Regulations.gov relevance order.',
      ),
    agency_id: z
      .string()
      .optional()
      .describe(
        'Regulations.gov agency acronym (e.g. "FDA", "EPA"), uppercased before sending; blank values are treated as absent. Unknown acronyms return 0 dockets rather than an error.',
      ),
    docket_type: z
      .enum(['Rulemaking', 'Nonrulemaking'])
      .optional()
      .describe(
        'Filter by "Rulemaking" (proposed/final rules) or "Nonrulemaking" (citizen petitions, notices, guidance). Case and surrounding spaces are normalized. Omit or send "" for both.',
      ),
    per_page: perPageInput(
      PER_PAGE,
      (bounds) =>
        `Dockets per page (${bounds}). Regulations.gov requires a minimum page size of 5.`,
    ),
    page: z
      .number()
      .int()
      .min(1)
      .max(REGULATIONS_GOV_PAGE_CEILING)
      .optional()
      .default(1)
      .describe(
        'Page number (1–40, default 1). Regulations.gov serves 40 pages, so a search reaches 40 × per_page dockets (10,000 at per_page 250); totalPages and nextPage in the response say how far this one goes. Beyond that, narrow with agency_id, docket_type, or a more specific search_term.',
      ),
  }),
  inputAliases: { limit: 'per_page', agency: 'agency_id', query: 'search_term' },
  output: z.object({
    dockets: z
      .array(
        z
          .object({
            docketId: z
              .string()
              .describe(
                'Regulations.gov docket ID — chains into regulations_get_docket and regulations_find_comments.',
              ),
            title: z.string().describe('Docket title.'),
            docketType: z
              .string()
              .nullable()
              .describe('Docket type ("Rulemaking" or "Nonrulemaking"), or null.'),
            agencyId: z
              .string()
              .nullable()
              .describe('Regulations.gov agency acronym (e.g. "FDA", "EPA"), or null.'),
            highlightedContent: z
              .string()
              .optional()
              .describe('Matching passages in plain text, when Regulations.gov supplies them.'),
            lastModifiedDate: z
              .string()
              .nullable()
              .describe('Last-modified timestamp (ISO 8601), or null.'),
          })
          .describe('One matching Regulations.gov docket.'),
      )
      .describe('Matching Regulations.gov dockets (this page).'),
  }),
  enrichment: {
    totalCount: z.number().describe('Total dockets matching the search before pagination.'),
    totalPages: z
      .number()
      .describe(
        'Pages of dockets at this per_page, at most the 40 Regulations.gov serves; 0 when none matched.',
      ),
    nextPage: z
      .number()
      .optional()
      .describe('Page to request next — present only when a later page holds dockets.'),
    truncated: z
      .boolean()
      .optional()
      .describe(
        'True when more dockets matched than 40 pages reach at this per_page, so some are on no page — set on every page of such a search.',
      ),
    shown: z.number().optional().describe('Dockets returned on this page.'),
    cap: z
      .number()
      .optional()
      .describe(
        'The most dockets 40 pages reach at this per_page (40 × per_page); set with truncated.',
      ),
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance when per_page was above its ceiling, no dockets matched, the page is past the end, or matches lie beyond the last page.',
      ),
  },
  enrichmentTrailer: {
    notice: { render: (value) => (value === undefined ? '' : `> ${escapeMarkdownInline(value)}`) },
    totalPages: { label: 'Total pages' },
    nextPage: { label: 'Next page' },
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
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'Regulations.gov returned 429 (1,000 requests/hour per key).',
      retryable: true,
      recovery: 'Wait and retry — the per-key hourly limit was hit.',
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
    const { input } = normalizeInputs(raw, ctx);
    const service = getRegulationsGovService();
    if (!service.hasKey()) {
      throw ctx.fail('auth_required', 'REGULATIONS_GOV_API_KEY is not configured.');
    }

    const searchTerm = input.search_term;
    const agencyId = input.agency_id?.trim().toUpperCase() || undefined;
    const docketType = input.docket_type;

    const size = clampSize(input.per_page, PER_PAGE, 'regulations_search_dockets', ctx);
    const perPage = size.value;
    const result = await service.searchDockets(
      {
        searchTerm,
        agencyId,
        docketType,
        perPage,
        page: input.page,
      },
      ctx,
    );

    const total = result.totalCount;
    const span = pageSpan({
      total,
      perPage,
      page: input.page,
      ceiling: REGULATIONS_GOV_PAGE_CEILING,
    });
    ctx.enrich.total(total);
    ctx.enrich({
      totalPages: span.totalPages,
      ...(span.nextPage !== undefined && { nextPage: span.nextPage }),
    });

    const active = describeFilters({ searchTerm, agencyId, docketType });
    if (total === 0) {
      const agencyHint = agencyId
        ? 'Check that agency_id is a valid Regulations.gov agency acronym (e.g. "FDA", "EPA") — unknown acronyms return 0 hits rather than an error.'
        : undefined;
      const optionalFilters = [agencyId && 'agency_id', docketType && 'docket_type'].filter(
        Boolean,
      );
      const broaden =
        optionalFilters.length > 0
          ? `Broaden search_term or drop ${optionalFilters.join(' / ')}.`
          : 'Try broader or different search_term keywords.';
      ctx.enrich.notice(
        joinNotices(
          size.notice,
          `No Regulations.gov dockets matched ${active.join(', ')}.`,
          agencyHint,
          broaden,
        ),
      );
    } else if (span.pastEnd) {
      ctx.enrich.notice(
        joinNotices(
          size.notice,
          `Page ${input.page} is past the end: ${formatCount(total)} dockets matched ${active.join(', ')}, so the last page is ${span.totalPages} at per_page ${perPage}.`,
        ),
      );
    } else if (span.truncated) {
      const raise = raisePerPageAdvice({
        total,
        perPage,
        maxPerPage: PER_PAGE.max,
        ceiling: REGULATIONS_GOV_PAGE_CEILING,
      });
      const guidance = joinNotices(
        size.notice,
        `Only ${formatCount(span.reachable)} of ${formatCount(total)} dockets are reachable: Regulations.gov serves ${REGULATIONS_GOV_PAGE_CEILING} pages of ${perPage}.`,
        raise,
        `${raise ? 'Or narrow' : 'Narrow'} with agency_id, docket_type, or a more specific search_term to bring the rest within reach.`,
      );
      ctx.enrich.truncated({ shown: result.dockets.length, cap: span.reachable, guidance });
    }

    return { dockets: result.dockets };
  },

  format: (result) => {
    const lines = [
      '| Docket ID (→ get_docket / find_comments) | Title | Type | Agency | Last Modified |',
      '|---|---|---|---|---|',
    ];
    for (const d of result.dockets) {
      lines.push(
        `| ${escapePipes(d.docketId)} | ${escapePipes(d.title)} | ${escapePipes(d.docketType ?? '—')} | ${escapePipes(d.agencyId ?? '—')} | ${escapePipes(d.lastModifiedDate ?? '—')} |`,
      );
      if (d.highlightedContent)
        lines.push(`| ↳ Match: ${escapePipes(d.highlightedContent)} | | | | |`);
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
