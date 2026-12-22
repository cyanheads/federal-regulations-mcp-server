/** @fileoverview Printed identifiers, dates and search phrases at the MCP input boundary. */

import { z } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import {
  createFetchMock,
  createMockContext,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { findCommentsTool } from '@/mcp-server/tools/definitions/find-comments.tool.js';
import { getDocketTool } from '@/mcp-server/tools/definitions/get-docket.tool.js';
import { getDocumentTool } from '@/mcp-server/tools/definitions/get-document.tool.js';
import { searchDocketsTool } from '@/mcp-server/tools/definitions/search-dockets.tool.js';
import { searchRulesTool } from '@/mcp-server/tools/definitions/search-rules.tool.js';
import { initFederalRegisterService } from '@/services/federal-register/federal-register-service.js';
import { foldSearch, normalizeInputs } from '@/services/printed-inputs.js';

const regulations = vi.hoisted(() => ({
  hasKey: () => true,
  getDocket: vi.fn(),
  listComments: vi.fn(),
  docketExists: async () => true,
  searchDockets: vi.fn(),
}));
vi.mock('@/services/regulations-gov/regulations-gov-service.js', () => ({
  getRegulationsGovService: () => regulations,
}));

const added = vi.hoisted(() => vi.fn());
vi.mock('@cyanheads/mcp-ts-core/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cyanheads/mcp-ts-core/utils')>()),
  createCounter: (name: string) => ({
    add: (n: number, labels: unknown) => added(name, n, labels),
  }),
}));

const http = createFetchMock();
beforeEach(() => {
  const stub = {} as AppConfig & StorageService;
  initFederalRegisterService(stub, stub);
  http.route({ match: /documents\.json/, respond: () => Response.json({ count: 0, results: [] }) });
  http.install();
});
afterEach(() => {
  added.mockReset();
  http.restore();
  http.reset();
  vi.unstubAllEnvs();
});

it.each([
  'Docket No. 9',
  'Docket No. 25-01',
  'Airspace Docket No. FAA-2025-1908',
  'Docket ID FAA-12, FAA-13',
])('preserves ambiguous %s', async (docket_id) => {
  await runToolContract(searchRulesTool, { docket_id });
  expect(new URL(http.calls[0]!.request.url).searchParams.get('conditions[docket_id]')).toBe(
    docket_id,
  );
});

it('sends pasted phrases as quoted text', async () => {
  await runToolContract(searchRulesTool, { query: '“child’s care–plan” — test' });
  expect(new URL(http.calls[0]!.request.url).searchParams.get('conditions[term]')).toBe(
    '"child\'s care-plan" — test',
  );
});

it('removes docket and RIN labels and preserves the empty-result notice', async () => {
  const result = await runToolContract(searchRulesTool, {
    docket_id: 'Docket No. FAA-2025-1908',
    rin: 'RIN 2040-AG18',
  });
  const sent = new URL(http.calls[0]!.request.url).searchParams;
  expect(sent.get('conditions[docket_id]')).toBe('FAA-2025-1908');
  expect(sent.get('conditions[regulation_id_number]')).toBe('2040-AG18');
  expect(result.structuredContent).toMatchObject({
    totalCount: 0,
    notice: expect.stringMatching(/Removed.*docket_id.*rin/),
  });
  expect(result.content).toContainEqual(
    expect.objectContaining({ text: expect.stringContaining('Removed') }),
  );
});

it.each([
  [0, 1, /no /i],
  [1, 2, /past the end/],
  [2000, 1, /reachable/],
] as const)('keeps rewrite notices for %i results on page %i', async (total, page, expected) => {
  regulations.getDocket.mockResolvedValueOnce({
    docketId: 'EPA-HQ-OW-2022-0114',
    title: 'Water standards',
    abstract: null,
    agencyId: null,
    docketType: null,
    modifyDate: null,
    objectId: null,
    rin: null,
    documents: [],
    documentCount: total,
  });
  regulations.listComments.mockResolvedValueOnce({ comments: [], totalCount: total });
  const args = {
    docket_id: 'Docket Number: EPA–HQ–OW–2022–0114',
    search_term: '“water”',
    page,
    per_page: 5,
  };
  const docket = await runToolContract(getDocketTool, args);
  const comments = await runToolContract(findCommentsTool, args);
  expect(regulations.getDocket).toHaveBeenLastCalledWith(
    expect.objectContaining({ docketId: 'EPA-HQ-OW-2022-0114', searchTerm: '"water"' }),
    expect.anything(),
  );
  expect(regulations.listComments).toHaveBeenLastCalledWith(
    expect.objectContaining({ filter: { docketId: 'EPA-HQ-OW-2022-0114' }, searchTerm: '"water"' }),
    expect.anything(),
  );
  for (const result of [docket, comments]) {
    const notice = z.object({ notice: z.string() }).parse(result.structuredContent).notice;
    expect(notice).toMatch(expected);
    expect(notice).toContain('Removed printed labels from docket_id.');
    const text = result.content
      ?.map((block) => (block.type === 'text' ? block.text : ''))
      .join(' ');
    expect(text).toContain('Removed printed labels from docket');
    expect(text).toMatch(expected);
  }
});

it('normalizes Regulations.gov search text and agency IDs before sending them', async () => {
  regulations.searchDockets.mockResolvedValueOnce({ totalCount: 0, dockets: [] });
  await runToolContract(searchDocketsTool, { agency_id: 'us–dot', search_term: '“water”' });
  expect(regulations.searchDockets).toHaveBeenCalledWith(
    expect.objectContaining({ agencyId: 'US-DOT', searchTerm: '"water"' }),
    expect.anything(),
  );
});

it('reads a printed citation and complete filing line', () => {
  expect(
    searchRulesTool.input.safeParse({
      citation: '89 Fed. Reg. 32,532',
      citation_date: '2024–04–26',
    }).success,
  ).toBe(true);
  expect(
    getDocumentTool.input.safeParse({
      document_number: 'FR Doc. 2024–07773 Filed 4-25-24; 8:45 am',
    }).success,
  ).toBe(true);
});

it('reads complete bracketed GovInfo filings but rejects partial wrappers and false dates', () => {
  const full = 'FR Doc. 2024-07773 Filed 4-25-24; 8:45 am';
  expect(findCommentsTool.input.safeParse({ fr_document_number: `[${full}]` }).success).toBe(true);
  for (const value of [
    `[${full}`,
    `${full}]`,
    `[${full}] extra`,
    full.replace('4-25', '2-31'),
    full.replace('8:45', '8:77'),
  ]) {
    expect(getDocumentTool.input.safeParse({ document_number: value }).success).toBe(false);
  }
});

it('preserves only literal values for cursors and agency subtype labels', () => {
  const input = {
    cursor: 'fOo–bAr',
    subtype: 'Cost–Benefit',
    agencies: ['energy–department', 'Federal Reserve'],
    section: '240.10b–5',
    part: 'A–1',
    appendix: 'Appendix A–1',
    president: 'george–w–bush',
    document_object_id: 'EPA–1',
    comment_id: 'EPA–2',
    agency_id: 'US–DOT',
    changed_since: '2024−04−26',
  };
  expect(normalizeInputs(input, createMockContext()).input).toEqual({
    cursor: 'fOo–bAr',
    subtype: 'Cost–Benefit',
    agencies: ['energy-department', 'Federal Reserve'],
    section: '240.10b-5',
    part: 'A-1',
    appendix: 'Appendix A-1',
    president: 'george-w-bush',
    document_object_id: 'EPA-1',
    comment_id: 'EPA-2',
    agency_id: 'US-DOT',
    changed_since: '2024-04-26',
  });
});

it('logs and counts a combined rewrite exactly once, only at dispatch', () => {
  const raw = { docket_id: 'Docket ID No.: EPA–HQ–OW–2022–0114' };
  const ctx = createMockContext();
  const info = vi.spyOn(ctx.log, 'info');
  getDocketTool.input.parse(raw);
  const parsed = getDocketTool.input.parse(raw);
  expect(added).not.toHaveBeenCalled();
  expect(normalizeInputs(parsed, ctx).input.docket_id).toBe('EPA-HQ-OW-2022-0114');
  expect(info).toHaveBeenCalledExactlyOnceWith('Normalized printed input', { field: 'docket_id' });
  expect(added).toHaveBeenCalledExactlyOnceWith('regulations.input.rewrites', 1, {
    field: 'docket_id',
  });
});

it.each(['Docket No.', 'Docket ID No.', 'Docket Number', 'Docket ID'])(
  'accepts %s with and without colon',
  (label) => {
    for (const sep of [' ', ': ', ':']) {
      const { input } = normalizeInputs(
        { docket_id: `${label}${sep}FAA-2025-1908`, rin: 'RIN 2040' },
        createMockContext(),
      );
      expect(input).toEqual({ docket_id: 'FAA-2025-1908', rin: 'RIN 2040' });
    }
  },
);

it('folds the full punctuation ranges without swallowing standalone dashes', () => {
  for (const [first, last, expected] of [
    [0x2010, 0x2015, '-'],
    [0x2212, 0x2212, '-'],
    [0x2018, 0x201b, "'"],
    [0x201c, 0x201f, '"'],
    [0xa0, 0xa0, ' '],
    [0x2000, 0x200a, ' '],
    [0x202f, 0x202f, ' '],
    [0x205f, 0x205f, ' '],
    [0x3000, 0x3000, ' '],
  ] as const) {
    for (let n: number = first; n <= last; n++) {
      const mark = String.fromCodePoint(n);
      expect(foldSearch(`a${mark}b`)).toBe(`a${expected}b`);
      if (expected === '-') expect(foldSearch(` ${mark} `)).toBe(` ${mark} `);
    }
  }
});

it.each(['true', 'false'])(
  'matches both sides of local searches with normalization %s',
  async (enabled) => {
    vi.resetModules();
    vi.stubEnv('REGULATIONS_NORMALIZE_INPUTS', enabled);
    const { initFederalRegisterService: init } = await import(
      '@/services/federal-register/federal-register-service.js'
    );
    const { listPublicInspectionTool: tool } = await import(
      '@/mcp-server/tools/definitions/list-public-inspection.tool.js'
    );
    const stub = {} as AppConfig & StorageService;
    init(stub, stub);
    http.route({
      match: /public-inspection-documents\/current\.json/,
      respond: () =>
        Response.json({
          results: [
            {
              document_number: '2026-17159',
              type: 'Rule',
              title: 'People’s “Care”',
              agencies: [{ name: "Children's Bureau", slug: 'children' }],
            },
          ],
        }),
    });
    const result = await runToolContract(tool, { query: `people's "care" children’s` });
    expect(result.structuredContent).toMatchObject({
      totalCount: 1,
      results: [{ title: 'People’s “Care”' }],
    });
    expect(JSON.stringify(result.content)).toContain('People’s “Care”');
  },
);

it('disables new rewrites while keeping legacy prefixes, canonical patterns and examples', async () => {
  vi.resetModules();
  vi.stubEnv('REGULATIONS_NORMALIZE_INPUTS', 'false');
  const { getDocumentTool: document } = await import(
    '@/mcp-server/tools/definitions/get-document.tool.js'
  );
  const { searchRulesTool: rules } = await import(
    '@/mcp-server/tools/definitions/search-rules.tool.js'
  );
  const { getDocketTool: docket } = await import(
    '@/mcp-server/tools/definitions/get-docket.tool.js'
  );
  expect(document.input.parse({ document_number: 'FR Doc. E9-25990' }).document_number).toBe(
    'E9-25990',
  );
  for (const value of ['2024–07773', 'FR Doc. 2024-07773 Filed 4-25-24; 8:45 am']) {
    expect(() => document.input.parse({ document_number: value })).toThrow(
      /2024-07773 or E9-25990/,
    );
  }
  expect(() => rules.input.parse({ citation: '89 Fed. Reg. 32,532' })).toThrow(/89 FR 32532/);
  expect(() => rules.input.parse({ published_after: '2024–04–26' })).toThrow(/2024-04-26/);
  expect(() => docket.input.parse({ docket_id: 'Docket No. FAA-2025-1908' })).toThrow(
    /EPA-HQ-OW-2022-0114/,
  );
  expect(z.toJSONSchema(rules.input, { io: 'input' })).toEqual(
    z.toJSONSchema(searchRulesTool.input, { io: 'input' }),
  );
  const { normalizeInputs: normalize } = await import('@/services/printed-inputs.js');
  const raw = {
    query: '“Children’s”',
    docket_id: 'Docket No. FAA-2025-1908',
    rin: 'RIN 2040-AG18',
  };
  expect(normalize(raw, createMockContext()).input).toEqual(raw);
  expect(added).not.toHaveBeenCalled();
});
