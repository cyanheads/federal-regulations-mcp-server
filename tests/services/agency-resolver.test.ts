/** @fileoverview Federal Register agency resolution at its upstream boundary. */

import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgencyResolver } from '@/services/federal-register/agency-resolver.js';
import { requestBudget } from '@/services/request-budget.js';

const catalog = [
  {
    slug: 'environmental-protection-agency',
    name: 'Environmental Protection Agency',
    short_name: 'EPA',
    parent_id: null,
  },
  { slug: 'energy-department', name: 'Energy Department', short_name: 'DOE', parent_id: null },
  { slug: 'energy-office', name: 'Energy Office', short_name: 'DOE', parent_id: 1 },
  { slug: 'forest-service', name: 'Forest Service', short_name: 'FS', parent_id: 2 },
  { slug: 'fiscal-service', name: 'Fiscal Service', short_name: 'FS', parent_id: 3 },
  { slug: 'epa', name: 'Other Agency', short_name: 'Energy Department', parent_id: null },
];

const resolver = () => new AgencyResolver('https://example.gov/agencies.json');

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Federal Register agency resolver', () => {
  it('walks nested and overlapping branches once without expanding published searches', async () => {
    const fetch = vi.fn().mockImplementation(() =>
      Response.json([
        {
          name: 'Justice Department',
          slug: 'justice-department',
          short_name: 'DOJ',
          parent_id: null,
          child_slugs: ['justice-programs-office'],
        },
        {
          name: 'Justice Programs Office',
          slug: 'justice-programs-office',
          short_name: 'OJP',
          parent_id: 1,
          child_slugs: ['victims-of-crime-office'],
        },
        {
          name: 'Victims of Crime Office',
          slug: 'victims-of-crime-office',
          short_name: null,
          parent_id: 2,
          child_slugs: [],
        },
      ]),
    );
    vi.stubGlobal('fetch', fetch);
    const agencies = resolver();
    const inspection = await agencies.resolveForInspection(
      ['DOJ', 'OJP', 'Justice Department'],
      createMockContext(),
    );
    expect(inspection?.slugs).toEqual(
      new Set(['justice-department', 'justice-programs-office', 'victims-of-crime-office']),
    );
    expect(
      (await agencies.resolveForInspection(['justice-department'], createMockContext()))?.slugs,
    ).toEqual(
      new Set(['justice-department', 'justice-programs-office', 'victims-of-crime-office']),
    );
    expect((await agencies.resolve(['DOJ', 'unknown'], createMockContext())).agencies).toEqual([
      'justice-department',
      'unknown',
    ]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('leaves hierarchy coverage unknown if a reachable agency lacks a child list', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(catalog)));
    await expect(
      resolver().resolveForInspection(['DOE'], createMockContext()),
    ).resolves.toBeUndefined();
  });

  it('matches slugs before names before acronyms, then keeps unknowns verbatim', async () => {
    const fetch = vi.fn().mockImplementation(() => Response.json(catalog));
    vi.stubGlobal('fetch', fetch);
    const result = await resolver().resolve(
      ['EPA', 'energy department', 'dOe', 'Environmental Protection Agency', 'unknown'],
      createMockContext(),
    );
    expect(result.agencies).toEqual([
      'epa',
      'energy-department',
      'energy-department',
      'environmental-protection-agency',
      'unknown',
    ]);
    expect(result.rewrites).toEqual([
      { original: 'EPA', slug: 'epa' },
      { original: 'energy department', slug: 'energy-department' },
      { original: 'dOe', slug: 'energy-department' },
      { original: 'Environmental Protection Agency', slug: 'environmental-protection-agency' },
    ]);
  });

  it('preserves exact slugs, TD, DOE top-level, normalized department names, and unknown passthrough', async () => {
    const richCatalog = [
      ...catalog.filter((a) => a.slug !== 'epa'),
      {
        slug: 'labor-department',
        name: 'Labor Department',
        short_name: 'DOL',
        parent_id: null,
      },
      {
        slug: 'financial-crimes-enforcement-network',
        name: 'Financial Crimes Enforcement Network',
        short_name: 'TD',
        parent_id: 497,
      },
    ];
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(richCatalog)));
    const result = await resolver().resolve(
      [
        'environmental-protection-agency',
        'EPA',
        'TD',
        'DOE',
        'Department of Energy',
        'The Department of Labor',
        'U.S. Environmental Protection Agency',
        'xyzzy',
      ],
      createMockContext(),
    );
    expect(result.agencies).toEqual([
      'environmental-protection-agency',
      'environmental-protection-agency',
      'financial-crimes-enforcement-network',
      'energy-department',
      'energy-department',
      'labor-department',
      'environmental-protection-agency',
      'xyzzy',
    ]);
    expect(result.rewrites).toEqual([
      { original: 'EPA', slug: 'environmental-protection-agency' },
      { original: 'TD', slug: 'financial-crimes-enforcement-network' },
      { original: 'DOE', slug: 'energy-department' },
      { original: 'Department of Energy', slug: 'energy-department' },
      { original: 'The Department of Labor', slug: 'labor-department' },
      {
        original: 'U.S. Environmental Protection Agency',
        slug: 'environmental-protection-agency',
      },
    ]);
  });

  it('rejects an ambiguous acronym with its sorted candidate slugs', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(catalog)));
    await expect(resolver().resolve(['FS'], createMockContext())).rejects.toMatchObject({
      message: expect.stringContaining('fiscal-service, forest-service'),
      data: { reason: 'invalid_filter', parameters: ['agencies'] },
    });
  });

  it('skips an unfiltered request and shares a successful catalog until it expires', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn().mockImplementation(() => Response.json(catalog));
    vi.stubGlobal('fetch', fetch);
    const agencies = resolver();
    await agencies.resolve(undefined, createMockContext());
    expect(fetch).not.toHaveBeenCalled();
    await agencies.resolve(['DOE'], createMockContext());
    vi.advanceTimersByTime(24 * 60 * 60 * 1_000 - 1);
    await agencies.resolve(['DOE'], createMockContext());
    expect(fetch).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    await agencies.resolve(['DOE'], createMockContext());
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['non-OK status', () => new Response('unavailable', { status: 503 })],
    ['invalid JSON', () => new Response('<html>')],
    ['invalid schema', () => Response.json([{ name: 'invalid' }])],
    [
      'network error',
      () => {
        throw new TypeError('fetch failed');
      },
    ],
  ])('falls back on %s without caching it', async (_, fail) => {
    const fetch = vi
      .fn()
      .mockImplementationOnce(fail)
      .mockImplementation(() => Response.json(catalog));
    vi.stubGlobal('fetch', fetch);
    const agencies = resolver();
    expect(await agencies.resolve(['DOE'], createMockContext())).toEqual({
      agencies: ['DOE'],
      rewrites: [],
    });
    expect((await agencies.resolve(['DOE'], createMockContext())).agencies).toEqual([
      'energy-department',
    ]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('keeps caller cancellation local to that cold lookup', async () => {
    const caller = new AbortController();
    const fetch = vi
      .fn()
      .mockImplementationOnce(
        (_url, { signal }: RequestInit) =>
          new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          }),
      )
      .mockImplementationOnce(() => Response.json(catalog));
    vi.stubGlobal('fetch', fetch);
    const agencies = resolver();
    const cancelled = agencies.resolve(['DOE'], createMockContext({ signal: caller.signal }));
    const other = agencies.resolve(['DOE'], createMockContext());
    const cause = new DOMException('cancelled', 'AbortError');
    caller.abort(cause);
    expect(fetch.mock.calls[0]?.[1]?.signal?.reason).toBe(cause);
    await expect(cancelled).rejects.toBe(cause);
    await expect(other).resolves.toMatchObject({ agencies: ['energy-department'] });
  });

  it.each(['cold', 'warm'])(
    'propagates an exhausted request budget with a %s catalog cache',
    async (cache) => {
      vi.useFakeTimers();
      const fetch = vi.fn().mockImplementation(() => Response.json(catalog));
      vi.stubGlobal('fetch', fetch);
      const agencies = resolver();
      if (cache === 'warm') await agencies.resolve(['DOE'], createMockContext());
      fetch.mockClear();

      const ctx = createMockContext();
      requestBudget(ctx);
      vi.advanceTimersByTime(45_000);
      await expect(agencies.resolve(['DOE'], ctx)).rejects.toMatchObject({
        data: { reason: 'upstream_unavailable', errorSource: 'RequestBudget' },
      });
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it('falls back when the catalog leg times out with time left in the request budget', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(
      (_url, { signal }: RequestInit) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    );
    vi.stubGlobal('fetch', fetch);
    const ctx = createMockContext();
    const pending = resolver().resolve(['DOE'], ctx);
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(pending).resolves.toEqual({ agencies: ['DOE'], rewrites: [] });
    expect(requestBudget(ctx).expired()).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  describe('fallback acronyms (#123)', () => {
    const fallbackCatalog = [
      ...catalog.filter((a) => a.slug !== 'epa'),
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

    it('resolves FinCEN, NEH, IMLS, ACL, and BFS case-insensitively while keeping TD and FS', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation(() => Response.json(fallbackCatalog)),
      );
      const agencies = resolver();
      const result = await agencies.resolve(
        ['FinCEN', 'fincen', 'NEH', 'neh', 'ImLs', 'acl', 'BFS', 'TD'],
        createMockContext(),
      );
      expect(result.agencies).toEqual([
        'financial-crimes-enforcement-network',
        'financial-crimes-enforcement-network',
        'national-endowment-for-the-humanities',
        'national-endowment-for-the-humanities',
        'institute-of-museum-and-library-services',
        'community-living-administration',
        'bureau-of-the-fiscal-service',
        'financial-crimes-enforcement-network',
      ]);
      expect(result.rewrites).toHaveLength(8);

      const inspection = await agencies.resolveForInspection(
        ['FinCEN', 'NEH', 'IMLS', 'ACL', 'BFS'],
        createMockContext(),
      );
      expect(inspection?.slugs).toEqual(
        new Set([
          'financial-crimes-enforcement-network',
          'national-endowment-for-the-humanities',
          'institute-of-museum-and-library-services',
          'community-living-administration',
          'bureau-of-the-fiscal-service',
        ]),
      );

      // FS remains ambiguous despite BFS resolving to bureau-of-the-fiscal-service.
      await expect(agencies.resolve(['FS'], createMockContext())).rejects.toMatchObject({
        message: expect.stringContaining('fiscal-service, forest-service'),
        data: { reason: 'invalid_filter', parameters: ['agencies'] },
      });
    });

    it('lets catalog slug, name, and short_name take precedence over fallback acronyms', async () => {
      const overrideCatalog = [
        ...fallbackCatalog,
        {
          slug: 'other-fincen-agency',
          name: 'Other FinCEN Agency',
          short_name: 'FinCEN',
          parent_id: null,
          child_slugs: [],
        },
        {
          slug: 'neh',
          name: 'Direct Slug Agency',
          short_name: null,
          parent_id: null,
          child_slugs: [],
        },
      ];
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(overrideCatalog)));
      const result = await resolver().resolve(['FinCEN', 'NEH', 'BFS'], createMockContext());
      expect(result.agencies).toEqual([
        'other-fincen-agency',
        'neh',
        'bureau-of-the-fiscal-service',
      ]);
    });

    it('never injects fallback acronyms when their target slug is absent from the loaded catalog', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation(() => Response.json(catalog)),
      );
      const agencies = resolver();
      const result = await agencies.resolve(
        ['FinCEN', 'NEH', 'IMLS', 'ACL', 'BFS'],
        createMockContext(),
      );
      expect(result.agencies).toEqual(['FinCEN', 'NEH', 'IMLS', 'ACL', 'BFS']);
      expect(result.rewrites).toEqual([]);
      await expect(
        agencies.resolveForInspection(['FinCEN'], createMockContext()),
      ).rejects.toMatchObject({
        message: expect.stringContaining('Unknown Federal Register agency "FinCEN".'),
        data: { reason: 'invalid_filter' },
      });
    });
  });

  describe('agency suggestions (#121)', () => {
    const suggestionCatalog = [
      {
        slug: 'environmental-protection-agency',
        name: 'Environmental Protection Agency',
        short_name: 'EPA',
        parent_id: null,
        child_slugs: [],
      },
      {
        slug: 'land-management-bureau',
        name: 'Land Management Bureau',
        short_name: 'BLM',
        parent_id: 253,
        child_slugs: [],
      },
      {
        slug: 'alcohol-and-tobacco-tax-and-trade-bureau',
        name: 'Alcohol and Tobacco Tax and Trade Bureau',
        short_name: 'TTB',
        parent_id: 497,
        child_slugs: [],
      },
      {
        slug: 'alcohol-tobacco-firearms-and-explosives-bureau',
        name: 'Alcohol, Tobacco, Firearms, and Explosives Bureau',
        short_name: 'ATF',
        parent_id: 268,
        child_slugs: [],
      },
      {
        slug: 'management-and-budget-office',
        name: 'Management and Budget Office',
        short_name: 'OMB',
        parent_id: 538,
        child_slugs: [],
      },
      {
        slug: 'federal-bureau-of-investigation',
        name: 'Federal Bureau of Investigation',
        short_name: 'FBI',
        parent_id: 268,
        child_slugs: [],
      },
      {
        slug: 'chemical-safety-and-hazard-investigation-board',
        name: 'Chemical Safety and Hazard Investigation Board',
        short_name: 'CSB',
        parent_id: null,
        child_slugs: [],
      },
      {
        slug: 'marine-mammal-commission',
        name: 'Marine Mammal Commission',
        short_name: 'MMC',
        parent_id: null,
        child_slugs: [],
      },
      {
        slug: 'marine-minerals-administration',
        name: 'Marine Minerals Administration',
        short_name: null,
        parent_id: 253,
        child_slugs: [],
      },
      {
        slug: 'u-s-committee-on-the-marine-transportation-system',
        name: 'U.S. Committee on the Marine Transportation System',
        short_name: 'CMTS',
        parent_id: null,
        child_slugs: [],
      },
      {
        slug: 'agricultural-marketing-service',
        name: 'Agricultural Marketing Service',
        short_name: 'AMS',
        parent_id: 12,
        child_slugs: [],
      },
      {
        slug: 'national-womens-business-council',
        name: "National Women's Business Council",
        short_name: 'NWBC',
        parent_id: null,
        child_slugs: [],
      },
      {
        slug: 'u-s-customs-and-border-protection',
        name: 'U.S. Customs and Border Protection',
        short_name: 'CBP',
        parent_id: 227,
        child_slugs: [],
      },
    ];

    it('ranks by specific words then total non-function words and strips punctuation', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation(() => Response.json(suggestionCatalog)),
      );
      const agencies = resolver();

      const cases: Array<[string, string]> = [
        ['Bureau of Land Management', ' Related agencies: Land Management Bureau.'],
        [
          'National Marine Fisheries Service',
          ' Related agencies: Marine Mammal Commission, Marine Minerals Administration, U.S. Committee on the Marine Transportation System.',
        ],
        [
          'Bureau of Alcohol Tobacco Firearms and Explosives',
          ' Related agencies: Alcohol, Tobacco, Firearms, and Explosives Bureau.',
        ],
        [
          'Bureau of Alcohol, Tobacco, Firearms & Explosives',
          ' Related agencies: Alcohol, Tobacco, Firearms, and Explosives Bureau.',
        ],
        ['Bureau of Investigation', ' Related agencies: Federal Bureau of Investigation.'],
        ['Office of Management and Budget', ' Related agencies: Management and Budget Office.'],
        ["Women's Bureau", " Related agencies: National Women's Business Council."],
        ['Women\u2019s Bureau', " Related agencies: National Women's Business Council."],
      ];

      for (const [query, expected] of cases) {
        const res = await agencies.resolve([query], createMockContext());
        expect(res.suggestions?.(), query).toBe(expected);
      }
    });

    it('emits no suggestions for generic-only or unknown values and never doubles periods in inspection', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation(() => Response.json(suggestionCatalog)),
      );
      const agencies = resolver();

      for (const query of ['National Service', 'Federal Office', 'Department of Foo', 'xyzzy']) {
        const res = await agencies.resolve([query], createMockContext());
        expect(res.suggestions?.(), query).toBe('');
        await expect(
          agencies.resolveForInspection([query], createMockContext()),
        ).rejects.toMatchObject({
          message: `Unknown Federal Register agency "${query}".`,
        });
      }

      await expect(
        agencies.resolveForInspection(['Bureau of Land Management'], createMockContext()),
      ).rejects.toMatchObject({
        message:
          'Unknown Federal Register agency "Bureau of Land Management". Related agencies: Land Management Bureau.',
      });
    });

    it('scores each rejected value independently and ignores resolved slugs', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(suggestionCatalog)));
      const res = await resolver().resolve(
        ['EPA', 'Bureau of Land Management', 'National Marine Fisheries Service'],
        createMockContext(),
      );
      expect(res.agencies).toEqual([
        'environmental-protection-agency',
        'Bureau of Land Management',
        'National Marine Fisheries Service',
      ]);
      expect(res.suggestions?.()).toBe(
        ' Related agencies: Land Management Bureau, Marine Mammal Commission, Marine Minerals Administration, U.S. Committee on the Marine Transportation System.',
      );
    });
  });
});
