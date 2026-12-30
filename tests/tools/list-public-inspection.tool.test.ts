/**
 * @fileoverview End-to-end contract tests for regulations_list_public_inspection
 * through the real FederalRegisterService and a fetch fake mirroring Federal
 * Register public-inspection payloads (trailing title spaces, empty weekend
 * days omitting `*_updated_at`, agency catalog resolution, local filtering,
 * local paging, clamping, and error contracts on both response surfaces).
 * @module tests/tools/list-public-inspection.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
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
    name: 'Commerce Department',
    parent_id: null,
    short_name: 'DOC',
    slug: 'commerce-department',
    child_slugs: [
      'industry-and-security-bureau',
      'national-oceanic-and-atmospheric-administration',
    ],
  },
  {
    name: 'National Oceanic and Atmospheric Administration',
    parent_id: 54,
    short_name: 'NOAA',
    slug: 'national-oceanic-and-atmospheric-administration',
    child_slugs: [],
  },
  {
    name: 'Environmental Protection Agency',
    child_slugs: [],
    parent_id: null,
    short_name: 'EPA',
    slug: 'environmental-protection-agency',
  },
  {
    name: 'Industry and Security Bureau',
    child_slugs: [],
    parent_id: 54,
    short_name: 'BIS',
    slug: 'industry-and-security-bureau',
  },
  {
    name: 'Agricultural Marketing Service',
    child_slugs: [],
    parent_id: 12,
    short_name: 'AMS',
    slug: 'agricultural-marketing-service',
  },
  {
    name: 'Alternate Management Service',
    child_slugs: [],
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

  it('drops blanks and distinguishes a known agency with no filings from an empty day', async () => {
    registerCatalogRoute();
    http.route({ match: isCurrentEndpoint, respond: Response.json({ results: SAMPLE_FILINGS }) });
    const all = await runToolContract(listPublicInspectionTool, { agencies: ['', '   '] });
    expect(all.structuredContent).toMatchObject({ totalCount: 4 });
    expect(all.structuredContent).not.toHaveProperty('notice');
    expect(http.calls).toHaveLength(1);

    const empty = await runToolContract(listPublicInspectionTool, {
      agencies: [' ', ' Agricultural Marketing Service ', ''],
    });
    expect(empty.structuredContent).toMatchObject({
      totalCount: 0,
      results: [],
      notice: expect.stringContaining('matched the filters out of 4 filings'),
    });
    expect(contentText(empty)).toContain('matched the filters out of 4 filings');
    expect(contentText(empty)).toContain('read as agricultural-marketing-service');
  });

  it('expands before paging, keeps overlapping filings once and excludes siblings on a leaf', async () => {
    registerCatalogRoute();
    const results = [
      ...SAMPLE_FILINGS,
      { document_number: '2025-15040', agencies: [AGENCY_CATALOG[1]] },
      { document_number: 'joint', agencies: [AGENCY_CATALOG[0], AGENCY_CATALOG[1]] },
    ];
    http.route({ match: isDateEndpoint('2025-08-06'), respond: Response.json({ results }) });
    const input = {
      date: '2025-08-06',
      agencies: ['DOC', ' ', 'industry-and-security-bureau'],
      per_page: 1,
    };
    for (const [index, documentNumber] of ['2026-24712', '2025-15040', 'joint'].entries()) {
      const page = await runToolContract(listPublicInspectionTool, { ...input, page: index + 1 });
      expect(page.structuredContent).toMatchObject({
        totalCount: 3,
        totalPages: 3,
        results: [{ documentNumber }],
        notice: expect.stringContaining('read as commerce-department'),
      });
      expect(contentText(page)).toContain(documentNumber);
      expect(contentText(page)).toContain('read as commerce-department');
    }
    const leaf = await runToolContract(listPublicInspectionTool, {
      date: input.date,
      agencies: ['industry-and-security-bureau'],
    });
    expect(leaf.structuredContent).toMatchObject({
      totalCount: 1,
      results: [{ documentNumber: '2026-24712' }],
    });
    expect(leaf.structuredContent).not.toHaveProperty('notice');
    expect(http.calls).toHaveLength(5);
  });

  it.each([['unknown'], ['EPA', 'unknown', '  '], ['AMS', 'unknown', 'bad *name*']])(
    'rejects unresolved filters before fetching any filings (%s)',
    async (...agencies: string[]) => {
      registerCatalogRoute();
      http.route({ match: isCurrentEndpoint, respond: Response.json({ results: SAMPLE_FILINGS }) });
      const result = await runToolContract(listPublicInspectionTool, { agencies });
      expect(http.calls).toHaveLength(1);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          message: expect.stringContaining('"unknown"'),
          data: {
            reason: 'invalid_filter',
            recovery: { hint: expect.stringContaining('environmental-protection-agency') },
          },
        },
      });
      const text = markdownText(contentText(result));
      expect(text).toContain('"unknown"');
      expect(text).toContain('environmental-protection-agency');
      expect(text).toContain('reason invalid_filter');
      if (agencies.includes('AMS')) {
        for (const value of [
          'bad *name*',
          'agricultural-marketing-service',
          'alternate-management-service',
        ]) {
          expect(text).toContain(value);
          expect(result.structuredContent).toMatchObject({
            error: { message: expect.stringContaining(value) },
          });
        }
      }
    },
  );

  it('discloses slug-only matches and unchecked values after catalog failure', async () => {
    http.route({ match: /\/agencies\.json$/, respond: new Response(null, { status: 503 }) });
    http.route({ match: isCurrentEndpoint, respond: Response.json({ results: SAMPLE_FILINGS }) });
    for (const agencies of [
      ['FAA', 'bad *name*', 'ENVIRONMENTAL-PROTECTION-AGENCY'],
      ['environmental-protection-agency'],
    ]) {
      const result = await runToolContract(listPublicInspectionTool, { agencies });
      expect(result.structuredContent).toMatchObject({
        totalCount: 2,
        notice: expect.stringMatching(/catalog.*unavailable.*sub-agencies/i),
      });
      const { notice } = z.object({ notice: z.string() }).parse(result.structuredContent);
      expect(markdownText(contentText(result))).toContain(notice);
      expect(notice).not.toMatch(/environmental-protection-agency/i);
      if (agencies.includes('FAA')) expect(notice).toMatch(/unchecked.*FAA.*bad \*name\*/i);
      else expect(notice).not.toMatch(/unchecked/i);
    }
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

  it('suggests only top-ranked specific agencies and omits generic-only matches on rejection', async () => {
    http.route({
      match: (req) => new URL(req.url).pathname === '/api/v1/agencies.json',
      respond: Response.json([
        ...AGENCY_CATALOG,
        {
          name: 'Marine Mammal Commission',
          child_slugs: [],
          parent_id: null,
          short_name: 'MMC',
          slug: 'marine-mammal-commission',
        },
        {
          name: 'Marine Minerals Administration',
          child_slugs: [],
          parent_id: 253,
          short_name: null,
          slug: 'marine-minerals-administration',
        },
      ]),
    });

    const marine = await runToolContract(listPublicInspectionTool, {
      agencies: ['National Marine Fisheries Service'],
    });
    expect(marine.isError).toBe(true);
    expect(marine.structuredContent).toMatchObject({
      error: {
        message:
          'Unknown Federal Register agency "National Marine Fisheries Service". Related agencies: Marine Mammal Commission (marine-mammal-commission), Marine Minerals Administration (marine-minerals-administration).',
        data: { reason: 'invalid_filter' },
      },
    });
    expect(contentText(marine)).toContain(
      'Related agencies: Marine Mammal Commission (marine-mammal-commission), Marine Minerals Administration (marine-minerals-administration).',
    );
    expect(contentText(marine)).not.toContain('Agricultural Marketing Service');
    expect(contentText(marine)).not.toContain('..');

    const generic = await runToolContract(listPublicInspectionTool, {
      agencies: ['National Service'],
    });
    expect(generic.isError).toBe(true);
    expect(generic.structuredContent).toMatchObject({
      error: {
        message: 'Unknown Federal Register agency "National Service".',
        data: { reason: 'invalid_filter' },
      },
    });
    expect(contentText(generic)).not.toContain('Related agencies:');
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

  it('defaults to 20 filings in one request', async () => {
    const results = Array.from({ length: 21 }, (_, i) => ({ document_number: `2026-${i}` }));
    http.route({ match: isCurrentEndpoint, respond: Response.json({ count: 21, results }) });
    const result = await runToolContract(listPublicInspectionTool, {});
    expect(result.structuredContent).toMatchObject({ totalCount: 21, totalPages: 2, nextPage: 2 });
    expect(result.structuredContent).toHaveProperty('results.length', 20);
    expect(contentText(result).match(/\[FR /g)).toHaveLength(20);
    expect(http.calls).toHaveLength(1);
  });

  it('fits the 2026-12-14 list in one call', async () => {
    const results = Array.from({ length: 131 }, (_, i) => ({ document_number: `2026-${i}` }));
    http.route({
      match: isDateEndpoint('2026-12-14'),
      respond: Response.json({ count: 131, results }),
    });
    const result = await runToolContract(listPublicInspectionTool, {
      date: '2026-12-14',
      per_page: 1500,
    });
    expect(result.structuredContent).toMatchObject({ totalCount: 131, totalPages: 1 });
    expect(result.structuredContent).toHaveProperty('results.length', 131);
    expect(result.structuredContent).not.toHaveProperty('nextPage');
    expect(contentText(result).match(/\[FR /g)).toHaveLength(131);
    expect(contentText(result)).not.toContain('**Next page:**');
    expect(http.calls).toHaveLength(1);
  });

  it('clamps per_page past 1500, slices local pages, and composes clamp + past-end + rewrite notices', async () => {
    registerCatalogRoute();
    const many = Array.from({ length: 1501 }, (_, i) => ({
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

    for (const page of [1, 2]) {
      await runToolContract(listPublicInspectionTool, { page, per_page: 100 });
      const result = await runToolContract(listPublicInspectionTool, { page, per_page: 1500 });
      expect(result.structuredContent).toMatchObject({ totalCount: 1501, totalPages: 2 });
      expect(result.structuredContent).toHaveProperty('results.length', page === 1 ? 1500 : 1);
      expect(contentText(result).match(/\[FR /g)).toHaveLength(page === 1 ? 1500 : 1);
      if (page === 1) expect(result.structuredContent).toHaveProperty('nextPage', 2);
      else expect(result.structuredContent).not.toHaveProperty('nextPage');
      if (page === 2) expect(contentText(result)).toContain('[FR 2026-11500]');
    }
    expect(http.calls).toHaveLength(4);
    expect(new Set(http.calls.map((c) => c.request.url)).size).toBe(1);

    const page1 = await runToolContract(listPublicInspectionTool, {
      agencies: ['EPA'],
      per_page: 1501,
      page: 1,
    });
    const p1 = page1.structuredContent as {
      totalCount: number;
      totalPages: number;
      nextPage?: number;
      notice?: string;
      results: Array<{ documentNumber: string }>;
    };
    expect(p1.results).toHaveLength(1500);
    expect(p1.totalCount).toBe(1501);
    expect(p1.totalPages).toBe(2);
    expect(p1.nextPage).toBe(2);
    expect(p1.notice).toContain('Requested per_page 1501; applied per_page 1500');
    expect(markdownText(contentText(page1))).toContain(p1.notice);
    expect(p1.notice).toContain('agencies "EPA" read as environmental-protection-agency.');

    const pastEnd = await runToolContract(listPublicInspectionTool, {
      agencies: ['EPA'],
      per_page: 1501,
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
    expect(p5.notice).toContain('Requested per_page 1501; applied per_page 1500');
    expect(p5.notice).toContain('Page 5 is past the end');
    expect(p5.notice).toContain('last page is 2 at per_page 1500');
    expect(markdownText(contentText(pastEnd))).toContain(p5.notice);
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
        editorialNote: string | null;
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
      editorialNote: null,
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
          editorialNote: null,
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
