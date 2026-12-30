/** @fileoverview tests/tools/register-extensions.test.ts — Federal Register wire contracts. */
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createFetchMock, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { documentResource } from '@/mcp-server/resources/definitions/document.resource.js';
import { getDocumentTool } from '@/mcp-server/tools/definitions/get-document.tool.js';
import { listOpenCommentsTool } from '@/mcp-server/tools/definitions/list-open-comments.tool.js';
import { listPublicInspectionTool } from '@/mcp-server/tools/definitions/list-public-inspection.tool.js';
import { searchRulesTool } from '@/mcp-server/tools/definitions/search-rules.tool.js';
import { initFederalRegisterService } from '@/services/federal-register/federal-register-service.js';
import { initRegulationsGovService } from '@/services/regulations-gov/regulations-gov-service.js';
import { handlerContext } from '../helpers/handler-context.js';
import { markdownText } from '../helpers/markdown-text.js';

const http = createFetchMock();
const stub = {} as AppConfig & StorageService;
beforeAll(() => {
  initRegulationsGovService(stub, stub);
  http.install();
});
beforeEach(() => {
  http.reset();
  initFederalRegisterService(stub, stub);
});
afterAll(() => http.restore());
const id = '2026-17159';
const url = 'https://www.federalregister.gov/public-inspection/raw_text/202/617/159.txt';
const note = 'Withdrawn | **file**\nSecond line';
const filing = {
  document_number: id,
  title: 'Rule  ',
  type: 'Rule',
  editorial_note: note,
  publication_date: null,
  raw_text_url: url,
  docket_numbers: ['D-12'],
};
const published = /\/documents\/2026-17159.json/;
const inspection = /public-inspection-documents\/2026-17159.json/;
const miss = () => new Response('missing', { status: 404 });
function text(r: Awaited<ReturnType<typeof runToolContract>>) {
  return r.content?.map((b) => (b.type === 'text' ? b.text : '')).join('\n') ?? '';
}
const checked = '2026-12-04T09:55:03Z';
const doc = {
  document_number: id,
  publication_date: '2026-08-20',
  type: 'Rule',
  title: 'Rule',
  start_page: 49101,
  end_page: 49102,
  comments_close_on: '2099-01-01',
  regulations_dot_gov_info: { checked_regulationsdotgov_at: checked, comments_count: 0 },
};
it('prefers the published record and does not request a body for metadata', async () => {
  http.route({ match: published, respond: () => Response.json(doc) });
  const result = await runToolContract(getDocumentTool, { document_number: id });
  expect(result.structuredContent).toMatchObject({
    documentNumber: id,
    title: 'Rule',
    commentCount: 0,
  });
  expect(http.calls).toHaveLength(1);
});
it('renders editorial notes with the daily list, including sparse controls', async () => {
  http.route({
    match: /current.json/,
    respond: () =>
      Response.json({
        results: [filing, { ...filing, document_number: '2026-17160', editorial_note: '  ' }],
      }),
  });
  const r = await runToolContract(listPublicInspectionTool, {});
  expect(r.structuredContent).toMatchObject({
    results: [{ editorialNote: note }, { editorialNote: null }],
  });
  expect(text(r)).toContain('Second line');
});
it('renders GPO dates and action and strips NUL before slicing', async () => {
  http.route({
    match: published,
    respond: () =>
      Response.json({
        ...doc,
        raw_text_url: url,
        dates: 'PM<INF>10</INF> <bullet>',
        action: 'Webinar <greek-i>6.',
      }),
  });
  http.route({ match: url, respond: () => new Response('A\0B\0C') });
  const r = await runToolContract(getDocumentTool, { document_number: id, offset: 1 });
  expect(r.structuredContent).toMatchObject({
    action: 'Webinar #6.',
    dates: 'PM_10 •',
    fullText: 'BC',
    fullTextLength: 3,
    prePublication: false,
  });
  expect(markdownText(text(r))).toContain('Webinar #6.');
  expect(text(r)).not.toContain('\0');
});
it('reads a withdrawn filing after a miss and windows plain text only on the tool', async () => {
  http.route({ match: published, respond: miss });
  http.route({ match: inspection, respond: () => Response.json(filing) });
  http.route({ match: url, respond: () => new Response('THIS DOCUMENT WAS WITHDRAWN') });
  const r = await runToolContract(getDocumentTool, { document_number: id, offset: 5 });
  const expected = {
    prePublication: true,
    editorialNote: note,
    filedAt: null,
    publicationDate: '',
    docketIds: ['D-12'],
    title: 'Rule',
  };
  expect(r.structuredContent).toMatchObject({ ...expected, fullText: 'DOCUMENT WAS WITHDRAWN' });
  expect(text(r)).toContain('Withdrawn');
  expect(text(r)).toContain('DOCUMENT WAS WITHDRAWN');
  const resource = await documentResource.handler(
    { documentNumber: id },
    handlerContext(documentResource),
  );
  expect(resource).toMatchObject(expected);
  expect(resource).not.toHaveProperty('fullText');
  expect(http.calls).toHaveLength(5);
});
it.each([{}, { ...filing, document_number: '2026-00001' }, { ...filing, num_pages: 'one' }])(
  'rejects invalid inspection records %j',
  async (bad) => {
    http.route({ match: published, respond: miss });
    http.route({ match: inspection, respond: () => Response.json(bad) });
    const r = await runToolContract(getDocumentTool, { document_number: id });
    expect(r.structuredContent).toMatchObject({
      error: { data: { reason: 'upstream_unavailable' } },
    });
  },
);
it('carries check times across document views', async () => {
  http.route({ match: published, respond: () => Response.json(doc) });
  http.route({
    match: /documents.json/,
    respond: () => Response.json({ count: 1, results: [doc] }),
  });
  for (const r of [
    await runToolContract(searchRulesTool, {}),
    await runToolContract(searchRulesTool, {
      citation: '89 FR 49102',
      citation_date: '2024-06-11',
    }),
    await runToolContract(listOpenCommentsTool, {}),
  ]) {
    expect(r.structuredContent).toMatchObject({
      results: [{ commentCount: 0, commentCountCheckedAt: checked }],
    });
    expect(text(r)).toContain(checked);
  }
  const r = await runToolContract(getDocumentTool, { document_number: id });
  expect(r.structuredContent).toMatchObject({ commentCountCheckedAt: checked });
  expect(text(r)).toContain(checked);
});
const agency = {
  name: 'Energy Department',
  slug: 'energy-department',
  short_name: 'DOE',
  parent_id: null,
  child_slugs: [],
};
it('normalizes department names on document filters', async () => {
  http.route({ match: /agencies.json/, respond: () => Response.json([agency]) });
  http.route({ match: /documents.json/, respond: () => Response.json({ count: 0 }) });
  const r = await runToolContract(searchRulesTool, { agencies: ['The U.S. Department of Energy'] });
  expect(text(r)).toContain('energy-department');
});
it('returns counts without paging and uses the yearly total for types', async () => {
  http.route({
    match: /facets\/type/,
    respond: () => Response.json({ RULE: { name: 'Rule', count: 2 } }),
  });
  http.route({
    match: /facets\/yearly/,
    respond: () => Response.json({ '1994-01-01': { name: '1994', count: 33485 } }),
  });
  const r = await runToolContract(searchRulesTool, { facet: 'type', page: 90000 });
  expect(r.structuredContent).toMatchObject({
    results: [],
    facets: [{ key: 'RULE', name: 'Rule', count: 2 }],
    totalCount: 33485,
    totalPages: 0,
  });
  expect(text(r)).toContain('RULE');
  expect(text(r)).toContain('33485 total');
});
it('keeps matching documents even when there are no topic buckets', async () => {
  http.route({ match: /facets\/topic/, respond: () => Response.json({}) });
  http.route({
    match: /facets\/yearly/,
    respond: () => Response.json({ '2024-01-01': { count: 3, name: '2024' } }),
  });
  http.route({ match: /agencies.json/, respond: () => Response.json([agency]) });
  const r = await runToolContract(searchRulesTool, {
    facet: 'topic',
    agencies: ['Department of Energy'],
    published_before: '2024-02-01',
    significant: false,
  });
  expect(r.structuredContent).toMatchObject({
    totalCount: 3,
    facets: [],
    notice: expect.stringContaining('energy-department'),
  });
  expect(text(r)).not.toContain('No Federal Register');
  expect(http.calls).toHaveLength(3);
  for (const { request } of http.calls.slice(1)) {
    const q = new URL(request.url).searchParams;
    expect(q.get('conditions[agencies][]')).toBe('energy-department');
    expect(q.get('conditions[publication_date][lte]')).toBe('2024-02-01');
    expect(q.get('conditions[significant]')).toBe('0');
    for (const name of ['page', 'per_page', 'order', 'fields[]']) expect(q.has(name)).toBe(false);
  }
});
it('sorts months chronologically, normalizes keys, and skips zero months', async () => {
  http.route({
    match: /facets\/monthly/,
    respond: () =>
      Response.json({
        '2024-08-15': { count: 3, name: 'August 2024' },
        '2024-01-15': { count: 1, name: 'January 2024' },
        '2024-04-15': { count: 0, name: 'April 2024' },
      }),
  });
  http.route({
    match: /facets\/yearly/,
    respond: () => Response.json({ '2024-01-01': { count: 4, name: '2024' } }),
  });
  const r = await runToolContract(searchRulesTool, { facet: 'monthly' });
  expect(r.structuredContent).toMatchObject({
    totalCount: 4,
    totalPages: 0,
    results: [],
    facets: [
      { key: '2024-01-01', name: 'January 2024', count: 1 },
      { key: '2024-08-01', name: 'August 2024', count: 3 },
    ],
  });
  expect(text(r)).toContain('2024-01-01');
  expect(text(r)).not.toContain('2024-01-15');
  expect(text(r)).not.toContain('April');
  expect(http.calls).toHaveLength(2);
});
it('recovers the dropped final month across date, cross-year, zero-month, and same-day windows', async () => {
  const cases: Array<{
    name: string;
    input: Record<string, unknown>;
    monthly: Record<string, { count: number; name: string }>;
    yearly: Record<string, { count: number; name: string }>;
    expectedTotal: number;
    expectedFacets: Array<{ key: string; name: string; count: number }>;
  }> = [
    {
      name: 'day(gte) > day(lte) live capture (2024-01-15..2024-03-10)',
      input: {
        facet: 'monthly',
        type: ['RULE'],
        published_after: '2024-01-15',
        published_before: '2024-03-10',
      },
      monthly: {
        '2024-01-15': { count: 143, name: 'January 2024' },
        '2024-02-15': { count: 211, name: 'February 2024' },
      },
      yearly: { '2024-01-01': { count: 432, name: '2024' } },
      expectedTotal: 432,
      expectedFacets: [
        { key: '2024-01-01', name: 'January 2024', count: 143 },
        { key: '2024-02-01', name: 'February 2024', count: 211 },
        { key: '2024-03-01', name: 'March 2024', count: 78 },
      ],
    },
    {
      name: 'day(gte) === day(lte) (2024-01-15..2024-03-15)',
      input: {
        facet: 'monthly',
        type: ['RULE'],
        published_after: '2024-01-15',
        published_before: '2024-03-15',
      },
      monthly: {
        '2024-01-15': { count: 143, name: 'January 2024' },
        '2024-02-15': { count: 211, name: 'February 2024' },
      },
      yearly: { '2024-01-01': { count: 505, name: '2024' } },
      expectedTotal: 505,
      expectedFacets: [
        { key: '2024-01-01', name: 'January 2024', count: 143 },
        { key: '2024-02-01', name: 'February 2024', count: 211 },
        { key: '2024-03-01', name: 'March 2024', count: 151 },
      ],
    },
    {
      name: 'month-end day 31 clamped to Feb 29 (2024-01-31..2024-03-15)',
      input: {
        facet: 'monthly',
        type: ['RULE'],
        published_after: '2024-01-31',
        published_before: '2024-03-15',
      },
      monthly: {
        '2024-01-31': { count: 8, name: 'January 2024' },
        '2024-02-29': { count: 211, name: 'February 2024' },
      },
      yearly: { '2024-01-01': { count: 370, name: '2024' } },
      expectedTotal: 370,
      expectedFacets: [
        { key: '2024-01-01', name: 'January 2024', count: 8 },
        { key: '2024-02-01', name: 'February 2024', count: 211 },
        { key: '2024-03-01', name: 'March 2024', count: 151 },
      ],
    },
    {
      name: 'same-day window returns {} monthly (2024-03-05..2024-03-05)',
      input: {
        facet: 'monthly',
        type: ['RULE'],
        published_after: '2024-03-05',
        published_before: '2024-03-05',
      },
      monthly: {},
      yearly: { '2024-01-01': { count: 12, name: '2024' } },
      expectedTotal: 12,
      expectedFacets: [{ key: '2024-03-01', name: 'March 2024', count: 12 }],
    },
    {
      name: 'day-1 same-day window returns {} monthly (2024-03-01..2024-03-01)',
      input: {
        facet: 'monthly',
        type: ['RULE'],
        published_after: '2024-03-01',
        published_before: '2024-03-01',
      },
      monthly: {},
      yearly: { '2024-01-01': { count: 13, name: '2024' } },
      expectedTotal: 13,
      expectedFacets: [{ key: '2024-03-01', name: 'March 2024', count: 13 }],
    },
    {
      name: 'day-1 end with omitted published_after (lte=2024-03-01)',
      input: { facet: 'monthly', published_before: '2024-03-01' },
      monthly: {
        '2024-01-01': { count: 100, name: 'January 2024' },
        '2024-02-01': { count: 200, name: 'February 2024' },
      },
      yearly: { '2024-01-01': { count: 313, name: '2024' } },
      expectedTotal: 313,
      expectedFacets: [
        { key: '2024-01-01', name: 'January 2024', count: 100 },
        { key: '2024-02-01', name: 'February 2024', count: 200 },
        { key: '2024-03-01', name: 'March 2024', count: 13 },
      ],
    },
    {
      name: '1994-01-01 upper bound with omitted published_after returns {} monthly',
      input: { facet: 'monthly', published_before: '1994-01-01' },
      monthly: {},
      yearly: { '1994-01-01': { count: 5, name: '1994' } },
      expectedTotal: 5,
      expectedFacets: [{ key: '1994-01-01', name: 'January 1994', count: 5 }],
    },
    {
      name: 'cross-year drop from Dec to Jan (2023-12-15..2024-01-10)',
      input: {
        facet: 'monthly',
        published_after: '2023-12-15',
        published_before: '2024-01-10',
      },
      monthly: { '2023-12-15': { count: 90, name: 'December 2023' } },
      yearly: {
        '2023-01-01': { count: 90, name: '2023' },
        '2024-01-01': { count: 44, name: '2024' },
      },
      expectedTotal: 134,
      expectedFacets: [
        { key: '2023-12-01', name: 'December 2023', count: 90 },
        { key: '2024-01-01', name: 'January 2024', count: 44 },
      ],
    },
    {
      name: 'zero intermediate month preserves lastRawYM before filtering (2024-01-20..2024-03-10)',
      input: {
        facet: 'monthly',
        published_after: '2024-01-20',
        published_before: '2024-03-10',
      },
      monthly: {
        '2024-01-20': { count: 5, name: 'January 2024' },
        '2024-02-20': { count: 0, name: 'February 2024' },
      },
      yearly: { '2024-01-01': { count: 9, name: '2024' } },
      expectedTotal: 9,
      expectedFacets: [
        { key: '2024-01-01', name: 'January 2024', count: 5 },
        { key: '2024-03-01', name: 'March 2024', count: 4 },
      ],
    },
    {
      name: 'all-zero returned months still recover dropped final month',
      input: {
        facet: 'monthly',
        published_after: '2024-01-20',
        published_before: '2024-03-10',
      },
      monthly: {
        '2024-01-20': { count: 0, name: 'January 2024' },
        '2024-02-20': { count: 0, name: 'February 2024' },
      },
      yearly: { '2024-01-01': { count: 4, name: '2024' } },
      expectedTotal: 4,
      expectedFacets: [{ key: '2024-03-01', name: 'March 2024', count: 4 }],
    },
    {
      name: 'omitted published_before with empty monthly on single-day recent start',
      input: { facet: 'monthly', published_after: '2026-12-23' },
      monthly: {},
      yearly: { '2026-01-01': { count: 7, name: '2026' } },
      expectedTotal: 7,
      expectedFacets: [{ key: '2026-12-01', name: 'December 2026', count: 7 }],
    },
    {
      name: 'omitted published_before with non-empty monthly dropping final month',
      input: { facet: 'monthly', published_after: '2026-11-30' },
      monthly: { '2026-11-30': { count: 14, name: 'November 2026' } },
      yearly: { '2026-01-01': { count: 40, name: '2026' } },
      expectedTotal: 40,
      expectedFacets: [
        { key: '2026-11-01', name: 'November 2026', count: 14 },
        { key: '2026-12-01', name: 'December 2026', count: 26 },
      ],
    },
  ];

  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-23T18:00:00Z'));
  try {
    for (const c of cases) {
      http.reset();
      http.route({ match: /facets\/monthly/, respond: () => Response.json(c.monthly) });
      http.route({ match: /facets\/yearly/, respond: () => Response.json(c.yearly) });
      const r = await runToolContract(searchRulesTool, c.input);
      expect(r.isError, c.name).toBeFalsy();
      expect(r.structuredContent, c.name).toMatchObject({
        results: [],
        totalCount: c.expectedTotal,
        totalPages: 0,
        facets: c.expectedFacets,
      });
      const rendered = text(r);
      for (const row of c.expectedFacets) {
        expect(rendered, c.name).toContain(`| ${row.key} | ${row.name} |`);
      }
      expect(http.calls, c.name).toHaveLength(2);
    }
  } finally {
    vi.useRealTimers();
  }
});
it('treats empty {} period responses as zero matches across yearly, quarterly, monthly, and type', async () => {
  for (const [facet, expectedCalls] of [
    ['yearly', 1],
    ['quarterly', 1],
    ['monthly', 2],
    ['type', 2],
  ] as const) {
    http.reset();
    http.route({ match: /facets\//, respond: () => Response.json({}) });
    const r = await runToolContract(searchRulesTool, {
      facet,
      published_after: '2027-01-01',
    });
    expect(r.isError, facet).toBeFalsy();
    expect(r.structuredContent, facet).toMatchObject({
      results: [],
      facets: [],
      totalCount: 0,
      totalPages: 0,
      notice: expect.stringContaining('2027-01-01'),
    });
    expect(text(r), facet).toContain('2027-01-01');
    expect(http.calls, facet).toHaveLength(expectedCalls);
  }
});
it('rejects inconsistent monthly vs yearly totals as upstream_unavailable instead of guessing', async () => {
  const inconsistent: Array<{
    name: string;
    input: Record<string, unknown>;
    monthly: Record<string, { count: number; name: string }>;
    yearly: Record<string, { count: number; name: string }>;
  }> = [
    {
      name: 'yearly total less than monthly sum',
      input: { facet: 'monthly', published_after: '2024-01-15', published_before: '2024-03-10' },
      monthly: { '2024-01-15': { count: 50, name: 'January 2024' } },
      yearly: { '2024-01-01': { count: 40, name: '2024' } },
    },
    {
      name: 'recovered nextMonth exceeds published_before',
      input: { facet: 'monthly', published_after: '2024-01-01', published_before: '2024-02-28' },
      monthly: {
        '2024-01-01': { count: 10, name: 'January 2024' },
        '2024-02-01': { count: 20, name: 'February 2024' },
      },
      yearly: { '2024-01-01': { count: 35, name: '2024' } },
    },
    {
      name: 'prior year mismatch when recovering next year',
      input: { facet: 'monthly', published_after: '2023-12-15', published_before: '2024-01-10' },
      monthly: { '2023-12-15': { count: 10, name: 'December 2023' } },
      yearly: {
        '2023-01-01': { count: 12, name: '2023' },
        '2024-01-01': { count: 5, name: '2024' },
      },
    },
    {
      name: 'equal totals but per-year disagreement',
      input: { facet: 'monthly', published_after: '2023-12-01', published_before: '2024-01-31' },
      monthly: {
        '2023-12-01': { count: 10, name: 'December 2023' },
        '2024-01-01': { count: 5, name: 'January 2024' },
      },
      yearly: {
        '2023-01-01': { count: 5, name: '2023' },
        '2024-01-01': { count: 10, name: '2024' },
      },
    },
    {
      name: 'empty monthly with positive yearly and no date bounds',
      input: { facet: 'monthly' },
      monthly: {},
      yearly: { '2024-01-01': { count: 10, name: '2024' } },
    },
    {
      name: 'empty monthly with positive yearly across multi-month window',
      input: { facet: 'monthly', published_after: '2024-01-01', published_before: '2024-03-10' },
      monthly: {},
      yearly: { '2024-01-01': { count: 10, name: '2024' } },
    },
    {
      name: 'empty monthly with published_before after 1994-01-01 and no published_after',
      input: { facet: 'monthly', published_before: '2024-03-01' },
      monthly: {},
      yearly: { '2024-01-01': { count: 10, name: '2024' } },
    },
    {
      name: 'empty monthly with pre-1994 published_before and no published_after',
      input: { facet: 'monthly', published_before: '1993-06-15' },
      monthly: {},
      yearly: { '1993-01-01': { count: 10, name: '1993' } },
    },
    {
      name: 'empty monthly with past-month published_after and omitted published_before',
      input: { facet: 'monthly', published_after: '2024-01-15' },
      monthly: {},
      yearly: { '2024-01-01': { count: 500, name: '2024' } },
    },
    {
      name: 'empty monthly with same-month bounds but yearly reports different year',
      input: { facet: 'monthly', published_after: '2024-03-05', published_before: '2024-03-05' },
      monthly: {},
      yearly: { '2023-01-01': { count: 10, name: '2023' } },
    },
    {
      name: 'duplicate YYYY-MM keys in monthly payload',
      input: { facet: 'monthly', published_after: '2024-01-01', published_before: '2024-01-31' },
      monthly: {
        '2024-01-01': { count: 5, name: 'January 2024' },
        '2024-01-15': { count: 5, name: 'January 2024' },
      },
      yearly: { '2024-01-01': { count: 10, name: '2024' } },
    },
    {
      name: 'duplicate YYYY keys in yearly payload',
      input: { facet: 'monthly', published_after: '2024-01-01', published_before: '2024-01-31' },
      monthly: { '2024-01-01': { count: 10, name: 'January 2024' } },
      yearly: {
        '2024-01-01': { count: 5, name: '2024' },
        '2024-06-01': { count: 5, name: '2024' },
      },
    },
  ];

  for (const c of inconsistent) {
    http.reset();
    http.route({ match: /facets\/monthly/, respond: () => Response.json(c.monthly) });
    http.route({ match: /facets\/yearly/, respond: () => Response.json(c.yearly) });
    const r = await runToolContract(searchRulesTool, c.input);
    expect(r.structuredContent, c.name).toMatchObject({
      error: { data: { reason: 'upstream_unavailable' } },
    });
  }
});
it('keeps quarterly and yearly single-request and preserves rewrite notices on recovered monthly facets', async () => {
  http.route({
    match: /facets\/quarterly/,
    respond: () => Response.json({ '2024-01-01': { count: 12, name: 'Q1 2024' } }),
  });
  const q = await runToolContract(searchRulesTool, { facet: 'quarterly' });
  expect(q.structuredContent).toMatchObject({ totalCount: 12, facets: [{ key: '2024-01-01' }] });
  expect(http.calls).toHaveLength(1);

  http.reset();
  http.route({
    match: /agencies\.json/,
    respond: () =>
      Response.json([
        {
          slug: 'financial-crimes-enforcement-network',
          name: 'Financial Crimes Enforcement Network',
          short_name: 'TD',
          parent_id: 497,
          child_slugs: [],
        },
      ]),
  });
  http.route({
    match: /facets\/monthly/,
    respond: () => Response.json({ '2024-01-15': { count: 3, name: 'January 2024' } }),
  });
  http.route({
    match: /facets\/yearly/,
    respond: () => Response.json({ '2024-01-01': { count: 5, name: '2024' } }),
  });
  const m = await runToolContract(searchRulesTool, {
    facet: 'monthly',
    agencies: ['FinCEN'],
    published_after: '2024-01-15',
    published_before: '2024-02-10',
  });
  expect(m.structuredContent).toMatchObject({
    totalCount: 5,
    facets: [
      { key: '2024-01-01', name: 'January 2024', count: 3 },
      { key: '2024-02-01', name: 'February 2024', count: 2 },
    ],
    notice: expect.stringContaining('financial-crimes-enforcement-network'),
  });
  expect(text(m)).toContain('financial-crimes-enforcement-network');
  expect(http.calls).toHaveLength(3);
});
it('resolves fallback acronyms across search_rules (search, citation, facet), open_comments, and public_inspection', async () => {
  const five = [
    {
      slug: 'financial-crimes-enforcement-network',
      name: 'Financial Crimes Enforcement Network',
      short_name: 'TD',
      parent_id: 497,
      child_slugs: [],
    },
    {
      slug: 'national-endowment-for-the-humanities',
      name: 'National Endowment for the Humanities',
      short_name: null,
      parent_id: 342,
      child_slugs: [],
    },
    {
      slug: 'institute-of-museum-and-library-services',
      name: 'Institute of Museum and Library Services',
      short_name: null,
      parent_id: 342,
      child_slugs: [],
    },
    {
      slug: 'community-living-administration',
      name: 'Community Living Administration',
      short_name: null,
      parent_id: 221,
      child_slugs: [],
    },
    {
      slug: 'bureau-of-the-fiscal-service',
      name: 'Bureau of the Fiscal Service',
      short_name: null,
      parent_id: 497,
      child_slugs: [],
    },
  ];
  http.route({ match: /agencies\.json/, respond: () => Response.json(five) });
  http.route({
    match: /documents\.json|current\.json/,
    respond: () => Response.json({ count: 0 }),
  });
  http.route({
    match: /facets\/yearly/,
    respond: () => Response.json({ '2024-01-01': { count: 1, name: '2024' } }),
  });

  const pairs = [
    ['FinCEN', 'financial-crimes-enforcement-network'],
    ['NEH', 'national-endowment-for-the-humanities'],
    ['IMLS', 'institute-of-museum-and-library-services'],
    ['ACL', 'community-living-administration'],
    ['BFS', 'bureau-of-the-fiscal-service'],
  ] as const;

  for (const [acronym, slug] of pairs) {
    for (const r of [
      await runToolContract(searchRulesTool, { agencies: [acronym] }),
      await runToolContract(searchRulesTool, {
        agencies: [acronym],
        citation: '89 FR 49102',
        citation_date: '2024-06-11',
      }),
      await runToolContract(searchRulesTool, { agencies: [acronym], facet: 'yearly' }),
      await runToolContract(listOpenCommentsTool, { agencies: [acronym] }),
      await runToolContract(listPublicInspectionTool, { agencies: [acronym] }),
    ]) {
      expect(r.isError, `${acronym}`).toBeFalsy();
      expect(r.structuredContent, `${acronym}`).toMatchObject({
        notice: expect.stringContaining(`agencies "${acronym}" read as ${slug}.`),
      });
      expect(text(r), `${acronym}`).toContain(slug);
    }
  }
});
it('reports empty periods with the ordinary no-match notice', async () => {
  http.route({
    match: /facets\/quarterly/,
    respond: () => Response.json({ '2024-01-01': { count: 0, name: 'Q1 2024' } }),
  });
  const r = await runToolContract(searchRulesTool, { facet: 'quarterly', query: 'nomatch' });
  expect(r.structuredContent).toMatchObject({
    totalCount: 0,
    facets: [],
    notice: expect.stringContaining('nomatch'),
  });
});
it.each([
  [[]],
  [null],
  ['bad'],
  [{ '2024-01-01': { count: -1, name: 'year' } }],
  [{ year: { count: 0, name: 'year' } }],
])('rejects malformed periods %j', async (bad) => {
  http.route({ match: /facets\/yearly/, respond: () => Response.json(bad) });
  const r = await runToolContract(searchRulesTool, { facet: 'yearly' });
  expect(r.structuredContent).toMatchObject({
    error: { data: { reason: 'upstream_unavailable' } },
  });
});
it('rejects citation with facets before contacting the Register', async () => {
  const r = await runToolContract(searchRulesTool, {
    facet: 'agency',
    citation: '89 FR 49102',
    citation_date: '2024-06-11',
  });
  expect(r.structuredContent).toMatchObject({
    error: {
      data: {
        reason: 'facet_with_citation',
        recovery: { hint: expect.stringContaining('Drop facet') },
      },
    },
  });
  expect(http.calls).toHaveLength(0);
});
it('preserves check time when the count is missing', async () => {
  http.route({
    match: published,
    respond: () =>
      Response.json({
        ...doc,
        regulations_dot_gov_info: { checked_regulationsdotgov_at: checked },
      }),
  });
  const r = await runToolContract(getDocumentTool, { document_number: id });
  expect(r.structuredContent).toMatchObject({ commentCount: null, commentCountCheckedAt: checked });
  expect(text(r)).toContain(checked);
});
it('discloses every mixed rewrite across Federal Register filters and expands inspection descendants', async () => {
  const bank = {
    ...agency,
    slug: 'export-import-bank',
    name: 'Export-Import Bank',
    short_name: 'EIB/USEIB',
  };
  const child = { ...agency, slug: 'office', name: 'Office', short_name: null, parent_id: 1 };
  http.route(
    {
      match: /agencies\.json/,
      respond: () => Response.json([{ ...agency, child_slugs: ['office'] }, child, bank]),
    },
    { match: /documents\.json/, respond: () => Response.json({ count: 0 }) },
    { match: /facets\/yearly/, respond: () => Response.json({}) },
    {
      match: /current\.json/,
      respond: () => Response.json({ results: [{ ...filing, agencies: [child] }] }),
    },
  );
  const agencies = ['eXiM', 'department-of-energy', 'export-import-bank'];
  const inspection = await runToolContract(listPublicInspectionTool, { agencies });
  expect(inspection.structuredContent).toMatchObject({
    totalCount: 1,
    results: [{ documentNumber: id }],
  });
  expect(text(inspection)).toContain(id);
  for (const r of [
    inspection,
    await runToolContract(searchRulesTool, { agencies }),
    await runToolContract(searchRulesTool, { agencies, facet: 'yearly' }),
    await runToolContract(searchRulesTool, {
      agencies,
      citation: '89 FR 49102',
      citation_date: '2024-06-11',
    }),
    await runToolContract(listOpenCommentsTool, { agencies }),
  ]) {
    for (const notice of [
      'agencies "eXiM" read as export-import-bank.',
      'agencies "department-of-energy" read as energy-department.',
    ]) {
      expect(r.structuredContent).toMatchObject({ notice: expect.stringContaining(notice) });
      expect(text(r)).toContain(notice);
    }
  }
});
it('uses normalized names for open comments, citations and inspection', async () => {
  http.route({ match: /agencies.json/, respond: () => Response.json([agency]) });
  http.route({ match: /documents.json|current.json/, respond: () => Response.json({ count: 0 }) });
  const agencies = ['United States Department of the Energy'];
  for (const r of [
    await runToolContract(listOpenCommentsTool, { agencies }),
    await runToolContract(searchRulesTool, {
      agencies,
      citation: '89 FR 49102',
      citation_date: '2024-06-11',
    }),
    await runToolContract(listPublicInspectionTool, { agencies }),
  ]) {
    expect(r.structuredContent).toMatchObject({
      notice: expect.stringContaining('energy-department'),
    });
    expect(text(r)).toContain('energy-department');
  }
});
it('keeps normalized collisions unresolved and suggests candidates on rejection', async () => {
  http.route({
    match: /agencies.json/,
    respond: () =>
      Response.json([
        agency,
        { ...agency, name: 'United States Energy Department', slug: 'other' },
      ]),
  });
  http.route({
    match: /documents.json/,
    respond: () => Response.json({ errors: { agencies: 'invalid value' } }, { status: 400 }),
  });
  const agencies = ['Department of Energy'];
  for (const r of [
    await runToolContract(searchRulesTool, { agencies }),
    await runToolContract(listPublicInspectionTool, { agencies }),
  ]) {
    expect(r.structuredContent).toMatchObject({
      error: {
        message: expect.stringContaining('United States Energy Department'),
        data: { reason: 'invalid_filter' },
      },
    });
  }
  expect(new URL(http.calls[1]!.request.url).searchParams.get('conditions[agencies][]')).toBe(
    'Department of Energy',
  );
});
it('windows pending plain text without decoding literal entities and signals past end', async () => {
  http.route({ match: published, respond: miss });
  http.route({
    match: inspection,
    respond: () =>
      Response.json({
        ...filing,
        publication_date: '2026-12-23',
        editorial_note: null,
        num_pages: 3,
        filed_at: '2026-12-21T16:15:00.000-05:00',
      }),
  });
  http.route({ match: url, respond: () => new Response('A&amp;B') });
  const r = await runToolContract(getDocumentTool, { document_number: id, max_chars: 2 });
  expect(r.structuredContent).toMatchObject({
    publicationDate: '2026-12-23',
    numPages: 3,
    fullText: 'A&',
    fullTextNextOffset: 2,
    fullTextLength: 7,
  });
  const past = await runToolContract(getDocumentTool, { document_number: id, offset: 100 });
  expect(past.structuredContent).toMatchObject({
    fullText: '',
    notice: expect.stringContaining('100'),
  });
});
it.each([
  [404, 'not_found'],
  [403, 'upstream_unavailable'],
] as const)('returns the reason for a filing HTTP %i', async (status, reason) => {
  http.route({ match: published, respond: miss });
  http.route({ match: inspection, respond: () => new Response('unavailable', { status }) });
  const r = await runToolContract(getDocumentTool, { document_number: id });
  expect(r.structuredContent).toMatchObject({ error: { data: { reason } } });
  expect(http.calls).toHaveLength(2);
});
