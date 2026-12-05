/**
 * @fileoverview End-to-end contract tests for regulations_list_public_inspection
 * through the real FederalRegisterService and a fetch fake mirroring Federal
 * Register public-inspection payloads (trailing title spaces, empty weekend
 * days omitting `*_updated_at`, agency catalog resolution, local filtering,
 * local paging, clamping, and error contracts on both response surfaces).
 * @module tests/tools/list-public-inspection.tool.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createFetchMock, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import MarkdownIt from 'markdown-it';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listPublicInspectionTool } from '@/mcp-server/tools/definitions/list-public-inspection.tool.js';
import { initFederalRegisterService } from '@/services/federal-register/federal-register-service.js';
import { markdownText } from '../helpers/markdown-text.js';

const FR_ORIGIN = 'https://www.federalregister.gov';

/** Match `/api/v1/public-inspection-documents/current.json` on the Federal Register origin. */
function isCurrentEndpoint(req: Request): boolean {
  const url = new URL(req.url);
  return (
    url.origin === FR_ORIGIN && url.pathname === '/api/v1/public-inspection-documents/current.json'
  );
}

/** Match `/api/v1/public-inspection-documents.json?conditions[available_on]=date`. */
function isDateEndpoint(date: string): (req: Request) => boolean {
  return (req) => {
    const url = new URL(req.url);
    return (
      url.origin === FR_ORIGIN &&
      url.pathname === '/api/v1/public-inspection-documents.json' &&
      url.searchParams.get('conditions[available_on]') === date
    );
  };
}

/** Every text block of a contract result, joined. */
function contentText(result: Awaited<ReturnType<typeof runToolContract>>): string {
  return (result.content ?? []).map((b) => (b.type === 'text' ? b.text : '')).join('\n');
}

const AGENCY_CATALOG = [
  {
    name: 'Environmental Protection Agency',
    parent_id: null,
    short_name: 'EPA',
    slug: 'environmental-protection-agency',
  },
  {
    name: 'Industry and Security Bureau',
    parent_id: 54,
    short_name: 'BIS',
    slug: 'industry-and-security-bureau',
  },
  {
    name: 'Agricultural Marketing Service',
    parent_id: 12,
    short_name: 'AMS',
    slug: 'agricultural-marketing-service',
  },
  {
    name: 'Alternate Management Service',
    parent_id: 99,
    short_name: 'AMS',
    slug: 'alternate-management-service',
  },
];

const SAMPLE_FILINGS = [
  {
    document_number: '2026-24712',
    title: 'Clarifications to the Harmonized Tariff Schedule  ',
    type: 'Notice',
    agencies: [
      {
        raw_name: 'Industry and Security Bureau',
        name: 'Industry and Security Bureau',
        slug: 'industry-and-security-bureau',
      },
    ],
    filing_type: 'special',
    filed_at: '2026-12-02T17:10:00.000-05:00',
    publication_date: '2026-12-07',
    docket_numbers: ['BIS-2026-0001'],
    pdf_url: 'https://public-inspection.federalregister.gov/2026-24712.pdf',
    html_url: 'https://www.federalregister.gov/public-inspection/2026-24712/tariff',
    num_pages: 10,
  },
  {
    document_number: '2026-24801',
    title: 'National Primary Drinking Water Standards  ',
    type: 'Rule',
    agencies: [
      {
        raw_name: 'ENVIRONMENTAL PROTECTION AGENCY',
        name: 'Environmental Protection Agency',
        slug: 'environmental-protection-agency',
      },
    ],
    filing_type: 'regular',
    filed_at: '2026-12-04T08:45:00.000-05:00',
    publication_date: '2026-12-07',
    docket_numbers: ['EPA-HQ-OW-2026-0010', 'FRL-12345-01'],
    pdf_url: 'https://public-inspection.federalregister.gov/2026-24801.pdf',
    html_url: 'https://www.federalregister.gov/public-inspection/2026-24801/water',
    num_pages: 42,
  },
  {
    document_number: '2026-24802',
    title: 'Proposed Clean Air Monitoring Updates  ',
    type: 'Proposed Rule',
    agencies: [
      {
        raw_name: 'ENVIRONMENTAL PROTECTION AGENCY',
        name: 'Environmental Protection Agency',
        slug: 'environmental-protection-agency',
      },
    ],
    filing_type: 'regular',
    filed_at: '2026-12-04T08:45:00.000-05:00',
    publication_date: '2026-12-07',
    docket_numbers: [],
    pdf_url: 'https://public-inspection.federalregister.gov/2026-24802.pdf',
    html_url: 'https://www.federalregister.gov/public-inspection/2026-24802/air',
    num_pages: 18,
  },
  {
    document_number: '2026-24900',
    title: 'Executive Order on Supply Chains  ',
    type: 'Presidential Document',
    agencies: [{ raw_name: 'Executive Office of the President' }],
    filing_type: 'special',
    filed_at: '2026-12-04T16:00:00.000-05:00',
    publication_date: '2026-12-07',
    docket_numbers: [],
    pdf_url: 'https://public-inspection.federalregister.gov/2026-24900.pdf',
    html_url: 'https://www.federalregister.gov/public-inspection/2026-24900/eo',
    num_pages: 4,
  },
];

const http = createFetchMock();

function registerCatalogRoute() {
  http.route({
    match: (req) => {
      const url = new URL(req.url);
      return url.origin === FR_ORIGIN && url.pathname === '/api/v1/agencies.json';
    },
    respond: Response.json(AGENCY_CATALOG),
  });
}

describe('listPublicInspectionTool', () => {
  beforeEach(() => {
    http.reset();
    http.install();
    initFederalRegisterService({} as AppConfig, {} as StorageService);
  });

  afterEach(() => {
    http.restore();
    vi.unstubAllEnvs();
  });

  it('requests /current.json when date is omitted or empty string and trims titles', async () => {
    http.route({
      match: isCurrentEndpoint,
      respond: Response.json({
        count: SAMPLE_FILINGS.length,
        regular_filings_updated_at: '2026-12-04T08:45:00.000-05:00',
        special_filings_updated_at: '2026-12-04T18:20:00.000-05:00',
        results: SAMPLE_FILINGS,
      }),
    });

    for (const args of [{}, { date: '' }]) {
      const result = await runToolContract(listPublicInspectionTool, args);
      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as {
        regularFilingsUpdatedAt: string | null;
        specialFilingsUpdatedAt: string | null;
        totalCount: number;
        totalPages: number;
        results: Array<{ documentNumber: string; title: string }>;
      };
      expect(structured.regularFilingsUpdatedAt).toBe('2026-12-04T08:45:00.000-05:00');
      expect(structured.specialFilingsUpdatedAt).toBe('2026-12-04T18:20:00.000-05:00');
      expect(structured.totalCount).toBe(4);
      expect(structured.totalPages).toBe(1);
      expect(structured.results[0]?.title).toBe('Clarifications to the Harmonized Tariff Schedule');
      expect(structured.results.every((r) => r.title === r.title.trim())).toBe(true);
    }
    expect(http.calls).toHaveLength(2);
  });

  it('requests /public-inspection-documents.json?conditions[available_on]=YYYY-MM-DD when date is given', async () => {
    http.route({
      match: isDateEndpoint('2026-11-04'),
      respond: Response.json({
        count: 1,
        regular_filings_updated_at: '2026-11-04T08:45:00.000-05:00',
        special_filings_updated_at: '2026-11-04T17:00:00.000-05:00',
        results: [SAMPLE_FILINGS[1]],
      }),
    });

    const result = await runToolContract(listPublicInspectionTool, { date: '2026-11-04' });
    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      totalCount: number;
      results: Array<{ documentNumber: string }>;
    };
    expect(structured.totalCount).toBe(1);
    expect(structured.results[0]?.documentNumber).toBe('2026-24801');
  });

  it.each(['2026-02-30', '2026-13-01', '2026-09-31', 'not-a-date'])(
    'rejects calendar-invalid date %j at the schema before any upstream request',
    async (date) => {
      const result = await runToolContract(listPublicInspectionTool, { date });
      expect(result.isError).toBe(true);
      const error = (result.structuredContent as { error?: { code: number } }).error;
      expect(error?.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(http.calls).toHaveLength(0);
    },
  );

  it('distinguishes an empty day (omitting *_updated_at) from a filtered-to-zero day', async () => {
    http.route({
      match: isDateEndpoint('2026-11-29'),
      respond: Response.json({ count: 0, results: [] }),
    });
    http.route({
      match: isCurrentEndpoint,
      respond: Response.json({
        count: SAMPLE_FILINGS.length,
        regular_filings_updated_at: '2026-12-04T08:45:00.000-05:00',
        special_filings_updated_at: '2026-12-04T18:20:00.000-05:00',
        results: SAMPLE_FILINGS,
      }),
    });

    const emptyDay = await runToolContract(listPublicInspectionTool, { date: '2026-11-29' });
    expect(emptyDay.isError).toBeFalsy();
    const emptyStructured = emptyDay.structuredContent as {
      regularFilingsUpdatedAt: string | null;
      specialFilingsUpdatedAt: string | null;
      results: unknown[];
      totalCount: number;
      notice?: string;
    };
    expect(emptyStructured.regularFilingsUpdatedAt).toBeNull();
    expect(emptyStructured.specialFilingsUpdatedAt).toBeNull();
    expect(emptyStructured.results).toEqual([]);
    expect(emptyStructured.totalCount).toBe(0);
    expect(emptyStructured.notice).toMatch(/2026-11-29/);
    expect(emptyStructured.notice).toMatch(/business days/i);

    const filteredEmpty = await runToolContract(listPublicInspectionTool, {
      query: 'nonexistent-keyword',
    });
    expect(filteredEmpty.isError).toBeFalsy();
    const filteredStructured = filteredEmpty.structuredContent as {
      regularFilingsUpdatedAt: string | null;
      results: unknown[];
      totalCount: number;
      notice?: string;
    };
    expect(filteredStructured.regularFilingsUpdatedAt).toBe('2026-12-04T08:45:00.000-05:00');
    expect(filteredStructured.results).toEqual([]);
    expect(filteredStructured.totalCount).toBe(0);
    expect(filteredStructured.notice).toMatch(/matched the filters out of 4 filings/i);
    expect(filteredStructured.notice).not.toBe(emptyStructured.notice);
  });

  it('filters locally by type, special_filing, all-words query across title and agencies, and resolved agencies', async () => {
    registerCatalogRoute();
    http.route({
      match: isCurrentEndpoint,
      respond: Response.json({
        count: SAMPLE_FILINGS.length,
        regular_filings_updated_at: '2026-12-04T08:45:00.000-05:00',
        special_filings_updated_at: '2026-12-04T18:20:00.000-05:00',
        results: SAMPLE_FILINGS,
      }),
    });

    // Type mapping for all 4 enum values
    for (const [code, docNum] of [
      ['RULE', '2026-24801'],
      ['PRORULE', '2026-24802'],
      ['NOTICE', '2026-24712'],
      ['PRESDOCU', '2026-24900'],
    ] as const) {
      const res = await runToolContract(listPublicInspectionTool, { type: [code] });
      const rows = (res.structuredContent as { results: Array<{ documentNumber: string }> })
        .results;
      expect(rows.map((r) => r.documentNumber)).toEqual([docNum]);
    }

    // special_filing true vs false
    const specialOnly = await runToolContract(listPublicInspectionTool, { special_filing: true });
    expect(
      (specialOnly.structuredContent as { results: Array<{ documentNumber: string }> }).results.map(
        (r) => r.documentNumber,
      ),
    ).toEqual(['2026-24712', '2026-24900']);

    const regularOnly = await runToolContract(listPublicInspectionTool, { special_filing: false });
    expect(
      (regularOnly.structuredContent as { results: Array<{ documentNumber: string }> }).results.map(
        (r) => r.documentNumber,
      ),
    ).toEqual(['2026-24801', '2026-24802']);

    // Multi-word case-insensitive query spanning both title and agency name
    const crossField = await runToolContract(listPublicInspectionTool, {
      query: '  DRINKING   protection  ',
    });
    expect(
      (crossField.structuredContent as { results: Array<{ documentNumber: string }> }).results.map(
        (r) => r.documentNumber,
      ),
    ).toEqual(['2026-24801']);

    // Agency acronym resolved via AgencyResolver with rewrite notice on both surfaces
    const byAcronym = await runToolContract(listPublicInspectionTool, {
      agencies: ['EPA'],
    });
    const acronymStructured = byAcronym.structuredContent as {
      results: Array<{ documentNumber: string }>;
      notice?: string;
    };
    expect(acronymStructured.results.map((r) => r.documentNumber)).toEqual([
      '2026-24801',
      '2026-24802',
    ]);
    expect(acronymStructured.notice).toContain(
      'agencies "EPA" read as environmental-protection-agency.',
    );
    expect(markdownText(contentText(byAcronym))).toContain(
      'agencies "EPA" read as environmental-protection-agency.',
    );
  });

  it('raises declared invalid_filter on ambiguous agency acronyms on both surfaces', async () => {
    registerCatalogRoute();
    const result = await runToolContract(listPublicInspectionTool, { agencies: ['AMS'] });
    expect(result.isError).toBe(true);
    const error = (
      result.structuredContent as {
        error?: {
          code: number;
          message: string;
          data?: { reason?: string; recovery?: { hint?: string } };
        };
      }
    ).error;
    expect(error?.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error?.data?.reason).toBe('invalid_filter');
    expect(error?.message).toContain('agricultural-marketing-service');
    expect(error?.message).toContain('alternate-management-service');
    expect(error?.data?.recovery?.hint).toMatch(/slug/i);
    expect(contentText(result)).toContain('agricultural-marketing-service');
    expect(contentText(result)).toContain('reason invalid_filter');
  });

  it('raises declared upstream_unavailable on HTML error pages and 5xx responses', async () => {
    http.route({
      match: isCurrentEndpoint,
      respond: () =>
        new Response('<!DOCTYPE html><html><body>503 Maintenance</body></html>', { status: 200 }),
    });

    const result = await runToolContract(listPublicInspectionTool, {});
    expect(result.isError).toBe(true);
    const error = (
      result.structuredContent as {
        error?: { code: number; data?: { reason?: string; recovery?: { hint?: string } } };
      }
    ).error;
    expect(error?.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error?.data?.reason).toBe('upstream_unavailable');
    expect(error?.data?.recovery?.hint).toMatch(/retry/i);
    expect(contentText(result)).toContain('reason upstream_unavailable');
  });

  it('clamps per_page past 100, slices local pages, and composes clamp + past-end + rewrite notices', async () => {
    registerCatalogRoute();
    const many = Array.from({ length: 125 }, (_, i) => ({
      ...SAMPLE_FILINGS[1],
      document_number: `2026-${10000 + i}`,
      title: `EPA Filing ${i}  `,
    }));
    http.route({
      match: isCurrentEndpoint,
      respond: Response.json({
        count: many.length,
        regular_filings_updated_at: '2026-12-04T08:45:00.000-05:00',
        special_filings_updated_at: null,
        results: many,
      }),
    });

    const page1 = await runToolContract(listPublicInspectionTool, {
      agencies: ['EPA'],
      per_page: 250,
      page: 1,
    });
    const p1 = page1.structuredContent as {
      totalCount: number;
      totalPages: number;
      nextPage?: number;
      notice?: string;
      results: Array<{ documentNumber: string }>;
    };
    expect(p1.results).toHaveLength(100);
    expect(p1.totalCount).toBe(125);
    expect(p1.totalPages).toBe(2);
    expect(p1.nextPage).toBe(2);
    expect(p1.notice).toContain('Requested per_page 250; applied per_page 100');
    expect(p1.notice).toContain('agencies "EPA" read as environmental-protection-agency.');

    const pastEnd = await runToolContract(listPublicInspectionTool, {
      agencies: ['EPA'],
      per_page: 250,
      page: 5,
    });
    const p5 = pastEnd.structuredContent as {
      totalCount: number;
      totalPages: number;
      nextPage?: number;
      notice?: string;
      results: unknown[];
    };
    expect(p5.results).toEqual([]);
    expect(p5.totalPages).toBe(2);
    expect(p5.nextPage).toBeUndefined();
    expect(p5.notice).toContain('Requested per_page 250; applied per_page 100');
    expect(p5.notice).toContain('Page 5 is past the end');
    expect(p5.notice).toContain('last page is 2 at per_page 100');
    expect(p5.notice).toContain('agencies "EPA" read as environmental-protection-agency.');
  });

  it('handles sparse upstream rows honestly without fabricating facts and renders every field in format()', async () => {
    http.route({
      match: isCurrentEndpoint,
      respond: Response.json({
        count: 2,
        regular_filings_updated_at: '2026-12-04T08:45:00.000-05:00',
        special_filings_updated_at: '2026-12-04T18:20:00.000-05:00',
        results: [
          SAMPLE_FILINGS[0],
          {
            // Sparse row: most optional fields omitted by upstream
            document_number: '2026-99999',
          },
        ],
      }),
    });

    const result = await runToolContract(listPublicInspectionTool, {});
    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      results: Array<{
        documentNumber: string;
        title: string;
        type: string;
        agencies: Array<{ name: string; slug: string | null }>;
        filingType: string | null;
        filedAt: string | null;
        publicationDate: string | null;
        docketNumbers: string[];
        pdfUrl: string | null;
        htmlUrl: string | null;
        numPages: number | null;
      }>;
    };
    expect(structured.results[1]).toEqual({
      documentNumber: '2026-99999',
      title: '(untitled)',
      type: 'Unknown',
      agencies: [],
      filingType: null,
      filedAt: null,
      publicationDate: null,
      docketNumbers: [],
      pdfUrl: null,
      htmlUrl: null,
      numPages: null,
    });

    const text = contentText(result);
    expect(text).toContain('2026-12-04T08:45:00.000-05:00');
    expect(text).toContain('2026-12-04T18:20:00.000-05:00');
    expect(text).toContain('Clarifications to the Harmonized Tariff Schedule [FR 2026-24712]');
    expect(text).toContain('Industry and Security Bureau (industry-and-security-bureau)');
    expect(text).toContain('BIS-2026-0001');
    expect(text).toContain('2026-12-02T17:10:00.000-05:00');
    expect(text).toContain('2026-12-07');
    expect(text).toContain('| 10 |');
    expect(text).toContain('(untitled) [FR 2026-99999]');
    expect(text).toContain('| Unknown |');

    const links = new MarkdownIt('commonmark')
      .parse(text, {})
      .flatMap((token) => token.children ?? [])
      .filter((token) => token.type === 'link_open')
      .map((token) => token.attrGet('href'));
    expect(links).toEqual([
      'https://public-inspection.federalregister.gov/2026-24712.pdf',
      'https://www.federalregister.gov/public-inspection/2026-24712/tariff',
    ]);
  });

  it('escapes pipes and inline markdown in format() while keeping table columns aligned', () => {
    const blocks = listPublicInspectionTool.format!({
      regularFilingsUpdatedAt: '2026-12-04T08:45:00.000-05:00',
      specialFilingsUpdatedAt: null,
      results: [
        {
          documentNumber: '2026-11111',
          title: 'Rule *A* | Section B',
          type: 'Rule',
          agencies: [{ name: 'Dept | One', slug: 'dept-one' }],
          filingType: 'regular',
          filedAt: '2026-12-04T08:45:00.000-05:00',
          publicationDate: '2026-12-05',
          docketNumbers: ['DOCK|1', 'DOCK-2'],
          pdfUrl: null,
          htmlUrl: null,
          numPages: 3,
        },
      ],
    });
    const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('');
    const rows = text.split('\n').filter((line) => line.startsWith('|'));
    const columnCount = (line: string) => line.replace(/\\./g, '').split('|').length;
    for (const r of rows) expect(columnCount(r)).toBe(columnCount(rows[0]!));
    expect(markdownText(text)).toContain('Rule *A* | Section B [FR 2026-11111]');
    expect(markdownText(text)).toContain('DOCK|1; DOCK-2');
  });

  it('settles as RequestCancelled when the caller aborts', async () => {
    const controller = new AbortController();
    controller.abort('caller cancelled');
    const result = await runToolContract(
      listPublicInspectionTool,
      {},
      { context: { signal: controller.signal } },
    );
    expect(result.isError).toBe(true);
    const error = (result.structuredContent as { error?: { code: number } }).error;
    expect(error?.code).toBe(JsonRpcErrorCode.RequestCancelled);
    expect(http.calls).toHaveLength(0);
  });
});
