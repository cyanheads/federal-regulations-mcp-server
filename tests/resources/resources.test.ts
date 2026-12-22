/**
 * @fileoverview Tests for the two resources — regulations://document/{n} mirrors
 * the get_document payload (full text omitted), and regulations://cfr/{t}/{p}/{s}
 * mirrors the current CFR section text. The services and mirror are mocked.
 * @module tests/resources/resources.test
 */

import type { ListExtra } from '@cyanheads/mcp-ts-core/resources';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FrDocumentDetail } from '@/services/federal-register/types.js';
import { handlerContext } from '../helpers/handler-context.js';
import { readResourceError, readResourceOverWire } from '../helpers/read-resource.js';

const getDocument = vi.hoisted(() => vi.fn());
const listPendingPartRules = vi.hoisted(() => vi.fn());
const getSectionText = vi.hoisted(() => vi.fn());
const hierarchyPath = vi.hoisted(() => vi.fn());
const latestIssueDate = vi.hoisted(() => vi.fn());
const mirrorReady = vi.hoisted(() => vi.fn());
const mirrorGetSection = vi.hoisted(() => vi.fn());
const isLatestIssue = vi.hoisted(() => vi.fn());
/** A mirror holding title 40 at its latest issue. */
const mirrorScope = () =>
  Promise.resolve({ complete: false, titles: [40], issueDates: new Map([[40, '2025-06-01']]) });

vi.mock('@/services/federal-register/federal-register-service.js', () => ({
  getFederalRegisterService: () => ({ getDocument, listPendingPartRules }),
}));
vi.mock('@/services/ecfr/ecfr-service.js', () => ({
  getEcfrService: () => ({
    getSectionText,
    hierarchyPath,
    isLatestIssue,
    latestIssueDate,
    titleCorrections: async () => [],
  }),
  today: () => '2026-06-13',
}));
vi.mock('@/services/ecfr-mirror/ecfr-mirror.js', () => ({
  mirrorReady,
  mirrorGetSection,
  mirrorScope,
}));

const { documentResource } = await import(
  '@/mcp-server/resources/definitions/document.resource.js'
);
const { cfrSectionResource } = await import(
  '@/mcp-server/resources/definitions/cfr-section.resource.js'
);

const detail: FrDocumentDetail = {
  prePublication: false,
  filedAt: null,
  pdfUrl: null,
  numPages: null,
  editorialNote: null,
  commentCountCheckedAt: null,
  documentNumber: '2025-14555',
  title: 'A Rule',
  type: 'Rule',
  abstract: null,
  action: null,
  dates: null,
  publicationDate: '2025-06-01',
  citation: null,
  startPage: null,
  endPage: null,
  effectiveOn: null,
  significant: true,
  presidential: null,
  dispositionNotes: 'See: EO 12250',
  corrections: [],
  correctionOf: null,
  commentsCloseOn: null,
  commentPeriodOpen: null,
  agencies: [{ name: 'Environmental Protection Agency', slug: 'environmental-protection-agency' }],
  regulationIdNumbers: [],
  cfrReferences: [{ title: 40, part: '50' }],
  docketIds: [],
  docketId: 'EPA-HQ-OAR-2025-0194',
  regulationsGovDocumentId: null,
  commentCount: null,
  commentUrl: null,
  supportingDocuments: [],
  supportingDocumentsCount: null,
  bodyHtmlUrl: 'https://example.gov/body',
  rawTextUrl: 'https://example.gov/raw.txt',
  htmlUrl: 'https://www.federalregister.gov/d/2025-14555',
  fullText: 'should be stripped',
};

describe('documentResource', () => {
  beforeEach(() => getDocument.mockReset());

  it('returns the document payload with full text omitted', async () => {
    getDocument.mockResolvedValue(detail);
    const ctx = handlerContext(documentResource);
    const params = documentResource.params!.parse({ documentNumber: '2025-14555' });
    const result = (await documentResource.handler(params, ctx)) as Record<string, unknown>;
    expect(result.documentNumber).toBe('2025-14555');
    expect(result.docketId).toBe('EPA-HQ-OAR-2025-0194');
    expect(result.agencies).toEqual([
      { name: 'Environmental Protection Agency', slug: 'environmental-protection-agency' },
    ]);
    expect(result.significant).toBe(true);
    expect(result).toHaveProperty('presidential', null);
    expect(result).toMatchObject({
      dispositionNotes: 'See: EO 12250',
      corrections: [],
      correctionOf: null,
    });
    // The resource omits the body by contract.
    expect(result).not.toHaveProperty('fullText');
    // The service was asked NOT to include full text.
    expect(getDocument).toHaveBeenCalledWith('2025-14555', undefined, ctx);
  });

  it.each(['98-1572', '94-31556-2', 'E9-25990', 'C1-2009-30484', 'X26-10925'])(
    'accepts the pre-2010 and correction shape %s',
    (documentNumber) => {
      expect(documentResource.params!.safeParse({ documentNumber }).success).toBe(true);
    },
  );

  it.each(['EPA-HQ-OW-2022-0114-0027', '90 FR 12345', '2025-14555 ', ''])(
    'rejects %j',
    (documentNumber) => {
      expect(documentResource.params!.safeParse({ documentNumber }).success).toBe(false);
    },
  );

  it('requests a lowercase letter prefix uppercased', async () => {
    getDocument.mockResolvedValue({ ...detail, documentNumber: 'E9-25990' });
    const ctx = handlerContext(documentResource);
    await documentResource.handler(
      documentResource.params!.parse({ documentNumber: 'e9-25990' }),
      ctx,
    );
    expect(getDocument).toHaveBeenCalledWith('E9-25990', undefined, ctx);
  });

  it('lists an example resource', async () => {
    // `list` ignores its extra; the resource surfaces one static example.
    const listing = await documentResource.list!({} as ListExtra);
    expect(listing.resources).toMatchObject([
      {
        uri: 'regulations://document/2025-14555',
        title: 'Federal Register document',
      },
    ]);
  });

  it.each([
    ['FR Doc. 2024-07773', '2024-07773'],
    ['FR Doc 2024-07773', '2024-07773'],
    ['FR Doc.2024-07773', '2024-07773'],
    ['FR Doc No: 2025-02345', '2025-02345'],
    ['FR Doc. No. 2024-07773', '2024-07773'],
    ['fr doc. e9-25990', 'E9-25990'],
  ])('strips printed FR Doc. prefix on %j -> %s', async (raw, canonical) => {
    getDocument.mockResolvedValue({ ...detail, documentNumber: canonical });
    const ctx = handlerContext(documentResource);
    const params = documentResource.params!.parse({ documentNumber: raw });
    await documentResource.handler(params, ctx);
    expect(getDocument).toHaveBeenCalledWith(canonical, undefined, ctx);
  });

  it.each(['FR Doc.', 'FR Doc. No.', 'FR Doc. not-a-number', 'FR Doc. 2024-07773 Filed 4-10-24'])(
    'rejects malformed prefixed %j',
    (documentNumber) => {
      expect(documentResource.params!.safeParse({ documentNumber }).success).toBe(false);
    },
  );

  it('resolves percent-encoded FR Doc. URIs over resources/read with decodeResourceParams', async () => {
    getDocument.mockResolvedValueOnce({ ...detail, documentNumber: '2024-07773' });
    const first = await readResourceOverWire(
      documentResource,
      'regulations://document/FR%20Doc.%202024-07773',
    );
    expect(first.error).toBeUndefined();
    expect(JSON.parse(first.result?.contents?.[0]?.text ?? '{}')).toMatchObject({
      documentNumber: '2024-07773',
    });
    expect(getDocument).toHaveBeenLastCalledWith('2024-07773', undefined, expect.anything());

    getDocument.mockResolvedValueOnce({ ...detail, documentNumber: 'E9-25990' });
    const second = await readResourceOverWire(
      documentResource,
      'regulations://document/FR%20Doc.%20e9-25990',
    );
    expect(second.error).toBeUndefined();
    expect(JSON.parse(second.result?.contents?.[0]?.text ?? '{}')).toMatchObject({
      documentNumber: 'E9-25990',
    });
    expect(getDocument).toHaveBeenLastCalledWith('E9-25990', undefined, expect.anything());

    const trailing = await readResourceOverWire(
      documentResource,
      'regulations://document/FR%20Doc.%202024-07773%20Filed%204-10-24',
    );
    expect(trailing.error).toBeDefined();
    expect(getDocument).toHaveBeenCalledTimes(2);
  });
});

describe('cfrSectionResource', () => {
  beforeEach(() => {
    getSectionText.mockReset();
    hierarchyPath.mockReset();
    latestIssueDate.mockReset();
    mirrorReady.mockReset();
    mirrorGetSection.mockReset();
    isLatestIssue.mockReset().mockResolvedValue(true);
    hierarchyPath.mockResolvedValue({ path: 'Title 40 › Part 50' });
    listPendingPartRules.mockReset();
    listPendingPartRules.mockResolvedValue({ rules: [], totalCount: 0, degraded: false });
  });

  it('lists an example resource', async () => {
    const listing = await cfrSectionResource.list!({} as ListExtra);
    expect(listing.resources).toMatchObject([
      {
        uri: 'regulations://cfr/40/50/50.1',
        title: 'CFR section (current)',
      },
    ]);
  });

  it('returns current section text from the mirror when ready', async () => {
    mirrorReady.mockResolvedValue(true);
    mirrorGetSection.mockResolvedValue({
      title: 40,
      part: '50',
      section: '50.1',
      heading: '§ 50.1 Definitions.',
      date: '2025-06-01',
      bodyText: 'Body.',
    });
    const ctx = handlerContext(cfrSectionResource);
    const params = cfrSectionResource.params!.parse({ title: '40', part: '50', section: '50.1' });
    const result = (await cfrSectionResource.handler(params, ctx)) as Record<string, unknown>;
    expect(result.cfrCite).toBe('40 CFR 50.1');
    expect(result.source).toBe('mirror');
  });

  it('raises the declared not_found for a section that does not exist', async () => {
    // The resource reaches the same service call as the read tool, and used to
    // answer a bad cite with a bare message — no reason to switch on, and no
    // statement that the browse surface is where a valid cite comes from.
    mirrorReady.mockResolvedValue(false);
    latestIssueDate.mockResolvedValue('2026-08-06');
    getSectionText.mockResolvedValue(null);

    const err = await readResourceError(cfrSectionResource, 'regulations://cfr/40/50/50.999');
    expect(err.data?.reason).toBe('not_found');
    expect(err.message).toBe('No codified text found for 40 CFR 50.999 as of 2026-08-06.');
    expect(err.data?.recovery?.hint).toMatch(/regulations_browse_cfr/);
  });

  it('falls back to the live versioner when the mirror is not ready', async () => {
    mirrorReady.mockResolvedValue(false);
    latestIssueDate.mockResolvedValue('2025-06-01');
    getSectionText.mockResolvedValue({
      title: 40,
      part: '50',
      section: '50.1',
      heading: '§ 50.1 Definitions.',
      date: '2025-06-01',
      bodyText: 'Live body.',
    });
    const ctx = handlerContext(cfrSectionResource);
    const params = cfrSectionResource.params!.parse({ title: '40', part: '50', section: '50.1' });
    const result = (await cfrSectionResource.handler(params, ctx)) as Record<string, unknown>;
    expect(result.source).toBe('live');
    expect(result.bodyText).toBe('Live body.');
  });

  it('includes <XREF> pending-amendment notice and FR pendingRules on current numeric-part reads (#85, #87)', async () => {
    mirrorReady.mockResolvedValue(true);
    mirrorGetSection.mockResolvedValue({
      title: 40,
      part: '721',
      section: '721.10070',
      heading: '§ 721.10070 1,3-Butanediol, 3-methyl-.',
      date: '2026-12-02',
      bodyText: 'Section text.',
      pendingAmendments: ['Link to an amendment published at 91 FR 72437, Nov. 10, 2026.'],
    });
    listPendingPartRules.mockResolvedValue({
      rules: [
        {
          documentNumber: '2026-21051',
          citation: '91 FR 65461',
          effectiveOn: '2026-12-14',
          title: 'Significant New Use Rules (26-1)',
        },
      ],
      totalCount: 1,
      degraded: false,
    });
    const ctx = handlerContext(cfrSectionResource);
    const params = cfrSectionResource.params!.parse({
      title: '40',
      part: '721',
      section: '721.10070',
    });
    const result = (await cfrSectionResource.handler(params, ctx)) as Record<string, unknown>;
    expect(result.notice).toBe('Link to an amendment published at 91 FR 72437, Nov. 10, 2026.');
    expect(result.pendingRules).toEqual([
      {
        documentNumber: '2026-21051',
        citation: '91 FR 65461',
        effectiveOn: '2026-12-14',
        title: 'Significant New Use Rules (26-1)',
      },
    ]);
    expect(listPendingPartRules).toHaveBeenCalledWith(40, '721', '2026-12-02', ctx);
  });

  it('appends degradation notice and omits pendingRules when FR lookup degrades (#85)', async () => {
    mirrorReady.mockResolvedValue(false);
    latestIssueDate.mockResolvedValue('2026-12-02');
    getSectionText.mockResolvedValue({
      title: 40,
      part: '50',
      section: '50.1',
      heading: '§ 50.1 Definitions.',
      date: '2026-12-02',
      bodyText: 'Live body.',
    });
    listPendingPartRules.mockResolvedValue({
      rules: [],
      totalCount: 0,
      degraded: true,
      notice: 'Pending Federal Register final rules on 40 CFR 50 could not be checked.',
    });
    const ctx = handlerContext(cfrSectionResource);
    const params = cfrSectionResource.params!.parse({ title: '40', part: '50', section: '50.1' });
    const result = (await cfrSectionResource.handler(params, ctx)) as Record<string, unknown>;
    expect(result.bodyText).toBe('Live body.');
    expect(result).not.toHaveProperty('pendingRules');
    expect(result.notice).toBe(
      'Pending Federal Register final rules on 40 CFR 50 could not be checked.',
    );
  });

  it('skips FR lookup on alphanumeric parts (#85)', async () => {
    mirrorReady.mockResolvedValue(false);
    latestIssueDate.mockResolvedValue('2026-12-02');
    getSectionText.mockResolvedValue({
      title: 14,
      part: '1203a',
      section: '1203a.100',
      heading: '§ 1203a.100 Scope.',
      date: '2026-12-02',
      bodyText: 'Scope.',
    });
    const ctx = handlerContext(cfrSectionResource);
    const params = cfrSectionResource.params!.parse({
      title: '14',
      part: '1203a',
      section: '1203a.100',
    });
    const result = (await cfrSectionResource.handler(params, ctx)) as Record<string, unknown>;
    expect(listPendingPartRules).not.toHaveBeenCalled();
    expect(result).not.toHaveProperty('pendingRules');
  });
});
