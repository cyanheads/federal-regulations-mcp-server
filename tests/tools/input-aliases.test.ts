/**
 * @fileoverview Contract tests for declared `inputAliases` across all 9 tools.
 * Covers canonical schemas, key collisions and how aliases interact with
 * value repairs, date selection, paging, normalization and agency resolution.
 * Runs through `runToolContract` and the real services against a strict fetch
 * fake so both `structuredContent` and `content[]` are verified end to end.
 * @module tests/tools/input-aliases.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode, type McpError } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createFetchMock, type runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callWire } from '../helpers/call-wire.js';

vi.mock('@/services/ecfr-mirror/ecfr-mirror.js', () => ({
  mirrorReady: () => Promise.resolve(false),
  mirrorGetSection: () => Promise.resolve(null),
  mirrorScope: () => Promise.resolve(null),
  mirrorSearch: () => Promise.resolve({ totalCount: 0, results: [] }),
}));

const http = createFetchMock();

const AGENCY_CATALOG = [
  {
    name: 'Environmental Protection Agency',
    parent_id: null,
    short_name: 'EPA',
    slug: 'environmental-protection-agency',
    child_slugs: [],
  },
  {
    name: 'Energy Department',
    parent_id: null,
    short_name: 'DOE',
    slug: 'energy-department',
    child_slugs: [],
  },
  {
    name: 'Treasury Department',
    parent_id: null,
    short_name: 'Treasury',
    slug: 'treasury-department',
    child_slugs: ['financial-crimes-enforcement-network'],
  },
  {
    name: 'Financial Crimes Enforcement Network',
    parent_id: 497,
    short_name: 'FinCEN',
    slug: 'financial-crimes-enforcement-network',
    child_slugs: [],
  },
];

const FR_RULE_ROW = {
  document_number: '2024-21902',
  title: 'Beneficial Ownership Information Reporting Rule',
  type: 'Rule',
  abstract: 'Final rule on beneficial ownership reporting.',
  publication_date: '2024-09-25',
  citation: '89 FR 78001',
  start_page: 78001,
  end_page: 78020,
  agencies: [
    {
      name: 'Financial Crimes Enforcement Network',
      raw_name: 'FINANCIAL CRIMES ENFORCEMENT NETWORK',
      slug: 'financial-crimes-enforcement-network',
    },
  ],
  docket_ids: ['FINCEN-2024-0001'],
  regulation_id_numbers: ['1506-AB49'],
  cfr_references: [{ title: 31, part: '1010' }],
  comments_close_on: null,
  effective_on: '2025-01-01',
  significant: true,
  html_url: 'https://www.federalregister.gov/d/2024-21902',
};

const FR_OPEN_COMMENT_ROWS = Array.from({ length: 6 }, (_, i) => ({
  document_number: `2026-1000${i + 1}`,
  title: `Emissions Standard Proposal ${i + 1}`,
  type: 'Proposed Rule',
  publication_date: '2026-09-01',
  agencies: [
    {
      name: 'Environmental Protection Agency',
      raw_name: 'ENVIRONMENTAL PROTECTION AGENCY',
      slug: 'environmental-protection-agency',
    },
  ],
  docket_ids: [`EPA-HQ-OAR-2026-000${i + 1}`],
  regulation_id_numbers: [],
  cfr_references: [{ title: 40, part: '60' }],
  comments_close_on: `2099-12-${String(10 + i).padStart(2, '0')}`,
  significant: true,
  html_url: `https://www.federalregister.gov/d/2026-1000${i + 1}`,
}));

const PI_CURRENT_PAYLOAD = {
  regular_filings_updated_at: '2026-09-20T08:45:00-04:00',
  special_filings_updated_at: null,
  results: [
    {
      document_number: '2026-20001',
      type: 'Rule',
      title: 'Treasury’s “Emissions” Filing A',
      agencies: [
        {
          name: 'Financial Crimes Enforcement Network',
          slug: 'financial-crimes-enforcement-network',
        },
      ],
      filing_type: 'regular',
      filed_at: '2026-09-20T08:45:00-04:00',
      publication_date: '2026-09-21',
      docket_numbers: ['FINCEN-2026-0001'],
      pdf_url: 'https://public-inspection.federalregister.gov/2026-20001.pdf',
      html_url: 'https://www.federalregister.gov/d/2026-20001',
      num_pages: 4,
    },
    {
      document_number: '2026-20002',
      type: 'Rule',
      title: 'Treasury Emissions Filing B',
      agencies: [
        {
          name: 'Treasury Department',
          slug: 'treasury-department',
        },
      ],
      filing_type: 'regular',
      filed_at: '2026-09-20T08:45:00-04:00',
      publication_date: '2026-09-21',
      docket_numbers: [],
      pdf_url: 'https://public-inspection.federalregister.gov/2026-20002.pdf',
      html_url: 'https://www.federalregister.gov/d/2026-20002',
      num_pages: 2,
    },
    {
      document_number: '2026-20003',
      type: 'Notice',
      title: 'EPA Emissions Notice',
      agencies: [
        {
          name: 'Environmental Protection Agency',
          slug: 'environmental-protection-agency',
        },
      ],
      filing_type: 'regular',
      filed_at: '2026-09-20T08:45:00-04:00',
      publication_date: '2026-09-21',
      docket_numbers: [],
      pdf_url: null,
      html_url: 'https://www.federalregister.gov/d/2026-20003',
      num_pages: 1,
    },
  ],
};

const ECFR_TITLES_PAYLOAD = {
  meta: { date: '2026-09-18' },
  titles: [
    {
      number: 40,
      name: 'Protection of Environment',
      latest_issue_date: '2026-09-17',
      up_to_date_as_of: '2026-09-18',
      reserved: false,
    },
  ],
};

const ECFR_STRUCTURE_40_PART_50 = {
  type: 'title',
  identifier: '40',
  label: 'Title 40',
  label_description: 'Protection of Environment',
  reserved: false,
  children: [
    {
      type: 'part',
      identifier: '50',
      label: 'Part 50',
      label_description: 'National Primary and Secondary Ambient Air Quality Standards',
      reserved: false,
      children: [
        {
          type: 'section',
          identifier: '50.1',
          label: '§ 50.1',
          label_description: 'Definitions.',
          reserved: false,
        },
        {
          type: 'section',
          identifier: '50.2',
          label: '§ 50.2',
          label_description: 'Scope.',
          reserved: false,
        },
      ],
    },
  ],
};

const ECFR_SEARCH_PAYLOAD = {
  results: [
    {
      hierarchy: { title: '40', part: '141', section: '141.80', appendix: null },
      hierarchy_headings: {
        title: 'Title 40',
        part: 'Part 141 — National Primary Drinking Water Regulations',
        section: '§ 141.80',
      },
      headings: { section: 'General requirements.' },
      full_text_excerpt: 'Control of lead and copper in drinking water.',
      starts_on: '2024-01-01',
      ends_on: null,
    },
    {
      hierarchy: { title: '40', part: '141', section: '141.81', appendix: null },
      hierarchy_headings: {
        title: 'Title 40',
        part: 'Part 141 — National Primary Drinking Water Regulations',
        section: '§ 141.81',
      },
      headings: { section: 'Applicability of corrosion control treatment steps.' },
      full_text_excerpt: 'Lead service line replacement criteria.',
      starts_on: '2024-01-01',
      ends_on: null,
    },
    {
      hierarchy: { title: '40', part: '141', section: '141.82', appendix: null },
      hierarchy_headings: {
        title: 'Title 40',
        part: 'Part 141 — National Primary Drinking Water Regulations',
        section: '§ 141.82',
      },
      headings: { section: 'Description of corrosion control treatment requirements.' },
      full_text_excerpt: 'Lead monitoring protocols.',
      starts_on: '2024-01-01',
      ends_on: null,
    },
  ],
  meta: { total_count: 3, total_pages: 1, current_page: 1 },
};

const ECFR_VERSIONS_PAYLOAD = {
  content_versions: [
    {
      date: '2024-01-01',
      amendment_date: '2024-01-01',
      issue_date: '2024-01-02',
      identifier: '50.1',
      name: 'Definitions.',
      part: '50',
      subpart: null,
      type: 'section',
      substantive: true,
      removed: false,
    },
    {
      date: '2025-03-15',
      amendment_date: '2025-03-15',
      issue_date: '2025-03-16',
      identifier: '50.2',
      name: 'Scope.',
      part: '50',
      subpart: null,
      type: 'section',
      substantive: true,
      removed: false,
    },
  ],
  meta: {
    result_count: '2',
    latest_amendment_date: '2025-03-15',
    latest_issue_date: '2025-03-16',
  },
};

/**
 * Reload server config, services, and all tool definitions with clean env
 * settings so `REGULATIONS_CLAMP_LIMITS` and `REGULATIONS_NORMALIZE_INPUTS`
 * take effect through the real `getServerConfig()` path.
 */
async function loadTools(env: Record<string, string | undefined> = {}) {
  vi.resetModules();
  vi.stubEnv('REGULATIONS_GOV_API_KEY', 'test-key');
  vi.stubEnv('REGULATIONS_CLAMP_LIMITS', 'true');
  vi.stubEnv('REGULATIONS_NORMALIZE_INPUTS', 'true');
  vi.stubEnv('REGULATIONS_RESOLVE_AGENCIES', 'true');
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);

  const stub = {} as AppConfig & StorageService;
  const [frSvc, ecfrSvc, regSvc, defs] = await Promise.all([
    import('@/services/federal-register/federal-register-service.js'),
    import('@/services/ecfr/ecfr-service.js'),
    import('@/services/regulations-gov/regulations-gov-service.js'),
    import('@/mcp-server/tools/definitions/index.js'),
  ]);
  frSvc.initFederalRegisterService(stub, stub);
  ecfrSvc.initEcfrService(stub, stub);
  regSvc.initRegulationsGovService(stub, stub);

  const [
    { searchRulesTool },
    { getDocumentTool },
    { browseCfrTool },
    { getCfrSectionTool },
    { searchDocketsTool },
    { getDocketTool },
    { findCommentsTool },
    { listOpenCommentsTool },
    { listPublicInspectionTool },
  ] = await Promise.all([
    import('@/mcp-server/tools/definitions/search-rules.tool.js'),
    import('@/mcp-server/tools/definitions/get-document.tool.js'),
    import('@/mcp-server/tools/definitions/browse-cfr.tool.js'),
    import('@/mcp-server/tools/definitions/get-cfr-section.tool.js'),
    import('@/mcp-server/tools/definitions/search-dockets.tool.js'),
    import('@/mcp-server/tools/definitions/get-docket.tool.js'),
    import('@/mcp-server/tools/definitions/find-comments.tool.js'),
    import('@/mcp-server/tools/definitions/list-open-comments.tool.js'),
    import('@/mcp-server/tools/definitions/list-public-inspection.tool.js'),
  ]);

  return {
    allToolDefinitions: defs.allToolDefinitions,
    browseCfrTool,
    findCommentsTool,
    getCfrSectionTool,
    getDocketTool,
    getDocumentTool,
    listOpenCommentsTool,
    listPublicInspectionTool,
    searchDocketsTool,
    searchRulesTool,
  };
}

/** Join all text blocks from a tool result (including trailing enrichment). */
function contentText(result: Awaited<ReturnType<typeof runToolContract>>): string {
  return (result.content ?? []).map((b) => (b.type === 'text' ? b.text : '')).join('\n');
}

/** Clear recorded HTTP calls and re-register the standard upstream routes. */
function resetStandardRoutes(): void {
  http.reset();
  registerStandardRoutes();
}

/** Query parameters of the first recorded upstream call whose URL contains `fragment`. */
function queryFor(fragment: string): URLSearchParams {
  const call = http.calls.find((c) => c.request.url.includes(fragment));
  if (!call) throw new Error(`Expected HTTP call matching "${fragment}"`);
  return new URL(call.request.url).searchParams;
}

/** Extract the structured error envelope and text surface from a failed call. */
function errorSurfaces(result: Awaited<ReturnType<typeof runToolContract>>): {
  error: McpError & { data?: Record<string, unknown> };
  text: string;
} {
  expect(result.isError).toBe(true);
  const error = (result.structuredContent as { error?: McpError }).error;
  if (!error) throw new Error(`Expected structured error, got ${JSON.stringify(result)}`);
  return {
    error: error as McpError & { data?: Record<string, unknown> },
    text: contentText(result),
  };
}

/** Assert an InvalidParams / invalid_arguments rejection and return its surfaces. */
function invalidArgs(result: Awaited<ReturnType<typeof runToolContract>>, label?: string) {
  const surfaces = errorSurfaces(result);
  expect(surfaces.error.code, label).toBe(JsonRpcErrorCode.InvalidParams);
  expect(surfaces.error.data?.reason, label).toBe('invalid_arguments');
  return surfaces;
}

function registerStandardRoutes(): void {
  http.route(
    {
      match: /federalregister\.gov\/api\/v1\/agencies\.json$/,
      respond: () => Response.json(AGENCY_CATALOG),
    },
    {
      match: /federalregister\.gov\/api\/v1\/documents\.json/,
      respond: (req) => {
        const url = new URL(req.url);
        if (url.searchParams.has('conditions[comment_date][gte]')) {
          return Response.json({
            count: FR_OPEN_COMMENT_ROWS.length,
            total_pages: 1,
            results: FR_OPEN_COMMENT_ROWS,
          });
        }
        return Response.json({
          count: 1,
          total_pages: 1,
          results: [FR_RULE_ROW],
        });
      },
    },
    {
      match: /federalregister\.gov\/api\/v1\/public-inspection-documents\/current\.json/,
      respond: () => Response.json(PI_CURRENT_PAYLOAD),
    },
    {
      match: /api\.regulations\.gov\/v4\/dockets\?/,
      respond: () =>
        Response.json(
          {
            data: [
              {
                id: 'EPA-HQ-OW-2022-0114',
                type: 'dockets',
                attributes: {
                  agencyId: 'EPA',
                  docketType: 'Rulemaking',
                  title: 'Water Quality Standards',
                  lastModifiedDate: '2026-06-01T12:00:00Z',
                  objectId: '0b00006485000001',
                },
              },
            ],
            meta: { totalElements: 1 },
          },
          { headers: { 'content-type': 'application/vnd.api+json' } },
        ),
    },
    {
      match: /api\.regulations\.gov\/v4\/dockets\/[^/?]+$/,
      respond: (req) => {
        const id = new URL(req.url).pathname.split('/').pop() ?? 'EPA-HQ-OW-2022-0114';
        return Response.json(
          {
            data: {
              id,
              type: 'dockets',
              attributes: {
                docketType: 'Rulemaking',
                title: 'Drinking Water Standards',
                agencyId: 'EPA',
                rin: '2040-AG18',
                dkAbstract: 'Docket abstract.',
                modifyDate: '2026-06-01T12:00:00Z',
                objectId: '0b00006485000001',
              },
            },
          },
          { headers: { 'content-type': 'application/vnd.api+json' } },
        );
      },
    },
    {
      match: /api\.regulations\.gov\/v4\/documents\?/,
      respond: () =>
        Response.json(
          {
            data: [
              {
                id: 'EPA-HQ-OW-2022-0114-0001',
                type: 'documents',
                attributes: {
                  documentType: 'Rule',
                  subtype: 'Final Rule',
                  title: 'Lead and Copper Rule Improvements',
                  postedDate: '2026-05-01T04:00:00Z',
                  objectId: '0900006485883ec6',
                  frDocNum: '2024-23545',
                  commentEndDate: null,
                  openForComment: false,
                  withdrawn: false,
                },
              },
            ],
            meta: { totalElements: 1 },
          },
          { headers: { 'content-type': 'application/vnd.api+json' } },
        ),
    },
    {
      match: /api\.regulations\.gov\/v4\/comments\?/,
      respond: () =>
        Response.json(
          {
            data: [
              {
                id: 'EPA-HQ-OW-2022-0114-0010',
                type: 'comments',
                attributes: {
                  title: 'Comment from Citizen A',
                  documentType: 'Public Submission',
                  postedDate: '2026-05-10T04:00:00Z',
                  lastModifiedDate: '2026-05-10T04:00:00Z',
                  agencyId: 'EPA',
                  objectId: '0900006485889999',
                  withdrawn: false,
                  highlightedContent: 'Concerns regarding flaring emissions.',
                },
              },
            ],
            meta: { totalElements: 1, hasNextPage: false, totalPages: 1 },
          },
          { headers: { 'content-type': 'application/vnd.api+json' } },
        ),
    },
    {
      match: /ecfr\.gov\/api\/versioner\/v1\/titles\.json/,
      respond: () => Response.json(ECFR_TITLES_PAYLOAD),
    },
    {
      match: /ecfr\.gov\/api\/versioner\/v1\/structure\//,
      respond: () => Response.json(ECFR_STRUCTURE_40_PART_50),
    },
    {
      match: /ecfr\.gov\/api\/search\/v1\/results/,
      respond: () => Response.json(ECFR_SEARCH_PAYLOAD),
    },
    {
      match: /ecfr\.gov\/api\/versioner\/v1\/versions\//,
      respond: () => Response.json(ECFR_VERSIONS_PAYLOAD),
    },
  );
}

beforeEach(() => {
  http.reset();
  http.install();
});

afterEach(() => {
  http.restore();
  http.reset();
  vi.unstubAllEnvs();
});

describe('characterization — canonical surface & tools/list JSON Schema parity', () => {
  it('advertises only canonical keys on tools/list across all 9 tools in both clamp modes', async () => {
    const expectedKeys: Record<string, string[]> = {
      regulations_search_rules: [
        'facet',
        'query',
        'type',
        'agencies',
        'published_after',
        'published_before',
        'cfr_title',
        'cfr_part',
        'docket_id',
        'rin',
        'executive_order_number',
        'presidential_document_type',
        'president',
        'signed_after',
        'signed_before',
        'significant',
        'effective_after',
        'effective_before',
        'citation',
        'citation_date',
        'order',
        'per_page',
        'page',
      ],
      regulations_get_document: ['document_number', 'include_full_text', 'offset', 'max_chars'],
      regulations_browse_cfr: [
        'mode',
        'title',
        'subtitle',
        'chapter',
        'subchapter',
        'part',
        'query',
        'date',
        'section',
        'changed_since',
        'page',
        'per_page',
      ],
      regulations_get_cfr_section: [
        'title',
        'part',
        'section',
        'appendix',
        'date',
        'offset',
        'max_chars',
      ],
      regulations_search_dockets: ['search_term', 'agency_id', 'docket_type', 'per_page', 'page'],
      regulations_get_docket: [
        'docket_id',
        'document_id',
        'search_term',
        'document_types',
        'subtype',
        'per_page',
        'page',
      ],
      regulations_find_comments: [
        'docket_id',
        'document_object_id',
        'fr_document_number',
        'comment_id',
        'search_term',
        'posted_after',
        'posted_before',
        'per_page',
        'cursor',
        'page',
      ],
      regulations_list_open_comments: [
        'query',
        'type',
        'agencies',
        'significant',
        'closing_before',
        'per_page',
        'page',
      ],
      regulations_list_public_inspection: [
        'date',
        'query',
        'agencies',
        'type',
        'special_filing',
        'per_page',
        'page',
      ],
    };

    for (const clamp of ['true', 'false']) {
      const { allToolDefinitions } = await loadTools({ REGULATIONS_CLAMP_LIMITS: clamp });
      expect(allToolDefinitions).toHaveLength(9);
      for (const def of allToolDefinitions) {
        const schema = z.toJSONSchema(def.input, { io: 'input' }) as {
          properties: Record<string, unknown>;
        };
        expect(Object.keys(schema.properties), `${def.name} (clamp=${clamp})`).toEqual(
          expectedKeys[def.name],
        );
        expect(schema.properties).not.toHaveProperty('limit');
        expect(schema.properties).not.toHaveProperty('agency');
        expect(schema.properties).not.toHaveProperty('document_type');
      }
    }
  });

  it('preserves canonical inputs, caseStyleAliases, ignoreKeys, and lone-string canonical array repair', async () => {
    const { searchRulesTool } = await loadTools();
    registerStandardRoutes();

    const result = await callWire(searchRulesTool, {
      query: 'beneficial ownership information',
      agencies: 'financial-crimes-enforcement-network',
      type: 'RULE',
      perPage: 10,
      _meta: { trace: 'ignored' },
    });

    expect(result.isError).toBeUndefined();
    const params = queryFor('/documents.json');
    expect(params.get('conditions[term]')).toBe('beneficial ownership information');
    expect(params.getAll('conditions[agencies][]')).toEqual([
      'financial-crimes-enforcement-network',
    ]);
    expect(params.getAll('conditions[type][]')).toEqual(['RULE']);
    expect(params.get('per_page')).toBe('10');
    expect(result.structuredContent).toMatchObject({
      totalCount: 1,
      results: [{ documentNumber: '2024-21902' }],
    });
    expect(contentText(result)).toContain('2024-21902');
  });

  it('rejects limit and unaliased keys on regulations_get_document, regulations_get_cfr_section, and document_type on regulations_search_dockets', async () => {
    const { getDocumentTool, getCfrSectionTool, searchDocketsTool } = await loadTools();
    registerStandardRoutes();

    const docLimit = invalidArgs(
      await callWire(getDocumentTool, { document_number: '2024-21902', limit: 10 }),
    );
    expect(docLimit.text).toContain('limit');

    const cfrLimit = invalidArgs(
      await callWire(getCfrSectionTool, { title: 40, part: '50', limit: 10 }),
    );
    expect(cfrLimit.text).toContain('limit');

    const docketDocType = invalidArgs(
      await callWire(searchDocketsTool, {
        search_term: 'water',
        document_type: 'Rulemaking',
      }),
    );
    expect(docketDocType.text).toContain('document_type');

    // Canonical docket_type stays unaffected.
    const validDocketType = await callWire(searchDocketsTool, {
      search_term: 'water',
      docket_type: 'Nonrulemaking',
    });
    expect(validDocketType.isError).toBeUndefined();
    expect(queryFor('/v4/dockets').get('filter[docketType]')).toBe('Nonrulemaking');
  });
});

describe('CFR point-in-time dates', () => {
  const date = '2024-02-29';

  it.each(['as_of', 'as_of_date', 'asOf', 'AS-OF-DATE'])(
    'uses %s like date with limit in structure and search, retaining the current index notice',
    async (key) => {
      const { browseCfrTool } = await loadTools();
      registerStandardRoutes();
      for (const args of [
        { mode: 'structure', title: 40, part: 'Part 50', limit: 1 },
        { mode: 'search', title: 40, query: 'lead', limit: 2 },
        { mode: 'structure' },
      ]) {
        const alias = await callWire(browseCfrTool, { ...args, [key]: date });
        expect(alias.isError).toBeUndefined();
        if (!args.title) {
          expect(alias.structuredContent).toMatchObject({
            date: '2026-09-18',
            notice: expect.stringContaining(date),
          });
          expect(contentText(alias)).toContain('only the current title index');
        } else {
          expect(alias.structuredContent).toMatchObject({
            date,
            truncated: true,
            shown: args.limit,
          });
          expect(contentText(alias)).toContain(date);
          if (args.mode === 'search') {
            expect(queryFor('/search/').get('date')).toBe(date);
          } else {
            const paths = http.calls.map((c) => new URL(c.request.url).pathname);
            expect(paths).toContain(`/api/versioner/v1/structure/${date}/title-40.json`);
          }
        }
        const canonical = await callWire(browseCfrTool, { ...args, date });
        expect(alias.structuredContent).toEqual(canonical.structuredContent);
        expect(alias.content).toEqual(canonical.content);
      }
    },
  );

  it('reports an empty page for the requested snapshot', async () => {
    const { browseCfrTool } = await loadTools();
    registerStandardRoutes();
    const past = await callWire(browseCfrTool, {
      mode: 'structure',
      title: 40,
      part: '50',
      asOfDate: '2024–02–29',
      limit: 1,
      page: 3,
    });
    expect(past.structuredContent).toMatchObject({
      date,
      nodes: [],
      notice: expect.stringContaining('Page 3 is past the end'),
    });
    expect(contentText(past)).toContain(date);
    expect(contentText(past)).toContain('Page 3 is past the end');
  });

  it('keeps date validation, collision hints and unrelated date names distinct', async () => {
    const { getCfrSectionTool, browseCfrTool, listPublicInspectionTool } = await loadTools();
    registerStandardRoutes();
    const section = (args: Record<string, string>) =>
      callWire(getCfrSectionTool, { title: 40, part: '50', ...args });
    const structure = (args: Record<string, string>) =>
      callWire(browseCfrTool, { mode: 'structure', title: 40, ...args });

    for (const key of ['as_of', 'as_of_date']) {
      const inspection = invalidArgs(await callWire(listPublicInspectionTool, { [key]: date }));
      expect(inspection.text).toContain(`Unknown key ${key}`);
      for (const read of [section, structure]) {
        const bad = invalidArgs(await read({ [key]: '2025-02-29' }));
        expect(bad.text).toContain(`Validated ${key} as date.`);
        expect(bad.text).toContain('Not a real calendar date');
        const duplicate = invalidArgs(await read({ date, [key]: date }));
        expect(duplicate.text).toContain(`${key} is an alias of date`);
      }
    }
    for (const read of [section, structure]) {
      for (const key of ['effective_date', 'issue_date']) {
        expect(invalidArgs(await read({ [key]: date })).text).toContain(`Unknown key ${key}`);
      }
      for (const pair of [
        { as_of: date, as_of_date: '2024-03-01' },
        { asOfDate: date, as_of: date },
      ] as const) {
        const duplicate = invalidArgs(await read(pair));
        expect(duplicate.text).toContain('send one of them, not both');
        expect(duplicate.error.data?.recovery).toMatchObject({
          hint: expect.stringContaining('send one of them, not both'),
        });
      }
    }
    expect(http.calls).toHaveLength(0);
    for (const read of [section, structure]) {
      const future = errorSurfaces(await read({ as_of_date: '2026-09-19' }));
      expect(future.error.data).toMatchObject({
        reason: 'date_out_of_range',
        recovery: { hint: expect.stringContaining('omit date') },
      });
      expect(future.text).toContain('2026-09-18');
      expect(future.text).toContain('omit date');
    }
  });

  it('keeps the issue filter separate from the ignored date in versions mode', async () => {
    const { browseCfrTool } = await loadTools();
    registerStandardRoutes();
    const args = {
      mode: 'versions',
      title: 40,
      changed_since: '2024-01-02',
      limit: 1,
    };
    const history = await callWire(browseCfrTool, args);
    expect(history.structuredContent).toMatchObject({
      versions: [{ date: '2024-01-01', issueDate: '2024-01-02' }],
    });
    expect(contentText(history)).toContain('2024-01-02');
    for (const key of ['date', 'as_of', 'as_of_date']) {
      resetStandardRoutes();
      const dated = await callWire(browseCfrTool, { ...args, [key]: '2099-01-01' });
      expect(dated.structuredContent).toEqual(history.structuredContent);
      expect(dated.content).toEqual(history.content);
      const params = queryFor('/versions/');
      expect(params.get('issue_date[gte]')).toBe('2024-01-02');
      expect(params.has('date')).toBe(false);
      expect(http.calls).toHaveLength(1);
    }
  });
});

describe('declared inputAliases', () => {
  it('regulations_search_rules accepts the #122 repro and individual/array aliases on both surfaces', async () => {
    const { searchRulesTool } = await loadTools();
    registerStandardRoutes();

    const repro = await callWire(searchRulesTool, {
      query: 'beneficial ownership information',
      agency: 'financial-crimes-enforcement-network',
      document_type: 'RULE',
      limit: 10,
    });
    expect(repro.isError).toBeUndefined();
    const params = queryFor('/documents.json');
    expect(params.get('conditions[term]')).toBe('beneficial ownership information');
    expect(params.getAll('conditions[agencies][]')).toEqual([
      'financial-crimes-enforcement-network',
    ]);
    expect(params.getAll('conditions[type][]')).toEqual(['RULE']);
    expect(params.get('per_page')).toBe('10');
    expect(repro.structuredContent).toMatchObject({
      totalCount: 1,
      totalPages: 1,
      results: [{ documentNumber: '2024-21902', type: 'Rule' }],
    });
    expect(contentText(repro)).toContain('2024-21902');
    expect(contentText(repro)).toContain('Beneficial Ownership Information Reporting Rule');

    // Array forms through alias keys also work.
    resetStandardRoutes();
    const arrayForm = await callWire(searchRulesTool, {
      agency: ['environmental-protection-agency'],
      document_type: ['RULE', 'PRORULE'],
      limit: 5,
    });
    expect(arrayForm.isError).toBeUndefined();
    const arrParams = queryFor('/documents.json');
    expect(arrParams.getAll('conditions[agencies][]')).toEqual(['environmental-protection-agency']);
    expect(arrParams.getAll('conditions[type][]')).toEqual(['RULE', 'PRORULE']);
    expect(arrParams.get('per_page')).toBe('5');

    // Empty result and past-end boundaries.
    http.reset();
    http.route(
      {
        match: /agencies\.json$/,
        respond: () => Response.json(AGENCY_CATALOG),
      },
      {
        match: /documents\.json/,
        respond: () => Response.json({ count: 0, total_pages: 0, results: [] }),
      },
    );
    const empty = await callWire(searchRulesTool, {
      agency: 'environmental-protection-agency',
      document_type: 'RULE',
      limit: 10,
    });
    expect(empty.isError).toBeUndefined();
    expect(empty.structuredContent).toMatchObject({
      totalCount: 0,
      results: [],
      notice: expect.stringContaining('No Federal Register documents matched'),
    });
    expect(contentText(empty)).toContain('No Federal Register documents matched');

    resetStandardRoutes();
    const pastEnd = await callWire(searchRulesTool, { limit: 10, page: 3 });
    expect(pastEnd.isError).toBeUndefined();
    expect(pastEnd.structuredContent).toMatchObject({
      notice: expect.stringContaining('Page 3 is past the end'),
    });
    expect(contentText(pastEnd)).toContain('Page 3 is past the end');
  });

  it('regulations_list_open_comments accepts limit, agency, and document_type individually and combined', async () => {
    const { listOpenCommentsTool } = await loadTools();
    registerStandardRoutes();

    const combined = await callWire(listOpenCommentsTool, {
      query: 'emissions',
      agency: 'environmental-protection-agency',
      document_type: 'PRORULE',
      limit: 2,
    });
    expect(combined.isError).toBeUndefined();
    const params = queryFor('/documents.json');
    expect(params.get('conditions[term]')).toBe('emissions');
    expect(params.getAll('conditions[agencies][]')).toEqual(['environmental-protection-agency']);
    expect(params.getAll('conditions[type][]')).toEqual(['PRORULE']);
    expect(combined.structuredContent).toMatchObject({
      totalCount: 6,
      totalPages: 3,
      nextPage: 2,
      results: [{ documentNumber: '2026-10001' }, { documentNumber: '2026-10002' }],
    });
    expect(contentText(combined)).toContain('2026-10001');
    expect(contentText(combined)).toContain('Next page');

    // Past-end page boundary with limit alias.
    const pastEnd = await callWire(listOpenCommentsTool, { limit: 2, page: 5 });
    expect(pastEnd.isError).toBeUndefined();
    expect(pastEnd.structuredContent).toMatchObject({
      results: [],
      notice: expect.stringContaining('Page 5 is past the end'),
    });
    expect(contentText(pastEnd)).toContain('Page 5 is past the end');
  });

  it('regulations_list_public_inspection accepts limit, agency (with sub-agency expansion), and document_type', async () => {
    const { listPublicInspectionTool } = await loadTools();
    registerStandardRoutes();

    const combined = await callWire(listPublicInspectionTool, {
      query: 'emissions',
      agency: 'treasury-department',
      document_type: 'RULE',
      limit: 1,
    });
    expect(combined.isError).toBeUndefined();
    expect(combined.structuredContent).toMatchObject({
      totalCount: 2,
      totalPages: 2,
      nextPage: 2,
      results: [{ documentNumber: '2026-20001', type: 'Rule' }],
    });
    expect(contentText(combined)).toContain('2026-20001');
    expect(contentText(combined)).toContain('Next page');

    // Empty match boundary with document_type alias.
    const empty = await callWire(listPublicInspectionTool, {
      agency: 'treasury-department',
      document_type: 'NOTICE',
      limit: 5,
    });
    expect(empty.isError).toBeUndefined();
    expect(empty.structuredContent).toMatchObject({
      totalCount: 0,
      results: [],
      notice: expect.stringContaining('No public-inspection filings matched'),
    });
    expect(contentText(empty)).toContain('No public-inspection filings matched');
  });

  it('regulations_search_dockets accepts query, agency (uppercased as agency_id), and limit', async () => {
    const { searchDocketsTool } = await loadTools();
    registerStandardRoutes();

    const combined = await callWire(searchDocketsTool, {
      query: 'water quality',
      agency: '  epa ',
      limit: 10,
    });
    expect(combined.isError).toBeUndefined();
    const params = queryFor('/v4/dockets');
    expect(params.get('filter[searchTerm]')).toBe('water quality');
    expect(params.get('filter[agencyId]')).toBe('EPA');
    expect(params.get('page[size]')).toBe('10');
    // Must not fetch Federal Register agency catalog.
    expect(http.calls.map((c) => new URL(c.request.url).hostname)).toEqual(['api.regulations.gov']);
    expect(combined.structuredContent).toMatchObject({
      totalCount: 1,
      dockets: [{ docketId: 'EPA-HQ-OW-2022-0114', agencyId: 'EPA' }],
    });
    expect(contentText(combined)).toContain('EPA-HQ-OW-2022-0114');

    // Blank query alias fails search_term trim().min(1) validation.
    const blankQuery = invalidArgs(await callWire(searchDocketsTool, { query: '   ' }));
    expect(blankQuery.text).toContain('Validated query as search_term.');
  });

  it('regulations_get_docket accepts query, document_type, and limit, and rejects list aliases in detail mode', async () => {
    const { getDocketTool } = await loadTools();
    registerStandardRoutes();

    const combined = await callWire(getDocketTool, {
      docket_id: 'epa-hq-ow-2022-0114',
      query: 'lead',
      document_type: 'Rule',
      limit: 10,
    });
    expect(combined.isError).toBeUndefined();
    const params = queryFor('/v4/documents?');
    expect(params.get('filter[docketId]')).toBe('EPA-HQ-OW-2022-0114');
    expect(params.get('filter[searchTerm]')).toBe('lead');
    expect(params.get('filter[documentType]')).toBe('Rule');
    expect(params.get('page[size]')).toBe('10');
    expect(combined.structuredContent).toMatchObject({
      mode: 'list',
      docketId: 'EPA-HQ-OW-2022-0114',
      documents: [{ documentId: 'EPA-HQ-OW-2022-0114-0001' }],
    });
    expect(contentText(combined)).toContain('EPA-HQ-OW-2022-0114-0001');

    // Array form on document_type alias works.
    resetStandardRoutes();
    const arrayTypes = await callWire(getDocketTool, {
      docket_id: 'EPA-HQ-OW-2022-0114',
      document_type: ['Rule', 'Proposed Rule'],
      limit: 5,
    });
    expect(arrayTypes.isError).toBeUndefined();
    expect(queryFor('/v4/documents?').getAll('filter[documentType]')).toEqual([
      'Rule',
      'Proposed Rule',
    ]);

    // Aliased list filters with document_id trigger declared filter_requires_list_mode error.
    resetStandardRoutes();
    const detailWithFilters = errorSurfaces(
      await callWire(getDocketTool, {
        document_id: 'EPA-HQ-OW-2022-0114-0001',
        query: 'lead',
        document_type: 'Rule',
      }),
    );
    expect(detailWithFilters.error.data?.reason).toBe('filter_requires_list_mode');
    expect(detailWithFilters.text).toContain('search_term');
    expect(detailWithFilters.text).toContain('document_types');
    expect(http.calls).toHaveLength(0);
  });

  it('regulations_find_comments accepts query and limit, preserves root .refine() errors, and rejects query with comment_id', async () => {
    const { findCommentsTool } = await loadTools();
    registerStandardRoutes();

    const combined = await callWire(findCommentsTool, {
      docket_id: 'epa-hq-ow-2022-0114',
      query: 'flaring',
      limit: 10,
    });
    expect(combined.isError).toBeUndefined();
    const params = queryFor('/v4/comments?');
    expect(params.get('filter[docketId]')).toBe('EPA-HQ-OW-2022-0114');
    expect(params.get('filter[searchTerm]')).toBe('flaring');
    expect(params.get('page[size]')).toBe('10');
    expect(combined.structuredContent).toMatchObject({
      mode: 'list',
      target: 'docket EPA-HQ-OW-2022-0114 matching "flaring"',
      comments: [{ commentId: 'EPA-HQ-OW-2022-0114-0010' }],
    });
    expect(contentText(combined)).toContain('EPA-HQ-OW-2022-0114-0010');

    // Cursor walk with limit alias.
    resetStandardRoutes();
    const cursorWalk = await callWire(findCommentsTool, {
      docket_id: 'EPA-HQ-OW-2022-0114',
      cursor: '*',
      limit: 15,
    });
    expect(cursorWalk.isError).toBeUndefined();
    expect(queryFor('/v4/comments?').get('page[size]')).toBe('15');

    // Root .refine() rejection with limit alias preserves page error and alias hint.
    resetStandardRoutes();
    const pageOverflow = invalidArgs(
      await callWire(findCommentsTool, {
        docket_id: 'EPA-HQ-OW-2022-0114',
        page: 41,
        limit: 10,
      }),
    );
    expect(pageOverflow.text).toContain('page must be at most 40.');
    expect(pageOverflow.text).toContain('Validated limit as per_page.');
    expect(http.calls).toHaveLength(0);

    // query alias with comment_id triggers declared filter_requires_list_mode.
    const detailWithQuery = errorSurfaces(
      await callWire(findCommentsTool, {
        comment_id: 'EPA-HQ-OW-2022-0114-0010',
        query: 'flaring',
      }),
    );
    expect(detailWithQuery.error.data?.reason).toBe('filter_requires_list_mode');
    expect(detailWithQuery.text).toContain('search_term');
    expect(http.calls).toHaveLength(0);
  });

  it('regulations_browse_cfr accepts limit across search, structure (paged part), and versions modes', async () => {
    const { browseCfrTool } = await loadTools();
    registerStandardRoutes();

    const search = await callWire(browseCfrTool, {
      mode: 'search',
      title: 40,
      query: 'lead',
      limit: 2,
    });
    expect(search.isError).toBeUndefined();
    expect(search.structuredContent).toMatchObject({
      mode: 'search',
      source: 'live',
      totalCount: 3,
      results: [{ section: '141.80' }, { section: '141.81' }],
    });
    expect(contentText(search)).toContain('40 CFR 141.80');
    expect(contentText(search)).toContain('40 CFR 141.81');

    // Structure mode part listing paged with limit alias + normalizePart.
    const structure = await callWire(browseCfrTool, {
      mode: 'structure',
      title: 40,
      part: 'Part 50',
      limit: 1,
    });
    expect(structure.isError).toBeUndefined();
    expect(structure.structuredContent).toMatchObject({
      mode: 'structure',
      totalCount: 2,
      truncated: true,
      shown: 1,
      nodes: [{ identifier: '50.1' }],
    });
    expect(contentText(structure)).toContain('50.1');
    expect(contentText(structure)).toContain('page 1 of 2');

    // Versions mode paged with limit alias + past-end page boundary.
    const versions = await callWire(browseCfrTool, {
      mode: 'versions',
      title: 40,
      part: '50',
      limit: 1,
    });
    expect(versions.isError).toBeUndefined();
    expect(versions.structuredContent).toMatchObject({
      mode: 'versions',
      totalCount: 2,
      truncated: true,
      versions: [{ identifier: '50.1' }],
    });
    expect(contentText(versions)).toContain('50.1');

    const pastEnd = await callWire(browseCfrTool, {
      mode: 'versions',
      title: 40,
      part: '50',
      limit: 1,
      page: 5,
    });
    expect(pastEnd.isError).toBeUndefined();
    expect(pastEnd.structuredContent).toMatchObject({
      versions: [],
      notice: expect.stringContaining('Page 5 is past the end'),
    });
    expect(contentText(pastEnd)).toContain('Page 5 is past the end');
  });
});

describe('optional array alias repairs', () => {
  it('treats empty scalar filters as omitted on read-only tools', async () => {
    const { searchRulesTool, getDocketTool } = await loadTools();
    registerStandardRoutes();

    const rules = await callWire(searchRulesTool, { agency: '', document_type: '' });
    expect(rules.isError).toBeUndefined();
    const params = queryFor('/documents.json');
    expect(params.has('conditions[agencies][]')).toBe(false);
    expect(params.has('conditions[type][]')).toBe(false);
    expect(rules.structuredContent).toMatchObject({ results: [{ documentNumber: '2024-21902' }] });
    expect(contentText(rules)).toContain('2024-21902');

    const docket = await callWire(getDocketTool, {
      docket_id: 'EPA-HQ-OW-2022-0114',
      document_type: '',
    });
    expect(docket.isError).toBeUndefined();
    expect(queryFor('/v4/documents?').has('filter[documentType]')).toBe(false);
    expect(docket.structuredContent).toMatchObject({
      documents: [{ documentId: 'EPA-HQ-OW-2022-0114-0001' }],
    });
    expect(contentText(docket)).toContain('EPA-HQ-OW-2022-0114-0001');
  });

  it('rejects whitespace, joined strings and invalid array elements', async () => {
    const { searchRulesTool, getDocketTool } = await loadTools();
    registerStandardRoutes();

    for (const [bad, expectedRewrite] of [
      [{ agency: '  ' }, 'Validated agency as agencies.'],
      [{ agency: 'EPA,FDA' }, 'Validated agency as agencies.'],
      [{ agency: 'EPA\nFDA' }, 'Validated agency as agencies.'],
      [{ document_type: '  ' }, 'Validated document_type as type.'],
      [{ document_type: ['RULE', ''] }, 'Validated document_type as type.'],
      [{ document_type: 'RULE\nPRORULE' }, 'Validated document_type as type.'],
      [{ document_type: 'RULE,PRORULE' }, 'Validated document_type as type.'],
    ] as const) {
      const res = invalidArgs(await callWire(searchRulesTool, bad));
      expect(res.text).toContain(expectedRewrite);
    }

    for (const bad of [
      { docket_id: 'EPA-HQ-OW-2022-0114', document_type: '  ' },
      { docket_id: 'EPA-HQ-OW-2022-0114', document_type: ['Rule', ''] },
      { docket_id: 'EPA-HQ-OW-2022-0114', document_type: 'Rule\nNotice' },
      { docket_id: 'EPA-HQ-OW-2022-0114', document_type: 'Rule,Notice' },
    ]) {
      const res = invalidArgs(await callWire(getDocketTool, bad));
      expect(res.text).toContain('Validated document_type as document_types.');
    }

    expect(http.calls).toHaveLength(0);
  });

  it('does not convert values between tools and keeps presidential_document_type separate from document_type', async () => {
    const { searchRulesTool, getDocketTool } = await loadTools();
    registerStandardRoutes();

    // Wrapping a lone string doesn't also repair the case of its element.
    const wrongCase = invalidArgs(
      await callWire(getDocketTool, {
        docket_id: 'EPA-HQ-OW-2022-0114',
        document_type: 'RULE',
      }),
    );
    expect(wrongCase.text).toContain('Validated document_type as document_types.');

    const wrongVocabulary = invalidArgs(
      await callWire(getDocketTool, {
        docket_id: 'EPA-HQ-OW-2022-0114',
        document_type: ['PRORULE'],
      }),
    );
    expect(wrongVocabulary.text).toContain('Validated document_type as document_types.');

    // Presidential subtype sent as document_type (lone string or array) fails on type, never routed to presidential_document_type.
    const eoLone = invalidArgs(
      await callWire(searchRulesTool, { document_type: 'executive_order' }),
    );
    expect(eoLone.text).toContain('Validated document_type as type.');

    const eoArr = invalidArgs(
      await callWire(searchRulesTool, { document_type: ['executive_order'] }),
    );
    expect(eoArr.text).toContain('PRORULE');
    expect(eoArr.text).toContain('Validated document_type as type.');
    expect(http.calls).toHaveLength(0);

    // Canonical presidential_document_type still works alongside limit alias.
    const eoCanonical = await callWire(searchRulesTool, {
      presidential_document_type: 'executive_order',
      limit: 5,
    });
    expect(eoCanonical.isError).toBeUndefined();
    const params = queryFor('/documents.json');
    expect(params.getAll('conditions[presidential_document_type][]')).toEqual(['executive_order']);
    expect(params.get('per_page')).toBe('5');
  });
});

describe('per_page floors, caps, and REGULATIONS_CLAMP_LIMITS via limit alias', () => {
  it('clamps over-cap limit with a notice on both surfaces when REGULATIONS_CLAMP_LIMITS=true', async () => {
    const tools = await loadTools({ REGULATIONS_CLAMP_LIMITS: 'true' });
    registerStandardRoutes();

    const cases: Array<{
      name: string;
      run: () => ReturnType<typeof runToolContract>;
      requested: number;
      applied: number;
    }> = [
      {
        name: 'regulations_search_rules',
        run: () => callWire(tools.searchRulesTool, { limit: 501 }),
        requested: 501,
        applied: 500,
      },
      {
        name: 'regulations_list_open_comments',
        run: () => callWire(tools.listOpenCommentsTool, { limit: 1501 }),
        requested: 1501,
        applied: 1500,
      },
      {
        name: 'regulations_list_public_inspection',
        run: () => callWire(tools.listPublicInspectionTool, { limit: 1501 }),
        requested: 1501,
        applied: 1500,
      },
      {
        name: 'regulations_search_dockets',
        run: () => callWire(tools.searchDocketsTool, { query: 'water', limit: 251 }),
        requested: 251,
        applied: 250,
      },
      {
        name: 'regulations_get_docket',
        run: () => callWire(tools.getDocketTool, { docket_id: 'EPA-HQ-OW-2022-0114', limit: 251 }),
        requested: 251,
        applied: 250,
      },
      {
        name: 'regulations_find_comments',
        run: () =>
          callWire(tools.findCommentsTool, { docket_id: 'EPA-HQ-OW-2022-0114', limit: 251 }),
        requested: 251,
        applied: 250,
      },
      {
        name: 'regulations_browse_cfr',
        run: () =>
          callWire(tools.browseCfrTool, {
            mode: 'search',
            title: 40,
            query: 'lead',
            limit: 2001,
          }),
        requested: 2001,
        applied: 2000,
      },
    ];

    for (const c of cases) {
      const result = await c.run();
      expect(result.isError, c.name).toBeUndefined();
      const expectedNotice = `Requested per_page ${c.requested}; applied per_page ${c.applied}, the largest this tool serves.`;
      expect(result.structuredContent, c.name).toMatchObject({
        notice: expect.stringContaining(expectedNotice),
      });
      expect(contentText(result), c.name).toContain(expectedNotice);
    }
  });

  it('rejects over-cap limit (including stringified numbers) when REGULATIONS_CLAMP_LIMITS=false', async () => {
    const tools = await loadTools({ REGULATIONS_CLAMP_LIMITS: 'false' });
    registerStandardRoutes();

    for (const [label, run] of [
      ['search_rules 501', () => callWire(tools.searchRulesTool, { limit: 501 })],
      ['search_rules "501"', () => callWire(tools.searchRulesTool, { limit: '501' })],
      ['list_open_comments 1501', () => callWire(tools.listOpenCommentsTool, { limit: 1501 })],
      [
        'search_dockets 251',
        () => callWire(tools.searchDocketsTool, { query: 'water', limit: 251 }),
      ],
      [
        'browse_cfr 2001',
        () =>
          callWire(tools.browseCfrTool, {
            mode: 'search',
            title: 40,
            query: 'lead',
            limit: 2001,
          }),
      ],
    ] as const) {
      const res = invalidArgs(await run(), label);
      expect(res.text, label).toContain('per_page');
      expect(res.text, label).toContain('limit as per_page.');
    }
    expect(http.calls).toHaveLength(0);

    // Exact cap and stringified in-range numbers still pass.
    const atCap = await callWire(tools.searchRulesTool, { limit: 500 });
    expect(atCap.isError).toBeUndefined();
    const stringified = await callWire(tools.searchRulesTool, { limit: '10' });
    expect(stringified.isError).toBeUndefined();
    expect(new URL(http.calls.at(-1)!.request.url).searchParams.get('per_page')).toBe('10');
  });

  it('rejects below-floor and fractional limit values across all 7 tools in both clamp modes', async () => {
    for (const clamp of ['true', 'false']) {
      const tools = await loadTools({ REGULATIONS_CLAMP_LIMITS: clamp });
      registerStandardRoutes();

      const rejections: Array<[string, () => ReturnType<typeof runToolContract>]> = [
        ['search_rules floor 1', () => callWire(tools.searchRulesTool, { limit: 1 })],
        ['search_rules fractional', () => callWire(tools.searchRulesTool, { limit: 5.5 })],
        ['list_open_comments floor 0', () => callWire(tools.listOpenCommentsTool, { limit: 0 })],
        [
          'list_public_inspection floor 0',
          () => callWire(tools.listPublicInspectionTool, { limit: 0 }),
        ],
        [
          'search_dockets floor 4',
          () => callWire(tools.searchDocketsTool, { query: 'water', limit: 4 }),
        ],
        [
          'get_docket floor 4',
          () => callWire(tools.getDocketTool, { docket_id: 'EPA-HQ-OW-2022-0114', limit: 4 }),
        ],
        [
          'find_comments floor 4',
          () => callWire(tools.findCommentsTool, { docket_id: 'EPA-HQ-OW-2022-0114', limit: 4 }),
        ],
        [
          'browse_cfr floor 0',
          () =>
            callWire(tools.browseCfrTool, {
              mode: 'search',
              title: 40,
              query: 'lead',
              limit: 0,
            }),
        ],
      ];

      for (const [label, run] of rejections) {
        const res = invalidArgs(await run(), `${label} (clamp=${clamp})`);
        expect(res.text, `${label} (clamp=${clamp})`).toContain('limit as per_page.');
      }
      expect(http.calls).toHaveLength(0);
    }
  });
});

describe('alias + canonical collision rejection', () => {
  it('rejects every alias sent alongside its canonical key with a collision hint', async () => {
    const tools = await loadTools();
    registerStandardRoutes();

    const collisions: Array<{
      alias: string;
      target: string;
      run: () => ReturnType<typeof runToolContract>;
    }> = [
      {
        alias: 'limit',
        target: 'per_page',
        run: () => callWire(tools.searchRulesTool, { limit: 10, per_page: 20 }),
      },
      {
        alias: 'agency',
        target: 'agencies',
        run: () => callWire(tools.searchRulesTool, { agency: 'EPA', agencies: ['EPA'] }),
      },
      {
        alias: 'document_type',
        target: 'type',
        run: () => callWire(tools.searchRulesTool, { document_type: 'RULE', type: ['RULE'] }),
      },
      {
        alias: 'limit',
        target: 'per_page',
        run: () => callWire(tools.listOpenCommentsTool, { limit: 10, per_page: 20 }),
      },
      {
        alias: 'limit',
        target: 'per_page',
        run: () => callWire(tools.listPublicInspectionTool, { limit: 10, per_page: 20 }),
      },
      {
        alias: 'query',
        target: 'search_term',
        run: () => callWire(tools.searchDocketsTool, { query: 'x', search_term: 'y' }),
      },
      {
        alias: 'agency',
        target: 'agency_id',
        run: () =>
          callWire(tools.searchDocketsTool, {
            search_term: 'water',
            agency: 'EPA',
            agency_id: 'EPA',
          }),
      },
      {
        alias: 'query',
        target: 'search_term',
        run: () =>
          callWire(tools.getDocketTool, {
            docket_id: 'EPA-HQ-OW-2022-0114',
            query: 'x',
            search_term: 'y',
          }),
      },
      {
        alias: 'document_type',
        target: 'document_types',
        run: () =>
          callWire(tools.getDocketTool, {
            docket_id: 'EPA-HQ-OW-2022-0114',
            document_type: 'Rule',
            document_types: ['Rule'],
          }),
      },
      {
        alias: 'query',
        target: 'search_term',
        run: () =>
          callWire(tools.findCommentsTool, {
            docket_id: 'EPA-HQ-OW-2022-0114',
            query: 'x',
            search_term: 'y',
          }),
      },
      {
        alias: 'limit',
        target: 'per_page',
        run: () =>
          callWire(tools.browseCfrTool, {
            mode: 'search',
            query: 'lead',
            limit: 10,
            per_page: 20,
          }),
      },
    ];

    for (const c of collisions) {
      const res = invalidArgs(await c.run());
      const expectedHint = `${c.alias} is an alias of ${c.target}; send one of them, not both.`;
      const recovery = res.error.data?.recovery as { hint?: string } | undefined;
      expect(recovery?.hint).toContain(expectedHint);
      expect(res.text).toContain(expectedHint);
    }
    expect(http.calls).toHaveLength(0);
  });
});

describe('composition with existing input transformations', () => {
  it('applies REGULATIONS_NORMALIZE_INPUTS=true and AgencyResolver through alias inputs', async () => {
    const tools = await loadTools({ REGULATIONS_NORMALIZE_INPUTS: 'true' });
    registerStandardRoutes();

    // Smart quotes and dashes on query + agency aliases in search_dockets.
    const dockets = await callWire(tools.searchDocketsTool, {
      query: '“water–plan”',
      agency: 'us–dot',
      limit: 10,
    });
    expect(dockets.isError).toBeUndefined();
    const docketParams = queryFor('/v4/dockets?');
    expect(docketParams.get('filter[searchTerm]')).toBe('"water-plan"');
    expect(docketParams.get('filter[agencyId]')).toBe('US-DOT');

    // Printed docket label + smart quotes on query alias in get_docket and find_comments.
    resetStandardRoutes();
    const docket = await callWire(tools.getDocketTool, {
      docket_id: 'Docket No. EPA–HQ–OW–2022–0114',
      query: '“lead”',
      limit: 5,
    });
    expect(docket.isError).toBeUndefined();
    expect(queryFor('/v4/documents?').get('filter[searchTerm]')).toBe('"lead"');
    expect(docket.structuredContent).toMatchObject({
      notice: expect.stringContaining('Removed printed labels from docket_id.'),
    });
    expect(contentText(docket)).toContain('Removed printed labels from docket');

    resetStandardRoutes();
    const comments = await callWire(tools.findCommentsTool, {
      docket_id: 'Docket No. EPA–HQ–OW–2022–0114',
      query: '“flaring”',
      limit: 5,
    });
    expect(comments.isError).toBeUndefined();
    expect(queryFor('/v4/comments?').get('filter[searchTerm]')).toBe('"flaring"');
    expect(comments.structuredContent).toMatchObject({
      notice: expect.stringContaining('Removed printed labels from docket_id.'),
    });
    expect(contentText(comments)).toContain('Removed printed labels from docket');

    // AgencyResolver + Unicode dash folding through agency alias on search_rules.
    resetStandardRoutes();
    const resolved = await callWire(tools.searchRulesTool, {
      agency: 'EPA',
      limit: 10,
    });
    expect(resolved.isError).toBeUndefined();
    expect(queryFor('/documents.json').getAll('conditions[agencies][]')).toEqual([
      'environmental-protection-agency',
    ]);
    expect(resolved.structuredContent).toMatchObject({
      notice: expect.stringContaining('environmental-protection-agency'),
    });
    expect(contentText(resolved)).toContain('environmental-protection-agency');

    resetStandardRoutes();
    const dashedAgency = await callWire(tools.searchRulesTool, {
      agency: 'energy–department',
      limit: 10,
    });
    expect(dashedAgency.isError).toBeUndefined();
    expect(queryFor('/documents.json').getAll('conditions[agencies][]')).toEqual([
      'energy-department',
    ]);
  });

  it('preserves raw smart quotes on query alias when REGULATIONS_NORMALIZE_INPUTS=false while keeping public-inspection foldSearch', async () => {
    const tools = await loadTools({ REGULATIONS_NORMALIZE_INPUTS: 'false' });
    registerStandardRoutes();

    const dockets = await callWire(tools.searchDocketsTool, {
      query: '“water”',
      agency: 'epa',
      limit: 10,
    });
    expect(dockets.isError).toBeUndefined();
    const docketParams = queryFor('/v4/dockets?');
    expect(docketParams.get('filter[searchTerm]')).toBe('“water”');
    expect(docketParams.get('filter[agencyId]')).toBe('EPA');

    const pi = await callWire(tools.listPublicInspectionTool, {
      query: 'treasury\'s "emissions"',
      agency: 'FinCEN',
      document_type: 'RULE',
      limit: 5,
    });
    expect(pi.isError).toBeUndefined();
    expect(pi.structuredContent).toMatchObject({
      totalCount: 1,
      results: [{ documentNumber: '2026-20001' }],
    });
    expect(contentText(pi)).toContain('2026-20001');
  });
});
