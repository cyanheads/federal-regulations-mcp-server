/**
 * @fileoverview Tests for FederalRegisterService — verifies search/document/
 * open-comment normalization against real (sparse) FR payload shapes, the
 * HTML-error-page → transient mapping, and that a non-OK upstream response
 * (surfaced as a thrown McpError by the framework's fetchWithTimeout) propagates.
 * @module tests/services/federal-register-service.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Mock only `fetchWithTimeout` from the framework utils; keep `withRetry`,
 * `requestContextService`, and `logger` real. The mock mirrors the real
 * contract: it returns a Response on success and THROWS an McpError on a non-OK
 * status (the real fetchWithTimeout throws — a mock that resolved a non-OK
 * response would hide dead error-path code).
 */
const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@cyanheads/mcp-ts-core/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cyanheads/mcp-ts-core/utils')>();
  return { ...actual, fetchWithTimeout: fetchMock };
});

const { FederalRegisterService } = await import(
  '@/services/federal-register/federal-register-service.js'
);
const { REQUEST_BUDGET_MS, requestBudget } = await import('@/services/request-budget.js');

/** A JSON Response stub. */
function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

/** A text Response stub. */
function textResponse(text: string): Response {
  return new Response(text, { status: 200, headers: { 'content-type': 'text/plain' } });
}

let service: InstanceType<typeof FederalRegisterService>;

/** The open-comment window of proposed rules. */
const openParams = { types: ['PRORULE'] } as const;

/** A cold filtered search reads the agency catalog before requesting documents. */
function mockAgencyLookup() {
  fetchMock.mockResolvedValueOnce(
    jsonResponse([
      {
        name: 'Environmental Protection Agency',
        slug: 'environmental-protection-agency',
        short_name: 'EPA',
        parent_id: null,
      },
      {
        name: 'Transportation Department',
        slug: 'transportation-department',
        short_name: 'DOT',
        parent_id: null,
      },
    ]),
  );
}

function documentRequestAfterLookup() {
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(new URL(fetchMock.mock.calls[0]![0]).pathname).toBe('/api/v1/agencies.json');
  const url = new URL(fetchMock.mock.calls[1]![0]);
  expect(url.pathname).toBe('/api/v1/documents.json');
  return url;
}

/**
 * The Regulations.gov handles as the Federal Register served them for
 * 2026-16314 on 2026-09-25: the printed docket number is the IRS's own, the
 * Regulations.gov docket is a different ID, and `comment_url` is top-level.
 */
const irsProposal = {
  document_number: '2026-16314',
  title: 'Employer Contributions to Trump Accounts',
  type: 'Proposed Rule',
  publication_date: '2026-08-27',
  comments_close_on: '2026-09-25',
  docket_ids: ['REG-101355-26'],
  cfr_references: [{ chapter: null, citation_url: null, part: '1', title: 26 }],
  comment_url: 'http://www.regulations.gov/commenton/IRS-2026-0925-0001',
  regulations_dot_gov_info: {
    supporting_documents: [],
    comments_count: 41,
    agency_id: 'IRS',
    docket_id: 'IRS-2026-0925',
    document_id: 'IRS-2026-0925-0001',
  },
  html_url: 'https://www.federalregister.gov/d/2026-16314',
};

describe('FederalRegisterService', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockRejectedValue(new Error('unmocked fetch'));
    // The FR service does not use storage; a stub satisfies the constructor.
    service = new FederalRegisterService({} as AppConfig, {} as StorageService);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('keeps all correction URLs and derives only followable FR numbers', async () => {
    const base = 'https://www.federalregister.gov/api/v1/documents/';
    const numbers = [
      'C1-2026-23530',
      'C2-2026-23530',
      '94-31556-2',
      'E9-25990',
      'X94-100621',
      '98-1572',
    ];
    const links = [
      ...numbers.map((documentNumber) => ({ documentNumber, url: base + documentNumber })),
      { documentNumber: 'C1-2009-30484', url: `${base}c1-2009-30484.json?x=1` },
      { documentNumber: null, url: `${base}unrecognized` },
      { documentNumber: null, url: 'unparseable' },
    ];
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        document_number: '2026-23530',
        corrections: links.map(({ url }) => url),
        correction_of: `${base}E9-25990`,
      }),
    );
    const detail = await service.getDocument('2026-23530', undefined, createMockContext());
    expect(detail).toMatchObject({
      dispositionNotes: null,
      corrections: links,
      correctionOf: { documentNumber: 'E9-25990', url: `${base}E9-25990` },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fetchMock.mockResolvedValueOnce(jsonResponse({ document_number: '98-1572' }));
    expect(await service.getDocument('98-1572', undefined, createMockContext())).toMatchObject({
      dispositionNotes: null,
      corrections: null,
      correctionOf: null,
    });
  });

  it('normalizes a search response and surfaces cross-source handles', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        count: 2,
        results: [
          {
            document_number: '2025-14555',
            title: 'National Ambient Air Quality Standards',
            type: 'Proposed Rule',
            abstract: 'A proposal.',
            publication_date: '2025-06-01',
            agencies: [
              {
                raw_name: 'ENVIRONMENTAL PROTECTION AGENCY',
                name: 'Environmental Protection Agency',
                slug: 'environmental-protection-agency',
              },
            ],
            docket_ids: ['EPA-HQ-OAR-2025-0194'],
            regulation_id_numbers: ['2060-AV12'],
            cfr_references: [{ title: 40, part: '50' }],
            comments_close_on: '2025-08-01',
            effective_on: null,
            html_url: 'https://www.federalregister.gov/d/2025-14555',
          },
        ],
      }),
    );

    const ctx = createMockContext();
    const result = await service.search({ perPage: 20, page: 1, order: 'newest' }, ctx);

    expect(result.totalCount).toBe(2);
    expect(result.results).toHaveLength(1);
    const row = result.results[0]!;
    expect(row.documentNumber).toBe('2025-14555');
    expect(row.docketIds).toEqual(['EPA-HQ-OAR-2025-0194']);
    expect(row.cfrReferences).toEqual([{ title: 40, part: '50' }]);
    expect(row.commentsCloseOn).toBe('2025-08-01');
  });

  it('handles a sparse search row (missing RIN/cfr_references/comments) without inventing facts', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        count: 1,
        results: [
          {
            document_number: '2025-00001',
            title: 'A Notice',
            type: 'Notice',
            publication_date: '2025-01-02',
            // agencies, docket_ids, regulation_id_numbers, cfr_references,
            // comments_close_on, effective_on all omitted by the upstream.
            html_url: 'https://www.federalregister.gov/d/2025-00001',
          },
        ],
      }),
    );

    const ctx = createMockContext();
    const result = await service.search({ perPage: 20, page: 1, order: 'newest' }, ctx);
    const row = result.results[0]!;
    expect(row.agencies).toEqual([]);
    expect(row.docketIds).toEqual([]);
    expect(row.regulationIdNumbers).toEqual([]);
    expect(row.cfrReferences).toEqual([]);
    expect(row.commentsCloseOn).toBeNull();
    expect(row.effectiveOn).toBeNull();
  });

  it('extracts docket/document handles from regulations_dot_gov_info on get_document', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        document_number: '2025-14555',
        title: 'A Final Rule',
        type: 'Rule',
        publication_date: '2025-06-01',
        agencies: [
          {
            raw_name: 'ENVIRONMENTAL PROTECTION AGENCY',
            name: 'Environmental Protection Agency',
            slug: 'environmental-protection-agency',
          },
        ],
        cfr_references: [{ title: 40, part: '50' }],
        regulations_dot_gov_info: {
          docket_id: 'EPA-HQ-OAR-2025-0194',
          document_id: 'EPA-HQ-OAR-2025-0194-0001',
          comments_count: 4200,
          supporting_documents: [{ title: 'RIA', document_id: 'EPA-HQ-OAR-2025-0194-0002' }],
        },
        body_html_url: 'https://example.gov/body',
        raw_text_url: 'https://example.gov/raw.txt',
        html_url: 'https://www.federalregister.gov/d/2025-14555',
      }),
    );

    const ctx = createMockContext();
    const detail = await service.getDocument('2025-14555', undefined, ctx);
    expect(detail.docketId).toBe('EPA-HQ-OAR-2025-0194');
    expect(detail.regulationsGovDocumentId).toBe('EPA-HQ-OAR-2025-0194-0001');
    expect(detail.commentCount).toBe(4200);
    expect(detail.supportingDocuments).toEqual([
      { title: 'RIA', documentId: 'EPA-HQ-OAR-2025-0194-0002' },
    ]);
    expect(detail.fullText).toBeUndefined();
  });

  it('inlines full text only when requested (second fetch)', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          document_number: '2025-14555',
          title: 'A Rule',
          type: 'Rule',
          publication_date: '2025-06-01',
          raw_text_url: 'https://example.gov/raw.txt',
          html_url: 'https://www.federalregister.gov/d/2025-14555',
        }),
      )
      .mockResolvedValueOnce(textResponse('The full body of the rule.'));

    const ctx = createMockContext();
    const detail = await service.getDocument('2025-14555', { offset: 0, maxChars: 64_000 }, ctx);
    expect(detail.fullText).toBe('The full body of the rule.');
    expect(detail.fullTextOffset).toBe(0);
    expect(detail.fullTextLength).toBe(26);
    expect(detail.fullTextNextOffset).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('unwraps the <pre> envelope the FR raw-text endpoint wraps the body in', async () => {
    // The real raw_text_url returns text/plain whose body is wrapped in
    // <html>…<body><pre>ACTUAL TEXT</pre></body></html>. fullText must be the
    // plain text, not the HTML wrapper.
    const wrapped =
      '<html>\n<head>\n<title>Federal Register, Volume 91 Issue 113</title>\n</head>\n<body><pre>\n' +
      '[Federal Register Volume 91, Number 113]\n[Proposed Rules]\nPart 257 &amp; 261 amendments.\n' +
      '</pre></body></html>';
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          document_number: '2026-11885',
          title: 'A Rule',
          type: 'Rule',
          publication_date: '2026-06-12',
          raw_text_url: 'https://example.gov/raw.txt',
          html_url: 'https://www.federalregister.gov/d/2026-11885',
        }),
      )
      .mockResolvedValueOnce(textResponse(wrapped));

    const ctx = createMockContext();
    const detail = await service.getDocument('2026-11885', { offset: 0, maxChars: 64_000 }, ctx);
    expect(detail.fullText).not.toContain('<html>');
    expect(detail.fullText).not.toContain('<pre>');
    expect(detail.fullText).not.toContain('</body>');
    expect(detail.fullText!.startsWith('[Federal Register Volume 91')).toBe(true);
    // Entities inside the <pre> are decoded.
    expect(detail.fullText).toContain('Part 257 & 261 amendments.');
  });

  it('translates a 404 on get_document into an actionable not_found naming the number', async () => {
    fetchMock.mockRejectedValue(
      new McpError(JsonRpcErrorCode.NotFound, 'Fetch failed. Status: 404'),
    );
    const ctx = createMockContext();
    const err = await service.getDocument('1999-99999', undefined, ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.NotFound);
    expect((err as McpError).message).toContain('1999-99999');
    expect((err as McpError).message).not.toMatch(/Fetch failed/i);
  });

  it('maps an HTML error page (HTTP 200) to a transient ServiceUnavailable', async () => {
    // Fresh Response per call — withRetry retries transient failures, and a
    // Response body can only be consumed once.
    fetchMock.mockImplementation(() =>
      Promise.resolve(textResponse('<!DOCTYPE html><html><body>503</body></html>')),
    );
    const ctx = createMockContext();
    const err = await service
      .search({ perPage: 20, page: 1, order: 'newest' }, ctx)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
  });

  it('propagates a thrown McpError when the upstream response is non-OK', async () => {
    // The real fetchWithTimeout throws on a non-OK status; the mock does the same.
    // NotFound is non-retryable, so it surfaces directly.
    fetchMock.mockRejectedValue(new McpError(JsonRpcErrorCode.NotFound, 'HTTP 404'));
    const ctx = createMockContext();
    const err = await service.getDocument('2025-00000', undefined, ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.NotFound);
  });

  describe('agencies', () => {
    /** Raw `agencies[]` entries as the Federal Register serves them (2026-18560, 2026-12787). */
    const transportation = {
      raw_name: 'DEPARTMENT OF TRANSPORTATION',
      name: 'Transportation Department',
      id: 492,
      parent_id: null,
      slug: 'transportation-department',
    };
    const officeOfTheSecretary = { raw_name: 'Office of the Secretary' };
    const treasury = {
      raw_name: 'DEPARTMENT OF THE TREASURY',
      name: 'Treasury Department',
      id: 497,
      parent_id: null,
      slug: 'treasury-department',
    };
    const occ = {
      raw_name: 'Office of the Comptroller of the Currency',
      name: 'Comptroller of the Currency',
      id: 80,
      parent_id: 497,
      slug: 'comptroller-of-the-currency',
    };
    const expected = [
      { name: 'Transportation Department', slug: 'transportation-department' },
      { name: 'Office of the Secretary', slug: null },
    ];

    it('requests the agency objects, not the bare names', async () => {
      fetchMock.mockImplementation(() => Promise.resolve(jsonResponse({ count: 0, results: [] })));
      const ctx = createMockContext();
      await service.search({ perPage: 20, page: 1, order: 'newest' }, ctx);
      await service.listOpenComments(openParams, '2025-06-13', ctx);

      for (const [url] of fetchMock.mock.calls) {
        const fields = new URL(url as string).searchParams.getAll('fields[]');
        expect(fields).toContain('agencies');
        expect(fields).not.toContain('agency_names');
      }
    });

    it('reads each search row’s agencies as name + slug, raw_name standing in for a missing name', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          count: 2,
          results: [
            {
              document_number: '2026-18560',
              title: 'A joint rule',
              type: 'Rule',
              publication_date: '2026-09-01',
              agencies: [transportation, officeOfTheSecretary],
              agency_names: ['Transportation Department', 'Office of the Secretary'],
            },
            {
              document_number: '2026-12787',
              title: 'An interagency rule',
              type: 'Rule',
              publication_date: '2026-07-01',
              agencies: [treasury, occ],
              // agency_names repeats the parent department ahead of the
              // sub-agency, so zipping it against agencies[] by position would
              // pair "Treasury Department" with the OCC's slug.
              agency_names: [
                'Treasury Department',
                'Treasury Department',
                'Comptroller of the Currency',
              ],
            },
          ],
        }),
      );
      const ctx = createMockContext();
      const result = await service.search({ perPage: 20, page: 1, order: 'newest' }, ctx);

      expect(result.results[0]!.agencies).toEqual(expected);
      expect(result.results[1]!.agencies).toEqual([
        { name: 'Treasury Department', slug: 'treasury-department' },
        { name: 'Comptroller of the Currency', slug: 'comptroller-of-the-currency' },
      ]);
    });

    it('drops an entry repeated verbatim and one with no name at all', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          count: 1,
          results: [
            {
              document_number: '2026-10817',
              title: 'A government-wide rule',
              type: 'Proposed Rule',
              publication_date: '2026-05-01',
              agencies: [transportation, {}, { slug: null }, transportation, officeOfTheSecretary],
            },
          ],
        }),
      );
      const ctx = createMockContext();
      const result = await service.search({ perPage: 20, page: 1, order: 'newest' }, ctx);
      expect(result.results[0]!.agencies).toEqual(expected);
    });

    it('reads a single document’s agencies the same way', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          document_number: '2026-18560',
          title: 'A joint rule',
          type: 'Rule',
          publication_date: '2026-09-01',
          agencies: [transportation, officeOfTheSecretary],
          agency_names: ['Transportation Department', 'Office of the Secretary'],
        }),
      );
      const ctx = createMockContext();
      const detail = await service.getDocument('2026-18560', undefined, ctx);

      expect(detail.agencies).toEqual(expected);
      const fields = new URL(fetchMock.mock.calls[0]![0] as string).searchParams.getAll('fields[]');
      expect(fields).toContain('agencies');
    });

    it('reads an open-comment row’s agencies the same way', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          count: 1,
          results: [
            {
              document_number: '2026-18560',
              title: 'A joint proposal',
              type: 'Proposed Rule',
              publication_date: '2026-09-01',
              comments_close_on: '2026-10-01',
              agencies: [transportation, officeOfTheSecretary],
            },
          ],
        }),
      );
      const ctx = createMockContext();
      const result = await service.listOpenComments(openParams, '2026-09-22', ctx);
      expect(result.results[0]!.agencies).toEqual(expected);
    });
  });

  it('sends the order it is given', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse({ count: 0, results: [] })));
    const ctx = createMockContext();
    for (const order of ['relevance', 'newest', 'oldest'] as const) {
      await service.search({ perPage: 20, page: 1, order }, ctx);
    }
    const sent = fetchMock.mock.calls.map(([url]) =>
      new URL(url as string).searchParams.getAll('order'),
    );
    expect(sent).toEqual([['relevance'], ['newest'], ['oldest']]);
  });

  it('builds the search request from every filter it is given', async () => {
    mockAgencyLookup();
    fetchMock.mockResolvedValueOnce(jsonResponse({ count: 0, results: [] }));
    const ctx = createMockContext();
    await service.search(
      {
        query: 'ozone',
        types: ['PRORULE', 'RULE'],
        agencies: ['environmental-protection-agency', 'transportation-department'],
        publishedAfter: '2025-01-01',
        publishedBefore: '2025-12-31',
        order: 'newest',
        perPage: 50,
        page: 3,
      },
      ctx,
    );

    const url = documentRequestAfterLookup();
    expect(url.searchParams.get('conditions[term]')).toBe('ozone');
    expect(url.searchParams.getAll('conditions[type][]')).toEqual(['PRORULE', 'RULE']);
    expect(url.searchParams.getAll('conditions[agencies][]')).toEqual([
      'environmental-protection-agency',
      'transportation-department',
    ]);
    expect(url.searchParams.get('conditions[publication_date][gte]')).toBe('2025-01-01');
    expect(url.searchParams.get('conditions[publication_date][lte]')).toBe('2025-12-31');
    expect(url.searchParams.get('per_page')).toBe('50');
    expect(url.searchParams.get('page')).toBe('3');
    expect(url.searchParams.getAll('fields[]')).toEqual(
      expect.arrayContaining(['document_number', 'docket_ids', 'cfr_references']),
    );
  });

  describe('a request with no filter set', () => {
    /** Every parameter but `fields[]`, in the order sent. */
    function withoutFields(url: string): string[] {
      return [...new URL(url).searchParams]
        .filter(([k]) => k !== 'fields[]')
        .map(([k, v]) => `${k}=${v}`);
    }

    it('sends only the date, paging, and order parameters on a search and a citation day', async () => {
      fetchMock.mockImplementation(() => Promise.resolve(jsonResponse({ count: 0, results: [] })));
      await service.search({ order: 'newest', perPage: 20, page: 1 }, createMockContext());
      await service.searchCitation(
        { publicationDate: '2024-06-11', frPage: 1 },
        createMockContext(),
      );
      const [search, citation] = fetchMock.mock.calls.map(([url]) => withoutFields(url as string));
      expect(search).toEqual(['per_page=20', 'page=1', 'order=newest']);
      expect(citation).toEqual([
        'conditions[publication_date][is]=2024-06-11',
        'per_page=2000',
        'order=oldest',
      ]);
    });

    it('requests the significance and presidential-document fields on every document view', async () => {
      fetchMock.mockImplementation(() => Promise.resolve(jsonResponse({ count: 0, results: [] })));
      const ctx = createMockContext();
      await service.search({ order: 'newest', perPage: 20, page: 1 }, ctx);
      await service.searchCitation({ publicationDate: '2024-06-11', frPage: 1 }, ctx);
      fetchMock.mockResolvedValueOnce(jsonResponse({ document_number: '2025-02345' }));
      await service.getDocument('2025-02345', undefined, ctx);
      const added = [
        'significant',
        'subtype',
        'presidential_document_number',
        'signing_date',
        'president',
      ];
      for (const [url] of fetchMock.mock.calls) {
        const fields = new URL(url as string).searchParams.getAll('fields[]');
        expect(fields).toEqual(expect.arrayContaining(added));
      }
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });
  });

  describe('presidential, significance, and effective-date filters', () => {
    /** 2025-02345 (EO 14192) as the Federal Register served it on 2026-10-29. */
    const eo14192 = {
      document_number: '2025-02345',
      title: 'Unleashing Prosperity Through Deregulation',
      type: 'Presidential Document',
      subtype: 'Executive Order',
      executive_order_number: '14192',
      presidential_document_number: '14192',
      signing_date: '2025-01-31',
      president: { identifier: 'donald-trump', name: 'Donald Trump' },
      significant: null,
      effective_on: null,
      publication_date: '2025-02-06',
      html_url: 'https://www.federalregister.gov/d/2025-02345',
    };
    /** 2026-19071, a final rule: `president` is set on it too, as on every document. */
    const significantRule = {
      document_number: '2026-19071',
      title: 'A Final Rule',
      type: 'Rule',
      significant: true,
      president: { identifier: 'donald-trump', name: 'Donald Trump' },
      subtype: null,
      signing_date: null,
      presidential_document_number: null,
      effective_on: '2026-11-16',
      publication_date: '2026-10-01',
      html_url: 'https://www.federalregister.gov/d/2026-19071',
    };
    const eoPresidential = {
      type: 'Executive Order',
      number: '14192',
      signingDate: '2025-01-31',
      president: { name: 'Donald Trump', slug: 'donald-trump' },
    };

    it('sends each filter as its Federal Register condition', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ count: 0, results: [] }));
      await service.search(
        {
          executiveOrderNumber: 14192,
          presidentialDocumentTypes: ['executive_order', 'proclamation'],
          president: 'donald-trump',
          signedAfter: '2025-01-20',
          signedBefore: '2025-01-31',
          significant: true,
          effectiveAfter: '2026-11-01',
          effectiveBefore: '2026-11-30',
          order: 'newest',
          perPage: 20,
          page: 1,
        },
        createMockContext(),
      );
      const sent = new URL(fetchMock.mock.calls[0]![0] as string).searchParams;
      expect(sent.getAll('conditions[executive_order_numbers][]')).toEqual(['14192']);
      expect(sent.getAll('conditions[presidential_document_type][]')).toEqual([
        'executive_order',
        'proclamation',
      ]);
      expect(sent.getAll('conditions[president]')).toEqual(['donald-trump']);
      expect(sent.getAll('conditions[signing_date][gte]')).toEqual(['2025-01-20']);
      expect(sent.getAll('conditions[signing_date][lte]')).toEqual(['2025-01-31']);
      expect(sent.getAll('conditions[significant]')).toEqual(['1']);
      expect(sent.getAll('conditions[effective_date][gte]')).toEqual(['2026-11-01']);
      expect(sent.getAll('conditions[effective_date][lte]')).toEqual(['2026-11-30']);
    });

    it('sends significant only as 1 or 0, the one form the Federal Register reads as true being 1', async () => {
      fetchMock.mockImplementation(() => Promise.resolve(jsonResponse({ count: 0, results: [] })));
      for (const significant of [true, false, undefined]) {
        await service.search(
          { significant, order: 'newest', perPage: 20, page: 1 },
          createMockContext(),
        );
      }
      expect(
        fetchMock.mock.calls.map(([url]) =>
          new URL(url as string).searchParams.getAll('conditions[significant]'),
        ),
      ).toEqual([['1'], ['0'], []]);
    });

    it('ANDs them into a citation day request', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          count: 1,
          results: [{ ...eo14192, citation: '90 FR 9065', start_page: 9065, end_page: 9067 }],
        }),
      );
      const day = await service.searchCitation(
        {
          publicationDate: '2025-02-06',
          frPage: 9065,
          executiveOrderNumber: 14192,
          signedAfter: '2025-01-31',
          effectiveBefore: '2025-12-31',
        },
        createMockContext(),
      );
      const sent = new URL(fetchMock.mock.calls[0]![0] as string).searchParams;
      expect(sent.get('conditions[publication_date][is]')).toBe('2025-02-06');
      expect(sent.getAll('conditions[executive_order_numbers][]')).toEqual(['14192']);
      expect(sent.get('conditions[signing_date][gte]')).toBe('2025-01-31');
      expect(sent.get('conditions[effective_date][lte]')).toBe('2025-12-31');
      expect(day.results.map((r) => [r.documentNumber, r.presidential])).toEqual([
        ['2025-02345', eoPresidential],
      ]);
    });

    it('reads a presidential document and a rule on a search and a single document', async () => {
      fetchMock
        .mockResolvedValueOnce(jsonResponse({ count: 2, results: [eo14192, significantRule] }))
        .mockResolvedValueOnce(jsonResponse(eo14192))
        .mockResolvedValueOnce(jsonResponse(significantRule));
      const ctx = createMockContext();
      const { results } = await service.search({ order: 'newest', perPage: 20, page: 1 }, ctx);
      const eo = await service.getDocument('2025-02345', undefined, ctx);
      const rule = await service.getDocument('2026-19071', undefined, ctx);

      for (const doc of [results[0]!, eo]) {
        expect(doc).toMatchObject({ significant: null, presidential: eoPresidential });
      }
      // The rule's president is whoever was in office, not its author.
      for (const doc of [results[1]!, rule]) {
        expect(doc).toMatchObject({ significant: true, presidential: null });
      }
    });

    it.each([
      ['a blank number', { presidential_document_number: '' }, { number: null }],
      ['a whitespace number', { presidential_document_number: '  ' }, { number: null }],
      [
        'a determination number',
        { subtype: 'Determination', presidential_document_number: '2026-22' },
        { type: 'Determination', number: '2026-22' },
      ],
      [
        'no subtype or signing date (1994–2006)',
        { subtype: null, signing_date: null },
        { type: null, signingDate: null },
      ],
      ['no president', { president: null }, { president: null }],
      [
        'a president with no identifier',
        { president: { name: 'Donald Trump' } },
        { president: null },
      ],
    ])('reads %s as recorded, never invented', async (_label, raw, expected) => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ ...eo14192, ...raw }));
      const doc = await service.getDocument('2025-02345', undefined, createMockContext());
      expect(doc.presidential).toEqual({ ...eoPresidential, ...expected });
    });

    it('reads significant false as false and an absent flag as null', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          count: 2,
          results: [
            { ...significantRule, significant: false },
            { ...significantRule, document_number: '2026-19072', significant: undefined },
          ],
        }),
      );
      const { results } = await service.search(
        { order: 'newest', perPage: 20, page: 1 },
        createMockContext(),
      );
      expect(results.map((r) => r.significant)).toEqual([false, null]);
    });
  });

  describe('CFR, docket, and RIN filters', () => {
    it('sends each filter as its Federal Register condition', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ count: 0, results: [] }));
      await service.search(
        {
          query: 'PFAS',
          cfrTitle: 40,
          cfrPart: '140-143',
          docketId: 'EPA-HQ-OW-2022-0114',
          rin: '2040-AG18',
          order: 'relevance',
          perPage: 20,
          page: 1,
        },
        createMockContext(),
      );
      const url = new URL(fetchMock.mock.calls[0]![0] as string);
      expect(url.searchParams.get('conditions[term]')).toBe('PFAS');
      expect(url.searchParams.get('conditions[cfr][title]')).toBe('40');
      expect(url.searchParams.get('conditions[cfr][part]')).toBe('140-143');
      expect(url.searchParams.get('conditions[docket_id]')).toBe('EPA-HQ-OW-2022-0114');
      expect(url.searchParams.get('conditions[regulation_id_number]')).toBe('2040-AG18');
    });

    it('sends none of them when they are not set, and a title without a part', async () => {
      fetchMock.mockImplementation(() => Promise.resolve(jsonResponse({ count: 0, results: [] })));
      await service.search({ order: 'newest', perPage: 20, page: 1 }, createMockContext());
      await service.search(
        { cfrTitle: 49, order: 'newest', perPage: 20, page: 1 },
        createMockContext(),
      );
      const [control, titleOnly] = fetchMock.mock.calls.map(
        ([url]) => new URL(url as string).searchParams,
      );
      for (const key of [
        'conditions[cfr][title]',
        'conditions[cfr][part]',
        'conditions[docket_id]',
        'conditions[regulation_id_number]',
      ]) {
        expect(control!.has(key)).toBe(false);
      }
      expect(titleOnly!.get('conditions[cfr][title]')).toBe('49');
      expect(titleOnly!.has('conditions[cfr][part]')).toBe(false);
    });
  });

  it('keeps a CFR reference whose part the Federal Register serves as a number', async () => {
    // 2019-27282 as served: pre-2020 documents carry numeric parts, and dropping
    // them left cfrReferences empty for most older rules.
    const doc = {
      document_number: '2019-27282',
      title: 'National Primary Drinking Water Regulations',
      type: 'Rule',
      publication_date: '2019-12-27',
      cfr_references: [
        { chapter: null, citation_url: null, part: 141, title: 40 },
        { chapter: null, citation_url: null, part: 142, title: 40 },
      ],
    };
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ count: 1, results: [doc] }))
      .mockResolvedValueOnce(jsonResponse(doc));
    const ctx = createMockContext();
    const expected = [
      { title: 40, part: '141' },
      { title: 40, part: '142' },
    ];
    const search = await service.search({ order: 'newest', perPage: 20, page: 1 }, ctx);
    expect(search.results[0]!.cfrReferences).toEqual(expected);
    const detail = await service.getDocument('2019-27282', undefined, ctx);
    expect(detail.cfrReferences).toEqual(expected);
  });

  describe('citation, start page, and end page', () => {
    /** A day's document as the Federal Register serves it (live shapes, 2024-06-11 and 1994-01-13). */
    function dayDoc(documentNumber: string, start: number, end: number, volume = 89) {
      return {
        document_number: documentNumber,
        title: `Document ${documentNumber}`,
        type: 'Rule',
        publication_date: '2024-06-11',
        citation: start > 0 ? `${volume} FR ${start}` : null,
        start_page: start,
        end_page: end,
        html_url: `https://www.federalregister.gov/d/${documentNumber}`,
      };
    }

    it('requests and normalizes them, with an unrecorded range as null', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          count: 2,
          results: [dayDoc('2024-12645', 49101, 49104), dayDoc('X94-90113', 0, 0, 59)],
        }),
      );
      const { results } = await service.search(
        { order: 'newest', perPage: 20, page: 1 },
        createMockContext(),
      );
      const fields = new URL(fetchMock.mock.calls[0]![0] as string).searchParams.getAll('fields[]');
      expect(fields).toEqual(expect.arrayContaining(['citation', 'start_page', 'end_page']));
      expect(results.map((r) => [r.citation, r.startPage, r.endPage])).toEqual([
        ['89 FR 49101', 49101, 49104],
        [null, null, null],
      ]);
    });

    it('carries them on a single document', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(dayDoc('2024-12645', 49101, 49104)));
      const detail = await service.getDocument('2024-12645', undefined, createMockContext());
      expect(detail).toMatchObject({ citation: '89 FR 49101', startPage: 49101, endPage: 49104 });
    });

    it('resolves a page to the documents printed on it, in one request for that day', async () => {
      mockAgencyLookup();
      // 2001-01-22: page 6451 is shared by 01-1234 (6449–6451) and 01-1586 (6451–6452).
      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          count: 5,
          results: [
            dayDoc('01-1586', 6451, 6452, 66),
            dayDoc('01-1600', 6453, 6460, 66),
            dayDoc('01-1234', 6449, 6451, 66),
            dayDoc('X01-0001', 0, 0, 66),
            dayDoc('01-1100', 6400, 6448, 66),
          ],
        }),
      );
      const day = await service.searchCitation(
        { publicationDate: '2001-01-22', frPage: 6451, agencies: ['x-agency'], rin: '2040-AG18' },
        createMockContext(),
      );

      const url = documentRequestAfterLookup();
      expect(url.searchParams.get('conditions[publication_date][is]')).toBe('2001-01-22');
      expect(url.searchParams.getAll('conditions[agencies][]')).toEqual(['x-agency']);
      expect(url.searchParams.get('conditions[regulation_id_number]')).toBe('2040-AG18');
      expect(Number(url.searchParams.get('per_page'))).toBeGreaterThanOrEqual(344);
      expect(url.searchParams.has('conditions[publication_date][gte]')).toBe(false);

      expect(day.results.map((r) => r.documentNumber)).toEqual(['01-1234', '01-1586']);
      expect(day).toMatchObject({ dayCount: 5, pagedCount: 4, firstPage: 6400, lastPage: 6460 });
    });

    it('matches a page inside a document, and never a document without a page range', async () => {
      fetchMock.mockImplementation(() =>
        Promise.resolve(
          jsonResponse({
            count: 3,
            results: [
              dayDoc('2024-07773', 32532, 32757),
              dayDoc('2024-07774', 32758, 32760),
              dayDoc('X94-0', 0, 0),
            ],
          }),
        ),
      );
      const ctx = createMockContext();
      const mid = await service.searchCitation(
        { publicationDate: '2024-04-26', frPage: 32744 },
        ctx,
      );
      expect(mid.results.map((r) => r.documentNumber)).toEqual(['2024-07773']);
      const zero = await service.searchCitation({ publicationDate: '2024-04-26', frPage: 0 }, ctx);
      expect(zero.results).toEqual([]);
      const gap = await service.searchCitation(
        { publicationDate: '2024-04-26', frPage: 40000 },
        ctx,
      );
      expect(gap).toMatchObject({ results: [], pagedCount: 2, firstPage: 32532, lastPage: 32760 });
    });

    it('reports a day whose documents carry no page ranges, and a day with none at all', async () => {
      fetchMock
        .mockResolvedValueOnce(
          jsonResponse({
            count: 2,
            results: [dayDoc('X94-1', 0, 0, 59), dayDoc('X94-2', 0, 0, 59)],
          }),
        )
        .mockResolvedValueOnce(jsonResponse({ count: 0, results: [] }));
      const ctx = createMockContext();
      const unpaged = await service.searchCitation(
        { publicationDate: '1994-01-13', frPage: 2000 },
        ctx,
      );
      expect(unpaged).toMatchObject({
        results: [],
        dayCount: 2,
        pagedCount: 0,
        firstPage: null,
        lastPage: null,
      });
      const empty = await service.searchCitation(
        { publicationDate: '2024-06-09', frPage: 49000 },
        ctx,
      );
      expect(empty).toMatchObject({ results: [], dayCount: 0, pagedCount: 0 });
    });

    it('names citation_date when the Federal Register rejects the day', async () => {
      fetchMock.mockRejectedValueOnce(
        new McpError(JsonRpcErrorCode.InvalidParams, 'Status: 400', {
          status: 400,
          body: JSON.stringify({ errors: { publication_date: 'is not a valid date' } }),
        }),
      );
      const err = (await service
        .searchCitation({ publicationDate: '2024-06-11', frPage: 1 }, createMockContext())
        .catch((e: unknown) => e)) as McpError;
      expect(err).toBeInstanceOf(McpError);
      expect(err.data?.reason).toBe('invalid_filter');
      expect(err.message).toMatch(/`citation_date`/);
    });
  });

  it('builds the open-comment request over the whole window of every requested type', async () => {
    mockAgencyLookup();
    fetchMock.mockResolvedValueOnce(jsonResponse({ count: 0, results: [] }));
    const ctx = createMockContext();
    await service.listOpenComments(
      {
        query: 'water',
        agencies: ['environmental-protection-agency'],
        closingBefore: '2025-07-01',
        types: ['PRORULE', 'RULE', 'NOTICE'],
      },
      '2025-06-13',
      ctx,
    );

    const url = documentRequestAfterLookup();
    expect(url.searchParams.get('conditions[term]')).toBe('water');
    expect(url.searchParams.getAll('conditions[type][]')).toEqual(['PRORULE', 'RULE', 'NOTICE']);
    expect(url.searchParams.getAll('conditions[agencies][]')).toEqual([
      'environmental-protection-agency',
    ]);
    expect(url.searchParams.get('conditions[comment_date][gte]')).toBe('2025-06-13');
    expect(url.searchParams.get('conditions[comment_date][lte]')).toBe('2025-07-01');
    expect(url.searchParams.get('per_page')).toBe('2000');
    expect(url.searchParams.get('page')).toBe('1');
  });

  describe('Regulations.gov handles', () => {
    it('requests the Regulations.gov block and comment URL on every open-comment window', async () => {
      fetchMock.mockImplementation(() => Promise.resolve(jsonResponse({ count: 0, results: [] })));
      await service.listOpenComments(openParams, '2025-06-13', createMockContext());
      const fields = new URL(fetchMock.mock.calls[0]![0] as string).searchParams.getAll('fields[]');
      expect(fields).toContain('regulations_dot_gov_info');
      expect(fields).toContain('comment_url');
    });

    it('requests the comment URL on a search and a single document', async () => {
      fetchMock.mockImplementation((url: string) =>
        Promise.resolve(
          jsonResponse(url.includes('/documents.json') ? { count: 0, results: [] } : irsProposal),
        ),
      );
      const ctx = createMockContext();
      await service.search({ perPage: 20, page: 1, order: 'newest' }, ctx);
      await service.getDocument('2026-16314', undefined, ctx);
      for (const [url] of fetchMock.mock.calls) {
        const fields = new URL(url as string).searchParams.getAll('fields[]');
        expect(fields).toContain('comment_url');
        expect(fields).toContain('regulations_dot_gov_info');
      }
    });

    it('reads a search row’s Regulations.gov IDs, count, and comment URL beside the printed docket', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ count: 1, results: [irsProposal] }));
      const { results } = await service.search(
        { perPage: 20, page: 1, order: 'newest' },
        createMockContext(),
      );
      expect(results[0]).toMatchObject({
        docketIds: ['REG-101355-26'],
        regulationsGovDocketId: 'IRS-2026-0925',
        regulationsGovDocumentId: 'IRS-2026-0925-0001',
        commentCount: 41,
        commentUrl: 'http://www.regulations.gov/commenton/IRS-2026-0925-0001',
      });
    });

    it('reads an open-comment row’s handles the same way', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ count: 1, results: [irsProposal] }));
      const { results } = await service.listOpenComments(
        openParams,
        '2026-09-25',
        createMockContext(),
      );
      expect(results[0]).toMatchObject({
        docketIds: ['REG-101355-26'],
        regulationsGovDocketId: 'IRS-2026-0925',
        regulationsGovDocumentId: 'IRS-2026-0925-0001',
        commentCount: 41,
        commentUrl: 'http://www.regulations.gov/commenton/IRS-2026-0925-0001',
      });
    });

    it('reads a single document’s comment URL and printed docket numbers', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(irsProposal));
      const detail = await service.getDocument('2026-16314', undefined, createMockContext());
      expect(detail).toMatchObject({
        docketId: 'IRS-2026-0925',
        docketIds: ['REG-101355-26'],
        commentUrl: 'http://www.regulations.gov/commenton/IRS-2026-0925-0001',
      });
    });

    it('leaves every handle null when the Federal Register lists none', async () => {
      // A closed period drops comment_url; a document outside Regulations.gov has no block.
      const bare = { ...irsProposal, comment_url: null, regulations_dot_gov_info: undefined };
      fetchMock
        .mockResolvedValueOnce(jsonResponse({ count: 1, results: [bare] }))
        .mockResolvedValueOnce(jsonResponse({ count: 1, results: [bare] }))
        .mockResolvedValueOnce(jsonResponse(bare));
      const ctx = createMockContext();
      const nulls = {
        regulationsGovDocketId: null,
        regulationsGovDocumentId: null,
        commentCount: null,
        commentUrl: null,
      };
      const search = await service.search({ perPage: 20, page: 1, order: 'newest' }, ctx);
      expect(search.results[0]).toMatchObject(nulls);
      const open = await service.listOpenComments(openParams, '2026-09-25', ctx);
      expect(open.results[0]).toMatchObject(nulls);
      const detail = await service.getDocument('2026-16314', undefined, ctx);
      expect(detail).toMatchObject({ docketId: null, commentUrl: null, commentCount: null });
    });
  });

  it('propagates caller cancellation before fetching the open-comment window', async () => {
    const caller = new AbortController();
    const cause = new Error('stop before listing');
    caller.abort(cause);
    await expect(
      service.listOpenComments(
        { ...openParams, significant: false },
        '2026-09-22',
        createMockContext({ signal: caller.signal }),
      ),
    ).rejects.toBe(cause);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('stops before requesting page two if the caller cancels while reading page one', async () => {
    const caller = new AbortController();
    const cause = new Error('stop before next page');
    fetchMock.mockImplementationOnce(async () => {
      caller.abort(cause);
      return jsonResponse({ count: 2_001, results: [] });
    });
    await expect(
      service.listOpenComments(
        openParams,
        '2026-09-22',
        createMockContext({ signal: caller.signal }),
      ),
    ).rejects.toBe(cause);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('flags the window truncated at the 10,000-item count', async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(jsonResponse({ count: 10_000, results: [] })),
    );
    const window = await service.listOpenComments(openParams, '2025-06-13', createMockContext());
    expect(window.truncated).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('lists a document once when a publication between page requests repeats it', async () => {
    const open = (n: string) => ({
      document_number: n,
      title: n,
      type: 'Proposed Rule',
      publication_date: '2026-09-01',
      comments_close_on: '2026-10-01',
    });
    // Page 2 was read after one more document was published, so the newest-first
    // pages shifted by one and page 1's last row comes back again.
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({ count: 2_001, results: [open('2026-3'), open('2026-2')] }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ count: 2_001, results: [open('2026-2'), open('2026-1')] }),
      );
    const ctx = createMockContext();
    const window = await service.listOpenComments(openParams, '2026-09-22', ctx);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(window.results.map((r) => r.documentNumber)).toEqual(['2026-1', '2026-2', '2026-3']);
  });

  it('filters the open-comment window to rows that carry a close date', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        count: 2,
        results: [
          {
            document_number: '2025-1',
            title: 'Open rule',
            type: 'Proposed Rule',
            publication_date: '2025-05-01',
            comments_close_on: '2025-09-01',
            docket_ids: ['AG-2025-1'],
            regulations_dot_gov_info: { comments_count: 12 },
          },
          {
            document_number: '2025-2',
            title: 'No close date row',
            type: 'Proposed Rule',
            publication_date: '2025-05-02',
            // comments_close_on omitted — should be filtered out
          },
        ],
      }),
    );

    const ctx = createMockContext();
    const result = await service.listOpenComments(openParams, '2025-06-13', ctx);
    expect(result.results).toHaveLength(1);
    expect(result.results[0]!.documentNumber).toBe('2025-1');
    expect(result.results[0]!.commentCount).toBe(12);
  });

  describe('listPublicInspection (#81)', () => {
    it('propagates the caller’s reason before catalog or list I/O', async () => {
      const caller = new AbortController();
      const fetch = vi.fn();
      vi.stubGlobal('fetch', fetch);
      try {
        const cause = new Error('stop before lookup');
        caller.abort(cause);
        await expect(
          service.listPublicInspection(
            { agencies: ['FAA'] },
            createMockContext({ signal: caller.signal }),
          ),
        ).rejects.toBe(cause);
        expect(fetch).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('fetches /current.json when date is omitted and trims trailing title whitespace', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          count: 2,
          regular_filings_updated_at: '2026-12-04T08:45:00.000-05:00',
          special_filings_updated_at: '2026-12-04T18:20:00.000-05:00',
          results: [
            {
              document_number: '2026-24712',
              title: 'Tariff Clarifications  ',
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
              html_url: 'https://www.federalregister.gov/public-inspection/2026-24712/x',
              num_pages: 10,
            },
            {
              // Sparse row with omitted optional fields
              document_number: '2026-24713',
              title: '   ',
            },
          ],
        }),
      );

      const res = await service.listPublicInspection({}, createMockContext());
      const url = new URL(fetchMock.mock.calls[0]![0] as string);
      expect(url.pathname).toBe('/api/v1/public-inspection-documents/current.json');
      expect(res.regularFilingsUpdatedAt).toBe('2026-12-04T08:45:00.000-05:00');
      expect(res.specialFilingsUpdatedAt).toBe('2026-12-04T18:20:00.000-05:00');
      expect(res.results[0]).toEqual({
        documentNumber: '2026-24712',
        title: 'Tariff Clarifications',
        type: 'Notice',
        agencies: [{ name: 'Industry and Security Bureau', slug: 'industry-and-security-bureau' }],
        filingType: 'special',
        editorialNote: null,
        filedAt: '2026-12-02T17:10:00.000-05:00',
        publicationDate: '2026-12-07',
        docketNumbers: ['BIS-2026-0001'],
        pdfUrl: 'https://public-inspection.federalregister.gov/2026-24712.pdf',
        htmlUrl: 'https://www.federalregister.gov/public-inspection/2026-24712/x',
        numPages: 10,
      });
      expect(res.results[1]).toEqual({
        documentNumber: '2026-24713',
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
    });

    it('fetches /public-inspection-documents.json?conditions[available_on]=date and handles empty weekend responses', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ count: 0, results: [] }));
      const res = await service.listPublicInspection({ date: '2026-11-29' }, createMockContext());
      const url = new URL(fetchMock.mock.calls[0]![0] as string);
      expect(url.pathname).toBe('/api/v1/public-inspection-documents.json');
      expect(url.searchParams.get('conditions[available_on]')).toBe('2026-11-29');
      expect(res.regularFilingsUpdatedAt).toBeNull();
      expect(res.specialFilingsUpdatedAt).toBeNull();
      expect(res.results).toEqual([]);
    });

    it('maps HTML error pages to upstream_unavailable', async () => {
      fetchMock.mockImplementation(() =>
        Promise.resolve(textResponse('<!DOCTYPE html><html><body>503</body></html>')),
      );
      const err = await service
        .listPublicInspection({}, createMockContext())
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(McpError);
      expect((err as McpError).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect((err as McpError).data?.reason).toBe('upstream_unavailable');
    });
  });

  describe('listPendingPartRules (#85)', () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    it('queries FR with effective_date[gte]=<afterDate + 1 day>, slim fields, and sorts by effectiveOn asc then documentNumber', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          count: 3,
          results: [
            {
              document_number: '2026-22888',
              citation: '91 FR 72433',
              effective_on: '2027-01-11',
              title: 'Modification of SNURs  ',
            },
            {
              document_number: '2026-17211',
              citation: null,
              effective_on: '2026-12-14',
              title: 'Later number same day',
            },
            {
              document_number: '2026-9999',
              citation: '91 FR 65461',
              effective_on: '2026-12-14',
              title: 'Earlier number same day',
            },
          ],
        }),
      );

      const res = await service.listPendingPartRules(40, '721', '2026-12-02', createMockContext());
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const url = new URL(fetchMock.mock.calls[0]![0] as string);
      expect(url.pathname).toBe('/api/v1/documents.json');
      expect(url.searchParams.getAll('conditions[type][]')).toEqual(['RULE']);
      expect(url.searchParams.get('conditions[cfr][title]')).toBe('40');
      expect(url.searchParams.get('conditions[cfr][part]')).toBe('721');
      expect(url.searchParams.get('conditions[effective_date][gte]')).toBe('2026-12-03');
      expect(url.searchParams.get('per_page')).toBe('100');
      expect(url.searchParams.getAll('fields[]')).toEqual([
        'document_number',
        'citation',
        'effective_on',
        'title',
      ]);

      expect(res).toEqual({
        degraded: false,
        totalCount: 3,
        rules: [
          {
            documentNumber: '2026-9999',
            citation: '91 FR 65461',
            effectiveOn: '2026-12-14',
            title: 'Earlier number same day',
          },
          {
            documentNumber: '2026-17211',
            citation: null,
            effectiveOn: '2026-12-14',
            title: 'Later number same day',
          },
          {
            documentNumber: '2026-22888',
            citation: '91 FR 72433',
            effectiveOn: '2027-01-11',
            title: 'Modification of SNURs',
          },
        ],
      });
    });

    it('advances afterDate across year and leap-day boundaries accurately', async () => {
      fetchMock.mockImplementation(() =>
        Promise.resolve(jsonResponse({ description: 'empty', count: 0 })),
      );
      await service.listPendingPartRules(40, '721', '2026-12-31', createMockContext());
      await service.listPendingPartRules(40, '721', '2024-02-28', createMockContext());
      await service.listPendingPartRules(40, '721', '2025-02-28', createMockContext());

      const dates = fetchMock.mock.calls.map(([u]) =>
        new URL(String(u)).searchParams.get('conditions[effective_date][gte]'),
      );
      expect(dates).toEqual(['2027-01-01', '2024-02-29', '2025-03-01']);
    });

    it('treats real FR empty envelope (count: 0 with results omitted) as empty, not degraded', async () => {
      // Live FR /documents.json omits `results` completely when count is 0.
      fetchMock.mockResolvedValueOnce(jsonResponse({ description: 'Documents', count: 0 }));
      const res = await service.listPendingPartRules(40, '721', '2026-12-02', createMockContext());
      expect(res).toEqual({ rules: [], totalCount: 0, degraded: false });
      expect(res.notice).toBeUndefined();
    });

    it.each(['1203a', '16A', '', '50-51'])(
      'skips non-numeric part %j with zero upstream requests',
      async (part) => {
        const res = await service.listPendingPartRules(14, part, '2026-12-02', createMockContext());
        expect(res).toEqual({ rules: [], totalCount: 0, degraded: false });
        expect(fetchMock).not.toHaveBeenCalled();
      },
    );

    it('attaches a notice naming the total and regulations_search_rules when >100 rules match', async () => {
      const hundred = Array.from({ length: 100 }, (_, i) => ({
        document_number: `2026-${20000 + i}`,
        citation: `91 FR ${70000 + i}`,
        effective_on: '2026-12-15',
        title: `Rule ${i}`,
      }));
      fetchMock.mockResolvedValueOnce(jsonResponse({ count: 142, results: hundred }));

      const res = await service.listPendingPartRules(14, '39', '2026-11-23', createMockContext());
      expect(res.degraded).toBe(false);
      expect(res.totalCount).toBe(142);
      expect(res.rules).toHaveLength(100);
      expect(res.notice).toContain('142');
      expect(res.notice).toContain('regulations_search_rules');
      expect(res.notice).toContain('2026-11-24');
    });

    it.each([
      [
        'HTTP 400',
        () =>
          Promise.reject(new McpError(JsonRpcErrorCode.InvalidParams, 'HTTP 400', { status: 400 })),
      ],
      [
        'HTTP 429',
        () =>
          Promise.reject(new McpError(JsonRpcErrorCode.RateLimited, 'HTTP 429', { status: 429 })),
      ],
      [
        'HTTP 503',
        () =>
          Promise.reject(
            new McpError(JsonRpcErrorCode.ServiceUnavailable, 'HTTP 503', { status: 503 }),
          ),
      ],
      ['network error', () => Promise.reject(new TypeError('fetch failed'))],
      [
        'HTML error page',
        () => Promise.resolve(textResponse('<!DOCTYPE html><html><body>502</body></html>')),
      ],
      ['malformed JSON', () => Promise.resolve(textResponse('{not-json'))],
      ['non-object JSON', () => Promise.resolve(textResponse('"ok"'))],
      ['missing count', () => Promise.resolve(jsonResponse({ results: [] }))],
      ['count > 0 without results array', () => Promise.resolve(jsonResponse({ count: 3 }))],
      [
        'positive count with no rows',
        () => Promise.resolve(jsonResponse({ count: 1, results: [] })),
      ],
      ['unreadable rule', () => Promise.resolve(jsonResponse({ count: 1, results: [null] }))],
      [
        'effective on the reference date',
        () =>
          Promise.resolve(
            jsonResponse({
              count: 1,
              results: [{ document_number: '2026-22888', effective_on: '2026-12-02' }],
            }),
          ),
      ],
      [
        'incomplete page',
        () =>
          Promise.resolve(
            jsonResponse({
              count: 2,
              results: [{ document_number: '2026-22888', effective_on: '2026-12-03' }],
            }),
          ),
      ],
      [
        'missing effective date',
        () =>
          Promise.resolve(jsonResponse({ count: 1, results: [{ document_number: '2026-22888' }] })),
      ],
      [
        'malformed document number',
        () =>
          Promise.resolve(
            jsonResponse({
              count: 1,
              results: [{ document_number: 123, effective_on: '2027-01-11' }],
            }),
          ),
      ],
    ])(
      'degrades cleanly in 1 attempt with no retries and without caching on %s',
      async (_label, responder) => {
        fetchMock.mockImplementationOnce(responder);
        const first = await service.listPendingPartRules(
          40,
          '721',
          '2026-12-02',
          createMockContext(),
        );
        expect(first.degraded).toBe(true);
        expect(first.rules).toEqual([]);
        expect(first.totalCount).toBe(0);
        expect(first.notice).toMatch(/could not be checked/i);
        expect(first.notice).toContain('regulations_search_rules');
        // Single attempt, zero retries
        expect(fetchMock).toHaveBeenCalledTimes(1);

        // Failures are never cached — next call hits upstream and succeeds
        fetchMock.mockResolvedValueOnce(jsonResponse({ count: 0, results: [] }));
        const second = await service.listPendingPartRules(
          40,
          '721',
          '2026-12-02',
          createMockContext(),
        );
        expect(second).toEqual({ rules: [], totalCount: 0, degraded: false });
        expect(fetchMock).toHaveBeenCalledTimes(2);
      },
    );

    it.each(['headers', 'body'])(
      'bounds the wait for %s to eight seconds in one attempt',
      async (stage) => {
        const { fetchWithTimeout } = await vi.importActual<
          typeof import('@cyanheads/mcp-ts-core/utils')
        >('@cyanheads/mcp-ts-core/utils');
        vi.useFakeTimers();
        fetchMock.mockImplementationOnce(fetchWithTimeout);
        const upstream = vi.fn((_url: string, { signal }: { signal: AbortSignal }) => {
          if (stage === 'headers') {
            return new Promise<Response>((_resolve, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            });
          }
          return Promise.resolve(
            new Response(
              new ReadableStream({
                start(controller) {
                  controller.enqueue(new TextEncoder().encode('{"count":'));
                  signal.addEventListener('abort', () => controller.error(signal.reason), {
                    once: true,
                  });
                },
              }),
            ),
          );
        });
        vi.stubGlobal('fetch', upstream);

        const pending = service.listPendingPartRules(40, '721', '2026-12-02', createMockContext());
        await vi.advanceTimersByTimeAsync(7_999);
        const signal = upstream.mock.calls[0]![1].signal;
        expect(signal.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(signal.aborted).toBe(true);
        const res = await pending;
        expect(res.degraded).toBe(true);
        expect(res.rules).toEqual([]);
        expect(res.notice).toMatch(/could not be checked/i);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(upstream).toHaveBeenCalledTimes(1);
        fetchMock.mockResolvedValueOnce(jsonResponse({ count: 0 }));
        const fresh = await service.listPendingPartRules(
          40,
          '721',
          '2026-12-02',
          createMockContext(),
        );
        expect(fresh.degraded).toBe(false);
        expect(fetchMock).toHaveBeenCalledTimes(2);
      },
    );

    it('degrades without fetching when the request budget is already spent', async () => {
      vi.useFakeTimers();
      const ctx = createMockContext();
      requestBudget(ctx);
      await vi.advanceTimersByTimeAsync(REQUEST_BUDGET_MS + 10);

      const res = await service.listPendingPartRules(40, '721', '2026-12-02', ctx);
      expect(res.degraded).toBe(true);
      expect(res.rules).toEqual([]);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('does not cache a late response after the caller cancels', async () => {
      const late = Promise.withResolvers<Response>();
      fetchMock.mockReturnValueOnce(late.promise).mockResolvedValueOnce(jsonResponse({ count: 0 }));
      const controller = new AbortController();
      const pending = service.listPendingPartRules(
        40,
        '721',
        '2026-12-02',
        createMockContext({ signal: controller.signal }),
      );
      controller.abort('cancelled');
      late.resolve(jsonResponse({ count: 0 }));
      await expect(pending).rejects.toBe('cancelled');
      await service.listPendingPartRules(40, '721', '2026-12-02', createMockContext());
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('keeps caller changes to both fresh and cached rules out of later reads', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          count: 1,
          results: [{ document_number: '2026-21051', effective_on: '2026-12-14', title: 'Rule A' }],
        }),
      );
      const read = () => service.listPendingPartRules(40, '721', '2026-12-02', createMockContext());
      const fresh = await read();
      fresh.rules[0]!.title = 'Changed locally';
      const warm = await read();
      expect(warm.rules[0]!.title).toBe('Rule A');
      warm.rules.pop();
      expect((await read()).rules.map((row) => row.documentNumber)).toEqual(['2026-21051']);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('caches successful results per (title, part, afterDate), honors TTL, and evicts oldest past cap', async () => {
      vi.useFakeTimers();
      fetchMock.mockImplementation(() =>
        Promise.resolve(
          jsonResponse({
            count: 1,
            results: [
              {
                document_number: '2026-21051',
                citation: '91 FR 65461',
                effective_on: '2026-12-14',
                title: 'Rule A',
              },
            ],
          }),
        ),
      );

      const a = await service.listPendingPartRules(40, '721', '2026-12-02', createMockContext());
      const b = await service.listPendingPartRules(40, '721', '2026-12-02', createMockContext());
      expect(a).toEqual(b);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Different date misses cache
      await service.listPendingPartRules(40, '721', '2026-12-03', createMockContext());
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // Advancing past 15-minute TTL re-fetches on a fresh request
      await vi.advanceTimersByTimeAsync(15 * 60_000 + 1);
      await service.listPendingPartRules(40, '721', '2026-12-02', createMockContext());
      expect(fetchMock).toHaveBeenCalledTimes(3);

      // Fill past 64-entry cache cap so oldest entry (40/1/2026-12-02) is evicted
      fetchMock.mockClear();
      for (let i = 1; i <= 65; i++) {
        await service.listPendingPartRules(40, String(i), '2026-12-02', createMockContext());
      }
      expect(fetchMock).toHaveBeenCalledTimes(65);
      // Part 1 was evicted, so fetching it again hits upstream
      await service.listPendingPartRules(40, '1', '2026-12-02', createMockContext());
      expect(fetchMock).toHaveBeenCalledTimes(66);
    });

    it('aborts only the cancelling caller’s request on concurrent misses for one part', async () => {
      const second = Promise.withResolvers<Response>();
      fetchMock
        .mockImplementationOnce(
          (_url: string, _ms: number, _ctx: unknown, { signal }: { signal: AbortSignal }) =>
            new Promise<Response>((_resolve, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            }),
        )
        .mockReturnValueOnce(second.promise);

      const ctrlA = new AbortController();
      const ctrlB = new AbortController();
      const callA = service.listPendingPartRules(
        40,
        '721',
        '2026-12-02',
        createMockContext({ signal: ctrlA.signal }),
      );
      const callB = service.listPendingPartRules(
        40,
        '721',
        '2026-12-02',
        createMockContext({ signal: ctrlB.signal }),
      );

      ctrlA.abort('caller A cancelled');
      await expect(callA).rejects.toBe('caller A cancelled');
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[0]![3].signal.reason).toBe('caller A cancelled');
      expect(fetchMock.mock.calls[1]![3].signal.aborted).toBe(false);

      // Upstream completes: Caller B gets the real rules and populates cache
      second.resolve(
        jsonResponse({
          count: 1,
          results: [
            {
              document_number: '2026-21051',
              citation: '91 FR 65461',
              effective_on: '2026-12-14',
              title: 'SNUR Rule',
            },
          ],
        }),
      );
      const resB = await callB;
      expect(resB.degraded).toBe(false);
      expect(resB.rules.map((r) => r.documentNumber)).toEqual(['2026-21051']);

      // Subsequent call hits cache populated by B
      const resC = await service.listPendingPartRules(40, '721', '2026-12-02', createMockContext());
      expect(resC.rules.map((r) => r.documentNumber)).toEqual(['2026-21051']);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('aborts the underlying fetch when the sole caller cancels mid-flight', async () => {
      let capturedSignal: AbortSignal | undefined;
      fetchMock.mockImplementationOnce(
        (_url: string, _ms: number, _ctx: unknown, init?: { signal?: AbortSignal }) => {
          capturedSignal = init?.signal;
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
          });
        },
      );

      const ctrl = new AbortController();
      const pending = service.listPendingPartRules(
        40,
        '721',
        '2026-12-02',
        createMockContext({ signal: ctrl.signal }),
      );
      ctrl.abort('solo cancel');
      await expect(pending).rejects.toBe('solo cancel');
      expect(capturedSignal?.aborted).toBe(true);
    });

    it('serves the next caller while an aborted request is still tearing down', async () => {
      let rejectFirst!: (reason: unknown) => void;
      fetchMock
        .mockImplementationOnce(
          () =>
            new Promise<Response>((_resolve, reject) => {
              // Socket teardown can finish after the next request starts.
              rejectFirst = reject;
            }),
        )
        .mockResolvedValueOnce(
          jsonResponse({
            count: 1,
            results: [
              {
                document_number: '2026-22888',
                citation: '91 FR 72433',
                effective_on: '2027-01-11',
                title: 'Fresh Rule',
              },
            ],
          }),
        );

      const ctrl = new AbortController();
      const first = service.listPendingPartRules(
        40,
        '721',
        '2026-12-02',
        createMockContext({ signal: ctrl.signal }),
      );
      ctrl.abort('solo cancel');
      const secondPromise = service.listPendingPartRules(
        40,
        '721',
        '2026-12-02',
        createMockContext(),
      );
      rejectFirst(new DOMException('aborted', 'AbortError'));
      await expect(first).rejects.toBe('solo cancel');
      const second = await secondPromise;
      expect(second.degraded).toBe(false);
      expect(second.rules.map((r) => r.documentNumber)).toEqual(['2026-22888']);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });
});
