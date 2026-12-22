/**
 * @fileoverview Tests for RegulationsGovService — verifies JSON:API unwrapping of
 * dockets/documents/comments, the comment detail attachment-only detection
 * (stub body + attachment → attachmentOnly), attachment order and withheld files,
 * the docket existence lookup, the 429 → rate_limited mapping, how
 * the two "no such record" statuses (404, and the 400 the API uses for an ID it
 * cannot parse) both reach not_found while every other 400 reaches domain validation,
 * and the no-key internal invariant guard. Raw `fetch` is mocked
 * globally; the server config is mocked so the key state is deterministic per
 * suite.
 * @module tests/services/regulations-gov-service.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openCommentCursor } from '@/services/regulations-gov/comment-cursor.js';
import { bestCpuMs, CPU_TIMED_TEST_TIMEOUT_MS, expectLinearGrowth } from '../helpers/cpu-time.js';

const configMock = vi.hoisted(() => ({
  regulationsGovApiKey: 'test-key' as string | undefined,
  regulationsGovBaseUrl: 'https://api.regulations.gov/v4',
  federalRegisterBaseUrl: 'https://www.federalregister.gov/api/v1',
  ecfrBaseUrl: 'https://www.ecfr.gov/api',
  ecfrMirrorPath: './data/test.sqlite',
  ecfrMirrorRefreshCron: '0 4 * * 0',
}));
vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => configMock,
}));

const { RegulationsGovService } = await import(
  '@/services/regulations-gov/regulations-gov-service.js'
);

const fetchSpy = vi.spyOn(globalThis, 'fetch');

function jsonApiResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/vnd.api+json' },
  });
}

function newService(): InstanceType<typeof RegulationsGovService> {
  return new RegulationsGovService({} as AppConfig, {} as StorageService);
}

/**
 * The 400 Regulations.gov returns for a single-resource lookup whose ID it
 * cannot parse — copied from the live API, which answers `/v4/dockets/NO-SUCH-
 * DOCKET-XYZ` with exactly this body rather than the 404 it uses for a
 * well-formed ID that matches no record.
 */
function invalidId(id: string): Response {
  return new Response(JSON.stringify({ errors: [{ status: '400', title: `Invalid ID: ${id}` }] }), {
    status: 400,
    headers: { 'content-type': 'application/vnd.api+json' },
  });
}

describe('RegulationsGovService', () => {
  beforeEach(() => {
    // Reset call history + implementation, but keep the spy installed so no test
    // ever reaches the real Regulations.gov endpoint: a call no test layered a
    // fake for rejects rather than going out.
    fetchSpy.mockReset();
    fetchSpy.mockRejectedValue(new Error('unmocked fetch'));
    configMock.regulationsGovApiKey = 'test-key';
  });

  it('reports hasKey from the configured key', () => {
    expect(newService().hasKey()).toBe(true);
    configMock.regulationsGovApiKey = undefined;
    expect(newService().hasKey()).toBe(false);
  });

  it('throws an internal invariant error without hitting the network when no key is configured', async () => {
    // The keyed tools gate on hasKey() and surface the agent-facing auth_required
    // error; reaching a service method without a key is an internal invariant
    // violation, so the service throws InternalError and never calls fetch.
    configMock.regulationsGovApiKey = undefined;
    const ctx = createMockContext();
    const err = await newService()
      .getDocket({ docketId: 'EPA-HQ-OAR-2025-0194', perPage: 25, page: 1 }, ctx)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.InternalError);
    // No upstream call should have been attempted without a key.
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('unwraps a docket and its documents from JSON:API', async () => {
    fetchSpy
      .mockResolvedValueOnce(
        jsonApiResponse({
          data: {
            id: 'EPA-HQ-OAR-2025-0194',
            type: 'dockets',
            attributes: {
              title: 'NAAQS Rulemaking',
              docketType: 'Rulemaking',
              agencyId: 'EPA',
              rin: '2060-AV12',
              objectId: '0900006484abcdef',
              dkAbstract: 'A docket.',
              modifyDate: '2025-06-01',
            },
          },
        }),
      )
      .mockResolvedValueOnce(
        jsonApiResponse({
          data: [
            {
              id: 'EPA-HQ-OAR-2025-0194-0001',
              type: 'documents',
              attributes: {
                documentType: 'Proposed Rule',
                title: 'NPRM',
                postedDate: '2025-05-01',
                objectId: '0900006484111111',
                frDocNum: '2025-14555',
                commentEndDate: '2025-08-01',
                withdrawn: false,
              },
            },
          ],
          meta: { totalElements: 1 },
        }),
      );

    const ctx = createMockContext();
    const result = await newService().getDocket(
      { docketId: 'EPA-HQ-OAR-2025-0194', perPage: 25, page: 1 },
      ctx,
    );
    expect(result.title).toBe('NAAQS Rulemaking');
    expect(result.documentCount).toBe(1);
    expect(result.documents[0]!.objectId).toBe('0900006484111111');
    expect(result.documents[0]!.frDocNum).toBe('2025-14555');
    expect(result.documents[0]!.subtype).toBeNull();
    expect(result).not.toHaveProperty('subtypeCounts');
  });

  describe('docket document search', () => {
    /** The docket answers; the documents page is what the test reads the URL of. */
    function serveDocketThenDocuments(): void {
      fetchSpy
        .mockResolvedValueOnce(
          jsonApiResponse({ data: { id: 'EPA-HQ-OW-2022-0114', type: 'dockets', attributes: {} } }),
        )
        .mockResolvedValueOnce(jsonApiResponse({ data: [], meta: { totalElements: 549 } }));
    }

    const documentsParams = () => new URL(String(fetchSpy.mock.calls[1]![0])).searchParams;

    it.each([
      { buckets: [], counts: [] },
      {
        buckets: [{ label: 'Correction', docCount: 2 }],
        counts: [{ subtype: 'Correction', count: 2 }],
      },
    ])(
      'keeps upstream buckets independent of the filtered total ($counts)',
      async ({ buckets, counts }) => {
        fetchSpy.mockResolvedValueOnce(jsonApiResponse({ data: {} })).mockResolvedValueOnce(
          jsonApiResponse({
            data: [],
            meta: { totalElements: 0, aggregations: { subtype: buckets } },
          }),
        );
        const result = await newService().getDocket(
          {
            docketId: 'EPA-HQ-OW-2022-0114',
            perPage: 25,
            page: 1,
            documentTypes: ['Rule'],
            subtype: 'Economic Analysis',
            searchTerm: 'water',
          },
          createMockContext(),
        );
        expect(documentsParams().get('filter[subtype]')).toBe('Economic Analysis');
        expect(documentsParams().get('filter[searchTerm]')).toBe('water');
        expect(documentsParams().get('filter[documentType]')).toBe('Rule');
        expect(result).toMatchObject({ documentCount: 0, subtypeCounts: counts });
      },
    );

    it('lists newest first and sends no search term when none is given', async () => {
      serveDocketThenDocuments();
      await newService().getDocket(
        { docketId: 'EPA-HQ-OW-2022-0114', perPage: 25, page: 1 },
        createMockContext(),
      );
      const params = documentsParams();
      expect(params.get('sort')).toBe('-postedDate');
      expect(params.has('filter[searchTerm]')).toBe(false);
      expect(params.has('filter[subtype]')).toBe(false);
    });

    it('sends a search term and drops the sort, keeping Regulations.gov relevance order', async () => {
      // Live: "economic analysis" ranks EPA-HQ-OW-2022-0114-3084 5th unsorted, and
      // out of the first five under -postedDate.
      serveDocketThenDocuments();
      const result = await newService().getDocket(
        {
          docketId: 'EPA-HQ-OW-2022-0114',
          searchTerm: 'economic analysis',
          documentTypes: ['Proposed Rule', 'Rule'],
          perPage: 25,
          page: 22,
        },
        createMockContext(),
      );
      const params = documentsParams();
      expect(params.get('filter[searchTerm]')).toBe('economic analysis');
      expect(params.has('sort')).toBe(false);
      expect(params.getAll('filter[documentType]')).toEqual(['Proposed Rule', 'Rule']);
      expect(params.get('filter[docketId]')).toBe('EPA-HQ-OW-2022-0114');
      expect(params.get('page[number]')).toBe('22');
      expect(result.documentCount).toBe(549);
    });
  });

  describe('document detail', () => {
    /** Serves `answer` for one document path on the Regulations.gov host; anything else rejects. */
    function serveDocument(documentId: string, answer: () => Response): void {
      fetchSpy.mockImplementation((input) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (
          url.hostname === 'api.regulations.gov' &&
          url.pathname === `/v4/documents/${documentId}`
        ) {
          return Promise.resolve(answer());
        }
        return Promise.reject(new Error(`unmocked fetch ${url.href}`));
      });
    }

    /** A detail payload trimmed to the attributes the service reads, as served 2026-10-29. */
    function detail(attributes: Record<string, unknown>, included: unknown[] = []) {
      return () =>
        jsonApiResponse({
          data: {
            id: 'X',
            type: 'documents',
            attributes: {
              docketId: 'EPA-HQ-OW-2022-0114',
              title: '2024 Economic Analysis',
              documentType: 'Supporting & Related Material',
              postedDate: '2024-04-26T04:00:00Z',
              frDocNum: null,
              objectId: '09000064864c16ca',
              withdrawn: false,
              docAbstract: 'USEPA, Office of Water.',
              restrictReasonType: null,
              restrictReason: null,
              ...attributes,
            },
          },
          included,
        });
    }

    it('asks for the attachments and relays the main file, pages, and abstract', async () => {
      serveDocument(
        'EPA-HQ-OW-2022-0114-3084',
        detail({
          pageCount: 422,
          fileFormats: [
            {
              fileUrl: 'https://downloads.regulations.gov/EPA-HQ-OW-2022-0114-3084/content.pdf',
              format: 'pdf',
              size: 5_968_902,
            },
          ],
        }),
      );
      const doc = await newService().getDocument('EPA-HQ-OW-2022-0114-3084', createMockContext());
      expect(new URL(String(fetchSpy.mock.calls[0]![0])).searchParams.get('include')).toBe(
        'attachments',
      );
      expect(doc).toEqual({
        subtype: null,
        reasonWithdrawn: null,
        commentEndDate: null,
        commentPeriodOpen: null,
        documentId: 'EPA-HQ-OW-2022-0114-3084',
        docketId: 'EPA-HQ-OW-2022-0114',
        title: '2024 Economic Analysis',
        documentType: 'Supporting & Related Material',
        postedDate: '2024-04-26T04:00:00Z',
        frDocNum: null,
        objectId: '09000064864c16ca',
        withdrawn: false,
        abstract: 'USEPA, Office of Water.',
        pageCount: 422,
        fileFormats: [
          {
            format: 'pdf',
            fileUrl: 'https://downloads.regulations.gov/EPA-HQ-OW-2022-0114-3084/content.pdf',
            size: 5_968_902,
          },
        ],
        attachments: [],
        restrictReasonType: null,
      });
    });

    it('relays a document with no main file as empty formats and no page count, with its attachments in docOrder', async () => {
      // Live: FAA-2016-9362-0009 — fileFormats null, pageCount 0, docAbstract null.
      const att = (docOrder: number, file: string | null, restrictReasonType: string | null) => ({
        id: `att-${docOrder}`,
        type: 'attachments',
        attributes: {
          docOrder,
          title: `Attachment ${docOrder}`,
          restrictReasonType,
          fileFormats: file ? [{ fileUrl: file, format: 'pdf', size: 231_617 }] : null,
        },
      });
      const url = 'https://downloads.regulations.gov/FAA-2016-9362-0009/attachment_1.pdf';
      serveDocument(
        'FAA-2016-9362-0009',
        detail({ fileFormats: null, pageCount: 0, docAbstract: null }, [
          att(2, null, 'Copyrighted'),
          att(1, url, null),
        ]),
      );
      const doc = await newService().getDocument('FAA-2016-9362-0009', createMockContext());
      expect(doc.fileFormats).toEqual([]);
      expect(doc.pageCount).toBeNull();
      expect(doc.abstract).toBeNull();
      expect(doc.attachments).toEqual([
        {
          title: 'Attachment 1',
          formats: [{ format: 'pdf', fileUrl: url, size: 231_617 }],
          restrictReasonType: null,
        },
        { title: 'Attachment 2', formats: [], restrictReasonType: 'Copyrighted' },
      ]);
    });

    it('relays a withheld document’s restriction and the page count it reports without a file', async () => {
      // Live: EPA-HQ-OW-2022-0114-3091 — no file, pageCount 22, "Copyrighted".
      serveDocument(
        'EPA-HQ-OW-2022-0114-3091',
        detail({ fileFormats: null, pageCount: 22, restrictReasonType: 'Copyrighted' }),
      );
      const doc = await newService().getDocument('EPA-HQ-OW-2022-0114-3091', createMockContext());
      expect(doc).toMatchObject({
        fileFormats: [],
        pageCount: 22,
        restrictReasonType: 'Copyrighted',
        attachments: [],
      });
    });

    it('keeps a main-file format with no URL out of the files', async () => {
      serveDocument(
        'EPA-HQ-OW-2022-0114-0027',
        detail({
          pageCount: 117,
          fileFormats: [
            { format: 'htm', fileUrl: '', size: 883_502 },
            {
              format: 'pdf',
              fileUrl: 'https://downloads.regulations.gov/EPA-HQ-OW-2022-0114-0027/content.pdf',
            },
          ],
        }),
      );
      const doc = await newService().getDocument('EPA-HQ-OW-2022-0114-0027', createMockContext());
      expect(doc.fileFormats).toEqual([
        {
          format: 'pdf',
          fileUrl: 'https://downloads.regulations.gov/EPA-HQ-OW-2022-0114-0027/content.pdf',
          size: null,
        },
      ]);
    });

    it('answers not_found naming a document ID that does not exist', async () => {
      // Live: GET /v4/documents/EPA-HQ-OW-2022-0114-9999999 is this 404.
      serveDocument(
        'EPA-HQ-OW-2022-0114-9999999',
        () =>
          new Response(
            JSON.stringify({
              errors: [
                { status: '404', title: 'The document with the specified ID could not be found.' },
              ],
            }),
            { status: 404 },
          ),
      );
      const err = await newService()
        .getDocument('EPA-HQ-OW-2022-0114-9999999', createMockContext())
        .catch((e: unknown) => e);
      expect((err as McpError).code).toBe(JsonRpcErrorCode.NotFound);
      expect((err as McpError).data?.reason).toBe('not_found');
      expect((err as McpError).message).toBe(
        'Regulations.gov has no document EPA-HQ-OW-2022-0114-9999999.',
      );
    });

    it('answers not_found the same way for an ID the endpoint cannot parse', async () => {
      serveDocument('NOPE_X', () => invalidId('NOPE_X'));
      const err = await newService()
        .getDocument('NOPE_X', createMockContext())
        .catch((e: unknown) => e);
      expect((err as McpError).data?.reason).toBe('not_found');
      expect((err as McpError).message).toContain('NOPE_X');
    });

    it('lets every other failure through rather than reading it as a missing document', async () => {
      serveDocument(
        'EPA-HQ-OW-2022-0114-3084',
        () => new Response('{}', { status: 429, headers: { 'retry-after': '60' } }),
      );
      const err = await newService()
        .getDocument('EPA-HQ-OW-2022-0114-3084', createMockContext())
        .catch((e: unknown) => e);
      expect((err as McpError).data?.reason).toBe('rate_limited');
    });
  });

  it('relays each docket document’s openForComment as commentPeriodOpen, null when absent', async () => {
    // EPA-HQ-OW-2022-0114-0027 and IRS-2026-0925-0001 as Regulations.gov served them
    // on 2026-09-25; the third omits the attribute entirely.
    const doc = (id: string, objectId: string, attributes: Record<string, unknown>) => ({
      id,
      type: 'documents',
      attributes: {
        documentType: 'Proposed Rule',
        title: id,
        postedDate: '2023-03-29T04:00:00Z',
        objectId,
        withdrawn: false,
        ...attributes,
      },
    });
    fetchSpy
      .mockResolvedValueOnce(
        jsonApiResponse({ data: { id: 'X', type: 'dockets', attributes: {} } }),
      )
      .mockResolvedValueOnce(
        jsonApiResponse({
          data: [
            doc('EPA-HQ-OW-2022-0114-0027', '0900006485883ec6', {
              commentEndDate: '2023-05-31T03:59:59Z',
              openForComment: false,
            }),
            doc('IRS-2026-0925-0001', '0900006487000001', {
              commentEndDate: '2026-09-26T03:59:59Z',
              openForComment: true,
            }),
            doc('IRS-2026-0925-0022', '0900006487000022', { commentEndDate: null }),
          ],
          meta: { totalElements: 3 },
        }),
      );

    const result = await newService().getDocket(
      { docketId: 'X', perPage: 25, page: 1 },
      createMockContext(),
    );
    expect(result.documents.map((d) => [d.commentEndDate, d.commentPeriodOpen])).toEqual([
      ['2023-05-31T03:59:59Z', false],
      ['2026-09-26T03:59:59Z', true],
      [null, null],
    ]);
  });

  it('flags attachmentOnly when the body is a "See Attached" stub and attachments exist', async () => {
    fetchSpy.mockResolvedValueOnce(
      jsonApiResponse({
        data: {
          id: 'EPA-HQ-OAR-2025-0194-31102',
          type: 'comments',
          attributes: {
            title: 'Comment from Org',
            comment: 'See attached',
            postedDate: '2025-07-01',
            organization: 'Acme Org',
            docketId: 'EPA-HQ-OAR-2025-0194',
            commentOnDocumentId: 'EPA-HQ-OAR-2025-0194-0001',
            withdrawn: false,
          },
        },
        included: [
          {
            id: 'att-1',
            type: 'attachments',
            attributes: {
              title: 'Detailed comments',
              fileFormats: [
                { format: 'pdf', fileUrl: 'https://downloads.regulations.gov/x.pdf', size: 102400 },
              ],
            },
          },
        ],
      }),
    );

    const ctx = createMockContext();
    const detail = await newService().getComment('EPA-HQ-OAR-2025-0194-31102', ctx);
    expect(detail.attachmentOnly).toBe(true);
    expect(detail.attachments).toHaveLength(1);
    expect(detail.attachments[0]!.formats[0]!.fileUrl).toBe(
      'https://downloads.regulations.gov/x.pdf',
    );
    expect(detail.organization).toBe('Acme Org');
  });

  it.each([
    'See attached file(s)',
    'See attached file',
    'See attached files.',
    'See attachments',
    'See attachment(s)',
    'Please see attached',
    'See the attached document',
    'Please see the files attached.',
    'See the attached comments from Lakewood Water District.',
    'Attached is a comment letter by Thurston Public Utility District (PUD) regarding the Per- and Polyfluoroalkyl Substances National Primary Drinking Water Regulation.',
    'Please see the attached documents with comments and editorial corrections submitted by the City of Tulsa Water and Sewer Department.',
    'See attached file regarding Docket ID: EPA-HQ-OW-2022-0114; Proposed PFAS Drinking Water Standards',
    'See attached file regarding Docket ID: EPA-HQ-OW-2022-0114; Proposed PFAS Drinking Water Standards.',
    'See attached file regarding Docket ID: EPA-HQ-OW-2022-0114',
    'See attached file regarding Docket ID: EPA-HQ-OW-2022-0114.',
    'Please see the attached comments regarding Docket ID No. EPA-HQ-OW-2022-0114.',
    'See attached document(s) regarding Docket ID #EPA-HQ-OW-2022-0114; National Primary Drinking Water Regulation',
    'See the attached files regarding Docket ID EPA-HQ-OW-2022-0114; Per- and Polyfluoroalkyl Substances (PFAS) Rule',
    '',
  ])('flags attachmentOnly for the real stub phrasing %j', async (stub) => {
    fetchSpy.mockResolvedValueOnce(
      jsonApiResponse({
        data: {
          id: 'EPA-HQ-OAR-2025-0194-99',
          type: 'comments',
          attributes: { title: 'Comment', comment: stub, postedDate: '2025-07-01' },
        },
        included: [
          {
            id: 'att-1',
            type: 'attachments',
            attributes: {
              title: 'doc',
              fileFormats: [{ format: 'pdf', fileUrl: 'https://x/y.pdf', size: 1 }],
            },
          },
        ],
      }),
    );
    const detail = await newService().getComment('EPA-HQ-OAR-2025-0194-99', createMockContext());
    expect(detail.attachmentOnly).toBe(true);
  });

  it('does not flag attachmentOnly when "see attached" leads a substantive body', async () => {
    fetchSpy.mockResolvedValueOnce(
      jsonApiResponse({
        data: {
          id: 'EPA-HQ-OAR-2025-0194-98',
          type: 'comments',
          attributes: {
            title: 'Comment',
            comment: 'See the attached report for my detailed analysis of why this rule fails.',
            postedDate: '2025-07-01',
          },
        },
        included: [
          {
            id: 'att-1',
            type: 'attachments',
            attributes: {
              title: 'doc',
              fileFormats: [{ format: 'pdf', fileUrl: 'https://x/y.pdf', size: 1 }],
            },
          },
        ],
      }),
    );
    const detail = await newService().getComment('EPA-HQ-OAR-2025-0194-98', createMockContext());
    expect(detail.attachmentOnly).toBe(false);
    expect(detail.bodyText).toContain('detailed analysis');
  });

  it.each([
    [
      'a short independent argument',
      'I oppose this rule because monitoring costs will close small systems. See the attached budget.',
      true,
    ],
    [
      'a cover-note opener followed by a position',
      'See the attached comments from Lakewood Water District. We oppose the rule.',
      true,
    ],
    [
      'a cover-note opener followed by reasoning',
      'See the attached comments from Lakewood Water District because the rule underestimates costs.',
      true,
    ],
    ['an attachment reference without attachments', 'Please see the files attached.', false],
    [
      'a docket-reference cover line without attachments',
      'See attached file regarding Docket ID: EPA-HQ-OW-2022-0114; Proposed PFAS Drinking Water Standards',
      false,
    ],
    [
      'a docket-reference cover line followed by a prose sentence',
      'See attached file regarding Docket ID: EPA-HQ-OW-2022-0114; Proposed PFAS Drinking Water Standards. We oppose this rule.',
      true,
    ],
    [
      'a docket-reference cover line followed by inline prose after semicolon',
      'See attached file regarding Docket ID: EPA-HQ-OW-2022-0114; I oppose this rule because compliance costs are too high.',
      true,
    ],
    [
      'a docket-reference cover line followed by a second paragraph',
      'See attached file regarding Docket ID: EPA-HQ-OW-2022-0114; Proposed PFAS Drinking Water Standards\n\nWe urge the EPA to revise the monitoring schedule.',
      true,
    ],
    [
      'a bare docket-reference cover line followed by a newline and prose',
      'See attached file regarding Docket ID: EPA-HQ-OW-2022-0114\nWe oppose this rule.',
      true,
    ],
    [
      'a long inline letter',
      `See attached file(s)\n\n${'Small utilities need more time to meet the monitoring requirements. '.repeat(15)}`.trim(),
      true,
    ],
  ])('keeps attachmentOnly false for %s', async (_label, comment, withAttachment) => {
    fetchSpy.mockResolvedValueOnce(
      jsonApiResponse({
        data: { id: 'EPA-HQ-OAR-2025-0194-99', type: 'comments', attributes: { comment } },
        included: withAttachment
          ? [{ id: 'att-1', type: 'attachments', attributes: { title: 'Comment' } }]
          : [],
      }),
    );
    const detail = await newService().getComment('EPA-HQ-OAR-2025-0194-99', createMockContext());
    expect(detail.attachmentOnly).toBe(false);
    expect(detail.bodyText).toBe(comment);
  });

  it(
    'classifies long comment bodies in linear time',
    async () => {
      const id = 'EPA-HQ-OAR-2025-0194-99';
      const service = newService();
      const classify = async (comment: string) => {
        fetchSpy.mockResolvedValueOnce(
          jsonApiResponse({
            data: { id, type: 'comments', attributes: { comment } },
            included: [{ id: 'att-1', type: 'attachments', attributes: { title: 'Comment' } }],
          }),
        );
        const detail = await service.getComment(id, createMockContext());
        return detail.attachmentOnly;
      };
      const prefix = 'See attached comments from ';
      const docketPrefix = 'See attached file regarding Docket ID: ';
      const docketTitlePrefix = 'See attached file regarding Docket ID: EPA-HQ-OW-2022-0114; ';
      const shapes = [
        { text: (size: number) => `${prefix}${'1'.repeat(size)}.`, max: 320_000, expected: true },
        {
          text: (size: number) => `${prefix}${'A '.repeat(size / 2)}\nx`,
          max: 80_000,
          expected: false,
        },
        {
          text: (size: number) => `${prefix}${'A\r\n '.repeat(size / 4)}x`,
          max: 80_000,
          expected: false,
        },
        {
          text: (size: number) => `${docketPrefix}${'A-'.repeat(size / 2)}A`,
          max: 80_000,
          expected: true,
        },
        {
          text: (size: number) => `${docketPrefix}${'A-'.repeat(size / 2)}\nx`,
          max: 80_000,
          expected: false,
        },
        {
          text: (size: number) => `${docketTitlePrefix}${'1'.repeat(size)}.`,
          max: 320_000,
          expected: true,
        },
        {
          text: (size: number) => `${docketTitlePrefix}${'A '.repeat(size / 2)}\nx`,
          max: 80_000,
          expected: false,
        },
        {
          text: (size: number) => `${docketTitlePrefix}${'A\r\n '.repeat(size / 4)}x`,
          max: 80_000,
          expected: false,
        },
      ];
      for (const { text, max, expected } of shapes) {
        const small = text(5_000);
        for (let size = 5_000; size <= max; size *= 2) {
          const large = text(size);
          expect(await classify(large)).toBe(expected);
          const [smallMs, largeMs] = await bestCpuMs(
            () => classify(small),
            () => classify(large),
          );
          expect(largeMs).toBeLessThan(20);
          expect(largeMs / Math.max(smallMs, 0.05)).toBeLessThan(256);
        }
      }
    },
    CPU_TIMED_TEST_TIMEOUT_MS,
  );

  it.each([
    [
      {
        subtype: 'Public Comment',
        category: 'Health Care Professional/Association - Other Health Care Professional',
      },
      'Public Comment',
      'Health Care Professional/Association - Other Health Care Professional',
    ],
    [{ subtype: 'Comment(s)', category: null }, 'Comment(s)', null],
    [{ subtype: null }, null, null],
    [{}, null, null],
  ])('relays sparse upstream comment classifications %j', async (attributes, subtype, category) => {
    const id = 'EPA-HQ-OAR-2025-0194-99';
    fetchSpy.mockResolvedValueOnce(jsonApiResponse({ data: { id, type: 'comments', attributes } }));
    const detail = await newService().getComment(id, createMockContext());
    expect(detail).toMatchObject({ subtype, category });
  });

  it('translates a 404 into an actionable not_found', async () => {
    fetchSpy.mockResolvedValueOnce(new Response('{}', { status: 404 }));
    const err = await newService()
      .getDocket({ docketId: 'NOPE-0000', perPage: 25, page: 1 }, createMockContext())
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.NotFound);
    expect((err as McpError).message).toMatch(/Regulations\.gov/i);
    expect((err as McpError).data?.reason).toBe('not_found');
  });

  it('translates the 400 Regulations.gov uses for an unusable docket ID into not_found', async () => {
    // Regression: a syntactically valid but unparseable ID comes back 400, not
    // 404, so the caller saw "Regulations.gov returned HTTP 400" with the raw
    // upstream body instead of the tool's not-found contract.
    fetchSpy.mockResolvedValueOnce(invalidId('NO-SUCH-DOCKET-XYZ'));
    const err = await newService()
      .getDocket({ docketId: 'NO-SUCH-DOCKET-XYZ', perPage: 25, page: 1 }, createMockContext())
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.NotFound);
    expect((err as McpError).data?.reason).toBe('not_found');
    expect((err as McpError).message).toContain('NO-SUCH-DOCKET-XYZ');
    expect((err as McpError).message).not.toMatch(/HTTP 400/);
  });

  it('translates an unusable comment ID the same way', async () => {
    fetchSpy.mockResolvedValueOnce(invalidId('NO-SUCH-COMMENT-XYZ'));
    const err = await newService()
      .getComment('NO-SUCH-COMMENT-XYZ', createMockContext())
      .catch((e: unknown) => e);

    expect((err as McpError).code).toBe(JsonRpcErrorCode.NotFound);
    expect((err as McpError).data?.reason).toBe('not_found');
  });

  it.each([
    ['a bad filter field name', 'Invalid filter field name: bogusFilter'],
    ['an out-of-range page size', 'Page size parameter must be a positive number of 5 or greater.'],
  ])('maps %s to domain validation rather than a missing record', async (_label, title) => {
    // 400 is overloaded upstream. Blanket-mapping it would tell the caller the
    // docket does not exist when the request itself was malformed.
    fetchSpy.mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify({ errors: [{ status: '400', title }] }), { status: 400 }),
      ),
    );
    const err = await newService()
      .getDocket({ docketId: 'EPA-HQ-OAR-2025-0194', perPage: 25, page: 1 }, createMockContext())
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.ValidationError);
    expect((err as McpError).data?.reason).toBeUndefined();
    // The upstream text still reaches the caller so the real mistake is visible.
    expect(String((err as McpError).data?.body)).toContain(title);
  });

  it('keeps inline body text and does not flag attachmentOnly for a substantive comment', async () => {
    fetchSpy.mockResolvedValueOnce(
      jsonApiResponse({
        data: {
          id: 'EPA-HQ-OAR-2025-0194-31103',
          type: 'comments',
          attributes: {
            title: 'Comment from Citizen',
            comment: '<p>I strongly support this rule because clean air matters.</p>',
            postedDate: '2025-07-02',
            firstName: 'Jane',
            lastName: 'Doe',
            withdrawn: false,
          },
        },
      }),
    );

    const ctx = createMockContext();
    const detail = await newService().getComment('EPA-HQ-OAR-2025-0194-31103', ctx);
    expect(detail.attachmentOnly).toBe(false);
    expect(detail.bodyText).toContain('clean air matters');
    expect(detail.bodyText).not.toContain('<p>');
    expect(detail.submitterName).toBe('Jane Doe');
  });

  it('maps a 429 response to a distinct rate_limited error', async () => {
    // Fresh response per attempt — withRetry retries rate-limit failures.
    fetchSpy.mockImplementation(() =>
      Promise.resolve(new Response('{}', { status: 429, headers: { 'retry-after': '60' } })),
    );
    const ctx = createMockContext();
    const err = await newService()
      .listComments({ filter: { docketId: 'EPA-HQ-OAR-2025-0194' }, perPage: 25, page: 1 }, ctx)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.RateLimited);
    expect((err as McpError).data?.reason).toBe('rate_limited');
  });

  it('list comments returns no body text (list endpoint never populates it)', async () => {
    fetchSpy.mockResolvedValueOnce(
      jsonApiResponse({
        data: [
          {
            id: 'EPA-HQ-OAR-2025-0194-31102',
            type: 'comments',
            attributes: {
              title: 'Comment from Gates, Andrew',
              documentType: 'Public Submission',
              postedDate: '2025-07-01',
              objectId: '0900006484222222',
              comment: '',
              withdrawn: false,
            },
          },
        ],
        meta: { totalElements: 4200 },
      }),
    );

    const ctx = createMockContext();
    const result = await newService().listComments(
      { filter: { docketId: 'EPA-HQ-OAR-2025-0194' }, perPage: 25, page: 1 },
      ctx,
    );
    expect(result.totalCount).toBe(4200);
    expect(result.comments[0]!.commentId).toBe('EPA-HQ-OAR-2025-0194-31102');
    // The summary shape carries no body field — bodies require detail mode.
    expect(result.comments[0]).not.toHaveProperty('bodyText');
  });

  describe('comment body decoding', () => {
    /** One comment detail whose `comment` attribute is `html`, read back through getComment. */
    async function bodyOf(html: string): Promise<string | null> {
      fetchSpy.mockResolvedValueOnce(
        jsonApiResponse({
          data: {
            id: 'EPA-HQ-OW-2022-0114-3057',
            type: 'comments',
            attributes: { title: 'Comment', comment: html, postedDate: '2023-05-10T04:00:00Z' },
          },
        }),
      );
      return (await newService().getComment('EPA-HQ-OW-2022-0114-3057', createMockContext()))
        .bodyText;
    }

    it('decodes named references outside the old table, as in a live campaign letter', async () => {
      // Verbatim from EPA-HQ-OW-2022-0114-3057: `&bull;` bullets between `<br/>`s.
      const body = await bodyOf(
        "I understand EPA&rsquo;s proposed rule would:<br/>&bull;<span style='padding-left: 30px'></span>provide safer drinking water;<br/>&bull;<span style='padding-left: 30px'></span>save thousands of lives.",
      );
      expect(body).toBe(
        'I understand EPA’s proposed rule would:\n•provide safer drinking water;\n•save thousands of lives.',
      );
      expect(body).not.toContain('&bull;');
    });

    it('decodes the wider HTML set — section sign, accented letters', async () => {
      expect(await bodyOf('<p>&sect; 141.61 &eacute;t&eacute; &frac12;</p>')).toBe(
        '§ 141.61 été ½',
      );
    });

    it('leaves a numeric reference naming no Unicode scalar value as written, and succeeds', async () => {
      // `&#1114112;` used to throw RangeError out of String.fromCodePoint and fail
      // the whole call; `&#0;` and `&#xD800;` decoded to a NUL and a lone surrogate.
      expect(await bodyOf('<p>ok &#1114112; after</p>')).toBe('ok &#1114112; after');
      expect(await bodyOf('a &#99999999999; &#0; &#xD800; b')).toBe(
        'a &#99999999999; &#0; &#xD800; b',
      );
    });

    it('leaves inherited property names and unknown names as written', async () => {
      // A plain-object table resolved `&constructor;` to Object's source text.
      expect(
        await bodyOf('<p>proto &constructor; &toString; &hasOwnProperty; &notanentity;</p>'),
      ).toBe('proto &constructor; &toString; &hasOwnProperty; &notanentity;');
    });

    it('does not decode the leading digits of a decimal reference that carries hex letters', async () => {
      expect(await bodyOf('x &#12ab; y')).toBe('x &#12ab; y');
    });

    it('strips tags before decoding, and decodes once', async () => {
      expect(await bodyOf('<b>real</b> &lt;b&gt;escaped&lt;/b&gt; &amp;lt;')).toBe(
        'real <b>escaped</b> &lt;',
      );
    });

    it('keeps a non-breaking space a plain space, as before', async () => {
      expect(await bodyOf('a&nbsp;b &nbsp; c')).toBe('a b c');
    });

    it('keeps text around a stray less-than sign instead of eating it as a tag', async () => {
      expect(await bodyOf('<p>levels < 4 ppt and <b>bold</b></p>')).toBe('levels < 4 ppt and bold');
    });

    it('keeps a less-than and a later greater-than that open no tag', async () => {
      // A tag opens with `<` then a letter, `/`, `!`, or `?`; `< 4` and `<4` open none.
      expect(await bodyOf('<p>between < 4 ppt and > 2 ppt</p>')).toBe(
        'between < 4 ppt and > 2 ppt',
      );
      expect(await bodyOf('limits <4 ppt, >2 ppt<br/>next')).toBe('limits <4 ppt, >2 ppt\nnext');
    });

    it(
      'strips a body of unclosed tag openers in linear time',
      async () => {
        // A run of `<` with no `>` made the tag pattern rescan to the end from every
        // opener: 1.1 s at 80k characters.
        const html = (n: number) => `${'<'.repeat(n)}x`;
        for (const n of [5_000, 20_000, 80_000]) {
          expect(await bodyOf(html(n))).toBe(html(n));
        }
        const [small, large] = [html(5_000), html(80_000)];
        const timings = await bestCpuMs(
          () => bodyOf(small),
          () => bodyOf(large),
        );
        expectLinearGrowth(timings, { factor: 16, capMs: 10 });
      },
      CPU_TIMED_TEST_TIMEOUT_MS,
    );
  });

  describe('comment detail dates and campaign count', () => {
    const campaign = {
      id: 'EPA-HQ-OW-2022-0114-3064',
      attributes: {
        subtype: 'Mass Mail Campaign',
        duplicateComments: 1,
        docAbstract: '51,437 similar comments',
      },
    };

    it('keeps the reported duplicate count even on a campaign with many copies', async () => {
      fetchSpy.mockResolvedValueOnce(jsonApiResponse({ data: campaign }));
      const detail = await newService().getComment(campaign.id, createMockContext());
      expect(detail).toMatchObject({ subtype: 'Mass Mail Campaign', duplicateComments: 1 });
    });

    it('preserves the agency’s campaign size as prose', async () => {
      fetchSpy.mockResolvedValueOnce(jsonApiResponse({ data: campaign }));
      const detail = await newService().getComment(campaign.id, createMockContext());
      expect(detail.abstract).toBe('51,437 similar comments');
    });

    it('keeps the submitter agency and withdrawal reason separate from organization and restrictions', async () => {
      fetchSpy.mockResolvedValueOnce(
        jsonApiResponse({
          data: {
            id: 'X-1',
            attributes: {
              govAgency: 'Tennessee Department of Transportation',
              govAgencyType: 'State',
              reasonWithdrawn: 'Replaced',
              withdrawn: true,
              restrictReason: 'Restricted',
            },
          },
        }),
      );
      const detail = await newService().getComment('X-1', createMockContext());
      expect(detail).toMatchObject({
        govAgency: 'Tennessee Department of Transportation',
        govAgencyType: 'State',
        organization: null,
        withdrawn: true,
        reasonWithdrawn: 'Replaced',
        restrictReason: 'Restricted',
      });
    });

    it('maps the upstream receiveDate, postmarkDate, and duplicateComments', async () => {
      // Real attribute names from GET /v4/comments/EPA-HQ-OW-2022-0114-1835. The
      // normalizer read `receivedDate`, which the API never sends.
      fetchSpy.mockResolvedValueOnce(
        jsonApiResponse({
          data: {
            id: 'EPA-HQ-OW-2022-0114-1835',
            type: 'comments',
            attributes: {
              title: 'Comment',
              comment: 'Text.',
              postedDate: '2023-06-05T04:00:00Z',
              receiveDate: '2023-05-30T04:00:00Z',
              postmarkDate: '2023-05-30T04:00:00Z',
              duplicateComments: 1,
            },
          },
        }),
      );
      const detail = await newService().getComment('EPA-HQ-OW-2022-0114-1835', createMockContext());
      expect(detail.receivedDate).toBe('2023-05-30T04:00:00Z');
      expect(detail.postmarkDate).toBe('2023-05-30T04:00:00Z');
      expect(detail.duplicateComments).toBe(1);
    });

    it('passes a mass-mail campaign count and a null postmark through as-is', async () => {
      fetchSpy.mockResolvedValueOnce(
        jsonApiResponse({
          data: {
            id: 'EPA-HQ-OAR-2023-0072-0856',
            type: 'comments',
            attributes: {
              title: 'Mass Comment Campaign',
              comment: 'See attached',
              postedDate: '2023-08-01T04:00:00Z',
              receiveDate: '2023-07-08T04:00:00Z',
              postmarkDate: null,
              duplicateComments: 99324,
            },
          },
        }),
      );
      const detail = await newService().getComment(
        'EPA-HQ-OAR-2023-0072-0856',
        createMockContext(),
      );
      expect(detail.duplicateComments).toBe(99324);
      expect(detail.postmarkDate).toBeNull();
    });

    it('reports null for each attribute the upstream omits', async () => {
      fetchSpy.mockResolvedValueOnce(
        jsonApiResponse({
          data: { id: 'X-1', type: 'comments', attributes: { title: 'Sparse' } },
        }),
      );
      const detail = await newService().getComment('X-1', createMockContext());
      expect(detail.receivedDate).toBeNull();
      expect(detail.postmarkDate).toBeNull();
      expect(detail.duplicateComments).toBeNull();
      expect(detail).toMatchObject({
        abstract: null,
        govAgency: null,
        govAgencyType: null,
        reasonWithdrawn: null,
      });
    });
  });

  describe('document resolution', () => {
    /** The live answer for `filter[frDocNum]=E9-25990`, trimmed to what the resolver reads. */
    function frHits(...hits: Array<{ id: string; objectId?: string; docketId?: string }>) {
      return jsonApiResponse({
        data: hits.map((h) => ({
          id: h.id,
          type: 'documents',
          attributes: {
            objectId: h.objectId,
            docketId: h.docketId,
            frDocNum: 'E9-25990',
            highlightedContent: '',
          },
        })),
        meta: { totalElements: hits.length },
      });
    }

    it('resolves an FR number through the exact-match frDocNum filter, not a text search', async () => {
      fetchSpy.mockResolvedValueOnce(
        frHits({
          id: 'FWS-R6-ES-2009-0065-0001',
          objectId: '0900006480a4cb43',
          docketId: 'FWS-R6-ES-2009-0065',
        }),
      );
      const resolved = await newService().resolveFrDocument('E9-25990', createMockContext());
      expect(resolved).toEqual({
        documentId: 'FWS-R6-ES-2009-0065-0001',
        objectId: '0900006480a4cb43',
        docketId: 'FWS-R6-ES-2009-0065',
      });
      const url = new URL(String(fetchSpy.mock.calls[0]![0]));
      expect(url.pathname).toBe('/v4/documents');
      expect(url.searchParams.get('filter[frDocNum]')).toBe('E9-25990');
      expect(url.searchParams.has('filter[searchTerm]')).toBe(false);
    });

    it('returns null on zero hits instead of borrowing an unrelated document', async () => {
      fetchSpy.mockResolvedValueOnce(frHits());
      expect(await newService().resolveFrDocument('2025-02345', createMockContext())).toBeNull();
    });

    it('skips a hit carrying no object ID', async () => {
      fetchSpy.mockResolvedValueOnce(
        frHits(
          { id: 'A-1', docketId: 'A' },
          { id: 'B-2', objectId: '0900006480000002', docketId: 'B' },
        ),
      );
      expect(await newService().resolveFrDocument('E9-25990', createMockContext())).toMatchObject({
        documentId: 'B-2',
        objectId: '0900006480000002',
      });
    });

    it('resolves a document ID to its object ID through the single-document endpoint', async () => {
      fetchSpy.mockResolvedValueOnce(
        jsonApiResponse({
          data: {
            id: 'EPA-HQ-OW-2022-0114-0027',
            type: 'documents',
            attributes: {
              objectId: '0900006485883ec6',
              docketId: 'EPA-HQ-OW-2022-0114',
              frDocNum: '2023-05471',
            },
          },
        }),
      );
      const resolved = await newService().resolveDocument(
        'EPA-HQ-OW-2022-0114-0027',
        createMockContext(),
      );
      expect(resolved).toEqual({
        documentId: 'EPA-HQ-OW-2022-0114-0027',
        objectId: '0900006485883ec6',
        docketId: 'EPA-HQ-OW-2022-0114',
      });
      expect(new URL(String(fetchSpy.mock.calls[0]![0])).pathname).toBe(
        '/v4/documents/EPA-HQ-OW-2022-0114-0027',
      );
    });

    it('answers not_found for a document ID that does not exist', async () => {
      // Live: GET /v4/documents/EPA-HQ-OW-2022-0114-9999999 is a 404.
      fetchSpy.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            errors: [
              { status: '404', title: 'The document with the specified ID could not be found.' },
            ],
          }),
          { status: 404 },
        ),
      );
      const err = await newService()
        .resolveDocument('EPA-HQ-OW-2022-0114-9999999', createMockContext())
        .catch((e: unknown) => e);
      expect((err as McpError).code).toBe(JsonRpcErrorCode.NotFound);
      expect((err as McpError).data?.reason).toBe('not_found');
    });
  });

  describe('comment attachments', () => {
    /** One `included[]` attachment record, as `?include=attachments` serves it. */
    function attachment(
      docOrder: number | undefined,
      title: string,
      file: string | null,
      restrictReasonType: string | null = null,
    ) {
      return {
        id: `att-${docOrder ?? title}`,
        type: 'attachments',
        attributes: {
          docOrder,
          title,
          restrictReasonType,
          restrictReason: null,
          fileFormats: file ? [{ format: 'pdf', fileUrl: file, size: 1000 }] : null,
        },
      };
    }

    function commentWith(included: unknown[], comment = 'Please find comments attached.') {
      return jsonApiResponse({
        data: {
          id: 'EPA-HQ-OW-2022-0114-1759',
          type: 'comments',
          attributes: { title: 'Comment submitted by AWWA', comment },
        },
        included,
      });
    }

    const file = (n: number) =>
      `https://downloads.regulations.gov/EPA-HQ-OW-2022-0114-1759/attachment_${n}.pdf`;

    it('relays every attachment in docOrder, keeping withheld ones with their restriction', async () => {
      // Live 2026-10-29: included[] arrives docOrder 2–8 then 1, and four appendices
      // carry fileFormats null with restrictReasonType "Copyrighted".
      fetchSpy.mockResolvedValueOnce(
        commentWith([
          attachment(2, 'Appendix A', file(2)),
          attachment(3, 'Appendix B', null, 'Copyrighted'),
          attachment(4, 'Appendix C', file(4)),
          attachment(5, 'Appendix D', file(5)),
          attachment(6, 'Appendix E Part 1', null, 'Copyrighted'),
          attachment(7, 'Appendix E Part 2', null, 'Copyrighted'),
          attachment(8, 'Appendix E Part 3', null, 'Copyrighted'),
          attachment(1, 'Comment', file(1)),
        ]),
      );
      const detail = await newService().getComment('EPA-HQ-OW-2022-0114-1759', createMockContext());
      expect(detail.attachments.map((a) => a.title)).toEqual([
        'Comment',
        'Appendix A',
        'Appendix B',
        'Appendix C',
        'Appendix D',
        'Appendix E Part 1',
        'Appendix E Part 2',
        'Appendix E Part 3',
      ]);
      expect(detail.attachments[0]).toEqual({
        title: 'Comment',
        formats: [{ format: 'pdf', fileUrl: file(1), size: 1000 }],
        restrictReasonType: null,
      });
      expect(detail.attachments[2]).toEqual({
        title: 'Appendix B',
        formats: [],
        restrictReasonType: 'Copyrighted',
      });
      expect(detail.attachments.filter((a) => a.formats.length === 0)).toHaveLength(4);
    });

    it('keeps a file-less attachment with no restriction, and orders one with no docOrder last', async () => {
      fetchSpy.mockResolvedValueOnce(
        commentWith([
          attachment(undefined, 'Unnumbered', file(9)),
          attachment(2, 'No file, no reason', null),
          {
            id: 'att-blank',
            type: 'attachments',
            // A format entry with no URL is no file either.
            attributes: { docOrder: 1, title: 'Blank URL', fileFormats: [{ format: 'pdf' }] },
          },
        ]),
      );
      const detail = await newService().getComment('EPA-HQ-OW-2022-0114-1759', createMockContext());
      expect(detail.attachments).toEqual([
        { title: 'Blank URL', formats: [], restrictReasonType: null },
        { title: 'No file, no reason', formats: [], restrictReasonType: null },
        {
          title: 'Unnumbered',
          formats: [{ format: 'pdf', fileUrl: file(9), size: 1000 }],
          restrictReasonType: null,
        },
      ]);
    });

    it('flags attachmentOnly on a stub body whose only attachments are withheld', async () => {
      fetchSpy.mockResolvedValueOnce(
        commentWith([attachment(1, 'Appendix B', null, 'Copyrighted')], 'See attached'),
      );
      const detail = await newService().getComment('EPA-HQ-OW-2022-0114-1759', createMockContext());
      expect(detail.attachments).toHaveLength(1);
      expect(detail.attachmentOnly).toBe(true);
    });

    it('flags attachmentOnly on a docket-reference cover line whose only attachment is withheld', async () => {
      const body =
        'See attached file regarding Docket ID: EPA-HQ-OW-2022-0114; Proposed PFAS Drinking Water Standards';
      fetchSpy.mockResolvedValueOnce(
        commentWith([attachment(1, 'Comment', null, 'Copyrighted')], body),
      );
      const detail = await newService().getComment('EPA-HQ-OW-2022-0114-1827', createMockContext());
      expect(detail.attachments).toHaveLength(1);
      expect(detail.attachmentOnly).toBe(true);
      expect(detail.bodyText).toBe(body);
    });
  });

  describe('docket existence', () => {
    /** Serves `answer` for one docket path on the Regulations.gov host; anything else rejects. */
    function serveDocket(docketId: string, answer: () => Response): void {
      fetchSpy.mockImplementation((input) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.hostname === 'api.regulations.gov' && url.pathname === `/v4/dockets/${docketId}`) {
          return Promise.resolve(answer());
        }
        return Promise.reject(new Error(`unmocked fetch ${url.href}`));
      });
    }

    it('reports a docket the single-docket endpoint serves as existing', async () => {
      // Live: WHD_FRDOC_0001 exists and lists zero comments.
      serveDocket('WHD_FRDOC_0001', () =>
        jsonApiResponse({ data: { id: 'WHD_FRDOC_0001', type: 'dockets', attributes: {} } }),
      );
      expect(await newService().docketExists('WHD_FRDOC_0001', createMockContext())).toBe(true);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('reports a 404 docket as missing', async () => {
      // Live: GET /v4/dockets/REG-101355-26 answers this 404.
      serveDocket(
        'REG-101355-26',
        () =>
          new Response(
            JSON.stringify({
              errors: [
                { status: '404', title: 'The docket with the specified ID could not be found.' },
              ],
            }),
            { status: 404 },
          ),
      );
      expect(await newService().docketExists('REG-101355-26', createMockContext())).toBe(false);
    });

    it('reports an ID the endpoint cannot parse as missing', async () => {
      serveDocket('Epa-HQ-OW-2022-0114', () => invalidId('Epa-HQ-OW-2022-0114'));
      expect(await newService().docketExists('Epa-HQ-OW-2022-0114', createMockContext())).toBe(
        false,
      );
    });

    it('lets every other failure through rather than reading it as a missing docket', async () => {
      serveDocket(
        'EPA-HQ-OW-2022-0114',
        () => new Response('{}', { status: 429, headers: { 'retry-after': '60' } }),
      );
      const err = await newService()
        .docketExists('EPA-HQ-OW-2022-0114', createMockContext())
        .catch((e: unknown) => e);
      expect((err as McpError).code).toBe(JsonRpcErrorCode.RateLimited);
      expect((err as McpError).data?.reason).toBe('rate_limited');
    });
  });

  describe('comment list filters', () => {
    it('preserves the caller abort during a cursor page read', async () => {
      const controller = new AbortController();
      const reason = new DOMException('cancel walk', 'AbortError');
      const ctx = createMockContext({ signal: controller.signal });
      const cursor = openCommentCursor('*', 'query', 40)!;
      fetchSpy.mockImplementationOnce(async (_url, init) => {
        const response = jsonApiResponse({});
        vi.spyOn(response, 'json').mockImplementation(async () => {
          controller.abort(reason);
          init?.signal?.throwIfAborted();
        });
        return response;
      });
      await expect(
        newService().listComments(
          {
            filter: { docketId: 'EPA' },
            page: 1,
            perPage: 5,
            cursor,
          },
          ctx,
        ),
      ).rejects.toBe(reason);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    function listPage(highlightedContent: string) {
      return jsonApiResponse({
        data: [
          {
            id: 'EPA-HQ-OW-2022-0114-1591',
            type: 'comments',
            attributes: {
              title: 'Comment from Org',
              documentType: 'Public Submission',
              postedDate: '2023-05-31T04:00:00Z',
              objectId: '0900006485a00001',
              agencyId: 'EPA',
              withdrawn: false,
              highlightedContent,
            },
          },
        ],
        meta: { totalElements: 403 },
      });
    }

    it('maps search_term and the posted-date bounds onto a commentOnId target', async () => {
      fetchSpy.mockResolvedValueOnce(listPage(''));
      await newService().listComments(
        {
          filter: { commentOnId: '0900006485883ec6' },
          searchTerm: 'PFOA',
          postedAfter: '2023-05-01',
          postedBefore: '2023-05-31',
          perPage: 25,
          page: 1,
        },
        createMockContext(),
      );
      const params = new URL(String(fetchSpy.mock.calls[0]![0])).searchParams;
      expect(params.get('filter[commentOnId]')).toBe('0900006485883ec6');
      expect(params.get('sort')).toBe('-postedDate');
      expect(params.has('filter[lastModifiedDate][ge]')).toBe(false);
      expect(params.get('filter[searchTerm]')).toBe('PFOA');
      expect(params.get('filter[postedDate][ge]')).toBe('2023-05-01');
      expect(params.get('filter[postedDate][le]')).toBe('2023-05-31');
    });

    it('sends no filter the caller did not set', async () => {
      fetchSpy.mockResolvedValueOnce(listPage(''));
      await newService().listComments(
        { filter: { docketId: 'EPA-HQ-OAR-2021-0317' }, perPage: 25, page: 1 },
        createMockContext(),
      );
      const params = new URL(String(fetchSpy.mock.calls[0]![0])).searchParams;
      expect(params.get('filter[docketId]')).toBe('EPA-HQ-OAR-2021-0317');
      expect(
        [...params.keys()].filter((k) => k !== 'filter[docketId]' && k.startsWith('filter')),
      ).toEqual([]);
    });

    it('relays highlightedContent stripped and decoded, and omits it when upstream sends empty', async () => {
      // Verbatim fragment from a live `filter[searchTerm]=PFOA` hit.
      fetchSpy.mockResolvedValueOnce(
        listPage(
          'report levels of PFOS/<mark><em>PFOA</em></mark>&hellip;&nbsp;We note that many labs \nare reporting at +/- 1.8 ppt for <mark><em>PFOA</em></mark>/PFOS.',
        ),
      );
      const hit = await newService().listComments(
        { filter: { docketId: 'EPA-HQ-OW-2022-0114' }, searchTerm: 'PFOA', perPage: 25, page: 1 },
        createMockContext(),
      );
      expect(hit.comments[0]!.highlightedContent).toBe(
        'report levels of PFOS/PFOA… We note that many labs are reporting at +/- 1.8 ppt for PFOA/PFOS.',
      );

      fetchSpy.mockResolvedValueOnce(listPage(''));
      const plain = await newService().listComments(
        { filter: { docketId: 'EPA-HQ-OW-2022-0114' }, perPage: 25, page: 1 },
        createMockContext(),
      );
      expect(plain.comments[0]).not.toHaveProperty('highlightedContent');
    });
  });

  describe('docket search', () => {
    it('retains long and incomplete markup as text while collapsing whitespace in passages', async () => {
      for (const n of [5_000, 20_000, 80_000]) {
        const fragment = '<p\n'.repeat(Math.floor(n / 3));
        fetchSpy.mockResolvedValueOnce(
          jsonApiResponse({
            data: [
              { id: 'EPA-1', attributes: { highlightedContent: fragment } },
              {
                id: 'EPA-2',
                attributes: {
                  highlightedContent: '<mark>PFAS</mark>\n'.repeat(Math.floor(n / 18)),
                },
              },
            ],
          }),
        );
        const { dockets } = await newService().searchDockets(
          { searchTerm: 'PFAS', page: 1, perPage: 25 },
          createMockContext(),
        );
        expect(dockets[0]?.highlightedContent).toBe('<p '.repeat(Math.floor(n / 3)).trim());
        expect(dockets[1]?.highlightedContent).toBe('PFAS '.repeat(Math.floor(n / 18)).trim());
      }
    });

    it('keeps whole decoded passages on the matching rows only', async () => {
      fetchSpy.mockResolvedValueOnce(
        jsonApiResponse({
          data: [
            null,
            '<p><mark><em>Water</em></mark>&hellip;&nbsp;\nPFAS</p>',
            '<p>&nbsp;</p>',
            undefined,
          ].map((highlightedContent, index) => ({
            id: `EPA-${index}`,
            attributes: { highlightedContent },
          })),
          meta: { totalElements: 4 },
        }),
      );
      const { dockets } = await newService().searchDockets(
        { searchTerm: 'water', page: 1, perPage: 25 },
        createMockContext(),
      );
      expect(dockets.map((d) => d.highlightedContent)).toEqual([
        undefined,
        'Water… PFAS',
        undefined,
        undefined,
      ]);
    });

    it('unwraps /v4/dockets list items without sort and omits objectId', async () => {
      fetchSpy.mockResolvedValueOnce(
        jsonApiResponse({
          data: [
            {
              id: 'FDA-2023-P-4826',
              type: 'dockets',
              attributes: {
                agencyId: 'FDA',
                objectId: '0b000064861bd731',
                docketId: 'FDA-2023-P-4826',
                docketType: 'Nonrulemaking',
                highlightedContent: null,
                title: 'Citizen Petition regarding PFAS tolerances',
                lastModifiedDate: '2026-06-22T16:04:01Z',
              },
            },
          ],
          meta: { totalElements: 1 },
        }),
      );

      const result = await newService().searchDockets(
        { searchTerm: 'PFAS', agencyId: 'FDA', docketType: 'Nonrulemaking', perPage: 25, page: 1 },
        createMockContext(),
      );

      const url = new URL(String(fetchSpy.mock.calls[0]![0]));
      expect(url.pathname).toBe('/v4/dockets');
      expect(url.searchParams.get('filter[searchTerm]')).toBe('PFAS');
      expect(url.searchParams.get('filter[agencyId]')).toBe('FDA');
      expect(url.searchParams.get('filter[docketType]')).toBe('Nonrulemaking');
      expect(url.searchParams.get('page[size]')).toBe('25');
      expect(url.searchParams.get('page[number]')).toBe('1');
      expect(url.searchParams.has('sort')).toBe(false);

      expect(result).toEqual({
        totalCount: 1,
        dockets: [
          {
            docketId: 'FDA-2023-P-4826',
            title: 'Citizen Petition regarding PFAS tolerances',
            docketType: 'Nonrulemaking',
            agencyId: 'FDA',
            lastModifiedDate: '2026-06-22T16:04:01Z',
          },
        ],
      });
      expect(result.dockets[0]).not.toHaveProperty('objectId');
    });

    it('omits agencyId and docketType filters when not supplied', async () => {
      fetchSpy.mockResolvedValueOnce(jsonApiResponse({ data: [], meta: { totalElements: 0 } }));

      const result = await newService().searchDockets(
        { searchTerm: 'water', perPage: 5, page: 40 },
        createMockContext(),
      );

      const params = new URL(String(fetchSpy.mock.calls[0]![0])).searchParams;
      expect(params.get('filter[searchTerm]')).toBe('water');
      expect(params.has('filter[agencyId]')).toBe(false);
      expect(params.has('filter[docketType]')).toBe(false);
      expect(params.has('sort')).toBe(false);
      expect(params.get('page[size]')).toBe('5');
      expect(params.get('page[number]')).toBe('40');
      expect(result).toEqual({ totalCount: 0, dockets: [] });
    });

    it('normalizes sparse docket rows and skips entries with no docket ID', async () => {
      fetchSpy.mockResolvedValueOnce(
        jsonApiResponse({
          data: [
            { id: 'EPA-2026-0001', type: 'dockets', attributes: {} },
            { type: 'dockets', attributes: { docketId: 'FDA-2026-P-0002', title: null } },
            { type: 'dockets', attributes: { title: 'No ID row' } },
          ],
        }),
      );

      const result = await newService().searchDockets(
        { searchTerm: 'sparse', perPage: 25, page: 1 },
        createMockContext(),
      );

      expect(result).toEqual({
        totalCount: 2,
        dockets: [
          {
            docketId: 'EPA-2026-0001',
            title: '(untitled docket)',
            docketType: null,
            agencyId: null,
            lastModifiedDate: null,
          },
          {
            docketId: 'FDA-2026-P-0002',
            title: '(untitled docket)',
            docketType: null,
            agencyId: null,
            lastModifiedDate: null,
          },
        ],
      });
    });

    it('throws internal invariant error without hitting the network when unkeyed', async () => {
      configMock.regulationsGovApiKey = undefined;
      const err = await newService()
        .searchDockets({ searchTerm: 'PFAS', perPage: 25, page: 1 }, createMockContext())
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(McpError);
      expect((err as McpError).code).toBe(JsonRpcErrorCode.InternalError);
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });
});
