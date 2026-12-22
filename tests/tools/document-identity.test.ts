/**
 * @fileoverview Check the Register's returned number before following a document's body URL.
 * @module tests/tools/document-identity.test
 */
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import {
  createFetchMock,
  createMockContext,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { documentResource } from '@/mcp-server/resources/definitions/document.resource.js';
import { getDocumentTool } from '@/mcp-server/tools/definitions/get-document.tool.js';
import { initFederalRegisterService } from '@/services/federal-register/federal-register-service.js';

const http = createFetchMock();

beforeAll(() => {
  initFederalRegisterService({} as AppConfig, {} as StorageService);
  http.install();
});
afterEach(() => http.reset());
afterAll(() => http.restore());

function serve(number: string | undefined, filing: boolean) {
  const record = { document_number: number, raw_text_url: 'https://www.federalregister.gov/body' };
  http.route({
    match: /\/api\/v1\/documents\//,
    respond: () => (filing ? new Response('', { status: 404 }) : Response.json(record)),
  });
  http.route({
    match: /\/api\/v1\/public-inspection-documents\//,
    respond: () => Response.json(record),
  });
  http.route({ match: record.raw_text_url, respond: () => new Response('Other document') });
}

it.each([
  ['2024-7773', '2024-07773'],
  ['98-01572', '98-1572'],
  ['e9-025990', 'E9-25990'],
  ['94-31556-2', '94-31556-2'],
  ['C1-2009-30484', 'C1-2009-30484'],
])('returns the published number for %s', async (requested, canonical) => {
  serve(canonical, false);
  const result = await runToolContract(getDocumentTool, { document_number: requested });
  expect(result.structuredContent).toMatchObject({
    documentNumber: canonical,
    prePublication: false,
  });
  expect(result.content?.[0]).toMatchObject({
    text: expect.stringContaining(`**FR ${canonical}**`),
  });
  expect(http.calls).toHaveLength(1);
});

it('keeps the canonical filing number on the tool and resource', async () => {
  serve('2026-17159', true);
  const result = await runToolContract(getDocumentTool, { document_number: '2026-017159' });
  expect(result.structuredContent).toMatchObject({
    documentNumber: '2026-17159',
    prePublication: true,
  });
  expect(result.content?.[0]).toMatchObject({ text: expect.stringContaining('**FR 2026-17159**') });
  const resource = await documentResource.handler(
    { documentNumber: '2026-017159' },
    createMockContext({ errors: documentResource.errors }),
  );
  expect(resource).toMatchObject({ documentNumber: '2026-17159', prePublication: true });
  expect(http.calls).toHaveLength(4);
});

// The Register can drop a padded suffix. 94-31556 is an impact statement, 94-31556-2 a committee notice.
it.each([
  ['94-31556-02', '94-31556'],
  ['94-031556-2', '94-31556'],
  ['94-31556-2', '94-31556-3'],
  ['2024-07773', '2024-07774'],
  ['C1-2009-30484', 'C2-2009-30484'],
  ['2024-07773', undefined],
] as const)(
  'refuses unrelated metadata for %s before reading the body',
  async (requested, returned) => {
    serve(returned, false);
    const result = await runToolContract(getDocumentTool, {
      document_number: requested,
      include_full_text: true,
    });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'upstream_unavailable' } },
    });
    expect(result.content?.[0]).toMatchObject({
      text: expect.stringContaining('upstream_unavailable'),
    });
    expect(http.calls).toHaveLength(1);
  },
);
