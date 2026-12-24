/**
 * @fileoverview regulations_list_public_inspection — list documents filed for
 * public inspection at the Office of the Federal Register before publication
 * (regular filings the prior business day, special filings earlier). Keyless.
 * Fetches the whole daily list (`/public-inspection-documents/current.json` by
 * default, or `/public-inspection-documents.json?conditions[available_on]=date`)
 * and filters and pages locally.
 * @module mcp-server/tools/definitions/list-public-inspection.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { getFederalRegisterService } from '@/services/federal-register/federal-register-service.js';
import { foldSearch, normalizeInputs } from '@/services/printed-inputs.js';
import { agencyNotice } from './agency-notice.js';
import { isoDate } from './date-input.js';
import { escapePipes, formatAgencies, formatCount } from './format-utils.js';
import { clampSize, joinNotices, perPageInput, type SizeLimit } from './size-limit.js';

/** per_page bounds; pages are sliced locally from the daily list. */
const PER_PAGE: SizeLimit = { name: 'per_page', min: 1, max: 1500, default: 20 };

/** Map tool type codes to the labels the Federal Register public-inspection API emits. */
const TYPE_LABELS = {
  RULE: 'Rule',
  PRORULE: 'Proposed Rule',
  NOTICE: 'Notice',
  PRESDOCU: 'Presidential Document',
} as const;

export const listPublicInspectionTool = tool('regulations_list_public_inspection', {
  title: 'regulations_list_public_inspection',
  description:
    'List Federal Register documents currently filed for public inspection before formal publication — regular filings posted the prior business day and special filings posted earlier. Omit date for the latest public-inspection list, or pass a specific YYYY-MM-DD date to inspect a historical day (federal business days from late 2011 onward; weekends, holidays, and future dates are empty). Filter locally by document type, special vs. regular filing, issuing agency, and keywords across title and agency names. Keyless. Each row carries a documentNumber that chains into regulations_get_document before or after publication, along with pre-publication pdfUrl and htmlUrl links.',
  annotations: { readOnlyHint: true, openWorldHint: true },
  input: z.object({
    date: z
      .union([z.literal(''), isoDate()])
      .optional()
      .describe(
        'Public-inspection availability date, ISO 8601 (YYYY-MM-DD), a real calendar day. Omit (or pass "") for the current public-inspection list.',
      ),
    query: z
      .string()
      .optional()
      .describe(
        'Case-insensitive keyword filter applied locally: all whitespace-separated words must appear across the document title and issuing agency names.',
      ),
    agencies: z
      .array(z.string())
      .optional()
      .describe(
        'Match any listed agency or its sub-agencies at any depth. Pass Federal Register slugs, names (including unique variants such as "Department of Energy", optional country prefixes and "&" for "and") or acronyms such as "EPA" (case-insensitive). Unknown values and shared acronyms without a sole top-level match fail with invalid_filter. If catalog lookup is disabled or unavailable, only direct slug matches count.',
      ),
    type: z
      .array(z.enum(['PRORULE', 'RULE', 'NOTICE', 'PRESDOCU']))
      .optional()
      .describe(
        'Document types to include: RULE (final rules), PRORULE (proposed rules), NOTICE (notices), PRESDOCU (presidential documents). Omit or pass [] for all types.',
      ),
    special_filing: z
      .boolean()
      .optional()
      .describe(
        'Filter by filing type: true keeps only special filings, false keeps only regular filings, omit to return both.',
      ),
    per_page: perPageInput(PER_PAGE, (bounds) => `Documents per page (${bounds}).`),
    page: z
      .number()
      .int()
      .min(1)
      .optional()
      .default(1)
      .describe(
        'Page number (at least 1, default 1). Pages run over the filtered daily list; totalPages and nextPage in the response say how far it goes.',
      ),
  }),
  inputAliases: { limit: 'per_page', agency: 'agencies', document_type: 'type' },
  output: z.object({
    regularFilingsUpdatedAt: z
      .string()
      .nullable()
      .describe(
        'ISO 8601 timestamp when regular filings were last updated for this list, or null on an empty day.',
      ),
    specialFilingsUpdatedAt: z
      .string()
      .nullable()
      .describe(
        'ISO 8601 timestamp when special filings were last updated for this list, or null on an empty day.',
      ),
    results: z
      .array(
        z
          .object({
            documentNumber: z
              .string()
              .describe(
                'Federal Register document number — chains into regulations_get_document before or after publication.',
              ),
            title: z.string().describe('Document title (trimmed).'),
            type: z
              .string()
              .describe(
                'Document type — "Rule", "Proposed Rule", "Notice", or "Presidential Document"; "Unknown" when unlisted.',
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
            editorialNote: z
              .string()
              .nullable()
              .describe(
                'Complete editorial note from the Federal Register, including any withdrawal, or null if absent.',
              ),
            filingType: z
              .string()
              .nullable()
              .describe('Filing type ("regular" or "special"), or null when unlisted.'),
            filedAt: z
              .string()
              .nullable()
              .describe(
                'ISO 8601 timestamp when the document was filed for public inspection, or null.',
              ),
            publicationDate: z
              .string()
              .nullable()
              .describe(
                'Scheduled Federal Register publication date (ISO 8601), or null if unknown. A withdrawal can leave this null. Read editorialNote to confirm.',
              ),
            docketNumbers: z
              .array(z.string())
              .describe('Docket numbers listed on the filing (frequently empty pre-publication).'),
            pdfUrl: z
              .string()
              .nullable()
              .describe('Pre-publication public-inspection PDF URL, or null.'),
            htmlUrl: z
              .string()
              .nullable()
              .describe('Federal Register public-inspection page URL, or null.'),
            numPages: z
              .number()
              .nullable()
              .describe('Page count of the public-inspection filing, or null when unrecorded.'),
          })
          .describe('One Federal Register public-inspection filing.'),
      )
      .describe('Public-inspection filings matching the filters on this page.'),
  }),
  enrichment: {
    totalCount: z.number().describe('Public-inspection filings matching the filters on this list.'),
    totalPages: z
      .number()
      .describe('Pages of matching filings at this per_page; 0 when none matched.'),
    nextPage: z
      .number()
      .optional()
      .describe('Page to request next — present only when filings remain past this page.'),
    notice: z
      .string()
      .optional()
      .describe(
        'Agency rewrites, incomplete coverage and unchecked values on direct slug fallback, and guidance for clamped per_page, empty results or pages past the end.',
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
      thrownBy: 'service',
    },
    {
      reason: 'invalid_filter',
      code: JsonRpcErrorCode.ValidationError,
      when: 'An agency was unknown or its acronym had multiple matches without a unique top-level match.',
      recovery:
        'Correct each unknown agency using a Federal Register slug such as "environmental-protection-agency". For an ambiguous acronym, choose one of its listed slugs.',
      severity: 'notice',
      thrownBy: 'service',
    },
  ],

  async handler(raw, ctx) {
    const { input } = normalizeInputs(raw, ctx);
    const fr = getFederalRegisterService();
    const date = input.date || undefined;
    const rawAgencies = input.agencies?.map((a) => a.trim()).filter(Boolean);
    const agencies = rawAgencies?.length ? rawAgencies : undefined;

    const day = await fr.listPublicInspection({ date, agencies }, ctx);

    const allowedTypes = input.type?.length
      ? new Set<string>(input.type.map((code) => TYPE_LABELS[code]))
      : undefined;
    const agencySlugs = day.agencyFilter?.slugs;
    let fallbackNotice: string | undefined;
    if (day.agencyFilter?.fallback && agencies) {
      const listed = new Set<string>();
      for (const row of day.results) {
        for (const { slug } of row.agencies) if (slug) listed.add(slug.toLowerCase());
      }
      const unchecked = agencies.filter((value) => !listed.has(value.toLowerCase()));
      fallbackNotice = `Agency catalog lookup was ${day.agencyFilter.fallback}. Only direct slug matches are shown. Sub-agencies were not included automatically.`;
      if (unchecked.length)
        fallbackNotice += ` Unchecked values with no direct match on the full list: ${unchecked.map((value) => `"${value}"`).join(', ')}.`;
    }
    const expectedFiling =
      input.special_filing === undefined ? undefined : input.special_filing ? 'special' : 'regular';
    const queryWords = foldSearch(input.query ?? '')
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);

    const filtered = day.results.filter((row) => {
      if (allowedTypes && !allowedTypes.has(row.type)) return false;
      if (expectedFiling && row.filingType?.toLowerCase() !== expectedFiling) return false;
      if (
        agencySlugs &&
        !row.agencies.some((a) => a.slug !== null && agencySlugs.has(a.slug.toLowerCase()))
      ) {
        return false;
      }
      if (queryWords.length > 0) {
        const haystack = foldSearch(
          [row.title, ...row.agencies.map((a) => a.name)].join(' '),
        ).toLowerCase();
        if (!queryWords.every((word) => haystack.includes(word))) return false;
      }
      return true;
    });

    const size = clampSize(input.per_page, PER_PAGE, 'regulations_list_public_inspection', ctx);
    const perPage = size.value;
    const totalCount = filtered.length;
    const totalPages = Math.ceil(totalCount / perPage);
    const start = (input.page - 1) * perPage;
    const page = filtered.slice(start, start + perPage);

    ctx.enrich.total(totalCount);
    ctx.enrich({
      totalPages,
      ...(input.page < totalPages && { nextPage: input.page + 1 }),
    });

    let listNotice: string | undefined;
    if (day.results.length === 0) {
      listNotice = date
        ? `No public-inspection filings are available for ${date}. Public inspection lists are published on federal business days from late 2011 onward (weekends, federal holidays, future dates, and earlier dates are empty).`
        : 'No public-inspection filings are currently listed.';
    } else if (totalCount === 0) {
      listNotice = `No public-inspection filings matched the filters out of ${formatCount(day.results.length)} filings on this list. Broaden or drop query, agencies, type, or special_filing to see the full day.`;
    } else if (page.length === 0) {
      listNotice = `Page ${input.page} is past the end: ${formatCount(totalCount)} filings matched, so the last page is ${totalPages} at per_page ${perPage}.`;
    }

    const rewriteNotice = agencyNotice(
      day.agencyRewrites,
      'regulations_list_public_inspection',
      ctx,
    );
    const notice = joinNotices(size.notice, listNotice, rewriteNotice, fallbackNotice);
    if (notice) ctx.enrich.notice(notice);

    return {
      regularFilingsUpdatedAt: day.regularFilingsUpdatedAt,
      specialFilingsUpdatedAt: day.specialFilingsUpdatedAt,
      results: page,
    };
  },

  format: (result) => {
    const lines = [
      '**Federal Register public-inspection filings**',
      `Regular filings updated: ${result.regularFilingsUpdatedAt ?? '—'} · Special filings updated: ${result.specialFilingsUpdatedAt ?? '—'}`,
      '',
      '| Title | Type | Agency | Filing | Filed | Publishes | Pages | Dockets | Links | Editorial note |',
      '|---|---|---|---|---|---|---|---|---|---|',
    ];
    for (const r of result.results) {
      const dockets = r.docketNumbers.length ? escapePipes(r.docketNumbers.join('; ')) : '—';
      const links = [
        r.pdfUrl && `PDF: ${markdownLink(r.pdfUrl, r.pdfUrl)}`,
        r.htmlUrl && `Page: ${markdownLink(r.htmlUrl, r.htmlUrl)}`,
      ]
        .filter(Boolean)
        .join(' · ');
      lines.push(
        `| ${escapePipes(r.title)} [FR ${escapePipes(r.documentNumber)}] | ${escapePipes(r.type)} | ${escapePipes(formatAgencies(r.agencies))} | ${escapePipes(r.filingType ?? '—')} | ${escapePipes(r.filedAt ?? '—')} | ${escapePipes(r.publicationDate ?? '—')} | ${r.numPages ?? '—'} | ${dockets} | ${links || '—'} | ${escapePipes(r.editorialNote ?? '—')} |`,
      );
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
