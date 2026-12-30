/** @fileoverview Agency filter behavior with catalog resolution disabled. */

import { z } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createFetchMock, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => vi.unstubAllEnvs());

it('checks direct slugs against the whole day before other filters and paging when disabled', async () => {
  vi.stubEnv('REGULATIONS_RESOLVE_AGENCIES', 'false');
  const { initFederalRegisterService } = await import(
    '@/services/federal-register/federal-register-service.js'
  );
  const { listPublicInspectionTool } = await import(
    '@/mcp-server/tools/definitions/list-public-inspection.tool.js'
  );
  const stub = {} as AppConfig & StorageService;
  initFederalRegisterService(stub, stub);
  const results = [
    {
      type: 'Rule',
      agencies: [
        { name: 'Federal Aviation Administration', slug: 'federal-aviation-administration' },
      ],
    },
    { type: 'Notice', agencies: [{ name: 'Energy Department', slug: 'energy-department' }] },
  ];
  const http = createFetchMock([
    { match: /\/public-inspection-documents\/current\.json$/, respond: Response.json({ results }) },
  ]);
  http.install();
  try {
    const result = await runToolContract(listPublicInspectionTool, {
      agencies: [
        'FAA',
        'federal-aviation-administration',
        'energy-department',
        'Missing',
        'CBP',
        'department-of-energy',
      ],
      type: ['NOTICE'],
      page: 2,
      per_page: 1,
    });
    expect(http.calls).toHaveLength(1);
    expect(result.structuredContent).toMatchObject({
      totalCount: 1,
      results: [],
      notice: expect.stringMatching(
        /past the end.*catalog.*disabled.*sub-agencies.*unchecked.*FAA.*Missing/i,
      ),
    });
    const { notice } = z.object({ notice: z.string() }).parse(result.structuredContent);
    expect(notice).not.toMatch(/federal-aviation-administration|energy-department/);
    expect(notice).toMatch(/CBP.*department-of-energy/);
    expect(result.content?.map((b) => (b.type === 'text' ? b.text : '')).join(' ')).toContain(
      notice,
    );
  } finally {
    http.restore();
  }
});

it('passes agency filters upstream verbatim when catalog resolution is disabled', async () => {
  vi.stubEnv('REGULATIONS_RESOLVE_AGENCIES', 'false');
  const { initFederalRegisterService } = await import(
    '@/services/federal-register/federal-register-service.js'
  );
  const { searchRulesTool } = await import('@/mcp-server/tools/definitions/search-rules.tool.js');
  const stub = {} as AppConfig & StorageService;
  initFederalRegisterService(stub, stub);
  const http = createFetchMock([
    { match: /\/documents\.json\?/, respond: Response.json({ count: 0, results: [] }) },
  ]);
  http.install();
  try {
    const result = await runToolContract(searchRulesTool, {
      agencies: ['EPA', 'FinCEN', 'NEH', 'IMLS', 'ACL', 'BFS', 'CBP', 'department-of-energy'],
    });
    expect(result.isError).toBeFalsy();
    expect(http.calls).toHaveLength(1);
    const query = new URL(http.calls[0]!.request.url).searchParams;
    expect(query.getAll('conditions[agencies][]')).toEqual([
      'EPA',
      'FinCEN',
      'NEH',
      'IMLS',
      'ACL',
      'BFS',
      'CBP',
      'department-of-energy',
    ]);
  } finally {
    http.restore();
  }
});
