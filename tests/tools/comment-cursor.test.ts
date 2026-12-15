/**
 * @fileoverview Exercise the comment cursor across the tool and keyed client with a paged API fixture.
 * @module tests/tools/comment-cursor.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createFetchMock, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { findCommentsTool } from '@/mcp-server/tools/definitions/find-comments.tool.js';
import { initRegulationsGovService } from '@/services/regulations-gov/regulations-gov-service.js';

vi.hoisted(() => vi.stubEnv('REGULATIONS_GOV_API_KEY', 'test-key'));
const http = createFetchMock();
beforeAll(() => {
  initRegulationsGovService({} as AppConfig, {} as StorageService);
  http.install();
});
afterEach(() => http.reset());
afterAll(() => {
  http.restore();
  vi.unstubAllEnvs();
});

const input = { document_object_id: '09000064846eebaf', per_page: 5, cursor: '*' };
const ge = 'filter[lastModifiedDate][ge]';
const instant = '2020-10-14T04:05:18Z';
const later = '2020-10-14T04:05:19Z';
const row = (n: number, lastModifiedDate = instant) => ({
  id: `EOIR-2020-0003-${72764 + n}`,
  attributes: { lastModifiedDate },
});
const rows = (n: number, time = instant) => Array.from({ length: n }, (_, i) => row(i, time));

function serve(page: (query: URLSearchParams) => unknown) {
  http.route({
    match: /\/v4\/comments\?/,
    respond: (request) => Response.json(page(new URL(request.url).searchParams)),
  });
}

async function read(args: z.input<typeof findCommentsTool.input>) {
  const result = await runToolContract(findCommentsTool, args);
  expect(result.isError).toBeFalsy();
  const fields = z
    .object({
      comments: z.array(z.object({ commentId: z.string() })),
      totalCount: z.number(),
      nextCursor: z.string().optional(),
      truncated: z.boolean().optional(),
      notice: z.string().optional(),
    })
    .parse(result.structuredContent);
  expect(result.structuredContent).not.toHaveProperty('totalPages');
  expect(result.structuredContent).not.toHaveProperty('nextPage');
  const text = result.content?.map((b) => (b.type === 'text' ? b.text : '')).join('\n') ?? '';
  expect(text).toContain(`**${fields.totalCount} total**`);
  expect(text).not.toMatch(/Next page|Total pages/);
  if (fields.nextCursor) expect(text).toContain(fields.nextCursor);
  else expect(text).not.toContain('Next cursor');
  if (fields.comments.length) expect(text).toContain(fields.comments[0]!.commentId);
  return { ...fields, text };
}

it.each([
  [{ docket_id: 'epa-001' }, { docket_id: ' EPA-001 ' }, 'filter[docketId]', 'EPA-001'],
  [
    { document_object_id: '09000064846EEBAF' },
    { document_object_id: input.document_object_id },
    'filter[commentOnId]',
    input.document_object_id,
  ],
  [
    { document_object_id: 'epa-001-0001' },
    { document_object_id: 'EPA-001-0001' },
    'filter[commentOnId]',
    input.document_object_id,
  ],
  [
    { fr_document_number: 'FR Doc. e9-25990' },
    { fr_document_number: 'E9-25990' },
    'filter[commentOnId]',
    input.document_object_id,
  ],
] as const)(
  'binds normalized %j and filters before resolving',
  async (target, canonical, key, value) => {
    const doc = { id: 'EPA-001-0001', attributes: { objectId: input.document_object_id } };
    http.route({
      match: /\/v4\/documents/,
      respond: (request) =>
        Response.json({ data: new URL(request.url).pathname.endsWith('/documents') ? [doc] : doc }),
    });
    const pages: URLSearchParams[] = [];
    serve((q) => {
      pages.push(q);
      return {
        data: q.get('page[number]') === '1' ? rows(250) : [row(250)],
        meta: { totalElements: 251 },
      };
    });
    const filters = {
      posted_after: '2020-10-14',
      posted_before: '2020-10-14',
      search_term: 'asylum',
    };
    const first = await read({
      ...target,
      ...filters,
      search_term: ' asylum ',
      cursor: '*',
      per_page: 251,
    });
    expect(first.notice).toContain('applied per_page 250');
    expect(first.nextCursor).toBeTruthy();
    const resume = { ...canonical, ...filters, per_page: 250, cursor: first.nextCursor! };
    const count = http.calls.length;
    for (const change of [
      { search_term: 'other' },
      { posted_after: '' },
      { posted_before: '' },
      { per_page: 249 },
      { cursor: `${resume.cursor}x` },
      { cursor: resume.cursor.slice(1) },
      { page: 2 },
    ]) {
      const result = await runToolContract(findCommentsTool, { ...resume, ...change });
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'invalid_cursor' } },
      });
    }
    const changed = await runToolContract(findCommentsTool, {
      ...filters,
      fr_document_number: '2023-00001',
      cursor: resume.cursor,
      per_page: 250,
    });
    expect(changed.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_cursor' } },
    });
    expect(http.calls).toHaveLength(count);
    const last = await read(resume);
    expect(last.nextCursor).toBeUndefined();
    expect(last.comments).toEqual([{ commentId: 'EOIR-2020-0003-73014' }]);
    expect(pages).toHaveLength(2);
    for (const page of pages)
      expect(Object.fromEntries(page)).toMatchObject({
        [key]: value,
        'filter[postedDate][ge]': '2020-10-14',
        'filter[postedDate][le]': '2020-10-14',
        'filter[searchTerm]': 'asylum',
        sort: 'lastModifiedDate,documentId',
        'page[size]': '250',
      });
  },
);

it.each([
  [250, 15303, 9999, '2020-10-15T00:20:47Z', '2020-10-14 20:20:47'],
  [8, 330, 319, instant, '2020-10-14 00:05:18'],
  [5, 208, 188, '2021-01-01T03:05:18Z', '2020-12-31 22:05:18'],
] as const)(
  'walks once through every ID at per_page %i',
  async (size, count, overlapStart, boundary, local) => {
    const data = Array.from({ length: count }, (_, i) =>
      row(i, i < overlapStart ? '2020-10-14T04:00:01Z' : boundary),
    );
    const windows: (string | null)[] = [];
    serve((q) => {
      const since = q.get(ge);
      windows.push(since);
      const from = since ? overlapStart : 0;
      const offset = from + (Number(q.get('page[number]')) - 1) * size;
      return { data: data.slice(offset, offset + size), meta: { totalElements: count - from } };
    });
    const ids: string[] = [];
    let cursor = '*';
    const calls = 40 + Math.ceil((count - overlapStart) / size);
    for (let step = 1; step <= calls; step++) {
      const result = await read({ ...input, per_page: size, cursor });
      expect(result.totalCount).toBe(count);
      expect(result.truncated).toBeUndefined();
      expect(Boolean(result.nextCursor)).toBe(step < calls);
      if (size === 5 && (step === 41 || step === 42)) expect(result.comments).toEqual([]);
      if (size === 8 && step === 41)
        expect(result.comments[0]?.commentId).toBe('EOIR-2020-0003-73084');
      ids.push(...result.comments.map((c) => c.commentId));
      cursor = result.nextCursor!;
    }
    expect(windows).toEqual([...Array(40).fill(null), ...Array(calls - 40).fill(local)]);
    expect(ids).toEqual(data.map((item) => item.id));
  },
);

it('crosses successive windows and skips through the exact ID within a fractional second', async () => {
  const fractional = '2020-10-14T04:05:18.125Z';
  const data = Array.from({ length: 402 }, (_, i) => {
    if (i < 198) return row(i, '2020-10-14T04:00:01Z');
    if (i === 198) return row(i);
    if (i < 397) return row(i, fractional);
    return row(i, later);
  });
  serve((q) => {
    const since = q.get(ge);
    const from = since === '2020-10-14 00:05:19' ? 397 : since ? 198 : 0;
    const offset = from + (Number(q.get('page[number]')) - 1) * 5;
    return { data: data.slice(offset, offset + 5), meta: { totalElements: data.length - from } };
  });
  const ids: string[] = [];
  let cursor = '*';
  for (let step = 1; step <= 81; step++) {
    const page = await read({ ...input, cursor });
    expect(Boolean(page.nextCursor)).toBe(step < 81);
    ids.push(...page.comments.map((c) => c.commentId));
    cursor = page.nextCursor!;
  }
  expect(ids).toEqual(data.map((item) => item.id));
});

it.each([0, 200, 201])('ends with no continuation at %i rows in one second', async (count) => {
  const data = rows(count);
  serve((q) => {
    const offset = (Number(q.get('page[number]')) - 1) * 5;
    return { data: data.slice(offset, offset + 5), meta: { totalElements: count } };
  });
  let cursor = '*';
  for (let i = 0; i < (count ? 40 : 1); i++) {
    const result = await read({ ...input, cursor });
    if (i < 39 && count) expect(result.nextCursor).toBeTruthy();
    else {
      expect(result.nextCursor).toBeUndefined();
      if (count > 200) {
        expect(result.truncated).toBe(true);
        expect(result.text).toContain('**truncated:** true');
        expect(result.text).toContain('Incomplete coverage');
        expect(result.notice).toContain('per_page 250');
      } else expect(result.truncated).toBeUndefined();
      if (!count) expect(result.text).toContain('No comments found');
    }
    cursor = result.nextCursor!;
  }
});

it.each([
  { data: [] },
  { data: [], meta: { totalElements: 1 } },
  { meta: { totalElements: 0 } },
  { data: [{ id: 'X' }], meta: { totalElements: 1 } },
  { data: [{ attributes: { lastModifiedDate: instant } }], meta: { totalElements: 1 } },
  { data: [row(1, 'invalid')], meta: { totalElements: 1 } },
  { data: [row(1), row(1)], meta: { totalElements: 2 } },
  { data: [row(2), row(1)], meta: { totalElements: 2 } },
  { data: [row(1, later), row(2)], meta: { totalElements: 2 } },
  { data: [row(1)], meta: { totalElements: 1, pageNumber: 2 } },
  { data: [row(1)], meta: { totalElements: 1, pageSize: 6 } },
  { data: [row(1)], meta: { totalElements: 1, numberOfElements: 2 } },
])('rejects inconsistent data %j', async (response) => {
  serve(() => response);
  const result = await runToolContract(findCommentsTool, input);
  expect(result.structuredContent).toMatchObject({
    error: { data: { reason: 'cursor_unavailable' } },
  });
});

it('rejects replay across an ID width change without rejecting a valid tie', async () => {
  const tie = [9996, 9997, 9998, 9999, 10000].map((n) => ({
    id: `EPA-2020-0001-${n}`,
    attributes: { lastModifiedDate: instant },
  }));
  let page = tie;
  serve(() => ({ data: page, meta: { totalElements: 10 } }));
  const first = await read(input);
  expect(first.comments.at(-1)?.commentId).toBe('EPA-2020-0001-10000');
  expect(first.nextCursor).toBeTruthy();
  const resume = { ...input, cursor: first.nextCursor! };
  for (const overlap of [tie, [...tie.slice(-2), ...rows(3, later)]]) {
    page = overlap;
    const replay = await runToolContract(findCommentsTool, resume);
    expect(replay.structuredContent).toMatchObject({
      error: { data: { reason: 'cursor_unavailable' } },
    });
    expect(replay.content?.[0]).toMatchObject({
      text: expect.stringContaining('cursor_unavailable'),
    });
  }
  page = rows(5);
  const end = await read(resume);
  expect(end.comments[0]?.commentId).toBe('EOIR-2020-0003-72764');
  expect(end.nextCursor).toBeUndefined();
});

it('rejects a repeated page and preserves the initial count on a shrinking window', async () => {
  let second = false;
  serve(() =>
    second
      ? { data: [], meta: { totalElements: 5 } }
      : { data: rows(5), meta: { totalElements: 10 } },
  );
  const first = await read(input);
  const resume = { ...input, cursor: first.nextCursor! };
  expect((await runToolContract(findCommentsTool, resume)).structuredContent).toMatchObject({
    error: { data: { reason: 'cursor_unavailable' } },
  });
  second = true;
  const last = await read(resume);
  expect(last.totalCount).toBe(10);
  expect(last.nextCursor).toBeUndefined();
  expect(last.comments).toEqual([]);
});

it('fails closed on a missing, changed or ignored overlap, and detects a saturated second after a restart', async () => {
  const data = [...rows(199), ...Array.from({ length: 201 }, (_, i) => row(i + 199, later))];
  let overlap = data.slice(199);
  serve((q) => {
    const records = q.has(ge) ? overlap : data;
    const offset = (Number(q.get('page[number]')) - 1) * 5;
    return { data: records.slice(offset, offset + 5), meta: { totalElements: records.length } };
  });
  let cursor = '*';
  for (let i = 0; i < 40; i++) cursor = (await read({ ...input, cursor })).nextCursor!;
  const advanced = '2020-10-14T04:05:20Z';
  for (const invalid of [
    [],
    [row(199)],
    [row(200, later)],
    [row(200, advanced)],
    [row(199, advanced)],
  ]) {
    overlap = invalid;
    const result = await runToolContract(findCommentsTool, { ...input, cursor });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'cursor_unavailable' } },
    });
  }
  overlap = [row(199, later)];
  const done = await read({ ...input, cursor });
  expect(done.nextCursor).toBeUndefined();
  expect(done.comments).toEqual([]);
  overlap = data.slice(199);
  for (let i = 0; i < 40; i++) {
    const page = await read({ ...input, cursor });
    if (i === 39) {
      expect(page.truncated).toBe(true);
      expect(page.nextCursor).toBeUndefined();
      expect(page.text).toContain('Incomplete coverage');
    } else cursor = page.nextCursor!;
  }
});
