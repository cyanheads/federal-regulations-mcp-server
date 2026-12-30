/**
 * @fileoverview Wire-level tests for the declared error contracts: every reason
 * a tool or resource declares has to arrive on the answer a caller actually
 * reads, not merely exist in the definition.
 *
 * These run the real services against a fetch harness standing in for the three
 * upstreams, and take the tools through `runToolContract`, which builds the same
 * dual-surface envelope the production handler factory does, and the resources
 * through `readResourceError`, a real `resources/read` against the resource
 * factory — so an assertion here is about `structuredContent.error.data.reason`
 * and the `Recovery:` line in `content[]`, the two things an agent switches on,
 * and the JSON-RPC error a resource read answers with. A test that reached into the
 * handler instead would pass while the wire stayed blank, which is the bug this
 * file exists to prevent.
 *
 * Most upstream failures answer with a `Retry-After` past the retry budget, which
 * `withRetry` surfaces immediately instead of backing off — the same wire shape
 * without ten seconds of sleep per case. One test deliberately omits it to cover
 * the exhausted-retry path, where the reason has to survive the re-wrap that
 * appends the attempt count. A failure with no response at all cannot carry a
 * header to shorten it, so those cases run the backoff on fake timers instead,
 * and read the elapsed time off the same clock the retry loop and the request
 * budget do — which is what a wall-clock claim can be asserted against without
 * spending it. That the clock is real is asserted in
 * `tests/services/request-budget`.
 * @module tests/tools/error-contracts.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import type { McpError } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createFetchMock, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { REQUEST_BUDGET_MS } from '@/services/request-budget.js';
import { markdownText } from '../helpers/markdown-text.js';
import { readResourceError } from '../helpers/read-resource.js';

/**
 * Set before any import: building a tool reads the server config, since its size
 * inputs advertise a schema that depends on it, and the parsed config is cached.
 */
vi.hoisted(() => vi.stubEnv('REGULATIONS_GOV_API_KEY', 'test-key'));

/** The mirror is not the subject here — every read takes the live eCFR path. */
vi.mock('@/services/ecfr-mirror/ecfr-mirror.js', () => ({
  mirrorReady: () => Promise.resolve(false),
  mirrorGetSection: () => Promise.resolve(null),
  mirrorScope: () => Promise.resolve(null),
  mirrorSearch: () => Promise.resolve({ totalCount: 0, results: [] }),
}));

const { initEcfrService } = await import('@/services/ecfr/ecfr-service.js');
const { initFederalRegisterService } = await import(
  '@/services/federal-register/federal-register-service.js'
);
const { initRegulationsGovService } = await import(
  '@/services/regulations-gov/regulations-gov-service.js'
);
const { searchRulesTool } = await import('@/mcp-server/tools/definitions/search-rules.tool.js');
const { getDocumentTool } = await import('@/mcp-server/tools/definitions/get-document.tool.js');
const { browseCfrTool } = await import('@/mcp-server/tools/definitions/browse-cfr.tool.js');
const { getCfrSectionTool } = await import(
  '@/mcp-server/tools/definitions/get-cfr-section.tool.js'
);
const { getDocketTool } = await import('@/mcp-server/tools/definitions/get-docket.tool.js');
const { findCommentsTool } = await import('@/mcp-server/tools/definitions/find-comments.tool.js');
const { listOpenCommentsTool } = await import(
  '@/mcp-server/tools/definitions/list-open-comments.tool.js'
);
const { listPublicInspectionTool } = await import(
  '@/mcp-server/tools/definitions/list-public-inspection.tool.js'
);
const { searchDocketsTool } = await import('@/mcp-server/tools/definitions/search-dockets.tool.js');
const { cfrSectionResource } = await import(
  '@/mcp-server/resources/definitions/cfr-section.resource.js'
);
const { documentResource } = await import(
  '@/mcp-server/resources/definitions/document.resource.js'
);

const ANY_UPSTREAM = /federalregister\.gov|ecfr\.gov|api\.regulations\.gov/;

const http = createFetchMock();

/** A 503 the upstream asks to be retried later than the retry budget allows. */
function unavailable(): Response {
  return new Response('upstream is down', {
    status: 503,
    headers: { 'retry-after': '120' },
  });
}

function serveEverything(respond: (request: Request) => Promise<Response> | Response): void {
  http.route({ match: ANY_UPSTREAM, respond });
}

/** Long enough for any backoff, deadline, or budget under test to have fired. */
const TIMER_HORIZON_MS = 120_000;

/**
 * Runs `work` with every timer faked, and reports how long it took on the clock
 * the retry loop, the attempt deadlines, and the request budget all read.
 *
 * A failure that never produces a response carries no `Retry-After` to shorten
 * it, so `withRetry` spends its full backoff — ten seconds of real sleep per case
 * on the Regulations.gov leg, and forty-five more once a budget is involved. The
 * elapsed value is taken when the work settles rather than after the advance, so
 * it is the simulated instant of the answer and not the horizon.
 */
async function withoutWaiting<T>(
  work: () => Promise<T>,
): Promise<{ result: T; elapsedMs: number }> {
  vi.useFakeTimers();
  try {
    const startedAt = Date.now();
    let settledAt = startedAt;
    const pending = work().finally(() => {
      settledAt = Date.now();
    });
    await vi.advanceTimersByTimeAsync(TIMER_HORIZON_MS);
    return { result: await pending, elapsedMs: settledAt - startedAt };
  } finally {
    vi.useRealTimers();
  }
}

/** The error surface a client reads: the JSON one and the markdown one. */
function surfaces(result: Awaited<ReturnType<typeof runToolContract>>): {
  error: McpError;
  text: string;
} {
  const error = (result.structuredContent as { error?: McpError }).error;
  if (!error) throw new Error(`expected an error result, got ${JSON.stringify(result)}`);
  const block = result.content?.[0];
  return { error, text: block?.type === 'text' ? block.text : '' };
}

beforeAll(() => {
  const stub = {} as AppConfig & StorageService;
  initEcfrService(stub, stub);
  initFederalRegisterService(stub, stub);
  initRegulationsGovService(stub, stub);
  http.install();
});

afterEach(() => {
  http.reset();
});

afterAll(() => {
  http.restore();
  vi.unstubAllEnvs();
});

it.each([
  [501, 20, 500],
  [21, 499, 20],
  [21, 501, 20],
  [3334, 3, 3333],
])('rejects FR page %i at per_page %i before agency resolution', async (page, per_page, last) => {
  serveEverything(() => Response.json([]));
  const { error, text } = surfaces(
    await runToolContract(searchRulesTool, { agencies: ['EPA'], page, per_page }),
  );
  expect(error.code).toBe(-32007);
  expect(error.data?.reason).toBe('page_out_of_window');
  expect(error.message).toContain(`last page is ${last}`);
  expect(text).toContain(`last page is ${last}`);
  expect(error.data?.recovery).toMatchObject({ hint: expect.stringContaining('published_after') });
  expect(text).toMatch(/Recovery: .*published_after/);
  expect(http.calls).toHaveLength(0);
});

describe('upstream_unavailable reaches the caller', () => {
  const cases = [
    { name: 'regulations_search_rules', tool: searchRulesTool, input: { query: 'ozone' } },
    {
      name: 'regulations_get_document',
      tool: getDocumentTool,
      input: { document_number: '2025-14555' },
    },
    {
      name: 'regulations_browse_cfr',
      tool: browseCfrTool,
      input: { mode: 'structure' as const, title: 40 },
    },
    {
      name: 'regulations_browse_cfr (versions)',
      tool: browseCfrTool,
      input: { mode: 'versions' as const, title: 40, part: '141' },
    },
    {
      name: 'regulations_get_cfr_section',
      tool: getCfrSectionTool,
      input: { title: 40, part: '50', section: '50.1' },
    },
    { name: 'regulations_list_open_comments', tool: listOpenCommentsTool, input: {} },
    { name: 'regulations_list_public_inspection', tool: listPublicInspectionTool, input: {} },
    {
      name: 'regulations_search_dockets',
      tool: searchDocketsTool,
      input: { search_term: 'PFAS' },
    },
    {
      name: 'regulations_get_docket',
      tool: getDocketTool,
      input: { docket_id: 'EPA-HQ-OAR-2025-0194' },
    },
    {
      name: 'regulations_find_comments',
      tool: findCommentsTool,
      input: { docket_id: 'EPA-HQ-OAR-2025-0194' },
    },
  ];

  for (const { name, tool, input } of cases) {
    it(`${name} answers a 5xx with the reason and its recovery hint`, async () => {
      serveEverything(unavailable);
      const { error, text } = surfaces(await runToolContract(tool, input));

      expect(error.code).toBe(-32000);
      expect(error.data?.reason).toBe('upstream_unavailable');
      // The hint is the tool's own declared one, resolved through its contract.
      expect(String((error.data?.recovery as { hint?: string })?.hint)).toMatch(/retry/i);
      expect(text).toMatch(/^Recovery: .+$/m);
    });

    it(`${name} answers a 500 the same way it answers a 503`, async () => {
      // 500 and 501 are the two 5xx statuses the status→code map calls
      // InternalError rather than ServiceUnavailable. Every tool here declares
      // upstream_unavailable for "a 5xx", so the commonest one an upstream
      // serves used to contradict the contract it was declared under: -32603,
      // no reason, no hint, and no retry.
      serveEverything(
        () => new Response('boom', { status: 500, headers: { 'retry-after': '120' } }),
      );
      const { error, text } = surfaces(await runToolContract(tool, input));

      expect(error.code).toBe(-32000);
      expect(error.data?.reason).toBe('upstream_unavailable');
      expect(text).toMatch(/^Recovery: .+$/m);
    });
  }

  it('reads a 501 as the same failure', async () => {
    serveEverything(
      () => new Response('not implemented', { status: 501, headers: { 'retry-after': '120' } }),
    );
    const { error } = surfaces(await runToolContract(searchRulesTool, { query: 'ozone' }));

    expect(error.code).toBe(-32000);
    expect(error.data?.reason).toBe('upstream_unavailable');
  });

  it('carries the reason from a throw raised past the retry wrapper', async () => {
    // currentDate reads meta.date off a titles document that answered 200, so its
    // failure is raised outside the withUpstreamReason boundary the fetch sits in
    // and has to stamp its own reason.
    initEcfrService({} as AppConfig & StorageService, {} as AppConfig & StorageService);
    serveEverything(() => Response.json({ titles: [] }));
    const { error, text } = surfaces(
      await runToolContract(browseCfrTool, { mode: 'search', query: 'ozone' }),
    );

    expect(error.code).toBe(-32000);
    expect(error.data?.reason).toBe('upstream_unavailable');
    expect(error.message).toMatch(/current index date/);
    expect(text).toMatch(/^Recovery: .+$/m);
  });

  it('does not report an unservable document body as a document that does not exist', async () => {
    // The body URL comes out of the document's own metadata, which just
    // resolved — so a 404 on it is the upstream contradicting itself, and the
    // NotFound it maps to reads as "no such FR document" on a tool whose only
    // declared not_found means exactly that.
    http.route(
      {
        match: /\/raw-text/,
        respond: () => new Response('gone', { status: 404, headers: { 'retry-after': '120' } }),
      },
      {
        match: ANY_UPSTREAM,
        respond: () =>
          Response.json({
            document_number: '2025-14555',
            title: 'A rule',
            type: 'Rule',
            publication_date: '2025-07-01',
            raw_text_url: 'https://www.federalregister.gov/raw-text',
          }),
      },
    );
    const { error, text } = surfaces(
      await runToolContract(getDocumentTool, {
        document_number: '2025-14555',
        include_full_text: true,
      }),
    );

    expect(error.code).toBe(-32000);
    expect(error.data?.reason).toBe('upstream_unavailable');
    expect(error.message).toMatch(/body URL/);
    expect(text).toMatch(/^Recovery: .+$/m);
  });

  it('carries the reason through an exhausted retry budget', async () => {
    // No Retry-After, so withRetry backs off to exhaustion and re-wraps the
    // error with the attempt count — the wrap the reason has to survive.
    serveEverything(() => new Response('upstream is down', { status: 503 }));
    const { error } = surfaces(await runToolContract(searchRulesTool, { query: 'ozone' }));

    expect(error.data?.reason).toBe('upstream_unavailable');
    expect(error.message).toContain('failed after 4 attempts');
  });

  it('retries a 500 on the same terms as the 503 it now matches', async () => {
    // The re-code runs inside the retry loop, which the cases above cannot show:
    // each answers with a Retry-After past the budget, so it fails fast and the
    // wire shape alone is identical whether the re-code is inside the loop or
    // wrapped around it. Only the attempt count separates the two, and the
    // retry is half of what the re-code is for — a 500 that answers
    // upstream_unavailable but is never retried still contradicts the contract.
    serveEverything(() => new Response('boom', { status: 500 }));
    const { error } = surfaces(await runToolContract(searchRulesTool, { query: 'ozone' }));

    expect(error.code).toBe(-32000);
    expect(error.data?.reason).toBe('upstream_unavailable');
    expect(error.message).toContain('failed after 4 attempts');
    expect(http.calls).toHaveLength(4);
  });

  it('reads a gateway timeout as the same failure rather than a bare Timeout', async () => {
    // 504 classifies as Timeout upstream of the contract; the reason is declared
    // against ServiceUnavailable, so the answer has to settle on one of them.
    serveEverything(
      () => new Response('gateway timeout', { status: 504, headers: { 'retry-after': '120' } }),
    );
    const { error } = surfaces(await runToolContract(searchRulesTool, { query: 'ozone' }));

    expect(error.code).toBe(-32000);
    expect(error.data?.reason).toBe('upstream_unavailable');
  });

  it('reads an HTML error page served with a 200 as the same failure', async () => {
    serveEverything(
      () =>
        new Response('<!DOCTYPE html><html><body>Service Unavailable</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
    );
    const { error } = surfaces(await runToolContract(searchRulesTool, { query: 'ozone' }));

    expect(error.data?.reason).toBe('upstream_unavailable');
  });

  it('does not report a 5xx on a section read as a cite that does not exist', async () => {
    // The read path answers "no such location" from a null service result, and a
    // transport failure must never take that branch — a live section would come
    // back as nonexistent.
    serveEverything(unavailable);
    const { error } = surfaces(
      await runToolContract(getCfrSectionTool, { title: 40, part: '50', section: '50.1' }),
    );

    expect(error.data?.reason).toBe('upstream_unavailable');
    expect(error.message).not.toMatch(/No codified text/);
  });

  /**
   * A request that never produces a `Response` — the shape a DNS failure or a
   * refused connection takes at the call site. The message deliberately carries
   * no `ENOTFOUND`/`ECONNREFUSED` token and no `cause`, matching what Bun raises,
   * so a classification that reads the text instead of the position fails here.
   */
  function connectFailure(): Promise<Response> {
    return Promise.reject(new Error('Unable to connect. Is the computer able to access the url?'));
  }

  const keyedTools = [
    {
      name: 'regulations_search_dockets',
      tool: searchDocketsTool,
      input: { search_term: 'PFAS' },
    },
    {
      name: 'regulations_get_docket',
      tool: getDocketTool,
      input: { docket_id: 'EPA-HQ-OAR-2025-0194' },
    },
    {
      name: 'regulations_find_comments',
      tool: findCommentsTool,
      input: { docket_id: 'EPA-HQ-OAR-2025-0194' },
    },
  ];

  for (const { name, tool, input } of keyedTools) {
    it(`${name} reads a connect-level failure as an unreachable upstream`, async () => {
      // No Response exists, so none of the service's status branches can run and
      // nothing below them classified the throw — this used to arrive as a bare
      // InternalError with no reason for the one failure worth retrying.
      serveEverything(connectFailure);
      const { result } = await withoutWaiting(() => runToolContract(tool, input));
      const { error, text } = surfaces(result);

      expect(error.code).toBe(-32000);
      expect(error.data?.reason).toBe('upstream_unavailable');
      expect(String((error.data?.recovery as { hint?: string })?.hint)).toMatch(/retry/i);
      expect(text).toMatch(/^Recovery: .+$/m);
      // The reason has to survive the re-wrap that appends the attempt count.
      expect(error.message).toContain('failed after 4 attempts');
    });
  }

  it('does not report a caller-cancelled request as an unreachable upstream', async () => {
    // An abort also rejects the fetch, but the caller ended its own request —
    // reading every rejection as an upstream failure would advertise a retry
    // that has nothing to retry.
    const controller = new AbortController();
    controller.abort();
    serveEverything(() =>
      Promise.reject(new DOMException('The operation was aborted.', 'AbortError')),
    );

    const { error } = surfaces(
      await runToolContract(
        getDocketTool,
        { docket_id: 'EPA-HQ-OAR-2025-0194' },
        { context: { signal: controller.signal } },
      ),
    );

    expect(error.data?.reason).toBeUndefined();
    expect(error.code).toBe(-32011);
  });

  it('answers a resource read the same way, at the JSON-RPC level', async () => {
    serveEverything(unavailable);
    const err = await readResourceError(cfrSectionResource, 'regulations://cfr/40/50/50.1');

    expect(err.code).toBe(-32000);
    expect(err.data?.reason).toBe('upstream_unavailable');
    expect(err.data?.recovery?.hint).toMatch(/eCFR/);
  });
});

describe('a request budget reaches the caller', () => {
  /**
   * The failure shape the whole budget exists for: a peer that accepts the
   * connection and answers nothing. It ends only when something aborts it, so a
   * leg with no deadline of its own hangs here for as long as the peer lets it —
   * which is what the Regulations.gov leg used to do, once per retry.
   */
  function neverAnswers(request: Request): Promise<Response> {
    return new Promise((_, reject) => {
      onAbort(request.signal, reject);
    });
  }

  /** A peer that answers, eventually. Slow success, not failure. */
  function answersAfter(request: Request, ms: number, body: unknown): Promise<Response> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(Response.json(body)), ms);
      onAbort(request.signal, (reason) => {
        clearTimeout(timer);
        reject(reason);
      });
    });
  }

  /** Fires now when the signal has already aborted, which a listener never does. */
  function onAbort(signal: AbortSignal, reject: (reason: unknown) => void): void {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }

  const everyTool = [
    { name: 'regulations_search_rules', tool: searchRulesTool, input: { query: 'ozone' } },
    {
      name: 'regulations_get_document',
      tool: getDocumentTool,
      input: { document_number: '2025-14555' },
    },
    {
      name: 'regulations_browse_cfr',
      tool: browseCfrTool,
      input: { mode: 'structure' as const, title: 40 },
    },
    {
      name: 'regulations_browse_cfr (versions)',
      tool: browseCfrTool,
      input: { mode: 'versions' as const, title: 40, part: '141' },
    },
    {
      name: 'regulations_get_cfr_section',
      tool: getCfrSectionTool,
      input: { title: 40, part: '50', section: '50.1' },
    },
    { name: 'regulations_list_open_comments', tool: listOpenCommentsTool, input: {} },
    { name: 'regulations_list_public_inspection', tool: listPublicInspectionTool, input: {} },
    {
      name: 'regulations_search_dockets',
      tool: searchDocketsTool,
      input: { search_term: 'PFAS' },
    },
    {
      name: 'regulations_get_docket',
      tool: getDocketTool,
      input: { docket_id: 'EPA-HQ-OAR-2025-0194' },
    },
    {
      name: 'regulations_find_comments',
      tool: findCommentsTool,
      input: { docket_id: 'EPA-HQ-OAR-2025-0194' },
    },
  ];

  it('spends one budget across both upstream pages a straddling versions page reads', async () => {
    // Rows 990–1019 sit on two of eCFR's fixed 1,000-row pages. The first answers
    // slowly, inside one 20 s attempt; the second never does, and has only what
    // the first left.
    serveEverything((request) => {
      const page = new URL(request.url).searchParams.get('page');
      if (page === '1') {
        const rows = Array.from({ length: 1_000 }, (_, i) => ({
          date: '2018-01-15',
          amendment_date: '2018-01-15',
          issue_date: '2018-01-15',
          identifier: `52.${i + 1}`,
          name: `§ 52.${i + 1}   Heading.`,
          part: '52',
          removed: false,
          subpart: null,
          substantive: true,
          title: '40',
          type: 'section',
        }));
        return answersAfter(request, 15_000, {
          content_versions: rows,
          meta: { result_count: '1500', latest_amendment_date: '2018-01-15' },
        });
      }
      return neverAnswers(request);
    });
    const { result, elapsedMs } = await withoutWaiting(() =>
      runToolContract(browseCfrTool, {
        mode: 'versions',
        title: 40,
        part: '52',
        page: 34,
        per_page: 30,
      }),
    );
    const { error } = surfaces(result);
    const pages = http.calls.map((c) => new URL(c.request.url).searchParams.get('page'));

    expect(error.data?.reason).toBe('upstream_unavailable');
    expect(elapsedMs).toBeLessThanOrEqual(REQUEST_BUDGET_MS);
    expect(pages[0]).toBe('1');
    expect(pages.slice(1).every((p) => p === '2')).toBe(true);
    expect(pages.length).toBeGreaterThan(1);
  });

  for (const { name, tool, input } of everyTool) {
    it(`${name} answers inside the budget when the upstream never responds`, async () => {
      serveEverything(neverAnswers);
      const { result, elapsedMs } = await withoutWaiting(() => runToolContract(tool, input));
      const { error, text } = surfaces(result);

      // The point of the whole mechanism: an answer, not a client-side timeout
      // with nothing on the wire. 60s is the MCP SDK's default client request
      // timeout, which nothing here overrides.
      expect(elapsedMs).toBeLessThanOrEqual(REQUEST_BUDGET_MS);
      expect(error.code).toBe(-32000);
      expect(error.data?.reason).toBe('upstream_unavailable');
      expect(text).toMatch(/^Recovery: .+$/m);
    });
  }

  it('spends one budget across a tool’s whole chain of upstream calls', async () => {
    // regulations_get_docket reads the docket, then the documents filed in it.
    // Bounding those separately bounds nothing a caller can act on: a slow first
    // call plus a full retry budget on the second is 90s of per-call deadlines,
    // and the second call has to inherit what the first left behind.
    let served = 0;
    serveEverything((request) => {
      served += 1;
      return served === 1
        ? answersAfter(request, 30_000, { data: { attributes: { title: 'A docket' } } })
        : neverAnswers(request);
    });

    const { result, elapsedMs } = await withoutWaiting(() =>
      runToolContract(getDocketTool, { docket_id: 'EPA-HQ-OAR-2025-0194' }),
    );
    const { error } = surfaces(result);

    expect(error.data?.reason).toBe('upstream_unavailable');
    expect(elapsedMs).toBeLessThanOrEqual(REQUEST_BUDGET_MS);
    // The second call inherited the 15s the first left, rather than opening a
    // four-attempt budget of its own — which would put five requests on the wire
    // and the answer past a minute.
    expect(http.calls.length).toBeLessThan(5);
  });

  it('answers a section cite that resolves nowhere inside the budget, at the slow versioner speed', async () => {
    // Resolving "141.61(c)(1)(ii)" can cost four /full/ lookups. The versioner
    // answers each in ~0.2 s or ~5 s; at the slow speed every time, the whole
    // ladder plus the titles read still has to land inside one budget.
    http.route(
      {
        match: /versioner\/v1\/titles\.json/,
        respond: () =>
          Response.json({
            meta: { date: '2026-09-18' },
            titles: [
              { number: 40, latest_issue_date: '2026-09-17', up_to_date_as_of: '2026-09-18' },
            ],
          }),
      },
      {
        match: /versioner\/v1\/full\//,
        respond: (request) =>
          new Promise<Response>((resolve, reject) => {
            const timer = setTimeout(
              () =>
                resolve(new Response('{"error":"No matching content found."}', { status: 404 })),
              5_000,
            );
            onAbort(request.signal, (reason) => {
              clearTimeout(timer);
              reject(reason);
            });
          }),
      },
    );

    const { result, elapsedMs } = await withoutWaiting(() =>
      runToolContract(getCfrSectionTool, { title: 40, part: '141', section: '141.61(c)(1)(ii)' }),
    );
    const { error } = surfaces(result);
    const lookups = http.calls.filter((c) => c.request.url.includes('/full/'));

    expect(error.data?.reason).toBe('not_found');
    expect(lookups).toHaveLength(4);
    expect(elapsedMs).toBeLessThanOrEqual(REQUEST_BUDGET_MS);
  });

  const perAttemptDeadline = [
    { name: 'regulations_search_rules', tool: searchRulesTool, input: { query: 'ozone' } },
    {
      name: 'regulations_get_docket',
      tool: getDocketTool,
      input: { docket_id: 'EPA-HQ-OAR-2025-0194' },
    },
  ];

  for (const { name, tool, input } of perAttemptDeadline) {
    it(`${name} retries a hung upstream instead of spending the budget on one attempt`, async () => {
      // The budget alone would answer in time with a single attempt that never
      // ends, and that is not the same server: a deadline is exactly the failure
      // a retry exists for. Each leg's own 15s deadline fits inside the budget
      // three times over, so a hung peer is retried before the budget runs out.
      serveEverything(neverAnswers);
      const { result } = await withoutWaiting(() => runToolContract(tool, input));

      expect(surfaces(result).error.data?.reason).toBe('upstream_unavailable');
      expect(http.calls.length).toBeGreaterThan(1);
    });
  }

  it('does not read a caller-cancelled Federal Register request as an upstream failure', async () => {
    // The counterpart to the Regulations.gov case above, on the leg whose abort
    // is named by fetchWithTimeout rather than by the framework's classifier —
    // the codes differ, and neither may collapse into the deadline's answer.
    // Here the handler unwinds with the request's signal already fired, which
    // the framework resolves to RequestCancelled whatever the leg threw.
    const controller = new AbortController();
    controller.abort();
    serveEverything(neverAnswers);

    const { error } = surfaces(
      await runToolContract(
        searchRulesTool,
        { query: 'ozone' },
        { context: { signal: controller.signal } },
      ),
    );

    expect(error.data?.reason).toBeUndefined();
    expect(error.code).toBe(-32011);
  });
});

describe('not_found reaches the caller', () => {
  it('names the Federal Register document that does not exist', async () => {
    serveEverything(() => new Response('{"errors":["not found"]}', { status: 404 }));
    const { error, text } = surfaces(
      await runToolContract(getDocumentTool, { document_number: '2025-14555' }),
    );

    expect(error.code).toBe(-32001);
    expect(error.data?.reason).toBe('not_found');
    expect(text).toMatch(/Recovery: Verify the number via regulations_search_rules/);
  });

  it('carries the same reason through the document resource', async () => {
    serveEverything(() => new Response('{"errors":["not found"]}', { status: 404 }));
    const err = await readResourceError(documentResource, 'regulations://document/2025-14555');

    expect(err.code).toBe(-32001);
    expect(err.data?.reason).toBe('not_found');
    expect(err.data?.recovery?.hint).toMatch(/regulations_search_rules/);
  });

  it('names an FR number no Regulations.gov document carries, after one exact-match lookup', async () => {
    // Live: `filter[frDocNum]=2025-02345` (Executive Order 14192) answers zero hits.
    serveEverything(() => Response.json({ data: [], meta: { totalElements: 0 } }));
    const { error, text } = surfaces(
      await runToolContract(findCommentsTool, { fr_document_number: '2025-02345' }),
    );

    expect(error.code).toBe(-32001);
    expect(error.data?.reason).toBe('not_found');
    expect(error.message).toContain('2025-02345');
    expect(text).toMatch(/^Recovery: .+$/m);
    expect(http.calls).toHaveLength(1);
    expect(new URL(http.calls[0]!.request.url).searchParams.get('filter[frDocNum]')).toBe(
      '2025-02345',
    );
  });

  it('names a Regulations.gov document ID that does not exist, and lists nothing', async () => {
    // Live: GET /v4/documents/EPA-HQ-OW-2022-0114-9999999 is a 404 with this body.
    serveEverything(() =>
      Response.json(
        {
          errors: [
            { status: '404', title: 'The document with the specified ID could not be found.' },
          ],
        },
        { status: 404 },
      ),
    );
    const { error, text } = surfaces(
      await runToolContract(findCommentsTool, {
        document_object_id: 'EPA-HQ-OW-2022-0114-9999999',
      }),
    );

    expect(error.code).toBe(-32001);
    expect(error.data?.reason).toBe('not_found');
    expect(error.message).toContain('EPA-HQ-OW-2022-0114-9999999');
    expect(text).toMatch(/^Recovery: .+$/m);
    expect(http.calls).toHaveLength(1);
  });

  describe('regulations_find_comments checks a docket that lists no comments', () => {
    /**
     * The live shapes: `filter[docketId]` answers any docket ID with HTTP 200,
     * zero comments for one Regulations.gov does not hold, and `/dockets/{id}`
     * answers 404 for a docket that does not exist.
     */
    function serveDocketComments(totalElements: number, docketExists: boolean): void {
      serveEverything((request) => {
        const { pathname } = new URL(request.url);
        if (pathname === '/v4/comments') {
          return Response.json({ data: [], meta: { totalElements } });
        }
        if (pathname.startsWith('/v4/dockets/')) {
          return docketExists
            ? Response.json({ data: { id: pathname.slice(12), type: 'dockets', attributes: {} } })
            : Response.json(
                {
                  errors: [
                    {
                      status: '404',
                      title: 'The docket with the specified ID could not be found.',
                    },
                  ],
                },
                { status: 404 },
              );
        }
        return new Response('unexpected', { status: 500 });
      });
    }

    const paths = () => http.calls.map((c) => new URL(c.request.url).pathname);

    it('answers not_found naming a docket Regulations.gov does not hold, after one docket lookup', async () => {
      serveDocketComments(0, false);
      const { error, text } = surfaces(
        await runToolContract(findCommentsTool, { docket_id: 'reg-101355-26' }),
      );

      expect(error.code).toBe(-32001);
      expect(error.data?.reason).toBe('not_found');
      expect(error.message).toContain('REG-101355-26');
      expect(text).toMatch(/^Recovery: .*regulationsGovDocketId.*docketId/m);
      expect(paths()).toEqual(['/v4/comments', '/v4/dockets/REG-101355-26']);
    });

    it('keeps an existing docket with no comments a success, after one docket lookup', async () => {
      serveDocketComments(0, true);
      const result = await runToolContract(findCommentsTool, { docket_id: 'WHD_FRDOC_0001' });

      expect(result.isError).toBeFalsy();
      expect((result.structuredContent as { totalCount?: number }).totalCount).toBe(0);
      expect(paths()).toEqual(['/v4/comments', '/v4/dockets/WHD_FRDOC_0001']);
    });

    it('sends no docket lookup for a docket that lists comments', async () => {
      serveDocketComments(1629, true);
      const result = await runToolContract(findCommentsTool, { docket_id: 'EPA-HQ-OW-2022-0114' });

      expect(result.isError).toBeFalsy();
      expect(paths()).toEqual(['/v4/comments']);
    });
  });
});

describe('conflicting_title reaches the caller', () => {
  it('refuses a cite naming another title on the read tool, before any request', async () => {
    serveEverything(() => new Response('unexpected', { status: 500 }));
    const { error, text } = surfaces(
      await runToolContract(getCfrSectionTool, {
        title: 40,
        part: '141',
        section: '21 CFR 141.61',
      }),
    );

    expect(error.code).toBe(-32007);
    expect(error.data?.reason).toBe('conflicting_title');
    expect(error.message).toContain('21');
    expect(error.message).toContain('40');
    expect(text).toMatch(/Recovery: Set title to the title the cite names/);
    expect(http.calls).toHaveLength(0);
  });

  it('refuses the same cite in browse versions mode, before any request', async () => {
    serveEverything(() => new Response('unexpected', { status: 500 }));
    const { error, text } = surfaces(
      await runToolContract(browseCfrTool, {
        mode: 'versions',
        title: 40,
        part: '141',
        section: '21 CFR 141.61',
      }),
    );

    expect(error.code).toBe(-32007);
    expect(error.data?.reason).toBe('conflicting_title');
    expect(text).toMatch(/Recovery: Set title to the title the cite names/);
    expect(http.calls).toHaveLength(0);
  });

  it('carries the same reason through the cfr-section resource', async () => {
    serveEverything(() => new Response('unexpected', { status: 500 }));
    const err = await readResourceError(
      cfrSectionResource,
      `regulations://cfr/40/141/${encodeURIComponent('21 CFR 141.61')}`,
    );

    expect(err.code).toBe(-32007);
    expect(err.data?.reason).toBe('conflicting_title');
    expect(err.data?.recovery?.hint).toMatch(/Put the title the cite names/);
    expect(http.calls).toHaveLength(0);
  });
});

describe('regulations_find_comments filter validation never reaches Regulations.gov', () => {
  it.each([{ cursor: 'wrong' }, { cursor: '*', page: 2 }, { cursor: '*', page: 41 }])(
    'rejects %j before document resolution',
    async (input) => {
      const { error, text } = surfaces(
        await runToolContract(findCommentsTool, {
          fr_document_number: '2023-05471',
          ...input,
        }),
      );
      expect(error.data?.reason).toBe('invalid_cursor');
      expect(error.data?.recovery).toMatchObject({ hint: expect.stringContaining('cursor') });
      expect(text).toContain('Recovery:');
      expect(text).toContain('invalid_cursor');
      expect(http.calls).toHaveLength(0);
    },
  );

  it('answers an inverted posted-date window with date_range_inverted', async () => {
    serveEverything(() => Response.json({ data: [], meta: { totalElements: 0 } }));
    const { error, text } = surfaces(
      await runToolContract(findCommentsTool, {
        docket_id: 'EPA-HQ-OAR-2021-0317',
        posted_after: '2023-03-01',
        posted_before: '2023-01-01',
      }),
    );

    expect(error.code).toBe(-32007);
    expect(error.data?.reason).toBe('date_range_inverted');
    expect(text).toMatch(/^Recovery: Swap the two dates/m);
    expect(http.calls).toHaveLength(0);
  });

  it('answers a filter on detail mode with filter_requires_list_mode', async () => {
    serveEverything(() => Response.json({ data: {} }));
    const { error, text } = surfaces(
      await runToolContract(findCommentsTool, {
        comment_id: 'EPA-HQ-OW-2022-0114-1835',
        search_term: 'PFOA',
      }),
    );

    expect(error.code).toBe(-32007);
    expect(error.data?.reason).toBe('filter_requires_list_mode');
    expect(text).toMatch(/^Recovery: Drop the filters/m);
    expect(http.calls).toHaveLength(0);
  });
});

describe('regulations_get_docket target rules never reach Regulations.gov', () => {
  const cases = [
    { reason: 'target_required', input: {}, recovery: /^Recovery: Provide docket_id/m },
    {
      reason: 'multiple_targets',
      input: { docket_id: 'EPA-HQ-OW-2022-0114', document_id: 'EPA-HQ-OW-2022-0114-3084' },
      recovery: /^Recovery: Keep one/m,
    },
    {
      reason: 'filter_requires_list_mode',
      input: { document_id: 'EPA-HQ-OW-2022-0114-3084', search_term: 'economic analysis' },
      recovery: /^Recovery: Drop the filters/m,
    },
  ];

  for (const { reason, input, recovery } of cases) {
    it(`answers ${JSON.stringify(input)} with ${reason}`, async () => {
      serveEverything(() => Response.json({ data: {} }));
      const { error, text } = surfaces(await runToolContract(getDocketTool, input));

      expect(error.code).toBe(-32007);
      expect(error.data?.reason).toBe(reason);
      expect(text).toMatch(recovery);
      expect(http.calls).toHaveLength(0);
    });
  }
});

describe('regulations_get_docket document detail', () => {
  it('names a document ID that does not exist, after one lookup', async () => {
    // Live: GET /v4/documents/EPA-HQ-OW-2022-0114-9999999 is a 404 with this body.
    serveEverything(() =>
      Response.json(
        {
          errors: [
            { status: '404', title: 'The document with the specified ID could not be found.' },
          ],
        },
        { status: 404 },
      ),
    );
    const { error, text } = surfaces(
      await runToolContract(getDocketTool, { document_id: 'epa-hq-ow-2022-0114-9999999' }),
    );

    expect(error.code).toBe(-32001);
    expect(error.data?.reason).toBe('not_found');
    expect(error.message).toContain('EPA-HQ-OW-2022-0114-9999999');
    expect(text).toMatch(/^Recovery: .*document ID/m);
    expect(http.calls.map((c) => new URL(c.request.url).pathname)).toEqual([
      '/v4/documents/EPA-HQ-OW-2022-0114-9999999',
    ]);
  });

  it('answers a 5xx with upstream_unavailable and its hint', async () => {
    serveEverything(unavailable);
    const { error, text } = surfaces(
      await runToolContract(getDocketTool, { document_id: 'EPA-HQ-OW-2022-0114-3084' }),
    );

    expect(error.code).toBe(-32000);
    expect(error.data?.reason).toBe('upstream_unavailable');
    expect(text).toMatch(/^Recovery: .+$/m);
  });
});

describe('regulations_search_rules date validation never reaches the Federal Register', () => {
  it('answers an inverted publication window with date_range_inverted', async () => {
    serveEverything(() => Response.json({ count: 0, results: [] }));
    const { error, text } = surfaces(
      await runToolContract(searchRulesTool, {
        query: 'PFAS',
        published_after: '2025-01-01',
        published_before: '2024-01-01',
      }),
    );

    expect(error.code).toBe(-32007);
    expect(error.data?.reason).toBe('date_range_inverted');
    expect(error.message).toMatch(/published_after.+published_before/);
    expect(text).toMatch(/^Recovery: Swap the two dates/m);
    expect(http.calls).toHaveLength(0);
  });
});

describe('a page past the Regulations.gov ceiling never reaches Regulations.gov', () => {
  const cases = [
    { tool: getDocketTool, input: { docket_id: 'EPA-HQ-OW-2022-0114', page: 41 } },
    { tool: findCommentsTool, input: { docket_id: 'EPA-HQ-OW-2022-0114', page: 41 } },
  ];

  for (const { tool, input } of cases) {
    it(`${tool.name} rejects page 41 at the schema`, async () => {
      serveEverything(() => Response.json({ data: [], meta: { totalElements: 0 } }));
      const { error } = surfaces(await runToolContract(tool, input));

      expect(error.code).toBe(-32602);
      expect(error.message).toMatch(/page/);
      expect(http.calls).toHaveLength(0);
    });
  }
});

describe('regulations_find_comments cursor failures', () => {
  it.each([
    [{ errors: [{ title: 'Invalid ID: private response' }] }, 'not_found'],
    [{ errors: [null] }, 'cursor_unavailable'],
    [null, 'cursor_unavailable'],
  ] as const)('handles a cursor 400 with body %j', async (body, reason) => {
    serveEverything(() => Response.json(body, { status: 400 }));
    const { result } = await withoutWaiting(() =>
      runToolContract(findCommentsTool, { docket_id: 'EPA', cursor: '*' }),
    );
    expect(surfaces(result).error.data?.reason).toBe(reason);
    expect(JSON.stringify(result)).not.toContain('private response');
    expect(http.calls).toHaveLength(1);
  });

  it.each([
    [400, 'cursor_unavailable'],
    [200, 'cursor_unavailable'],
    [401, 'auth_required'],
    [403, 'auth_required'],
    [429, 'rate_limited'],
    [503, 'upstream_unavailable'],
  ] as const)('maps %i without disclosing the response', async (status, reason) => {
    serveEverything(() =>
      Response.json(
        { errors: [{ title: 'private response' }] },
        {
          status,
          headers: { 'retry-after': '120' },
        },
      ),
    );
    const result = await runToolContract(findCommentsTool, { docket_id: 'EPA', cursor: '*' });
    const { error, text } = surfaces(result);
    expect(error.data?.reason).toBe(reason);
    expect(text).toContain(reason);
    expect(text).toContain('Recovery:');
    expect(JSON.stringify(result)).not.toMatch(/private response|test-key/);
    expect(http.calls).toHaveLength(1);
  });
});

describe('a Federal Register 400 without a field report', () => {
  const cases = [
    { name: 'regulations_search_rules', tool: searchRulesTool, input: { query: 'ozone' } },
    { name: 'regulations_list_open_comments', tool: listOpenCommentsTool, input: {} },
  ];

  for (const { name, tool, input } of cases) {
    it(`${name} keeps the framework's classification when the body names no field`, async () => {
      serveEverything(() => new Response('Bad Request', { status: 400 }));
      const { error } = surfaces(await runToolContract(tool, input));

      expect(error.code).toBe(-32602);
      expect(error.message).toMatch(/Status: 400/);
      expect(error.data?.reason).toBeUndefined();
      // A 400 is an answer, not a transport failure — one request, no retry.
      expect(http.calls).toHaveLength(1);
    });
  }
});

describe('invalid_filter reaches the caller', () => {
  /** A Federal Register 400 exactly as it is served (probed live). */
  function rejected(errors: Record<string, unknown>): Response {
    return Response.json({ errors }, { status: 400 });
  }

  /** Everything a client can read, as one string. */
  function everything(error: McpError, text: string): string {
    return `${error.message} ${JSON.stringify(error.data)} ${text}`;
  }

  const agencyCases = [
    {
      name: 'regulations_search_rules',
      tool: searchRulesTool,
      input: { agencies: ['Environmental Protection Agency'] },
    },
    {
      name: 'regulations_list_open_comments',
      tool: listOpenCommentsTool,
      input: { agencies: ['EPA'] },
    },
  ];

  for (const { name, tool, input } of agencyCases) {
    it(`${name} names the agencies parameter and how to find a slug`, async () => {
      serveEverything(() => rejected({ agencies: 'invalid value' }));
      const { error, text } = surfaces(await runToolContract(tool, input));

      expect(error.code).toBe(-32007);
      expect(error.data?.reason).toBe('invalid_filter');
      expect(error.message).toMatch(/`agencies`/);
      const hint = String((error.data?.recovery as { hint?: string })?.hint);
      expect(hint).toMatch(/kebab-case/);
      expect(hint).toMatch(/environmental-protection-agency/);
      expect(hint).toMatch(/agencies\[\]\.slug/);
      expect(text).toMatch(/^Recovery: .+$/m);
      // The upstream's own payload stays out of every surface.
      expect(everything(error, text)).not.toContain('{"errors"');
      expect(error.data).not.toHaveProperty('body');
      // A rejected filter is an answer; retrying it returns the same 400.
      expect(
        http.calls.filter(({ request }) =>
          new URL(request.url).pathname.endsWith('/documents.json'),
        ),
      ).toHaveLength(1);
    });
  }

  it('maps publication_date to the date parameter the caller set', async () => {
    serveEverything(() => rejected({ publication_date: 'Publication Date is not a valid date.' }));
    const { error } = surfaces(
      await runToolContract(searchRulesTool, { published_before: '2025-06-30' }),
    );

    expect(error.data?.reason).toBe('invalid_filter');
    expect(error.message).toMatch(/`published_before`/);
    expect(error.message).not.toMatch(/published_after|publication_date/);
    expect(error.message).toMatch(/Publication Date is not a valid date\./);
  });

  it('names both date parameters when both were set', async () => {
    serveEverything(() => rejected({ publication_date: 'Publication Date is not a valid date.' }));
    const { error } = surfaces(
      await runToolContract(searchRulesTool, {
        published_after: '2025-01-01',
        published_before: '2025-06-30',
      }),
    );

    expect(error.message).toMatch(/`published_after`/);
    expect(error.message).toMatch(/`published_before`/);
  });

  it('names every field one rejection reports', async () => {
    // Probed live: a bad agency and a bad date come back in one body.
    serveEverything(() =>
      rejected({
        publication_date: 'Publication Date is not a valid date.',
        agencies: 'invalid value',
      }),
    );
    const { error } = surfaces(
      await runToolContract(searchRulesTool, {
        agencies: ['EPA'],
        published_after: '2025-01-01',
      }),
    );

    expect(error.data?.reason).toBe('invalid_filter');
    expect(error.message).toMatch(/`published_after`/);
    expect(error.message).toMatch(/`agencies`/);
    const hint = String((error.data?.recovery as { hint?: string })?.hint);
    expect(hint).toMatch(/agencies\[\]\.slug/);
    expect(hint).toMatch(/YYYY-MM-DD/);
  });

  it('punctuates agency suggestions without doubling an existing period', async () => {
    const stub = {} as AppConfig & StorageService;
    const catalog = [
      {
        slug: 'land-management-bureau',
        name: 'Land Management Bureau',
        short_name: 'BLM',
        parent_id: 253,
      },
      {
        slug: 'alcohol-and-tobacco-tax-and-trade-bureau',
        name: 'Alcohol and Tobacco Tax and Trade Bureau',
        short_name: 'TTB',
        parent_id: 497,
      },
    ];
    const serveRejection = (errors: Record<string, unknown>) => {
      initFederalRegisterService(stub, stub);
      http.reset();
      http.route(
        { match: /\/agencies\.json$/, respond: () => Response.json(catalog) },
        { match: /\/documents\.json/, respond: () => rejected(errors) },
      );
    };

    try {
      // Single rejected agencies field without trailing period gets one period before Related agencies.
      serveRejection({ agencies: 'invalid value' });
      const single = surfaces(
        await runToolContract(searchRulesTool, { agencies: ['Bureau of Land Management'] }),
      );
      expect(single.error.message).toBe(
        'The Federal Register rejected the request — `agencies`: invalid value. Related agencies: Land Management Bureau (land-management-bureau).',
      );
      expect(single.text).toContain(
        'invalid value. Related agencies: Land Management Bureau (land-management-bureau).',
      );

      // Combined rejection ending with a period does not emit "..".
      serveRejection({
        agencies: 'invalid value',
        publication_date: 'Publication Date is not a valid date.',
      });
      const combined = surfaces(
        await runToolContract(searchRulesTool, {
          agencies: ['Bureau of Land Management'],
          published_after: '2025-01-01',
        }),
      );
      expect(combined.error.message).toBe(
        'The Federal Register rejected the request — `agencies`: invalid value; `published_after`: Publication Date is not a valid date. Related agencies: Land Management Bureau (land-management-bureau).',
      );
      expect(combined.error.message).not.toContain('..');

      // Generic-only agency emits no suggestions and no stray period.
      serveRejection({ agencies: 'invalid value' });
      const generic = surfaces(
        await runToolContract(searchRulesTool, { agencies: ['National Bureau'] }),
      );
      expect(generic.error.message).toBe(
        'The Federal Register rejected the request — `agencies`: invalid value',
      );
    } finally {
      initFederalRegisterService(stub, stub);
    }
  });

  it('maps comment_date to closing_before on the open-comment window', async () => {
    serveEverything(() => rejected({ comment_date: 'Comment Close Date is not a valid date.' }));
    const { error, text } = surfaces(
      await runToolContract(listOpenCommentsTool, { closing_before: '2026-10-01' }),
    );

    expect(error.code).toBe(-32007);
    expect(error.data?.reason).toBe('invalid_filter');
    expect(error.message).toMatch(/`closing_before`/);
    expect(error.message).not.toMatch(/comment_date/);
    expect(text).toMatch(/^Recovery: .+YYYY-MM-DD.+$/m);
  });

  it('names cfr_part when the Federal Register rejects a part it cannot filter on', async () => {
    // Probed live: title 14 part "1203a" answers exactly this 400.
    serveEverything(() =>
      rejected({ cfr: 'CFR part must be an integer or a range (eg "1" or "1-200")' }),
    );
    const { error, text } = surfaces(
      await runToolContract(searchRulesTool, { cfr_title: 14, cfr_part: '1203a' }),
    );

    expect(error.code).toBe(-32007);
    expect(error.data?.reason).toBe('invalid_filter');
    expect(error.message).toMatch(/`cfr_part`: CFR part must be an integer or a range/);
    expect(error.message).not.toMatch(/`cfr`|cfr_title/);
    expect(error.data?.parameters).toEqual(['cfr_part']);
    expect(text).toMatch(/^Recovery: .*cfr_part.+$/m);
    expect(http.calls).toHaveLength(1);
  });

  it.each([
    ['regulation_id_number', 'rin', { rin: '2040-AG18' }],
    ['docket_id', 'docket_id', { docket_id: 'EPA-HQ-OW-2022-0114' }],
    ['cfr', 'cfr_title', { cfr_title: 40 }],
    ['executive_order_numbers', 'executive_order_number', { executive_order_number: 14192 }],
    [
      'presidential_document_type',
      'presidential_document_type',
      { presidential_document_type: ['executive_order'] },
    ],
    ['president', 'president', { president: 'donald-trump' }],
    ['signing_date', 'signed_before', { signed_before: '2025-01-31' }],
    ['significant', 'significant', { type: ['RULE'], significant: true }],
    ['effective_date', 'effective_after', { effective_after: '2026-11-01' }],
  ])(
    'maps a rejected %s to the %s parameter',
    async (field, parameter, input: Record<string, unknown>) => {
      serveEverything(() => rejected({ [field]: 'invalid value' }));
      const { error } = surfaces(await runToolContract(searchRulesTool, input));

      expect(error.data?.reason).toBe('invalid_filter');
      expect(error.data?.parameters).toEqual([parameter]);
      expect(error.message).toContain(`\`${parameter}\`: invalid value`);
    },
  );

  it('answers an unknown president slug with the slugs the filter takes', async () => {
    // Probed live: an unknown identifier answers exactly this 400.
    serveEverything(() =>
      rejected({ president: "'joseph-r-biden' is not a valid president identifier" }),
    );
    const { error, text } = surfaces(
      await runToolContract(searchRulesTool, { president: 'joseph-r-biden' }),
    );

    expect(error.code).toBe(-32007);
    expect(error.data?.reason).toBe('invalid_filter');
    expect(error.message).toContain(
      "`president`: 'joseph-r-biden' is not a valid president identifier",
    );
    expect(text).toMatch(/^Recovery: .*joe-biden.*presidential\.president\.slug.*$/m);
    expect(new URL(http.calls[0]!.request.url).searchParams.get('conditions[president]')).toBe(
      'joseph-r-biden',
    );
    expect(http.calls).toHaveLength(1);
  });

  it('names both signing bounds and the date hint when both were set', async () => {
    serveEverything(() => rejected({ signing_date: 'Signing Date is not a valid date.' }));
    const { error } = surfaces(
      await runToolContract(searchRulesTool, {
        signed_after: '2025-01-20',
        signed_before: '2025-01-31',
      }),
    );

    expect(error.data?.parameters).toEqual(['signed_after', 'signed_before']);
    expect(String((error.data?.recovery as { hint?: string })?.hint)).toMatch(/YYYY-MM-DD/);
  });

  it('reads the array form of a field report too', async () => {
    serveEverything(() => rejected({ agencies: ['invalid value'] }));
    const { error } = surfaces(await runToolContract(searchRulesTool, { agencies: ['EPA'] }));

    expect(error.data?.reason).toBe('invalid_filter');
    expect(error.message).toMatch(/`agencies`: invalid value/);
  });

  it('names a field it has no parameter for as the Federal Register spells it', async () => {
    serveEverything(() => rejected({ something_new: 'is not supported' }));
    const { error } = surfaces(await runToolContract(searchRulesTool, { query: 'ozone' }));

    expect(error.data?.reason).toBe('invalid_filter');
    expect(error.message).toMatch(/`something_new`: is not supported/);
  });

  it('keeps the framework’s classification for an empty field report', async () => {
    serveEverything(() => rejected({}));
    const { error } = surfaces(await runToolContract(searchRulesTool, { query: 'ozone' }));

    expect(error.code).toBe(-32602);
    expect(error.data?.reason).toBeUndefined();
  });

  it.each(['constructor', '__proto__', 'toString'])(
    'handles an unknown field named %s as data',
    async (field) => {
      serveEverything(() => rejected({ [field]: 'unrecognized' }));
      const { error, text } = surfaces(await runToolContract(searchRulesTool, { query: 'ozone' }));
      expect(error.code).toBe(-32007);
      expect(error.data?.reason).toBe('invalid_filter');
      expect(error.data?.parameters).toEqual([field]);
      expect(markdownText(text)).toContain(field);
      expect(text).toContain('Correct or drop the named parameter and retry.');
    },
  );

  it.each(['register', 'ecfr'])(
    'preserves the %s 400 classification for a null response',
    async (source) => {
      http.route({
        match: /titles\.json/,
        respond: () =>
          Response.json({
            meta: { date: '2026-08-06' },
            titles: [{ number: 40, name: 'Environment' }],
          }),
      });
      serveEverything(() => Response.json(null, { status: 400 }));
      const result =
        source === 'register'
          ? await runToolContract(searchRulesTool, { query: 'ozone' })
          : await runToolContract(browseCfrTool, {
              mode: 'search',
              query: 'ozone',
              title: 40,
              date: '2026-07-01',
            });
      const { error, text } = surfaces(result);
      expect(error.code).toBe(-32602);
      expect(error.data?.reason).toBeUndefined();
      expect(text).not.toContain('Internal error');
      expect(
        http.calls.some((c) =>
          c.request.url.includes(source === 'register' ? '/documents.json' : '/search/v1/results'),
        ),
      ).toBe(true);
    },
  );

  it('keeps the framework’s classification for a list of errors naming no field', async () => {
    // The shape the Federal Register uses for a 404 body: nothing to map.
    serveEverything(() => Response.json({ errors: ['bad request'] }, { status: 400 }));
    const { error } = surfaces(await runToolContract(searchRulesTool, { query: 'ozone' }));

    expect(error.code).toBe(-32602);
    expect(error.data?.reason).toBeUndefined();
  });
});

describe('a calendar-invalid date never reaches the Federal Register', () => {
  const cases = [
    { tool: searchRulesTool, input: { published_after: '2025-13-45' } },
    { tool: searchRulesTool, input: { published_before: '2025-02-30' } },
    { tool: searchRulesTool, input: { signed_after: '2025-02-30' } },
    { tool: searchRulesTool, input: { effective_before: '2026-02-30' } },
    { tool: listOpenCommentsTool, input: { closing_before: '2026-02-30' } },
  ];

  for (const { tool, input } of cases) {
    it(`${tool.name} rejects ${JSON.stringify(input)} at the schema`, async () => {
      serveEverything(() => Response.json({ count: 0, results: [] }));
      const { error } = surfaces(await runToolContract(tool, input));

      expect(error.code).toBe(-32602);
      expect(error.data?.reason).toBe('invalid_arguments');
      expect(http.calls).toHaveLength(0);
    });
  }
});

describe('auth_required reaches the caller', () => {
  const keyedCases = [
    {
      name: 'regulations_search_dockets',
      tool: searchDocketsTool,
      input: { search_term: 'PFAS' },
    },
    {
      name: 'regulations_get_docket',
      tool: getDocketTool,
      input: { docket_id: 'EPA-HQ-OAR-2025-0194' },
    },
    {
      name: 'regulations_find_comments',
      tool: findCommentsTool,
      input: { docket_id: 'EPA-HQ-OAR-2025-0194' },
    },
    {
      name: 'regulations_find_comments (detail mode)',
      tool: findCommentsTool,
      input: { comment_id: 'EPA-HQ-OAR-2025-0194-31102' },
    },
    {
      name: 'regulations_get_docket (detail mode)',
      tool: getDocketTool,
      input: { document_id: 'EPA-HQ-OW-2022-0114-3084' },
    },
  ];

  /**
   * Confirmed live: api.data.gov answers a key it will not accept with 403 and
   * an `API_KEY_INVALID` body, and the same for a request carrying no key at all
   * (`API_KEY_MISSING`). 401 is reserved for the same class.
   */
  function rejectedKey(status: number): Response {
    return Response.json(
      { error: { code: 'API_KEY_INVALID', message: 'An invalid api_key was supplied.' } },
      { status },
    );
  }

  for (const { name, tool, input } of keyedCases) {
    for (const status of [401, 403]) {
      it(`${name} reads a ${status} as the same failure as a missing key`, async () => {
        // A key that is set but rejected is the missing-key problem one step on,
        // and the declared recovery — set a working key — is the answer to both.
        // It used to arrive as a bare Forbidden with nothing to switch on, for
        // the case the recovery was written for.
        serveEverything(() => rejectedKey(status));
        const { error, text } = surfaces(await runToolContract(tool, input));

        expect(error.code).toBe(-32006);
        expect(error.data?.reason).toBe('auth_required');
        expect(String((error.data?.recovery as { hint?: string })?.hint)).toMatch(
          /REGULATIONS_GOV_API_KEY/,
        );
        expect(text).toMatch(/^Recovery: .+$/m);
        // Neither the key the upstream rejected nor the body it answered with
        // rides back out: a rejected-credential response is the one place an
        // upstream echoes what it was sent.
        const serialized = `${error.message} ${JSON.stringify(error.data)}`;
        expect(serialized).not.toContain('test-key');
        expect(serialized).not.toContain('An invalid api_key was supplied.');
      });
    }
  }

  it('says which of the two states it is', async () => {
    // Both raise auth_required; only the message separates "no key configured"
    // from "the configured key was rejected", and the contract's `when` covers
    // both, so neither branch may fall back to it.
    serveEverything(() => rejectedKey(403));
    const { error } = surfaces(
      await runToolContract(getDocketTool, { docket_id: 'EPA-HQ-OAR-2025-0194' }),
    );

    expect(error.message).toMatch(/rejected the configured API key/);
    expect(error.message).not.toMatch(/not configured/);
  });
});

describe('HTTP 429 reaches the caller', () => {
  for (const { tool, input } of [
    { tool: searchRulesTool, input: { query: 'ozone' } },
    { tool: browseCfrTool, input: { mode: 'structure' as const, title: 40 } },
  ]) {
    it(`${tool.name} reports the wait in whole seconds on both surfaces`, async () => {
      serveEverything(() => new Response(null, { status: 429, headers: { 'retry-after': '120' } }));
      const { error, text } = surfaces(await runToolContract(tool, input));
      expect(error.code).toBe(-32003);
      expect(error.data?.retryAfter).toBe(120);
      expect(text).toContain('retry after 120 s');
    });
  }

  /** The shape api.data.gov answers with once the hourly per-key limit is spent. */
  function overLimit(headers: Record<string, string> = {}): Response {
    return Response.json(
      { error: { code: 'OVER_RATE_LIMIT', message: 'rate limit exceeded' } },
      { status: 429, headers },
    );
  }

  const keyedCases = [
    {
      name: 'regulations_search_dockets',
      tool: searchDocketsTool,
      input: { search_term: 'PFAS' },
    },
    {
      name: 'regulations_get_docket',
      tool: getDocketTool,
      input: { docket_id: 'EPA-HQ-OAR-2025-0194' },
    },
    {
      name: 'regulations_find_comments',
      tool: findCommentsTool,
      input: { docket_id: 'EPA-HQ-OAR-2025-0194' },
    },
  ];

  for (const { name, tool, input } of keyedCases) {
    it(`${name} carries the declared hint, not just the reason`, async () => {
      serveEverything(() => overLimit({ 'retry-after': '120' }));
      const { error, text } = surfaces(await runToolContract(tool, input));

      expect(error.code).toBe(-32003);
      expect(error.data?.reason).toBe('rate_limited');
      // The tool's own declared hint, plus the wait the upstream asked for —
      // content[] readers see the Recovery line and nothing else, so the number
      // has to be in it rather than only in data.retryAfter.
      expect(String((error.data?.recovery as { hint?: string })?.hint)).toMatch(
        /hourly limit.*120s/,
      );
      expect(text).toMatch(/^Recovery: .+120s\.$/m);
      expect(error.data?.retryAfter).toBe('120');
    });
  }

  it('falls back to the declared hint alone when no wait was given', async () => {
    serveEverything(() => overLimit());
    const { error, text } = surfaces(
      await runToolContract(getDocketTool, { docket_id: 'EPA-HQ-OAR-2025-0194' }),
    );

    expect(error.data?.reason).toBe('rate_limited');
    expect(String((error.data?.recovery as { hint?: string })?.hint)).toBe(
      'Wait and retry — the per-key hourly limit was hit.',
    );
    expect(text).toMatch(/^Recovery: .+$/m);
  });

  it('tells the caller the failure is retryable without retrying upstream', async () => {
    // Both tools declare rate_limited retryable: the framework forwards that
    // entry's retryable flag onto the service throw for the client's backoff,
    // while the server's decision not to retry-storm the shared key stays in
    // the retry predicate.
    serveEverything(() => overLimit());
    const { error, text } = surfaces(
      await runToolContract(getDocketTool, { docket_id: 'EPA-HQ-OAR-2025-0194' }),
    );

    expect(error.data?.retryable).toBe(true);
    expect(text).toContain('(reason rate_limited · retryable)');
    // Still not retried: one upstream call, no retry storm on a spent key.
    expect(http.calls).toHaveLength(1);
  });
});

describe('title_not_found reaches the caller', () => {
  /** The titles list resolves; the structure endpoint is what fails. */
  function serveTitlesThen(structure: () => Response): void {
    http.route(
      {
        match: /versioner\/v1\/titles\.json/,
        respond: () =>
          Response.json({
            meta: { date: '2026-08-06' },
            titles: [{ number: 40, name: 'Protection of Environment', reserved: false }],
          }),
      },
      { match: /versioner\/v1\/structure/, respond: structure },
    );
  }

  it('says a title publishes no tree rather than repeating a fetch status', async () => {
    // Confirmed live: the versioner 404s a reserved title, and any date before
    // its coverage — the two shapes a caller reaches by guessing.
    serveTitlesThen(() => new Response('{}', { status: 404 }));
    const { error, text } = surfaces(
      await runToolContract(browseCfrTool, { mode: 'structure', title: 40 }),
    );

    expect(error.code).toBe(-32001);
    expect(error.data?.reason).toBe('title_not_found');
    expect(error.message).toMatch(/no published structure/);
    expect(error.message).not.toMatch(/Fetch failed/);
    expect(text).toMatch(/^Recovery: .+$/m);
  });

  it('says which part is missing when the title itself resolves', async () => {
    serveTitlesThen(() =>
      Response.json({
        type: 'title',
        identifier: '40',
        children: [{ type: 'part', identifier: '50', children: [] }],
      }),
    );
    const { error } = surfaces(
      await runToolContract(browseCfrTool, { mode: 'structure', title: 40, part: '9999' }),
    );

    expect(error.code).toBe(-32001);
    expect(error.data?.reason).toBe('title_not_found');
    expect(error.message).toContain('Part 9999');
  });
});

describe('invalid_division_scope reaches the caller', () => {
  it('rejects division filters in structure mode without title before any request', async () => {
    const { error, text } = surfaces(
      await runToolContract(browseCfrTool, { mode: 'structure', chapter: 'XVII' }),
    );
    expect(error.code).toBe(-32007);
    expect(error.data?.reason).toBe('invalid_division_scope');
    expect(text).toMatch(/^Recovery: .+$/m);
    expect(http.calls).toHaveLength(0);
  });

  it('rejects division filters alongside part in structure mode before any request', async () => {
    const { error, text } = surfaces(
      await runToolContract(browseCfrTool, {
        mode: 'structure',
        title: 29,
        chapter: 'XVII',
        part: '1910',
      }),
    );
    expect(error.code).toBe(-32007);
    expect(error.data?.reason).toBe('invalid_division_scope');
    expect(text).toMatch(/^Recovery: .+$/m);
    expect(http.calls).toHaveLength(0);
  });
});
