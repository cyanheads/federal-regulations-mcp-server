/**
 * @fileoverview Tests for regulations_search_dockets — schema validation (empty
 * search_term, docket_type case, per_page floor and clamping, page 1–40),
 * agency_id normalization and blank form-client payloads, paging and notices on
 * both surfaces (empty, unknown agency_id, past-end, truncation at per_page 5
 * and 250, clamp + truncation composition), sparse upstream rows, CommonMark
 * escaping in format(), and wire-level error contracts (auth_required,
 * rate_limited, upstream_unavailable, connect failure, cancellation) running
 * through the real RegulationsGovService against a strict fetch fake.
 * @module tests/tools/search-dockets.tool.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode, type McpError } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createFetchMock, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import MarkdownIt from 'markdown-it';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callWire } from '../helpers/call-wire.js';
import { markdownText } from '../helpers/markdown-text.js';

const configMock = vi.hoisted(() => ({
  regulationsGovApiKey: 'test-key' as string | undefined,
  regulationsGovBaseUrl: 'https://api.regulations.gov/v4',
  federalRegisterBaseUrl: 'https://www.federalregister.gov/api/v1',
  ecfrBaseUrl: 'https://www.ecfr.gov/api',
  ecfrMirrorPath: './data/test.sqlite',
  ecfrMirrorRefreshCron: '0 4 * * 0',
  clampLimits: true,
}));
vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => configMock,
}));

const { initRegulationsGovService } = await import(
  '@/services/regulations-gov/regulations-gov-service.js'
);
const { searchDocketsTool } = await import('@/mcp-server/tools/definitions/search-dockets.tool.js');

const REGULATIONS_ORIGIN = 'https://api.regulations.gov';
const http = createFetchMock();
const parser = new MarkdownIt('commonmark');

/** Every text block of a result, joined — enrichment rides in its own trailing block. */
function contentText(result: Awaited<ReturnType<typeof runToolContract>>): string {
  return (result.content ?? []).map((b) => (b.type === 'text' ? b.text : '')).join('\n');
}

/** Extract the structured error and text surface from a failed contract run. */
function errorSurfaces(result: Awaited<ReturnType<typeof runToolContract>>): {
  error: McpError;
  text: string;
} {
  const error = (result.structuredContent as { error?: McpError }).error;
  if (!error) throw new Error(`expected an error result, got ${JSON.stringify(result)}`);
  return { error, text: contentText(result) };
}

/** Match `/v4/dockets` on the exact Regulations.gov origin. */
function isDocketsEndpoint(req: Request): boolean {
  const url = new URL(req.url);
  return url.origin === REGULATIONS_ORIGIN && url.pathname === '/v4/dockets';
}

/** Build a JSON:API docket list response. */
function docketListResponse(
  dockets: Array<{
    id?: string;
    attributes?: Record<string, unknown>;
  }>,
  totalElements?: number,
): Response {
  return new Response(
    JSON.stringify({
      data: dockets.map((d) => ({
        ...(d.id !== undefined && { id: d.id }),
        type: 'dockets',
        attributes: d.attributes ?? {},
      })),
      ...(totalElements !== undefined && { meta: { totalElements } }),
    }),
    { status: 200, headers: { 'content-type': 'application/vnd.api+json' } },
  );
}

/** Build `n` distinct raw docket items. */
function rawDockets(n: number) {
  return Array.from({ length: n }, (_, i) => ({
    id: `EPA-HQ-OW-2024-${String(i + 1).padStart(4, '0')}`,
    attributes: {
      agencyId: 'EPA',
      docketType: 'Rulemaking',
      title: `Water Docket ${i + 1}`,
      lastModifiedDate: '2026-06-01T12:00:00Z',
      objectId: `0b000064${String(i).padStart(8, '0')}`,
    },
  }));
}

describe('searchDocketsTool', () => {
  beforeEach(() => {
    configMock.regulationsGovApiKey = 'test-key';
    configMock.clampLimits = true;
    initRegulationsGovService({} as AppConfig, {} as StorageService);
    http.reset();
    http.install();
  });

  afterEach(() => {
    http.restore();
    vi.useRealTimers();
  });

  afterAll(() => {
    http.restore();
  });

  describe('happy path and normalization', () => {
    it('renders only populated matches, next to their own dockets', async () => {
      http.route({
        match: isDocketsEndpoint,
        respond: docketListResponse(
          [
            { id: 'EPA-1', attributes: { highlightedContent: '<em>PFAS</em>&hellip;&nbsp;A | B' } },
            { id: 'EPA-2', attributes: { highlightedContent: null } },
          ],
          2,
        ),
      });
      const result = await runToolContract(searchDocketsTool, { search_term: 'PFAS' });
      expect(result.structuredContent).toMatchObject({
        totalCount: 2,
        dockets: [{ docketId: 'EPA-1', highlightedContent: 'PFAS… A | B' }, { docketId: 'EPA-2' }],
      });
      const text = contentText(result);
      expect(text).toContain('PFAS… A \\| B');
      expect(text.match(/↳ Match:/g)).toHaveLength(1);
      expect(text.indexOf('↳ Match:')).toBeLessThan(text.indexOf('EPA-2'));
    });
    it('searches dockets by term, agency_id, and docket_type and renders both surfaces', async () => {
      http.route({
        match: isDocketsEndpoint,
        respond: docketListResponse(
          [
            {
              id: 'FDA-2023-P-4826',
              attributes: {
                agencyId: 'FDA',
                objectId: '0b000064861bd731',
                docketId: 'FDA-2023-P-4826',
                docketType: 'Nonrulemaking',
                title: 'Requests that the FDA establish PFAS tolerances in food.',
                lastModifiedDate: '2026-06-22T16:04:01Z',
              },
            },
          ],
          1,
        ),
      });

      const result = await runToolContract(searchDocketsTool, {
        search_term: '  PFAS  ',
        agency_id: '  fda ',
        docket_type: 'Nonrulemaking',
      });

      expect(result.isError).toBeFalsy();
      expect(http.calls).toHaveLength(1);
      const url = new URL(http.calls[0]!.request.url);
      expect(url.searchParams.get('filter[searchTerm]')).toBe('PFAS');
      expect(url.searchParams.get('filter[agencyId]')).toBe('FDA');
      expect(url.searchParams.get('filter[docketType]')).toBe('Nonrulemaking');
      expect(url.searchParams.get('page[size]')).toBe('25');
      expect(url.searchParams.get('page[number]')).toBe('1');
      expect(url.searchParams.has('sort')).toBe(false);

      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({
        totalCount: 1,
        totalPages: 1,
        dockets: [
          {
            docketId: 'FDA-2023-P-4826',
            title: 'Requests that the FDA establish PFAS tolerances in food.',
            docketType: 'Nonrulemaking',
            agencyId: 'FDA',
            lastModifiedDate: '2026-06-22T16:04:01Z',
          },
        ],
      });
      expect(structured).not.toHaveProperty('nextPage');
      expect(structured).not.toHaveProperty('truncated');
      expect(structured).not.toHaveProperty('notice');
      expect((structured.dockets as Array<Record<string, unknown>>)[0]).not.toHaveProperty(
        'objectId',
      );

      const text = contentText(result);
      expect(text).toContain('FDA-2023-P-4826');
      expect(text).toContain('Requests that the FDA establish PFAS tolerances in food.');
      expect(text).toContain('Nonrulemaking');
      expect(text).toContain('FDA');
      expect(text).toContain('2026-06-22T16:04:01Z');
    });

    it('treats blank and whitespace-only agency_id from form clients as absent', async () => {
      http.route({
        match: isDocketsEndpoint,
        respond: docketListResponse(rawDockets(1), 1),
      });

      for (const agency_id of ['', '   ']) {
        const result = await runToolContract(searchDocketsTool, {
          search_term: 'PFAS',
          agency_id,
        });
        expect(result.isError).toBeFalsy();
      }
      expect(http.calls).toHaveLength(2);
      for (const call of http.calls) {
        expect(new URL(call.request.url).searchParams.has('filter[agencyId]')).toBe(false);
      }
    });
  });

  describe('input validation', () => {
    it.each(['', '   ', '\t\n'])(
      'rejects empty or whitespace-only search_term %j without hitting Regulations.gov',
      async (search_term) => {
        const result = await runToolContract(searchDocketsTool, { search_term });
        const { error } = errorSurfaces(result);
        expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
        expect(http.calls).toHaveLength(0);
      },
    );

    it.each([
      ['', null],
      ['nonrulemaking', 'Nonrulemaking'],
      [' RULEMAKING ', 'Rulemaking'],
    ] as const)(
      'sends the canonical filter or omits it for docket_type %j',
      async (docket_type, expected) => {
        http.route({ match: isDocketsEndpoint, respond: docketListResponse([], 0) });
        const result = await callWire(searchDocketsTool, {
          query: 'PFAS',
          agency: 'fda',
          docket_type,
        });
        expect(http.calls).toHaveLength(1);
        const params = new URL(http.calls[0]!.request.url).searchParams;
        expect(params.get('filter[searchTerm]')).toBe('PFAS');
        expect(params.get('filter[agencyId]')).toBe('FDA');
        expect(params.get('filter[docketType]')).toBe(expected);
        const notice = expected ? `docket_type ${expected}` : 'agency_id FDA.';
        expect(result.structuredContent).toMatchObject({
          dockets: [],
          totalCount: 0,
          notice: expect.stringContaining(notice),
        });
        expect(contentText(result)).toContain(notice);
      },
    );

    it.each(['bogus', '  '])('rejects docket_type %j before searching', async (docket_type) => {
      const { error, text } = errorSurfaces(
        await callWire(searchDocketsTool, { search_term: 'PFAS', docket_type }),
      );
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data?.reason).toBe('invalid_arguments');
      expect(text).toContain('docket_type');
      expect(http.calls).toHaveLength(0);
    });

    it('rejects per_page below floor 5 and pages outside 1–40', () => {
      expect(searchDocketsTool.input.safeParse({ search_term: 'water', per_page: 4 }).success).toBe(
        false,
      );
      expect(searchDocketsTool.input.safeParse({ search_term: 'water', per_page: 5 }).success).toBe(
        true,
      );
      expect(searchDocketsTool.input.safeParse({ search_term: 'water', page: 0 }).success).toBe(
        false,
      );
      expect(searchDocketsTool.input.safeParse({ search_term: 'water', page: 40 }).success).toBe(
        true,
      );
      expect(searchDocketsTool.input.safeParse({ search_term: 'water', page: 41 }).success).toBe(
        false,
      );
    });

    it('enforces per_page ceiling 250 at schema validation when REGULATIONS_CLAMP_LIMITS is off', async () => {
      // z.lazy() caches the schema on first parse; re-import fresh with clampLimits off.
      vi.resetModules();
      configMock.clampLimits = false;
      const { searchDocketsTool: strictTool } = await import(
        '@/mcp-server/tools/definitions/search-dockets.tool.js'
      );
      expect(strictTool.input.safeParse({ search_term: 'water', per_page: 250 }).success).toBe(
        true,
      );
      expect(strictTool.input.safeParse({ search_term: 'water', per_page: 251 }).success).toBe(
        false,
      );
    });
  });

  describe('paging and notices', () => {
    it('answers an empty search with an unknown agency_id by naming active filters and acronym guidance', async () => {
      http.route({
        match: isDocketsEndpoint,
        respond: docketListResponse([], 0),
      });

      const result = await runToolContract(searchDocketsTool, {
        search_term: 'PFAS',
        agency_id: 'notanagency',
        docket_type: 'Rulemaking',
      });
      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({
        dockets: [],
        totalCount: 0,
        totalPages: 0,
      });
      expect(structured).not.toHaveProperty('nextPage');
      expect(structured).not.toHaveProperty('truncated');
      const expectedNotice =
        'No Regulations.gov dockets matched search_term "PFAS", agency_id NOTANAGENCY, docket_type Rulemaking. Check that agency_id is a valid Regulations.gov agency acronym (e.g. "FDA", "EPA") — unknown acronyms return 0 hits rather than an error. Broaden search_term or drop agency_id / docket_type.';
      expect(structured.notice).toBe(expectedNotice);
      expect(contentText(result)).toContain(`> ${expectedNotice}`);
    });

    it('answers an empty search without optional filters without suggesting nonexistent filters', async () => {
      http.route({
        match: isDocketsEndpoint,
        respond: docketListResponse([], 0),
      });

      const result = await runToolContract(searchDocketsTool, {
        search_term: 'zzqxvplorbt',
      });
      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured.notice).toBe(
        'No Regulations.gov dockets matched search_term "zzqxvplorbt". Try broader or different search_term keywords.',
      );
      expect(String(structured.notice)).not.toContain('agency_id');
      expect(String(structured.notice)).not.toContain('docket_type');
    });

    it('points at nextPage without truncation when all matches fit in 40 pages', async () => {
      http.route({
        match: isDocketsEndpoint,
        respond: docketListResponse(rawDockets(25), 500),
      });

      const result = await runToolContract(searchDocketsTool, {
        search_term: 'water',
        per_page: 25,
        page: 1,
      });
      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({ totalCount: 500, totalPages: 20, nextPage: 2 });
      expect(structured).not.toHaveProperty('truncated');
      expect(structured).not.toHaveProperty('notice');
      expect(contentText(result)).toContain('**Total pages:** 20');
      expect(contentText(result)).toContain('**Next page:** 2');
    });

    it('reports past-end page with total count and last reachable page', async () => {
      http.route({
        match: isDocketsEndpoint,
        respond: docketListResponse([], 12),
      });

      const result = await runToolContract(searchDocketsTool, {
        search_term: 'PFAS',
        agency_id: 'EPA',
        per_page: 5,
        page: 4,
      });
      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({ totalCount: 12, totalPages: 3, dockets: [] });
      expect(structured).not.toHaveProperty('nextPage');
      expect(structured).not.toHaveProperty('truncated');
      expect(structured.notice).toBe(
        'Page 4 is past the end: 12 dockets matched search_term "PFAS", agency_id EPA, so the last page is 3 at per_page 5.',
      );
    });

    it('reaches page 40 at per_page 5 and flags truncation with per_page and filter guidance', async () => {
      http.route({
        match: isDocketsEndpoint,
        respond: docketListResponse(rawDockets(5), 2_500),
      });

      const result = await runToolContract(searchDocketsTool, {
        search_term: 'water',
        per_page: 5,
        page: 40,
      });
      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({
        totalCount: 2_500,
        totalPages: 40,
        truncated: true,
        shown: 5,
        cap: 200,
      });
      expect(structured).not.toHaveProperty('nextPage');
      const expectedNotice =
        'Only 200 of 2,500 dockets are reachable: Regulations.gov serves 40 pages of 5. Raise per_page to 63 or more (max 250) to reach all 2,500. Or narrow with agency_id, docket_type, or a more specific search_term to bring the rest within reach.';
      expect(structured.notice).toBe(expectedNotice);
      expect(contentText(result)).toContain(`> ${expectedNotice}`);
    });

    it('clamps per_page above 250, omits raise-per_page advice, and joins notices in order', async () => {
      http.route({
        match: isDocketsEndpoint,
        respond: docketListResponse(rawDockets(250), 12_000),
      });

      const result = await runToolContract(searchDocketsTool, {
        search_term: 'water',
        per_page: 500,
        page: 2,
      });
      expect(new URL(http.calls[0]!.request.url).searchParams.get('page[size]')).toBe('250');

      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({
        totalCount: 12_000,
        totalPages: 40,
        nextPage: 3,
        truncated: true,
        shown: 250,
        cap: 10_000,
      });
      const expectedNotice =
        'Requested per_page 500; applied per_page 250, the largest this tool serves. Only 10,000 of 12,000 dockets are reachable: Regulations.gov serves 40 pages of 250. Narrow with agency_id, docket_type, or a more specific search_term to bring the rest within reach.';
      expect(structured.notice).toBe(expectedNotice);
      expect(contentText(result)).toContain(`> ${expectedNotice}`);
    });
  });

  describe('sparse payloads and Markdown fidelity', () => {
    it('normalizes omitted upstream fields cleanly and renders unknown values honestly', async () => {
      http.route({
        match: isDocketsEndpoint,
        respond: docketListResponse([{ id: 'EPA-HQ-2026-0001', attributes: {} }], 1),
      });

      const result = await runToolContract(searchDocketsTool, { search_term: 'sparse' });
      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as { dockets: Array<Record<string, unknown>> };
      expect(structured.dockets).toEqual([
        {
          docketId: 'EPA-HQ-2026-0001',
          title: '(untitled docket)',
          docketType: null,
          agencyId: null,
          lastModifiedDate: null,
        },
      ]);
      const text = contentText(result);
      expect(text).toContain('| EPA-HQ-2026-0001 | (untitled docket) | — | — | — |');
    });

    it('escapes Markdown syntax, HTML tags, pipes, and newlines in format()', () => {
      const hostile = '*literal* [label](https://example.com) <b>tag</b> | pipe\n- next';
      const blocks = searchDocketsTool.format!({
        dockets: [
          {
            docketId: 'FDA-2023-P-4826',
            title: hostile,
            docketType: 'Nonrulemaking',
            agencyId: 'FDA',
            lastModifiedDate: '2026-06-22T16:04:01Z',
          },
        ],
      });
      const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('');
      const dataRow = text.split('\n')[2]!;
      // Escaped pipes do not split the GFM table cell count; literal newline becomes &#10;.
      expect(dataRow).toContain('&#10;');
      expect(dataRow).toContain('\\|');
      expect(markdownText(dataRow)).toContain('FDA-2023-P-4826');
      expect(markdownText(dataRow)).toContain('*literal* [label](https://example.com) <b>tag</b>');
      expect(parser.render(text)).not.toContain('<b>tag</b>');
      expect(parser.render(text)).not.toContain('href="https://example.com"');
    });
  });

  describe('error contracts on both surfaces', () => {
    it('answers auth_required without hitting network when REGULATIONS_GOV_API_KEY is missing', async () => {
      configMock.regulationsGovApiKey = undefined;
      initRegulationsGovService({} as AppConfig, {} as StorageService);

      const { error, text } = errorSurfaces(
        await runToolContract(searchDocketsTool, { search_term: 'PFAS' }),
      );
      expect(error.code).toBe(JsonRpcErrorCode.Unauthorized);
      expect(error.data?.reason).toBe('auth_required');
      expect(String((error.data?.recovery as { hint?: string })?.hint)).toContain(
        'REGULATIONS_GOV_API_KEY',
      );
      expect(text).toMatch(/^Recovery: .*REGULATIONS_GOV_API_KEY/m);
      expect(http.calls).toHaveLength(0);
    });

    it.each([401, 403])(
      'answers auth_required when Regulations.gov rejects the key with HTTP %i',
      async (status) => {
        http.route({
          match: isDocketsEndpoint,
          respond: new Response('{"error":{"code":"API_KEY_INVALID"}}', { status }),
        });

        const { error, text } = errorSurfaces(
          await runToolContract(searchDocketsTool, { search_term: 'PFAS' }),
        );
        expect(error.code).toBe(JsonRpcErrorCode.Unauthorized);
        expect(error.data?.reason).toBe('auth_required');
        expect(text).toMatch(/^Recovery: .*REGULATIONS_GOV_API_KEY/m);
      },
    );

    it('answers rate_limited with Retry-After on both surfaces for HTTP 429', async () => {
      http.route({
        match: isDocketsEndpoint,
        respond: new Response('{}', { status: 429, headers: { 'retry-after': '45' } }),
      });

      const { error, text } = errorSurfaces(
        await runToolContract(searchDocketsTool, { search_term: 'PFAS' }),
      );
      expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
      expect(error.data?.reason).toBe('rate_limited');
      expect(error.data?.retryable).toBe(true);
      expect(error.data?.retryAfter).toBe('45');
      expect(text).toMatch(/^Recovery: .*45s/m);
      expect(http.calls).toHaveLength(1);
    });

    it.each([500, 503])('answers upstream_unavailable for HTTP %i', async (status) => {
      http.route({
        match: isDocketsEndpoint,
        respond: new Response('down', { status, headers: { 'retry-after': '120' } }),
      });

      const { error, text } = errorSurfaces(
        await runToolContract(searchDocketsTool, { search_term: 'PFAS' }),
      );
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.data?.reason).toBe('upstream_unavailable');
      expect(text).toMatch(/^Recovery: .*Retry/m);
    });

    it('answers upstream_unavailable after exhausting retries on a connect-level failure', async () => {
      http.route({
        match: isDocketsEndpoint,
        respond: () => Promise.reject(new Error('Unable to connect.')),
      });

      vi.useFakeTimers();
      const pending = runToolContract(searchDocketsTool, { search_term: 'PFAS' });
      await vi.advanceTimersByTimeAsync(120_000);
      const { error, text } = errorSurfaces(await pending);

      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.data?.reason).toBe('upstream_unavailable');
      expect(error.message).toContain('failed after 4 attempts');
      expect(text).toMatch(/^Recovery: .*Retry/m);
      expect(http.calls).toHaveLength(4);
    });

    it('settles a caller-cancelled request as RequestCancelled rather than upstream_unavailable', async () => {
      const controller = new AbortController();
      controller.abort();
      http.route({
        match: isDocketsEndpoint,
        respond: () => Promise.reject(new DOMException('The operation was aborted.', 'AbortError')),
      });

      const { error } = errorSurfaces(
        await runToolContract(
          searchDocketsTool,
          { search_term: 'PFAS' },
          { context: { signal: controller.signal } },
        ),
      );
      expect(error.code).toBe(JsonRpcErrorCode.RequestCancelled);
      expect(error.data?.reason).toBeUndefined();
    });
  });
});
