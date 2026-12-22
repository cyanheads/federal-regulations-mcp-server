/** @fileoverview tests/tools/register-extensions.test.ts — Federal Register wire contracts. */
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createFetchMock, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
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
it('sorts months chronologically and skips zero months', async () => {
  http.route({
    match: /facets\/monthly/,
    respond: () =>
      Response.json({
        '2024-08-01': { count: 3, name: 'August' },
        '2024-01-01': { count: 1, name: 'January' },
        '2024-04-01': { count: 0, name: 'April' },
      }),
  });
  const r = await runToolContract(searchRulesTool, { facet: 'monthly' });
  expect(r.structuredContent).toMatchObject({
    totalCount: 4,
    facets: [{ name: 'January' }, { name: 'August' }],
  });
  expect(text(r)).not.toContain('April');
  expect(http.calls).toHaveLength(1);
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
it.each([{}, { '2024-01-01': { count: -1, name: 'year' } }, { year: { count: 0, name: 'year' } }])(
  'rejects malformed periods %j',
  async (bad) => {
    http.route({ match: /facets\/yearly/, respond: () => Response.json(bad) });
    const r = await runToolContract(searchRulesTool, { facet: 'yearly' });
    expect(r.structuredContent).toMatchObject({
      error: { data: { reason: 'upstream_unavailable' } },
    });
  },
);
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
