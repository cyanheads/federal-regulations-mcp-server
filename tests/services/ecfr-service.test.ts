/**
 * @fileoverview Tests for EcfrService — verifies titles/structure normalization,
 * versioner section-XML parsing into plain text, the live search request shape
 * (hierarchy title + part filters, point-in-time date), how a hit is normalized
 * into a cite, a name, and a path that names the part it sits in, and the
 * HTML-error-page → transient mapping.
 * fetchWithTimeout is mocked to mirror the real contract (returns on success,
 * throws on non-OK), and the search fake reproduces eCFR's own rejections —
 * unpermitted parameter, too-early date, too-late date, a part filter naming no
 * title — so a request the live API would refuse cannot quietly pass here. Hit
 * fixtures are copied from real responses, including an appendix hit that
 * carries no section.
 * @module tests/services/ecfr-service.test
 */

import { readFileSync } from 'node:fs';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bestCpuMs, CPU_TIMED_TEST_TIMEOUT_MS, expectLinearGrowth } from '../helpers/cpu-time.js';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@cyanheads/mcp-ts-core/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cyanheads/mcp-ts-core/utils')>();
  return { ...actual, fetchWithTimeout: fetchMock };
});

const { EcfrService, ECFR_VERSIONS_PAGE_ROWS, normalizeDivision, normalizeDivisionFilter } =
  await import('@/services/ecfr/ecfr-service.js');
const { REQUEST_BUDGET_MS, requestBudget } = await import('@/services/request-budget.js');

/** A verbatim cut of a real versioner response, from `tests/fixtures/`. */
function fixture(name: string): string {
  return readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf-8');
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200 });
}
function xmlResponse(xml: string): Response {
  return new Response(xml, { status: 200, headers: { 'content-type': 'application/xml' } });
}

/** The index date the fake eCFR serves as "now" — its upper date bound. */
const FAKE_INDEX_DATE = '2026-08-06';
/** The first date the real search index holds, quoted in its own rejection text. */
const FAKE_EARLIEST_DATE = '2017-01-03';

function searchRejected(errors: Record<string, string[]>): Promise<Response> {
  return Promise.reject(
    new McpError(JsonRpcErrorCode.InvalidParams, 'Fetch failed. Status: 400', {
      status: 400,
      body: JSON.stringify({ errors }),
    }),
  );
}

/**
 * Stand in for the eCFR endpoints the service calls, reproducing the rejections
 * the live API really issues rather than a permissive fake:
 *
 * - `conditions[…]` is an unpermitted parameter (the accepted title filter is
 *   `hierarchy[title]`);
 * - a date before the first indexed day is refused, and the body names that day;
 * - a date past the current index date is refused with **no** window in the body,
 *   which is why the service has to supply the upper bound itself;
 * - `hierarchy[part]` sent without `hierarchy[title]` is refused, faulting
 *   `title` — the constraint that forces a part filter to name a title.
 *
 * Part matching is exact upstream, so the fake only returns hits when the
 * requested part matches the fixture's own `hierarchy.part`.
 *
 * `/versioner/v1/titles.json` is served too, so `currentDate()` resolves the same
 * way it does against the real API.
 */
function ecfrEndpoints(...hits: unknown[]) {
  return (url: string): Promise<Response> => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith('/versioner/v1/titles.json')) {
      return Promise.resolve(
        jsonResponse({ meta: { date: FAKE_INDEX_DATE }, titles: [{ number: 40, name: 'Env' }] }),
      );
    }
    const params = parsed.searchParams;
    for (const key of params.keys()) {
      if (key.startsWith('conditions[')) {
        return searchRejected({ parameters: ['Found unpermitted parameter: :conditions.'] });
      }
    }
    const part = params.get('hierarchy[part]');
    if (part !== null && params.get('hierarchy[title]') === null) {
      return searchRejected({ title: ['must be specified if specifying hierarchy'] });
    }
    const date = params.get('date');
    if (date && date < FAKE_EARLIEST_DATE) {
      return searchRejected({
        date: [
          'The content you requested is not currently available in this version of the eCFR. The first date content is available is 1/03/2017.',
        ],
      });
    }
    if (date && date > FAKE_INDEX_DATE) {
      return searchRejected({
        date: ['The content you requested is not currently available in this version of the eCFR.'],
      });
    }
    const matched =
      part === null
        ? hits
        : hits.filter((h) => (h as { hierarchy?: { part?: string } }).hierarchy?.part === part);
    return Promise.resolve(
      jsonResponse({ meta: { total_count: matched.length }, results: matched }),
    );
  };
}

/**
 * A Section hit copied from a real `/search/v1/results` response for
 * `query=ambient&hierarchy[title]=40`. Note what the two heading maps actually
 * hold: `hierarchy_headings.section` is the bare cite label `§ 51.190`, and the
 * section's name lives only in `headings.section`.
 */
const SECTION_HIT = {
  type: 'Section',
  hierarchy: {
    title: '40',
    chapter: 'I',
    subchapter: 'C',
    part: '51',
    subpart: 'J',
    section: '51.190',
    appendix: null,
  },
  hierarchy_headings: {
    title: 'Title 40',
    chapter: ' Chapter I',
    subchapter: 'Subchapter C',
    part: 'Part 51',
    subpart: 'Subpart J',
    section: '§ 51.190',
    appendix: null,
  },
  headings: {
    title: 'Protection of Environment',
    chapter: 'Environmental Protection Agency',
    subchapter: 'Air Programs',
    part: 'Requirements for Preparation, Adoption, and Submittal of Implementation Plans',
    subpart: '<strong>Ambient</strong> Air Quality Surveillance',
    section: '<strong>Ambient</strong> air quality monitoring requirements.',
    appendix: null,
  },
  full_text_excerpt:
    'The requirements for monitoring <strong>ambient</strong> air quality for purposes of the plan are located',
  score: 28.5,
};

/**
 * An Appendix hit from the same real response. It carries no `hierarchy.section`
 * at all, so anything keyed off the section alone renders it as its parent part.
 * Appendix headings arrive with a trailing newline.
 */
const APPENDIX_HIT = {
  type: 'Appendix',
  hierarchy: {
    title: '40',
    chapter: 'I',
    subchapter: 'C',
    part: '58',
    section: null,
    appendix: 'Appendix C to Part 58',
  },
  hierarchy_headings: {
    title: 'Title 40',
    chapter: ' Chapter I',
    subchapter: 'Subchapter C',
    part: 'Part 58',
    section: null,
    appendix: 'Appendix C to Part 58',
  },
  headings: {
    title: 'Protection of Environment',
    chapter: 'Environmental Protection Agency',
    subchapter: 'Air Programs',
    part: '<strong>Ambient</strong> Air Quality Surveillance',
    section: null,
    appendix: '<strong>Ambient</strong> Air Quality Monitoring Methodology\n',
  },
  full_text_excerpt: 'methods for monitoring <strong>ambient</strong> air quality',
  score: 20.1,
};

/** A minimal eCFR versioner section XML for 40 CFR 50.1. */
const SECTION_XML = `<?xml version="1.0"?>
<DIV5 TYPE="PART" N="50">
  <DIV8 TYPE="SECTION" N="50.1">
    <HEAD>§ 50.1 Definitions.</HEAD>
    <P>(a) As used in this part, all terms not defined herein shall have the meaning given them by the Act.</P>
    <P>(b) National primary ambient air quality standards are levels of air quality.</P>
  </DIV8>
</DIV5>`;

/** A whole-part payload: two sections and an appendix, as `?part=50` returns. */
const PART_XML = `<?xml version="1.0"?>
<DIV5 TYPE="PART" N="50">
  <DIV8 TYPE="SECTION" N="50.1"><HEAD>§ 50.1 Definitions.</HEAD><P>Terms.</P></DIV8>
  <DIV8 TYPE="SECTION" N="50.2"><HEAD>§ 50.2 Scope.</HEAD><P>Scope text.</P></DIV8>
  <DIV9 N="Appendix A-1 to Part 50" TYPE="APPENDIX">
    <HEAD>Appendix A-1 to Part 50&#x2014;Reference Measurement Principle</HEAD>
    <P>Appendix body that would dwarf the sections above.</P>
  </DIV9>
</DIV5>`;

/**
 * The appendix-filtered versioner payload, copied in shape from a real
 * `?appendix=Appendix A-1 to Part 50` response: a bare `<DIV9>` with no `<DIV5>`
 * around it, so the part survives only inside `hierarchy_metadata`.
 */
const APPENDIX_XML = `<?xml version="1.0" encoding="UTF-8"?>
<DIV9 N="Appendix A-1 to Part 50" TYPE="APPENDIX" hierarchy_metadata="{&quot;path&quot;:&quot;/on/_SUBSTITUTE_DATE_/title-40/part-50/appendix-Appendix A-1 to Part 50&quot;,&quot;citation&quot;:&quot;Appendix A-1 to Part 50, Title 40&quot;}">
<HEAD>Appendix A-1 to Part 50&#x2014;Reference Measurement Principle and Calibration Procedure for the Measurement of Sulfur Dioxide in the Atmosphere (Ultraviolet Fluorescence Method)
</HEAD>
<HD1>1.0 Applicability
</HD1>
<P>1.1 This ultraviolet fluorescence (UVF) method provides a measurement of the concentration of sulfur dioxide (SO<E T="52">2</E>) in ambient air.</P>
</DIV9>`;

let service: InstanceType<typeof EcfrService>;

describe('EcfrService', () => {
  beforeEach(() => {
    fetchMock.mockReset().mockRejectedValue(new Error('unmocked fetch'));
    service = new EcfrService({} as AppConfig, {} as StorageService);
  });

  it('lists and normalizes titles', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        titles: [
          {
            number: 40,
            name: 'Protection of Environment',
            latest_amended_on: '2025-05-30',
            latest_issue_date: '2025-06-01',
            up_to_date_as_of: '2025-06-10',
            reserved: false,
          },
          { number: 35, name: 'Reserved title', reserved: true },
        ],
      }),
    );
    const ctx = createMockContext();
    const titles = await service.listTitles(ctx);
    expect(titles).toHaveLength(2);
    expect(titles[0]!.number).toBe(40);
    expect(titles[0]!.latestIssueDate).toBe('2025-06-01');
    expect(titles[1]!.reserved).toBe(true);
  });

  it('parses section XML into a heading and plain-text body', async () => {
    fetchMock.mockResolvedValueOnce(xmlResponse(SECTION_XML));
    const ctx = createMockContext();
    const result = await service.getSectionText(40, '50', '50.1', '2025-06-01', ctx);
    // `getSectionText` reports "no such location" as null; narrow before reading.
    if (!result) throw new Error('expected section text, got null');
    expect(result.section).toBe('50.1');
    expect(result.heading).toBe('§ 50.1 Definitions.');
    expect(result.bodyText).toContain('all terms not defined herein');
    expect(result.bodyText).toContain('National primary ambient air quality standards');
    // Tags stripped, no XML left.
    expect(result.bodyText).not.toContain('<P>');
  });

  it('names a part’s appendices on a whole-part read without inlining their text', async () => {
    fetchMock.mockResolvedValueOnce(xmlResponse(PART_XML));
    const ctx = createMockContext();
    const result = await service.getSectionText(40, '50', undefined, '2026-08-06', ctx);
    if (!result) throw new Error('expected part text, got null');

    expect(result.sections?.map((s) => s.section)).toEqual(['50.1', '50.2']);
    expect(result.appendices).toEqual([
      {
        appendix: 'Appendix A-1 to Part 50',
        heading: 'Appendix A-1 to Part 50—Reference Measurement Principle',
      },
    ]);
    // The handle is there; the text that would multiply the response is not.
    expect(result.bodyText).not.toContain('would dwarf the sections');
  });

  it('returns the part’s heading, Authority, Source, and notes on a whole-part read', async () => {
    fetchMock.mockResolvedValueOnce(xmlResponse(fixture('ecfr-40-141-part-notes.xml')));
    const result = await service.getSectionText(
      40,
      '141',
      undefined,
      '2026-09-22',
      createMockContext(),
    );
    if (!result) throw new Error('expected part text, got null');

    expect(result.heading).toBe('PART 141—NATIONAL PRIMARY DRINKING WATER REGULATIONS');
    expect(result.authority).toMatch(/^42 U\.S\.C\. 300f, /);
    expect(result.sourceNote).toBe('40 FR 59570, Dec. 24, 1975, unless otherwise noted.');
    expect(result.notes?.map((n) => n.slice(0, 40))).toEqual([
      'Nomenclature changes to part 141 appear ',
      'For community water systems serving 75,0',
    ]);
    // The part's notes sit beside the body, not in it.
    expect(result.bodyText).not.toContain('unless otherwise noted');
    // No subpart note governs these sections, so their entries carry none.
    for (const entry of result.sections ?? []) {
      expect(entry).not.toHaveProperty('authority');
      expect(entry).not.toHaveProperty('sourceNote');
    }
  });

  it('puts a subpart’s Source on the index entries it governs (10 CFR 20)', async () => {
    fetchMock.mockResolvedValueOnce(xmlResponse(fixture('ecfr-10-20-part-notes.xml')));
    const result = await service.getSectionText(
      10,
      '20',
      undefined,
      '2026-09-22',
      createMockContext(),
    );
    if (!result) throw new Error('expected part text, got null');

    expect(result.sourceNote).toBeNull();
    expect(result.sections?.map((s) => [s.section, s.sourceNote])).toEqual([
      ['20.1001', '56 FR 23391, May 21, 1991, unless otherwise noted.'],
      ['20.1002', '56 FR 23391, May 21, 1991, unless otherwise noted.'],
      ['20.1101', '56 FR 23396, May 21, 1991, unless otherwise noted.'],
    ]);
    // The offsets still land on each section's own heading.
    for (const entry of result.sections ?? []) {
      expect(result.bodyText.startsWith(`${entry.heading}\n`, entry.offset)).toBe(true);
    }
  });

  it('reports null notes for a part that states none, and falls back to "Part N" with no heading', async () => {
    fetchMock.mockResolvedValueOnce(xmlResponse(fixture('ecfr-10-622.xml')));
    const none = await service.getSectionText(
      10,
      '622',
      undefined,
      '2026-09-22',
      createMockContext(),
    );
    expect(none).toMatchObject({
      heading: 'PART 622—CONTRACTUAL PROVISIONS',
      authority: null,
      sourceNote: null,
      notes: [],
    });

    fetchMock.mockResolvedValueOnce(xmlResponse(SECTION_XML));
    const bare = await service.getSectionText(
      40,
      '50',
      undefined,
      '2026-08-06',
      createMockContext(),
    );
    expect(bare?.heading).toBe('Part 50');
  });

  it('carries none of the part fields on a single-section read', async () => {
    fetchMock.mockResolvedValueOnce(xmlResponse(fixture('ecfr-10-622.xml')));
    const result = await service.getSectionText(
      10,
      '622',
      '622.103',
      '2026-09-22',
      createMockContext(),
    );
    if (!result) throw new Error('expected section text, got null');
    for (const key of ['authority', 'sourceNote', 'notes', 'sections']) {
      expect(result).not.toHaveProperty(key);
    }
    // Its own <SECAUTH> is text, ahead of the <CITA>.
    expect(result.bodyText).toMatch(/\(Sec\. 644, .*7254\)\)\n\n\[46 FR 34559, July 2, 1981\]$/);
  });

  it('omits appendices from a whole-part read of a part that has none', async () => {
    fetchMock.mockResolvedValueOnce(xmlResponse(SECTION_XML));
    const ctx = createMockContext();
    const result = await service.getSectionText(40, '50', undefined, '2026-08-06', ctx);
    if (!result) throw new Error('expected part text, got null');

    expect(result.appendices).toBeUndefined();
  });

  it('reads an appendix by its verbatim identifier and recovers its part', async () => {
    fetchMock.mockResolvedValueOnce(xmlResponse(APPENDIX_XML));
    const ctx = createMockContext();
    const result = await service.getAppendixText(
      40,
      undefined,
      'Appendix A-1 to Part 50',
      '2026-08-06',
      ctx,
    );

    // `getAppendixText` reports "no such appendix" as null; narrow before reading.
    if (!result) throw new Error('expected an appendix result, got null');
    expect(result.appendix).toBe('Appendix A-1 to Part 50');
    // No <DIV5> wraps an appendix-filtered response, so the part comes off
    // hierarchy_metadata rather than from a wrapper that is not there.
    expect(result.part).toBe('50');
    expect(result.heading).toContain('Ultraviolet Fluorescence Method');
    expect(result.bodyText).toContain('1.0 Applicability');
    expect(result.bodyText).toContain('sulfur dioxide (SO_2) in ambient air');

    const requested = new URL(fetchMock.mock.calls[0]![0] as string).searchParams;
    expect(requested.get('appendix')).toBe('Appendix A-1 to Part 50');
    expect(requested.has('part')).toBe(false);
  });

  it('sends the part alongside an appendix so a repeated identifier resolves', async () => {
    // 14 CFR carries seven appendices named "Special Federal Aviation
    // Regulation No. 97", one per part; without the part eCFR picks one.
    fetchMock.mockResolvedValueOnce(xmlResponse(APPENDIX_XML));
    const ctx = createMockContext();
    await service.getAppendixText(40, '50', 'Appendix A-1 to Part 50', '2026-08-06', ctx);

    const requested = new URL(fetchMock.mock.calls[0]![0] as string).searchParams;
    expect(requested.get('part')).toBe('50');
    expect(requested.get('appendix')).toBe('Appendix A-1 to Part 50');
  });

  it('reports a 404 on an appendix as no such appendix, not a fetch failure', async () => {
    // What a caller who abbreviated the identifier to "A-1" hits.
    fetchMock.mockRejectedValue(
      new McpError(JsonRpcErrorCode.NotFound, 'Fetch failed. Status: 404'),
    );
    const ctx = createMockContext();

    await expect(service.getAppendixText(40, '50', 'A-1', '2026-08-06', ctx)).resolves.toBeNull();
  });

  it('reports an appendix-shaped response holding no appendix as no such appendix', async () => {
    fetchMock.mockResolvedValueOnce(xmlResponse('<DIV1 TYPE="TITLE" N="40"></DIV1>'));
    const ctx = createMockContext();

    await expect(
      service.getAppendixText(40, '50', 'Appendix Z to Part 50', '2026-08-06', ctx),
    ).resolves.toBeNull();
  });

  it('runs an appendix hierarchy path down to the appendix, not its part', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        ancestors: [
          { type: 'title', identifier: '40' },
          { type: 'part', identifier: '50' },
          { type: 'appendix', identifier: 'Appendix A-1 to Part 50' },
        ],
      }),
    );
    const ctx = createMockContext();
    const path = await service.hierarchyPath(
      40,
      { part: '50', appendix: 'Appendix A-1 to Part 50' },
      '2026-08-06',
      ctx,
    );

    const requested = new URL(fetchMock.mock.calls[0]![0] as string).searchParams;
    expect(requested.get('appendix')).toBe('Appendix A-1 to Part 50');
    // The identifier is already a full phrase naming its own level, so prefixing
    // the type would read "Appendix Appendix A-1 to Part 50".
    expect(path).toEqual({ path: 'Title 40 › Part 50 › Appendix A-1 to Part 50' });
  });

  it('names a subject group by its heading, not the identifier eCFR mints', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        ancestors: [
          { type: 'title', identifier: '14' },
          { type: 'part', identifier: '241' },
          {
            type: 'subject_group',
            identifier: 'ECFR5092393aaea23ae',
            generated_id: true,
            label_description: 'Traffic Reporting Requirements',
          },
          { type: 'section', identifier: '25' },
        ],
      }),
    );
    const ctx = createMockContext();
    const { path } = await service.hierarchyPath(
      14,
      { part: '241', section: '25' },
      '2026-08-06',
      ctx,
    );

    expect(path).toBe('Title 14 › Part 241 › Traffic Reporting Requirements › § 25');
    expect(path).not.toContain('ECFR5092393aaea23ae');
  });

  it('gives an appendix structure node a cite and a read handle', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        type: 'title',
        identifier: '40',
        children: [
          {
            type: 'part',
            identifier: '50',
            children: [
              { type: 'section', identifier: '50.1', label: '§ 50.1 Definitions.' },
              {
                type: 'appendix',
                identifier: 'Appendix A-1 to Part 50',
                label: 'Appendix A-1 to Part 50—Reference Measurement Principle',
              },
            ],
          },
        ],
      }),
    );
    const ctx = createMockContext();
    const nodes = await service.browseStructure(40, '50', '2026-08-06', ctx);

    const appendix = nodes.find((n) => n.type === 'appendix')!;
    // Regression: appendix nodes came back with cfrCite null, which reads as
    // "no read path" — the browse result could be seen but never opened.
    expect(appendix.appendix).toBe('Appendix A-1 to Part 50');
    expect(appendix.cfrCite).toBe('Appendix A-1 to Part 50, Title 40');

    const section = nodes.find((n) => n.type === 'section')!;
    expect(section.appendix).toBeNull();
    expect(section.cfrCite).toBe('40 CFR 50.1');
  });

  it('reports no such location as null when the versioner returns no sections', async () => {
    // The read tool owns the declared not_found and its recovery hint; a service
    // that threw its own left the tool's contract entry unreachable.
    fetchMock.mockResolvedValueOnce(xmlResponse('<DIV5 TYPE="PART" N="50"></DIV5>'));
    const ctx = createMockContext();
    expect(await service.getSectionText(40, '50', '99.99', '2025-06-01', ctx)).toBeNull();
  });

  it('returns title-scoped hits from a request the live search API accepts', async () => {
    // Regression: `conditions[title]` is an unpermitted parameter upstream, so a
    // title-scoped search used to 400 instead of returning anything. The fake
    // rejects that shape exactly as eCFR does — the hits below only arrive when
    // the filter goes out as `hierarchy[title]`.
    fetchMock.mockImplementation(ecfrEndpoints(SECTION_HIT));
    const ctx = createMockContext();
    const result = await service.search('ambient', 40, undefined, 1, 20, FAKE_INDEX_DATE, ctx);

    expect(result.totalCount).toBe(1);
    expect(result.results[0]!.title).toBe(40);
    expect(result.results[0]!.cfrCite).toBe('40 CFR 51.190');
    expect(result.results[0]!.excerpt).toContain('monitoring ambient air quality');

    const requested = new URL(fetchMock.mock.calls[0]![0] as string).searchParams;
    expect(requested.get('hierarchy[title]')).toBe('40');
    expect(requested.get('date')).toBe(FAKE_INDEX_DATE);
  });

  it('names the section in `heading` rather than repeating the cite', async () => {
    // Regression: the section's name lives in `headings.section`; preferring
    // `hierarchy_headings.section` set heading to "§ 51.190", which cfrCite
    // already says, so every hit rendered as its own citation twice.
    fetchMock.mockImplementation(ecfrEndpoints(SECTION_HIT));
    const ctx = createMockContext();
    const hit = (await service.search('ambient', 40, undefined, 1, 20, FAKE_INDEX_DATE, ctx))
      .results[0]!;

    expect(hit.heading).toBe('Ambient air quality monitoring requirements.');
    expect(hit.heading).not.toBe(hit.cfrCite);
    expect(hit.heading).not.toContain('§');
  });

  it('narrows a search to one part and returns only that part', async () => {
    // The part goes out as hierarchy[part]; the fake honors it exactly, so a hit
    // from Part 58 arriving under a Part 51 filter would mean the filter never
    // reached the wire.
    fetchMock.mockImplementation(ecfrEndpoints(SECTION_HIT, APPENDIX_HIT));
    const ctx = createMockContext();
    const result = await service.search('ambient', 40, '51', 1, 20, FAKE_INDEX_DATE, ctx);

    expect(result.totalCount).toBe(1);
    expect(result.results.map((r) => r.cfrCite)).toEqual(['40 CFR 51.190']);
    const requested = new URL(fetchMock.mock.calls[0]![0] as string).searchParams;
    expect(requested.get('hierarchy[part]')).toBe('51');
    expect(requested.get('hierarchy[title]')).toBe('40');
  });

  it('sends no part filter when none was asked for', async () => {
    fetchMock.mockImplementation(ecfrEndpoints(SECTION_HIT, APPENDIX_HIT));
    const ctx = createMockContext();
    const result = await service.search('ambient', 40, undefined, 1, 20, FAKE_INDEX_DATE, ctx);

    expect(result.results).toHaveLength(2);
    expect(new URL(fetchMock.mock.calls[0]![0] as string).searchParams.has('hierarchy[part]')).toBe(
      false,
    );
  });

  it("surfaces eCFR's own refusal of a part filter that names no title", async () => {
    // eCFR answers hierarchy[part] without hierarchy[title] with
    // {"title":["must be specified if specifying hierarchy"]}. The tool guards
    // against this shape, so if one reaches the service the message must say why.
    fetchMock.mockImplementation(ecfrEndpoints(SECTION_HIT));
    const ctx = createMockContext();
    const err = await service
      .search('ambient', undefined, '58', 1, 20, FAKE_INDEX_DATE, ctx)
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.ValidationError);
    expect((err as McpError).message).toContain('must be specified if specifying hierarchy');
    expect((err as McpError).data?.part).toBe('58');
  });

  it('names the part in the hierarchy path instead of repeating its number', async () => {
    // Regression: every path segment past the title was a number the caller
    // already had, so a hit gave no hint of what Part 51 is about.
    fetchMock.mockImplementation(ecfrEndpoints(SECTION_HIT));
    const ctx = createMockContext();
    const hit = (await service.search('ambient', 40, undefined, 1, 20, FAKE_INDEX_DATE, ctx))
      .results[0]!;

    expect(hit.hierarchyPath).toBe(
      'Title 40 › Chapter I › Subchapter C › Part 51 — Requirements for Preparation, Adoption, and Submittal of Implementation Plans › § 51.190',
    );
  });

  it('leaves the other levels bare so the path stays readable', async () => {
    // Naming every level runs a path past 300 characters per hit.
    fetchMock.mockImplementation(ecfrEndpoints(SECTION_HIT));
    const ctx = createMockContext();
    const hit = (await service.search('ambient', 40, undefined, 1, 20, FAKE_INDEX_DATE, ctx))
      .results[0]!;

    expect(hit.hierarchyPath).toContain('Chapter I ›');
    expect(hit.hierarchyPath).not.toContain('Environmental Protection Agency');
    expect(hit.hierarchyPath).not.toContain('Air Programs');
    // Subpart is skipped entirely — the section heading already says this much.
    expect(hit.hierarchyPath).not.toContain('Subpart');
  });

  it('names the appendix on a hit that has no section', async () => {
    // An Appendix hit leaves hierarchy.section null, so it falls back to the part
    // — which named it "Part 58" and lost which appendix it was.
    fetchMock.mockImplementation(ecfrEndpoints(APPENDIX_HIT));
    const ctx = createMockContext();
    const hit = (await service.search('ambient', 40, undefined, 1, 20, FAKE_INDEX_DATE, ctx))
      .results[0]!;

    expect(hit.section).toBeNull();
    expect(hit.heading).toBe('Ambient Air Quality Monitoring Methodology');
    expect(hit.hierarchyPath).toContain('Appendix C to Part 58');
    // The part name still lands, so the appendix is placed by subject matter too.
    expect(hit.hierarchyPath).toContain('Part 58 — Ambient Air Quality Surveillance');
    // The cite names the appendix, not the part around it: following "40 CFR 58"
    // reads the part's sections, which do not hold the matched text. The
    // identifier leading the cite is what the read call takes as `appendix`.
    expect(hit.appendix).toBe('Appendix C to Part 58');
    expect(hit.cfrCite).toBe('Appendix C to Part 58, Title 40');
  });

  it('leaves appendix null on a section hit', async () => {
    fetchMock.mockImplementation(ecfrEndpoints(SECTION_HIT));
    const ctx = createMockContext();
    const hit = (await service.search('ambient', 40, undefined, 1, 20, FAKE_INDEX_DATE, ctx))
      .results[0]!;

    expect(hit.appendix).toBeNull();
    expect(hit.cfrCite).toBe('40 CFR 51.190');
  });

  it('qualifies a dotless section hit with its part', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        results: [{ hierarchy: { title: '14', part: '241', section: '25' } }],
        meta: { total_count: 1 },
      }),
    );
    const page = await service.search(
      'traffic',
      14,
      undefined,
      1,
      20,
      FAKE_INDEX_DATE,
      createMockContext(),
    );
    expect(page.results[0]).toMatchObject({ part: '241', cfrCite: '14 CFR 241 § 25' });
  });

  it('searches the text in effect on the requested date', async () => {
    // Regression: the date used to be dropped, so every search — historical or
    // not — ran against the whole version history.
    fetchMock.mockImplementation(ecfrEndpoints(SECTION_HIT));
    const ctx = createMockContext();
    const result = await service.search('ambient', undefined, undefined, 1, 5, '2018-01-01', ctx);

    expect(result.results).toHaveLength(1);
    expect(new URL(fetchMock.mock.calls[0]![0] as string).searchParams.get('date')).toBe(
      '2018-01-01',
    );
  });

  it('states both ends of the indexed window when a date is too early', async () => {
    fetchMock.mockImplementation(ecfrEndpoints(SECTION_HIT));
    const ctx = createMockContext();
    const err = await service
      .search('ambient', 40, undefined, 1, 5, '2015-06-01', ctx)
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.ValidationError);
    expect((err as McpError).data?.reason).toBe('date_out_of_range');
    expect((err as McpError).message).toContain('1/03/2017');
    expect((err as McpError).message).toContain(FAKE_INDEX_DATE);
    expect((err as McpError).message).not.toMatch(/Fetch failed/i);
  });

  it('states the window when a date is past the index date, which eCFR does not', async () => {
    // eCFR's own body for a too-late date names no bound at all — "not currently
    // available" and nothing else — so a caller passing today's date gets no way
    // to pick a date that works unless the service supplies the window.
    fetchMock.mockImplementation(ecfrEndpoints(SECTION_HIT));
    const ctx = createMockContext();
    const err = await service
      .search('ambient', 40, undefined, 1, 5, '2026-12-31', ctx)
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.ValidationError);
    expect((err as McpError).data?.reason).toBe('date_out_of_range');
    expect((err as McpError).message).toContain('2017-01-03');
    expect((err as McpError).message).toContain(FAKE_INDEX_DATE);
  });

  it('passes through a rejection that is not about the date', async () => {
    fetchMock.mockRejectedValue(
      new McpError(JsonRpcErrorCode.InvalidParams, 'Fetch failed. Status: 400', {
        status: 400,
        body: JSON.stringify({ errors: { parameters: ['Found unpermitted parameter: :foo.'] } }),
      }),
    );
    const ctx = createMockContext();
    const err = await service
      .search('ambient', 40, undefined, 1, 5, FAKE_INDEX_DATE, ctx)
      .catch((e: unknown) => e);

    expect((err as McpError).message).toContain('Found unpermitted parameter');
    expect((err as McpError).data?.reason).toBeUndefined();
  });

  it("reads eCFR's paging-window refusal as page_out_of_window", async () => {
    fetchMock.mockRejectedValue(
      new McpError(JsonRpcErrorCode.InvalidParams, 'Fetch failed. Status: 400', {
        status: 400,
        body: JSON.stringify({
          errors: {
            error: [
              'can only paginate through 10,000 results. Try using filters to limit results.',
            ],
          },
        }),
      }),
    );
    const ctx = createMockContext();
    await expect(
      service.search('shall', undefined, undefined, 1, 20, FAKE_INDEX_DATE, ctx),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'page_out_of_window' },
    });
  });

  it('reads the hit list in 1,000-hit pages, and only as far as the page needs', async () => {
    // 2,500 hits of distinct sections: page 1 needs the first read alone.
    const hits = Array.from({ length: 2500 }, (_, i) => ({
      ...SECTION_HIT,
      hierarchy: { ...SECTION_HIT.hierarchy, section: `51.${i + 1}` },
    }));
    fetchMock.mockImplementation((url: string) => {
      const params = new URL(url).searchParams;
      const page = Number(params.get('page'));
      const perPage = Number(params.get('per_page'));
      return Promise.resolve(
        jsonResponse({
          meta: { total_count: hits.length },
          results: hits.slice((page - 1) * perPage, page * perPage),
        }),
      );
    });
    const ctx = createMockContext();

    const first = await service.search('ambient', 40, undefined, 1, 20, FAKE_INDEX_DATE, ctx);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const requested = new URL(fetchMock.mock.calls[0]![0] as string).searchParams;
    expect(requested.get('per_page')).toBe('1000');
    expect(requested.get('page')).toBe('1');
    expect(first).toMatchObject({
      totalCount: 2500,
      countBasis: 'section_versions',
      hasMore: true,
    });

    fetchMock.mockClear();
    const last = await service.search('ambient', 40, undefined, 125, 20, FAKE_INDEX_DATE, ctx);
    expect(
      fetchMock.mock.calls.map((c) => new URL(c[0] as string).searchParams.get('page')),
    ).toEqual(['1', '2', '3']);
    expect(last.results.map((r) => r.section)).toEqual(
      Array.from({ length: 20 }, (_, i) => `51.${2481 + i}`),
    );
    expect(last).toMatchObject({ totalCount: 2500, countBasis: 'sections', hasMore: false });
  });

  it('writes structure labels as plain text, keeping escaped characters as text', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        type: 'title',
        identifier: '40',
        children: [
          {
            type: 'part',
            identifier: '60',
            children: [
              {
                type: 'subpart',
                identifier: 'JJJJ',
                label:
                  'Subpart JJJJ—Standards of Performance for Stationary Spark Ignition Internal Combustion Engines',
                children: [
                  {
                    type: 'section',
                    identifier: '60.4239',
                    label:
                      '§ 60.4239 What are my compliance requirements if I am a manufacturer of stationary SI internal combustion engines <strong>&gt;</strong>19 KW (25 HP) that use gasoline?',
                  },
                  {
                    type: 'appendix',
                    identifier: 'Table 1 to Subpart JJJJ of Part 60',
                    label:
                      'Table 1 to Subpart JJJJ of Part 60—NO<sub>X</sub>, CO, and VOC Emission Standards for Engines &lt;10 Liters &amp; &gt;25 HP',
                  },
                ],
              },
            ],
          },
        ],
      }),
    );
    const ctx = createMockContext();
    const [section, table] = await service.browseStructure(40, '60', '2026-09-17', ctx);

    expect(section?.label).toBe(
      '§ 60.4239 What are my compliance requirements if I am a manufacturer of stationary SI internal combustion engines >19 KW (25 HP) that use gasoline?',
    );
    expect(table?.label).toBe(
      'Table 1 to Subpart JJJJ of Part 60—NOX, CO, and VOC Emission Standards for Engines <10 Liters & >25 HP',
    );
    expect(table?.appendix).toBe('Table 1 to Subpart JJJJ of Part 60');
  });

  it('leaves a label reference naming no character, or an inherited property name, as written', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        type: 'title',
        identifier: '40',
        children: [
          {
            type: 'part',
            identifier: '60',
            children: [
              {
                type: 'section',
                identifier: '60.1',
                label: '§ 60.1 Lone &#xD800; &#1114112; &constructor; &toString; &notanentity;',
              },
              {
                type: 'section',
                identifier: '60.2',
                label: '§ 60.2 Ratios &frac12; &frasl; &AMP; &eacute;',
              },
            ],
          },
        ],
      }),
    );
    const [lone, named] = await service.browseStructure(
      40,
      '60',
      '2026-09-17',
      createMockContext(),
    );

    // A surrogate reference decoded to a lone surrogate; a name the table did not
    // own was looked up on a plain object.
    expect(lone?.label).toBe(
      '§ 60.1 Lone &#xD800; &#1114112; &constructor; &toString; &notanentity;',
    );
    expect(named?.label).toBe('§ 60.2 Ratios ½ ⁄ & é');
  });

  it('keeps a literal less-than in a search excerpt instead of reading it as a tag', async () => {
    // 40 CFR 142.62, from a real `/search/v1/results` response: the excerpt
    // carries an unescaped `<500` ahead of a `<strong>` match, and a tag pattern
    // that spans `<` swallowed "500 " along with the markup.
    const lead = JSON.parse(
      readFileSync(
        new URL('../fixtures/ecfr-search-lead-service-line-t40.json', import.meta.url),
        'utf-8',
      ),
    ) as { results: { hierarchy: { section: string } }[] };
    const hit = lead.results.find((r) => r.hierarchy.section === '142.62');
    fetchMock.mockImplementation(ecfrEndpoints(hit));
    const [result] = (
      await service.search('lead', 40, undefined, 1, 20, FAKE_INDEX_DATE, createMockContext())
    ).results;

    expect(result?.excerpt).toContain(
      'Coagulation/Filtration (not BAT for systems <500 service connections) 3 = Direct',
    );
  });

  it.each([
    ['unclosed <', (n: number) => '<'.repeat(n)],
    ['<a openers', (n: number) => '<a'.repeat(n / 2)],
    ['</ closers', (n: number) => '</'.repeat(n / 2)],
  ])(
    'reduces a structure label of %s to text in linear time',
    async (_label, build) => {
      // A `<` that opens no tag is text; the label comes back as written. Each
      // read asks for its own date, so the structure cache serves none of them.
      let reads = 0;
      const labelOf = async (label: string) => {
        fetchMock.mockResolvedValueOnce(
          jsonResponse({
            type: 'title',
            identifier: '40',
            children: [
              {
                type: 'part',
                identifier: '60',
                children: [{ type: 'section', identifier: '60.1', label }],
              },
            ],
          }),
        );
        const date = new Date(Date.UTC(2026, 0, ++reads)).toISOString().slice(0, 10);
        const [node] = await service.browseStructure(40, '60', date, createMockContext());
        return node?.label;
      };
      for (const n of [5_000, 20_000, 80_000]) {
        const label = build(n);
        expect(await labelOf(label)).toBe(label);
      }
      const [small, large] = [build(5_000), build(80_000)];
      const timings = await bestCpuMs(
        () => labelOf(small),
        () => labelOf(large),
      );
      expectLinearGrowth(timings, { factor: 16, capMs: 10 });
    },
    CPU_TIMED_TEST_TIMEOUT_MS,
  );

  it("reads eCFR's current index date and reuses it across calls", async () => {
    fetchMock.mockImplementation(ecfrEndpoints(SECTION_HIT));
    const ctx = createMockContext();

    expect(await service.currentDate(ctx)).toBe(FAKE_INDEX_DATE);
    expect(await service.currentDate(ctx)).toBe(FAKE_INDEX_DATE);
    // The index date moves at most daily — one upstream read serves both calls.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('serves every date bound from one titles read', async () => {
    // The up-to-date check runs on every dated read; it must not add a request
    // per call on top of the latest-issue-date lookup the undated reads make.
    fetchMock.mockResolvedValue(
      jsonResponse({
        meta: { date: '2026-09-18' },
        titles: [{ number: 1, latest_issue_date: '2026-08-10', up_to_date_as_of: '2026-09-18' }],
      }),
    );
    const ctx = createMockContext();

    expect(await service.upToDateAsOf(1, ctx)).toBe('2026-09-18');
    expect(await service.latestIssueDate(1, ctx)).toBe('2026-08-10');
    expect(await service.currentDate(ctx)).toBe('2026-09-18');
    expect(await service.listTitles(ctx)).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('isolates the cached title dates from callers of listTitles', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        meta: { date: '2026-09-18' },
        titles: [{ number: 1, latest_issue_date: '2026-08-10', up_to_date_as_of: '2026-09-18' }],
      }),
    );
    const ctx = createMockContext();
    const titles = await service.listTitles(ctx);
    titles[0]!.latestIssueDate = '2026-01-01';
    expect(await service.titleIssueDate(1, ctx)).toBe('2026-08-10');
    (await service.listTitles(ctx)).pop();
    expect(await service.upToDateAsOf(1, ctx)).toBe('2026-09-18');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reads the up-to-date date, not the latest issue date, as the bound', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        meta: { date: '2026-09-18' },
        titles: [{ number: 40, latest_issue_date: '2026-09-17', up_to_date_as_of: '2026-09-18' }],
      }),
    );
    const ctx = createMockContext();
    expect(await service.upToDateAsOf(40, ctx)).toBe('2026-09-18');
    expect(await service.upToDateAsOf(35, ctx)).toBeNull();
  });

  it('propagates caller cancellation during the titles body read without caching or retrying', async () => {
    const controller = new AbortController();
    const reason = new DOMException('client left', 'AbortError');
    const ctx = createMockContext({ signal: controller.signal });
    fetchMock.mockImplementationOnce(
      async (_url: string, _ms: number, _ctx: unknown, { signal }: RequestInit) => ({
        async text() {
          controller.abort(reason);
          signal?.throwIfAborted();
          return JSON.stringify({ meta: { date: '2026-08-01' }, titles: [] });
        },
      }),
    );
    await expect(service.listTitleNodes(ctx)).rejects.toBe(reason);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fetchMock.mockImplementation(ecfrEndpoints());
    expect((await service.listTitleNodes(createMockContext())).date).toBe(FAKE_INDEX_DATE);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each(['search', 'versions'])(
    'preserves caller cancellation on a second %s chunk',
    async (mode) => {
      const controller = new AbortController();
      const reason = new DOMException('caller cancelled', 'AbortError');
      const ctx = createMockContext({ signal: controller.signal });
      const first =
        mode === 'search'
          ? { results: Array(1_000).fill(SECTION_HIT), meta: { total_count: 4_000 } }
          : { content_versions: Array(1_000).fill({}), meta: { result_count: '4000' } };
      fetchMock
        .mockResolvedValueOnce(jsonResponse(first))
        .mockImplementationOnce(
          async (_url: string, _ms: number, _ctx: unknown, { signal }: RequestInit) => ({
            async text() {
              controller.abort(reason);
              signal?.throwIfAborted();
              return '{}';
            },
          }),
        );
      const read =
        mode === 'search'
          ? service.search('ambient', 40, undefined, 1, 2_000, FAKE_INDEX_DATE, ctx)
          : service.listVersions(40, { part: '52' }, 1_900, 1_900, ctx);
      await expect(read).rejects.toBe(reason);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );

  it('does not cache a titles document that names no index date', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ titles: [] }));
    fetchMock.mockResolvedValueOnce(jsonResponse({ meta: { date: '2026-09-18' }, titles: [] }));
    const ctx = createMockContext();

    await expect(service.currentDate(ctx)).rejects.toMatchObject({
      data: { reason: 'upstream_unavailable' },
    });
    expect(await service.currentDate(ctx)).toBe('2026-09-18');
  });

  describe("the versioner's past-date 404", () => {
    /** A 404 exactly as fetchWithTimeout raises it, with the body it captured. */
    function notFoundWith(body: string): McpError {
      return new McpError(JsonRpcErrorCode.NotFound, 'Fetch failed. Status: 404', {
        status: 404,
        body,
      });
    }
    const PAST =
      '{"error":"The requested date 2030-01-01 is past the title\'s most recent issue date of 2026-09-18, see https://www.ecfr.gov/api/versioner/v1/titles for details"}';
    const NO_MATCH = '{"error":"No matching content found."}';

    it('reads as date_out_of_range on a section or part read', async () => {
      fetchMock.mockRejectedValue(notFoundWith(PAST));
      const ctx = createMockContext();
      const err = await service
        .getSectionText(40, '141', '141.61', '2030-01-01', ctx)
        .catch((e: unknown) => e);

      expect(err).toBeInstanceOf(McpError);
      expect((err as McpError).code).toBe(JsonRpcErrorCode.ValidationError);
      expect((err as McpError).data?.reason).toBe('date_out_of_range');
      expect((err as McpError).message).toBe(
        "Date 2030-01-01 is outside eCFR's coverage for title 40, which runs 2017-01-01 through 2026-09-18.",
      );
    });

    it('reads as date_out_of_range on an appendix read', async () => {
      fetchMock.mockRejectedValue(notFoundWith(PAST));
      const ctx = createMockContext();
      await expect(
        service.getAppendixText(40, '50', 'Appendix A-1 to Part 50', '2030-01-01', ctx),
      ).rejects.toMatchObject({ data: { reason: 'date_out_of_range' } });
    });

    it('reads as date_out_of_range on a structure read, not title_not_found', async () => {
      fetchMock.mockRejectedValue(notFoundWith(PAST));
      const ctx = createMockContext();
      await expect(service.browseStructure(40, undefined, '2030-01-01', ctx)).rejects.toMatchObject(
        { data: { reason: 'date_out_of_range' } },
      );
    });

    it('leaves the no-match 404 as no such location', async () => {
      fetchMock.mockRejectedValue(notFoundWith(NO_MATCH));
      const ctx = createMockContext();
      expect(await service.getSectionText(40, '141', '141.9999', '2026-09-17', ctx)).toBeNull();
      expect(
        await service.getAppendixText(40, '50', 'Appendix Z to Part 50', '2026-09-17', ctx),
      ).toBeNull();
      await expect(service.browseStructure(35, undefined, '2026-09-17', ctx)).rejects.toMatchObject(
        { data: { reason: 'title_not_found' } },
      );
    });
  });

  it('indexes a whole part’s sections at the offsets their text starts in the body', async () => {
    fetchMock.mockResolvedValueOnce(xmlResponse(PART_XML));
    const ctx = createMockContext();
    const result = await service.getSectionText(40, '50', undefined, '2026-08-06', ctx);
    if (!result) throw new Error('expected part text, got null');

    expect(result.bodyText).toBe('§ 50.1 Definitions.\nTerms.\n\n§ 50.2 Scope.\nScope text.');
    expect(result.sections).toEqual([
      { section: '50.1', heading: '§ 50.1 Definitions.', cfrCite: '40 CFR 50.1', offset: 0 },
      { section: '50.2', heading: '§ 50.2 Scope.', cfrCite: '40 CFR 50.2', offset: 28 },
    ]);
    for (const s of result.sections ?? []) {
      expect(result.bodyText.startsWith(s.heading, s.offset)).toBe(true);
    }
  });

  it('reports the identifier the versioner returned on a section read', async () => {
    fetchMock.mockResolvedValueOnce(
      xmlResponse(
        '<?xml version="1.0"?>\n<DIV8 N="25" TYPE="SECTION"><HEAD>Section 25 Traffic.</HEAD><P>Text.</P></DIV8>',
      ),
    );
    const ctx = createMockContext();
    const result = await service.getSectionText(14, '241', '25', '2026-09-15', ctx);
    expect(result?.section).toBe('25');
    expect(result?.heading).toBe('Section 25 Traffic.');
  });

  it('strips <strong> tags the search API wraps around matched terms', async () => {
    fetchMock.mockImplementation(ecfrEndpoints(SECTION_HIT));
    const ctx = createMockContext();
    const hit = (await service.search('ambient', 40, undefined, 1, 20, FAKE_INDEX_DATE, ctx))
      .results[0]!;

    expect(hit.excerpt).toBe(
      'The requirements for monitoring ambient air quality for purposes of the plan are located',
    );
    expect(hit.excerpt).not.toContain('<');
    expect(hit.heading).not.toContain('<');
    expect(hit.hierarchyPath).not.toContain('<');
  });

  it('falls back to the structural label when eCFR omits the name', async () => {
    fetchMock.mockImplementation(
      ecfrEndpoints({
        hierarchy: { title: '40', part: '50', section: '50.1' },
        hierarchy_headings: { part: 'Part 50', section: '§ 50.1' },
        full_text_excerpt: 'air quality standards',
      }),
    );
    const ctx = createMockContext();
    const hit = (await service.search('air quality', 40, undefined, 1, 20, FAKE_INDEX_DATE, ctx))
      .results[0]!;

    expect(hit.heading).toBe('§ 50.1');
    expect(hit.cfrCite).toBe('40 CFR 50.1');
    expect(hit.hierarchyPath).toBe('Title 40 › Part 50 › § 50.1');
  });

  it('reports a versioner 404 as no such location rather than a fetch failure', async () => {
    fetchMock.mockRejectedValue(
      new McpError(JsonRpcErrorCode.NotFound, 'Fetch failed. Status: 404'),
    );
    const ctx = createMockContext();
    expect(await service.getSectionText(26, '99999', '99999.1', '2026-06-04', ctx)).toBeNull();
  });

  it('maps an HTML error page to a transient ServiceUnavailable', async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        new Response('<html><body>Service unavailable</body></html>', { status: 200 }),
      ),
    );
    const ctx = createMockContext();
    const err = await service.listTitles(ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
  });

  it('propagates a transport failure instead of reporting no such location', async () => {
    // Only a 404 means "nothing is there"; anything else is the fetch failing,
    // and answering null for it would report a live section as nonexistent.
    fetchMock.mockRejectedValue(new McpError(JsonRpcErrorCode.ServiceUnavailable, 'HTTP 503'));
    const ctx = createMockContext();
    const err = await service
      .getSectionText(99, '1', '1.1', '2025-06-01', ctx)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
  });
});

/**
 * The ancestry read runs after the text is in hand, so it decorates an answer
 * that is already final: one attempt under a short deadline, and any failure
 * other than the caller's own cancellation keeps the read with the levels the
 * cite already names, plus a notice saying the rest are missing. The fetch below
 * `fetchWithTimeout` is the only thing faked — the attempt deadline, the retry
 * loop, the request budget, and the classification all run for real.
 */
describe('EcfrService ancestry and corrections (#71, #113)', () => {
  const NOTICE =
    "hierarchyPath lists only the cited levels (title, part, section or appendix): eCFR's hierarchy lookup failed, so the chapter, subchapter, and subpart are missing. Retry the call for the full path.";
  const SECTION_141_61 = { part: '141', section: '141.61' };
  const CITED_141_61 = 'Title 40 › Part 141 › § 141.61';

  /** A peer that accepts the request and never answers, until something aborts it. */
  function neverAnswers(signal: AbortSignal): Promise<never> {
    return new Promise((_, reject) => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  }

  /** `fetchWithTimeout` hanging on every call: `(url, deadlineMs, ctx, { signal })`. */
  function hangEveryCall(): void {
    fetchMock.mockImplementation((_url: string, _ms: number, _ctx: unknown, init: RequestInit) =>
      neverAnswers(init.signal as AbortSignal),
    );
  }

  beforeEach(() => {
    fetchMock.mockReset().mockRejectedValue(new Error('unmocked fetch'));
    service = new EcfrService({} as AppConfig, {} as StorageService);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const failures: { name: string; respond: () => Promise<Response> }[] = [
    {
      name: 'a 503',
      respond: () =>
        Promise.reject(
          new McpError(JsonRpcErrorCode.ServiceUnavailable, 'Fetch failed. Status: 503', {
            status: 503,
          }),
        ),
    },
    {
      name: 'a 500',
      respond: () =>
        Promise.reject(
          new McpError(JsonRpcErrorCode.InternalError, 'Fetch failed. Status: 500', {
            status: 500,
          }),
        ),
    },
    {
      // eCFR 404s ancestry only for a location that does not exist, which the
      // read just proved does — so it is an inconsistency, not an answer.
      name: 'a 404',
      respond: () =>
        Promise.reject(
          new McpError(JsonRpcErrorCode.NotFound, 'Fetch failed. Status: 404', { status: 404 }),
        ),
    },
    {
      name: 'an unparseable body',
      respond: () => Promise.resolve(new Response('{"ancestors": [', { status: 200 })),
    },
    {
      name: 'an HTML error page',
      respond: () => Promise.resolve(new Response('<!DOCTYPE html><html><body>Down</body></html>')),
    },
    {
      name: 'a connect failure',
      respond: () =>
        Promise.reject(new Error('Unable to connect. Is the computer able to access the url?')),
    },
    { name: 'a 200 with no ancestors', respond: () => Promise.resolve(jsonResponse({})) },
    {
      name: 'a 200 with an empty ancestors list',
      respond: () => Promise.resolve(jsonResponse({ ancestors: [] })),
    },
  ];

  it.each(failures)(
    'keeps the read on $name: the cited levels and a notice, after one request',
    async ({ respond }) => {
      fetchMock.mockImplementation(respond);
      const ctx = createMockContext();

      const path = await service.hierarchyPath(40, SECTION_141_61, '2026-10-26', ctx);

      expect(path).toEqual({ path: CITED_141_61, notice: NOTICE });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    { name: 'a whole part', title: 40, target: { part: '141' }, cited: 'Title 40 › Part 141' },
    {
      name: 'an appendix in its part',
      title: 40,
      target: { part: '50', appendix: 'Appendix A-1 to Part 50' },
      cited: 'Title 40 › Part 50 › Appendix A-1 to Part 50',
    },
    {
      name: 'an appendix read without its part',
      title: 40,
      target: { appendix: 'Appendix A-1 to Part 50' },
      cited: 'Title 40 › Appendix A-1 to Part 50',
    },
    {
      name: 'a dotless section',
      title: 14,
      target: { part: '241', section: '25' },
      cited: 'Title 14 › Part 241 › § 25',
    },
  ])('falls back on $name to $cited', async ({ title, target, cited }) => {
    fetchMock.mockRejectedValue(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'Fetch failed. Status: 503', {
        status: 503,
      }),
    );
    const ctx = createMockContext();

    expect(await service.hierarchyPath(title, target, '2026-10-26', ctx)).toEqual({
      path: cited,
      notice: NOTICE,
    });
  });

  it('resolves a healthy path with no notice, in one request', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        ancestors: [
          { type: 'title', identifier: '40' },
          { type: 'chapter', identifier: 'I' },
          { type: 'subchapter', identifier: 'D' },
          { type: 'part', identifier: '141' },
          { type: 'subpart', identifier: 'G' },
          { type: 'section', identifier: '141.61' },
        ],
      }),
    );
    const ctx = createMockContext();

    expect(await service.hierarchyPath(40, SECTION_141_61, '2026-10-26', ctx)).toEqual({
      path: 'Title 40 › Chapter I › Subchapter D › Part 141 › Subpart G › § 141.61',
      subpart: 'G',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('caches a successful correction list for one day, independently per title', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse({ ecfr_corrections: [] })));
    const read = (title: number) => service.titleCorrections(title, createMockContext());
    expect(await read(40)).toEqual([]);
    await vi.advanceTimersByTimeAsync(86_399_999);
    await read(40);
    await read(14);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await read(40);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      'https://www.ecfr.gov/api/admin/v1/corrections/title/14.json',
    );
  });

  it.each([8000, 1500])(
    'bounds a stalled corrections lookup to %i ms without retrying',
    async (remaining) => {
      vi.useFakeTimers();
      hangEveryCall();
      const ctx = createMockContext();
      requestBudget(ctx);
      await vi.advanceTimersByTimeAsync(remaining === 8000 ? 0 : REQUEST_BUDGET_MS - remaining);
      const pending = service.titleCorrections(40, ctx);
      await vi.advanceTimersByTimeAsync(remaining);
      expect(await pending).toBeUndefined();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0]?.[1]).toBe(remaining);
    },
  );

  it('propagates cancellation during the corrections body read and leaves the cache cold', async () => {
    const controller = new AbortController();
    const ctx = createMockContext({ signal: controller.signal });
    const response = jsonResponse({ ecfr_corrections: [] });
    const readBody = response.text.bind(response);
    vi.spyOn(response, 'text').mockImplementation(() => {
      controller.abort(new DOMException('client left', 'AbortError'));
      return readBody();
    });
    fetchMock
      .mockResolvedValueOnce(response)
      .mockResolvedValueOnce(jsonResponse({ ecfr_corrections: [] }));
    await expect(service.titleCorrections(40, ctx)).rejects.toMatchObject({ name: 'AbortError' });
    expect(await service.titleCorrections(40, createMockContext())).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('gives up on a hung ancestry request at its own 8-second deadline, after one attempt', async () => {
    vi.useFakeTimers();
    hangEveryCall();
    const ctx = createMockContext();
    const startedAt = Date.now();
    let settledAt: number | undefined;

    const pending = service.hierarchyPath(40, SECTION_141_61, '2026-10-26', ctx).finally(() => {
      settledAt = Date.now();
    });
    await vi.advanceTimersByTimeAsync(REQUEST_BUDGET_MS + 5_000);

    expect(await pending).toEqual({ path: CITED_141_61, notice: NOTICE });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![1]).toBe(8_000);
    expect(settledAt! - startedAt).toBe(8_000);
  });

  it('shortens the deadline to what the request budget has left', async () => {
    // The titles and text reads draw the same clock down first; ancestry gets
    // the shorter of its own deadline and the remainder, never a fresh 8 seconds.
    vi.useFakeTimers();
    hangEveryCall();
    const ctx = createMockContext();
    requestBudget(ctx);
    await vi.advanceTimersByTimeAsync(REQUEST_BUDGET_MS - 1_500);
    const startedAt = Date.now();
    let settledAt: number | undefined;

    const pending = service.hierarchyPath(40, SECTION_141_61, '2026-10-26', ctx).finally(() => {
      settledAt = Date.now();
    });
    await vi.advanceTimersByTimeAsync(10_000);

    expect(await pending).toEqual({ path: CITED_141_61, notice: NOTICE });
    expect(fetchMock.mock.calls[0]![1]).toBe(1_500);
    expect(settledAt! - startedAt).toBe(1_500);
  });

  it('propagates a caller cancellation that lands during the ancestry request', async () => {
    const controller = new AbortController();
    const ctx = createMockContext({ signal: controller.signal });
    fetchMock.mockImplementation((_url: string, _ms: number, _ctx: unknown, init: RequestInit) => {
      const inFlight = neverAnswers(init.signal as AbortSignal);
      controller.abort(new DOMException('client left', 'AbortError'));
      return inFlight;
    });

    const error = await service.hierarchyPath(40, SECTION_141_61, '2026-10-26', ctx).then(
      () => undefined,
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(DOMException);
    expect((error as DOMException).name).toBe('AbortError');
    expect((error as DOMException).message).toBe('client left');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('throws a labeling failure instead of degrading it to the cited levels', async () => {
    // Only the request is guarded; turning ancestors into labels is this
    // server's own code, and a defect there has to surface.
    fetchMock.mockResolvedValueOnce(jsonResponse({ ancestors: [{ type: 7, identifier: '40' }] }));
    const ctx = createMockContext();

    await expect(
      service.hierarchyPath(40, SECTION_141_61, '2026-10-26', ctx),
    ).rejects.toBeInstanceOf(TypeError);
  });
});

describe('EcfrService structure document cache (#44)', () => {
  /** Structure requests made so far, as `title-N@date`. */
  const structureReads = () =>
    fetchMock.mock.calls
      .map(([url]) => new URL(String(url)).pathname.match(/structure\/([^/]+)\/title-(\d+)\.json$/))
      .filter((m): m is RegExpMatchArray => m !== null)
      .map((m) => `title-${m[2]}@${m[1]}`);

  /** A title tree holding one part with one section. */
  const tree = (title: number) => ({
    type: 'title',
    identifier: String(title),
    children: [
      {
        type: 'part',
        identifier: '1',
        children: [{ type: 'section', identifier: '1.1', label: '§ 1.1 Scope.' }],
      },
    ],
  });

  /** Serve every structure document; `fail` answers the listed `title@date` keys with `error`. */
  function serveStructure(fail: Map<string, McpError> = new Map()) {
    fetchMock.mockImplementation((url: string) => {
      const m = new URL(url).pathname.match(/structure\/([^/]+)\/title-(\d+)\.json$/);
      if (!m) return Promise.reject(new Error(`unmocked fetch ${url}`));
      const error = fail.get(`${m[2]}@${m[1]}`);
      if (error) return Promise.reject(error);
      return Promise.resolve(jsonResponse(tree(Number(m[2]))));
    });
  }

  let service: InstanceType<typeof EcfrService>;
  beforeEach(() => {
    fetchMock.mockReset().mockRejectedValue(new Error('unmocked fetch'));
    service = new EcfrService({} as AppConfig, {} as StorageService);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads a title and date once for every part listing and the title listing', async () => {
    serveStructure();
    const ctx = createMockContext();
    await service.browseStructure(40, '1', '2026-09-22', ctx);
    await service.browseStructure(40, '1', '2026-09-22', ctx);
    const top = await service.browseStructure(40, undefined, '2026-09-22', ctx);

    expect(top.map((n) => n.identifier)).toEqual(['1']);
    expect(structureReads()).toEqual(['title-40@2026-09-22']);
  });

  it('reads a different date, or a different title, fresh', async () => {
    serveStructure();
    const ctx = createMockContext();
    await service.browseStructure(40, '1', '2026-09-22', ctx);
    await service.browseStructure(40, '1', '2026-09-23', ctx);
    await service.browseStructure(7, '1', '2026-09-22', ctx);

    expect(structureReads()).toEqual([
      'title-40@2026-09-22',
      'title-40@2026-09-23',
      'title-7@2026-09-22',
    ]);
  });

  it('re-reads an entry once it is older than the titles horizon (15 minutes)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-09-25T12:00:00Z'));
    serveStructure();
    const ctx = createMockContext();
    await service.browseStructure(40, '1', '2026-09-22', ctx);
    vi.setSystemTime(new Date('2026-09-25T12:14:59Z'));
    await service.browseStructure(40, '1', '2026-09-22', ctx);
    expect(structureReads()).toHaveLength(1);

    vi.setSystemTime(new Date('2026-09-25T12:15:01Z'));
    await service.browseStructure(40, '1', '2026-09-22', ctx);
    expect(structureReads()).toEqual(['title-40@2026-09-22', 'title-40@2026-09-22']);
  });

  it('holds four entries, evicting the oldest for a fifth', async () => {
    serveStructure();
    const ctx = createMockContext();
    for (const title of [1, 2, 3, 4, 5])
      await service.browseStructure(title, '1', '2026-09-22', ctx);
    // 1 went out when 5 came in; 2–5 are still held.
    await service.browseStructure(5, '1', '2026-09-22', ctx);
    await service.browseStructure(2, '1', '2026-09-22', ctx);
    expect(structureReads()).toHaveLength(5);

    await service.browseStructure(1, '1', '2026-09-22', ctx);
    expect(structureReads()).toHaveLength(6);
    expect(structureReads().at(-1)).toBe('title-1@2026-09-22');
  });

  it('does not keep a 404, so the next call asks again', async () => {
    const noTree = new McpError(JsonRpcErrorCode.NotFound, 'Fetch failed. Status: 404', {
      status: 404,
      body: '{"error":"No matching content found."}',
    });
    serveStructure(new Map([['35@2026-09-22', noTree]]));
    const ctx = createMockContext();
    for (let i = 0; i < 2; i++) {
      await expect(service.browseStructure(35, undefined, '2026-09-22', ctx)).rejects.toMatchObject(
        { data: { reason: 'title_not_found' } },
      );
    }
    expect(structureReads()).toEqual(['title-35@2026-09-22', 'title-35@2026-09-22']);
  });

  it('does not keep a failed read, so the next call asks again', async () => {
    const ctx = createMockContext();
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve(new Response('<html><body>Service unavailable</body></html>')),
    );
    fetchMock.mockImplementationOnce(() => Promise.resolve(new Response('{"type":')));
    await expect(service.browseStructure(40, '1', '2026-09-22', ctx)).rejects.toThrow();
    const failedReads = structureReads().length;

    serveStructure();
    await service.browseStructure(40, '1', '2026-09-22', ctx);
    expect(structureReads()).toHaveLength(failedReads + 1);
  });
});

describe('EcfrService title issue dates (#55)', () => {
  let service: InstanceType<typeof EcfrService>;
  beforeEach(() => {
    fetchMock.mockReset().mockRejectedValue(new Error('unmocked fetch'));
    service = new EcfrService({} as AppConfig, {} as StorageService);
    // The titles document's real shape, 2026-09-25: title 11's latest issue is
    // months old while every title reads through the same up-to-date date.
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        jsonResponse({
          meta: { date: '2026-09-23' },
          titles: [
            {
              number: 11,
              name: 'Federal Elections',
              latest_issue_date: '2026-06-08',
              up_to_date_as_of: '2026-09-23',
            },
            {
              number: 14,
              name: 'Aeronautics and Space',
              latest_issue_date: '2026-09-15',
              up_to_date_as_of: '2026-09-23',
            },
            { number: 99, name: 'No issue', up_to_date_as_of: '2026-09-23' },
          ],
        }),
      ),
    );
  });

  it("reads a title's latest issue, and names none for a title the document omits", async () => {
    const ctx = createMockContext();
    expect(await service.titleIssueDate(14, ctx)).toBe('2026-09-15');
    expect(await service.titleIssueDate(99, ctx)).toBe('2026-09-23');
    expect(await service.titleIssueDate(35, ctx)).toBeNull();
    // latestIssueDate keeps its fallback to today; titleIssueDate has none.
    expect(await service.latestIssueDate(35, ctx)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it.each([
    [14, '2026-06-08', false],
    [14, '2026-09-15', true],
    [14, '2026-09-16', true],
    [11, '2026-06-08', true],
    [14, undefined, false],
    [35, '2026-09-15', false],
  ] as const)('calls title %i taken at %s current: %s', async (title, issueDate, current) => {
    expect(await service.isLatestIssue(title, issueDate, createMockContext())).toBe(current);
  });

  it('reads the titles document once for every check inside its horizon', async () => {
    const ctx = createMockContext();
    for (const title of [11, 14, 35]) await service.isLatestIssue(title, '2026-09-15', ctx);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('EcfrService versions listing (#67)', () => {
  /** A versions row in eCFR's shape: `name` pads the number with spaces, `title` is a string. */
  function versionRow(identifier: string, date: string, overrides: Record<string, unknown> = {}) {
    return {
      date,
      amendment_date: date,
      issue_date: date,
      identifier,
      name: `§ ${identifier}   Heading of ${identifier}.`,
      part: identifier.split('.')[0] ?? identifier,
      removed: false,
      subpart: 'A' as string | null,
      substantive: true,
      title: '40',
      type: 'section',
      ...overrides,
    };
  }

  /** 2,345 rows in document order, five versions per section, oldest first within each. */
  const CORPUS = Array.from({ length: 2_345 }, (_, i) =>
    versionRow(`52.${Math.floor(i / 5) + 1}`, `2018-0${(i % 5) + 1}-15`),
  );

  /**
   * Serve `/versioner/v1/versions/title-40.json` the way eCFR does: fixed
   * 1,000-row pages selected by `page`, `per_page` refused as an unpermitted
   * parameter, a `§` in the section answered 404, `result_count` a string on
   * every page (a page past the end included), the latest dates absent from an
   * empty set, and the page fields present only past one page.
   */
  function serveVersions(rows: ReturnType<typeof versionRow>[] = CORPUS) {
    fetchMock.mockImplementation((url: string) => {
      const parsed = new URL(url);
      if (parsed.pathname !== '/api/versioner/v1/versions/title-40.json') {
        return Promise.reject(new Error(`unmocked fetch ${url}`));
      }
      const params = parsed.searchParams;
      if (params.has('per_page')) {
        return Promise.reject(
          new McpError(JsonRpcErrorCode.InvalidParams, 'Fetch failed. Status: 400', {
            status: 400,
            body: '{"error":"Found unpermitted parameter: :per_page"}',
          }),
        );
      }
      if (params.get('section')?.includes('§')) {
        return Promise.reject(
          new McpError(JsonRpcErrorCode.NotFound, 'Fetch failed. Status: 404', { status: 404 }),
        );
      }
      const part = params.get('part');
      const section = params.get('section');
      const since = params.get('issue_date[gte]');
      const matched = rows.filter(
        (r) =>
          (part === null || r.part === part) &&
          (section === null || r.identifier === section) &&
          (since === null || String(r.issue_date) >= since),
      );
      const page = Number(params.get('page') ?? '1');
      const latest = (key: 'date' | 'issue_date') =>
        matched
          .map((r) => String(r[key]))
          .sort()
          .at(-1);
      return Promise.resolve(
        jsonResponse({
          content_versions: matched.slice((page - 1) * 1_000, page * 1_000),
          meta: {
            title: '40',
            result_count: String(matched.length),
            ...(matched.length > 0 && {
              latest_amendment_date: latest('date'),
              latest_issue_date: latest('issue_date'),
            }),
            ...(matched.length > 1_000 && {
              page: String(page),
              per_page: '1000',
              total_pages: String(Math.ceil(matched.length / 1_000)),
            }),
          },
        }),
      );
    });
  }

  /** The upstream pages read so far, in order. */
  const pagesRead = () =>
    fetchMock.mock.calls.map(([url]) => new URL(String(url)).searchParams.get('page'));

  let service: InstanceType<typeof EcfrService>;
  beforeEach(() => {
    fetchMock.mockReset().mockRejectedValue(new Error('unmocked fetch'));
    service = new EcfrService({} as AppConfig, {} as StorageService);
  });

  it('pages upstream at a fixed 1,000 rows', () => {
    expect(ECFR_VERSIONS_PAGE_ROWS).toBe(1_000);
  });

  it('reads one upstream page for a window inside it', async () => {
    serveVersions();
    const out = await service.listVersions(40, { part: '52' }, 50, 50, createMockContext());

    expect(out.versions.map((v) => v.identifier)).toEqual(
      CORPUS.slice(50, 100).map((r) => r.identifier),
    );
    expect(out.totalCount).toBe(2_345);
    expect(out.latestAmendmentDate).toBe('2018-05-15');
    expect(pagesRead()).toEqual(['1']);
  });

  it.each([
    [990, 30, ['1', '2']],
    [1_980, 30, ['2', '3']],
    [2_000, 50, ['3']],
  ])('reads rows from %i (%i of them) off upstream pages %j', async (start, count, pages) => {
    serveVersions();
    const out = await service.listVersions(40, { part: '52' }, start, count, createMockContext());

    expect(out.versions.map((v) => `${v.identifier}@${v.date}`)).toEqual(
      CORPUS.slice(start, start + count).map((r) => `${r.identifier}@${r.date}`),
    );
    expect(pagesRead()).toEqual(pages);
  });

  it('skips the next upstream page once a short page has ended the list', async () => {
    serveVersions(CORPUS.slice(0, 500));
    const out = await service.listVersions(40, { part: '52' }, 990, 30, createMockContext());

    expect(out.versions).toEqual([]);
    expect(out.totalCount).toBe(500);
    expect(pagesRead()).toEqual(['1']);
  });

  it('reads a nonaligned second page of 1,900 versions across three upstream pages', async () => {
    const rows = Array.from({ length: 4_100 }, (_, i) => versionRow(`52.${i + 1}`, '2024-01-01'));
    serveVersions(rows);
    const page = await service.listVersions(40, { part: '52' }, 1_900, 1_900, createMockContext());
    expect(pagesRead()).toEqual(['2', '3', '4']);
    expect(page.versions.map((v) => v.identifier)).toEqual(
      rows.slice(1_900, 3_800).map((r) => r.identifier),
    );
  });

  it('counts the whole set from a page past its end', async () => {
    serveVersions();
    const out = await service.listVersions(40, { part: '52' }, 5_000, 20, createMockContext());

    expect(out).toMatchObject({ versions: [], totalCount: 2_345 });
    expect(pagesRead()).toEqual(['6']);
  });

  it('sends part, section, and changed_since as eCFR names them, and never per_page', async () => {
    serveVersions();
    await service.listVersions(
      40,
      { part: '52', section: '52.3', changedSince: '2018-03-01' },
      0,
      20,
      createMockContext(),
    );
    const url = new URL(String(fetchMock.mock.calls[0]?.[0]));

    expect(url.pathname).toBe('/api/versioner/v1/versions/title-40.json');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      part: '52',
      section: '52.3',
      'issue_date[gte]': '2018-03-01',
      page: '1',
    });
  });

  it('reads a 404 for a form the versioner cannot parse as an empty set', async () => {
    serveVersions();
    const out = await service.listVersions(
      40,
      { part: '52', section: '§ 52.3' },
      0,
      20,
      createMockContext(),
    );

    expect(out).toEqual({ versions: [], totalCount: 0, latestAmendmentDate: null });
  });

  it('fails as upstream_unavailable when eCFR reports no result count', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ content_versions: [] }));
    const err = await service
      .listVersions(40, { part: '52' }, 0, 20, createMockContext())
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect((err as McpError).data?.reason).toBe('upstream_unavailable');
  });

  it('normalizes a row into a heading, a cite that reads it, and its flags', async () => {
    serveVersions([
      versionRow('141.61', '2024-04-26', {
        name: '§ 141.61   Maximum contaminant levels for organic contaminants.',
        issue_date: '2024-06-03',
        subpart: 'G',
        substantive: false,
      }),
      versionRow('Appendix A to Subpart C of Part 141', '2016-12-28', {
        name: 'Appendix A to Subpart C of Part 141—Alternative Testing Methods',
        part: '141',
        subpart: 'C',
        type: 'appendix',
      }),
      versionRow('141.43', '2020-10-01', { subpart: null, removed: true }),
      versionRow('25', '2019-02-01', { part: '241', subpart: null }),
    ]);
    const { versions } = await service.listVersions(
      40,
      { changedSince: '2000-01-01' },
      0,
      20,
      createMockContext(),
    );

    expect(versions).toEqual([
      {
        type: 'section',
        identifier: '141.61',
        heading: '§ 141.61 Maximum contaminant levels for organic contaminants.',
        part: '141',
        subpart: 'G',
        cfrCite: '40 CFR 141.61',
        date: '2024-04-26',
        issueDate: '2024-06-03',
        substantive: false,
        removed: false,
      },
      expect.objectContaining({
        type: 'appendix',
        identifier: 'Appendix A to Subpart C of Part 141',
        heading: 'Appendix A to Subpart C of Part 141—Alternative Testing Methods',
        cfrCite: 'Appendix A to Subpart C of Part 141, Title 40',
        subpart: 'C',
      }),
      expect.objectContaining({ cfrCite: '40 CFR 141.43', subpart: null, removed: true }),
      expect.objectContaining({ cfrCite: '40 CFR 241 § 25', part: '241' }),
    ]);
  });
});

describe('EcfrService division-filtered listing', () => {
  const TITLE_29_TREE = {
    type: 'title',
    identifier: '29',
    children: [
      {
        type: 'subtitle',
        identifier: 'A',
        label: 'Subtitle A—Office of the Secretary of Labor',
        children: [
          {
            type: 'part',
            identifier: '0',
            label: 'Part 0—Ethics and Conduct of Department of Labor Employees',
            label_description: 'Ethics and Conduct of Department of Labor Employees',
            reserved: false,
            children: [{ type: 'section', identifier: '0.735-1', label: '§ 0.735-1 Purpose.' }],
          },
          {
            type: 'part',
            identifier: '9',
            label: 'Part 9 [Reserved]',
            label_description: 'Part 9 [Reserved]',
            reserved: true,
          },
        ],
      },
      {
        type: 'subtitle',
        identifier: 'B',
        label: 'Subtitle B—Regulations Relating to Labor',
        children: [
          {
            type: 'chapter',
            identifier: 'XVII',
            label:
              ' Chapter XVII—Occupational Safety and Health Administration, Department of Labor',
            children: [
              {
                type: 'part',
                identifier: '1900',
                label: 'Part 1900 [Reserved]',
                reserved: true,
              },
              {
                type: 'part',
                identifier: '1910',
                label: 'Part 1910—Occupational Safety and Health Standards',
                label_description: 'Occupational Safety and Health Standards',
                reserved: false,
                children: [{ type: 'section', identifier: '1910.1', label: '§ 1910.1 Purpose.' }],
              },
            ],
          },
        ],
      },
    ],
  };

  const TITLE_45_TREE = {
    type: 'title',
    identifier: '45',
    children: [
      {
        type: 'subtitle',
        identifier: 'A',
        label: ' Subtitle A—Department of Health and Human Services',
        children: [
          {
            type: 'subchapter',
            identifier: 'A',
            label: 'Subchapter A—General Administration',
            children: [{ type: 'part', identifier: '1', label: "Part 1—HHS's Guidance Documents" }],
          },
          {
            type: 'subchapter',
            identifier: 'B',
            label: 'Subchapter B—Requirements Relating to Health Care Access',
            children: [{ type: 'part', identifier: '144', label: 'Part 144—Requirements' }],
          },
        ],
      },
      {
        type: 'subtitle',
        identifier: 'B',
        label: 'Subtitle B—Regulations Relating to Public Welfare',
        children: [
          {
            type: 'chapter',
            identifier: 'V',
            label: ' Chapter V—Foreign Claims Settlement Commission',
            children: [
              {
                type: 'subchapter',
                identifier: 'A',
                label: 'Subchapter A—Rules of Practice',
                children: [{ type: 'part', identifier: '500', label: 'Part 500—Appearance' }],
              },
            ],
          },
          {
            type: 'chapter',
            identifier: 'XIII',
            label: ' Chapter XIII—Administration for Children and Families',
            children: [
              {
                type: 'subchapter',
                identifier: 'A',
                label: 'Subchapter A—General Provisions [Reserved]',
                reserved: true,
                children: [],
              },
            ],
          },
        ],
      },
    ],
  };

  const TITLE_1_AND_2_AND_48 = {
    1: {
      type: 'title',
      identifier: '1',
      children: [
        {
          type: 'chapter',
          identifier: 'I',
          label: ' Chapter I—Administrative Committee',
          children: [{ type: 'part', identifier: '1', label: 'Part 1—Definitions' }],
        },
        {
          type: 'chapter',
          identifier: '0',
          label: 'Chapter V [Reserved]',
          reserved: true,
          children: [],
        },
        {
          type: 'chapter',
          identifier: 'VI',
          label: ' Chapter VI—National Capital Planning Commission',
          children: [{ type: 'part', identifier: '601', label: 'Part 601—Implementation' }],
        },
      ],
    },
    2: {
      type: 'title',
      identifier: '2',
      children: [
        {
          type: 'subtitle',
          identifier: 'A',
          label:
            'Subtitle A—Office of Management and Budget Guidance for Federal Financial Assistance',
          children: [
            {
              type: 'chapter',
              identifier: 'I',
              label: ' Chapter I—Office of Management and Budget Governmentwide Guidance',
              children: [
                {
                  type: 'subchapter',
                  identifier: 'A',
                  label:
                    'Subchapter A—General Matters and Definitions\n<SOURCE>\n<HED>Source:</HED><p class="inline-paragraph">85 FR 51160, Aug. 19, 2020, unless otherwise noted.</p></SOURCE>',
                  children: [
                    { type: 'part', identifier: '25', label: 'Part 25—Universal Identifier' },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
    48: {
      type: 'title',
      identifier: '48',
      children: [
        {
          type: 'chapter',
          identifier: '1',
          label: ' Chapter 1—Federal Acquisition Regulation',
          children: [
            {
              type: 'subchapter',
              identifier: 'A',
              label: 'Subchapter A—General',
              children: [
                {
                  type: 'part',
                  identifier: '1',
                  label: 'Part 1—Federal Acquisition Regulations System',
                },
                { type: 'part', identifier: '2', label: 'Part 2—Definitions' },
              ],
            },
          ],
        },
        {
          type: 'chapter',
          identifier: '2',
          label: ' Chapter 2—Defense Acquisition Regulations System',
          children: [
            {
              type: 'part',
              identifier: '201',
              label: 'Part 201—Federal Acquisition Regulations System',
            },
            {
              type: 'appendix',
              identifier: 'Appendix A to Chapter 2',
              label: 'Appendix A to Chapter 2—Armed Services Board of Contract Appeals',
            },
          ],
        },
        {
          type: 'chapter',
          identifier: '51',
          label: 'Chapter 51—Department of the Army Acquisition Regulations [Reserved]',
          reserved: true,
          children: [],
        },
      ],
    },
  } as const;

  let service: InstanceType<typeof EcfrService>;
  beforeEach(() => {
    fetchMock.mockReset().mockRejectedValue(new Error('unmocked fetch'));
    service = new EcfrService({} as AppConfig, {} as StorageService);
  });

  it.each([
    ['subtitle', 'Subtitle A', 'A'],
    ['subtitle', '  subt. B  ', 'B'],
    ['subtitle', 'Subt A', 'A'],
    ['chapter', 'Chapter XVII', 'XVII'],
    ['chapter', 'ch. xvii', 'xvii'],
    ['chapter', 'Ch 1', '1'],
    ['subchapter', 'Subchapter D', 'D'],
    ['subchapter', 'Subch. A', 'A'],
    ['subchapter', 'Subchapters S-T', 'S-T'],
    ['chapter', '   ', undefined],
    ['subtitle', '', undefined],
    ['subchapter', undefined, undefined],
  ] as const)('normalizes %s %j → %j', (kind, raw, expected) => {
    expect(normalizeDivision(kind, raw)).toBe(expected);
  });

  it('returns undefined from normalizeDivisionFilter when all fields are blank or omitted', () => {
    expect(
      normalizeDivisionFilter({ subtitle: '', chapter: '   ', subchapter: undefined }),
    ).toBeUndefined();
    expect(normalizeDivisionFilter({ chapter: 'Chapter XVII', subchapter: '  ' })).toEqual({
      chapter: 'XVII',
    });
  });

  it('lists direct parts under a subtitle (including Part 0 and reserved parts) and parts under a chapter', async () => {
    fetchMock.mockResolvedValue(jsonResponse(TITLE_29_TREE));
    const ctx = createMockContext();

    const subA = await service.browseDivision(29, { subtitle: 'Subtitle A' }, '2026-11-23', ctx);
    expect(subA.matched).toBe(true);
    expect(subA.nodes).toEqual([
      {
        type: 'part',
        identifier: '0',
        label: 'Part 0—Ethics and Conduct of Department of Labor Employees',
        description: 'Ethics and Conduct of Department of Labor Employees',
        reserved: false,
        cfrCite: '29 CFR 0',
        appendix: null,
        subtitle: 'Subtitle A—Office of the Secretary of Labor',
        chapter: null,
        subchapter: null,
        subpart: null,
        subjectGroup: null,
      },
      {
        type: 'part',
        identifier: '9',
        label: 'Part 9 [Reserved]',
        description: 'Part 9 [Reserved]',
        reserved: true,
        cfrCite: '29 CFR 9',
        appendix: null,
        subtitle: 'Subtitle A—Office of the Secretary of Labor',
        chapter: null,
        subchapter: null,
        subpart: null,
        subjectGroup: null,
      },
    ]);

    const ch17 = await service.browseDivision(29, { chapter: 'ch. xvii' }, '2026-11-23', ctx);
    expect(ch17.matched).toBe(true);
    expect(
      ch17.nodes.map((n) => [
        n.identifier,
        n.cfrCite,
        n.reserved,
        n.subtitle,
        n.chapter,
        n.subchapter,
      ]),
    ).toEqual([
      [
        '1900',
        '29 CFR 1900',
        true,
        'Subtitle B—Regulations Relating to Labor',
        'Chapter XVII—Occupational Safety and Health Administration, Department of Labor',
        null,
      ],
      [
        '1910',
        '29 CFR 1910',
        false,
        'Subtitle B—Regulations Relating to Labor',
        'Chapter XVII—Occupational Safety and Health Administration, Department of Labor',
        null,
      ],
    ]);
    // Both queries reused the cached structure document.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('handles chapterless subchapters and subtitle disambiguation (Title 45 shape)', async () => {
    fetchMock.mockResolvedValue(jsonResponse(TITLE_45_TREE));
    const ctx = createMockContext();

    const allSubA = await service.browseDivision(45, { subchapter: 'A' }, '2026-11-30', ctx);
    expect(allSubA.matched).toBe(true);
    expect(allSubA.nodes.map((n) => [n.identifier, n.subtitle, n.chapter, n.subchapter])).toEqual([
      [
        '1',
        'Subtitle A—Department of Health and Human Services',
        null,
        'Subchapter A—General Administration',
      ],
      [
        '500',
        'Subtitle B—Regulations Relating to Public Welfare',
        'Chapter V—Foreign Claims Settlement Commission',
        'Subchapter A—Rules of Practice',
      ],
    ]);

    const narrow = await service.browseDivision(
      45,
      { subtitle: 'A', subchapter: 'Subchapter A' },
      '2026-11-30',
      ctx,
    );
    expect(narrow.matched).toBe(true);
    expect(narrow.nodes.map((n) => n.identifier)).toEqual(['1']);

    const reservedSub = await service.browseDivision(
      45,
      { subtitle: 'B', chapter: 'XIII', subchapter: 'A' },
      '2026-11-30',
      ctx,
    );
    expect(reservedSub.matched).toBe(true);
    expect(reservedSub.nodes).toEqual([]);
  });

  it('preserves appendix order and placement across repeated divisions and unnumbered containers', async () => {
    const branch = (identifier: string, children: object[]) => ({
      type: 'subtitle',
      identifier,
      children: [
        {
          type: 'subchapter',
          identifier: 'A',
          children: [{ type: 'group', children }],
        },
        { type: 'appendix', identifier: `Schedule to Subtitle ${identifier}` },
      ],
    });
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        children: [
          branch('I', [
            { type: 'appendix', identifier: 'List of IAAR Forms' },
            {
              type: 'part',
              identifier: '1',
              children: [{ type: 'appendix', identifier: 'inside' }],
            },
          ]),
          branch('II', [
            { type: 'appendix', identifier: 'Appendixes B-E', reserved: true },
            ...[null, '', ' ', 42].map((identifier) => ({ type: 'appendix', identifier })),
          ]),
        ],
      }),
    );
    const ctx = createMockContext();
    const all = await service.browseDivision(48, { subchapter: 'a' }, '2026-12-05', ctx);
    expect(all.nodes.slice(0, 3)).toMatchObject([
      {
        subtitle: 'I',
        subchapter: 'A',
        appendix: 'List of IAAR Forms',
        cfrCite: 'List of IAAR Forms, Title 48',
      },
      { subtitle: 'I', subchapter: 'A', identifier: '1', appendix: null },
      { subtitle: 'II', subchapter: 'A', appendix: 'Appendixes B-E', reserved: true },
    ]);
    expect(all.nodes).toHaveLength(7);
    for (const node of all.nodes.slice(3)) {
      expect(node).toMatchObject({ identifier: '', appendix: null, cfrCite: null });
    }
    const first = await service.browseDivision(48, { subtitle: 'I' }, '2026-12-05', ctx);
    expect(first.nodes.map((n) => n.identifier)).toEqual([
      'List of IAAR Forms',
      '1',
      'Schedule to Subtitle I',
    ]);
    expect(first.nodes[2]).toMatchObject({ subchapter: null, chapter: null, subtitle: 'I' });
  });

  it('skips reserved placeholder division ID "0", strips XML in subchapter labels, and lists chapter-level appendices', async () => {
    const ctx = createMockContext();

    fetchMock.mockResolvedValueOnce(jsonResponse(TITLE_1_AND_2_AND_48[1]));
    const t1 = await service.browseDivision(1, { chapter: 'V' }, '2026-08-10', ctx);
    expect(t1.matched).toBe(false);
    expect(t1.nodes).toEqual([]);
    expect(t1.availableDivisions.chapters).toEqual(['I', 'VI']);
    // Placeholder "0" does not match either.
    const t1Zero = await service.browseDivision(1, { chapter: '0' }, '2026-08-10', ctx);
    expect(t1Zero.matched).toBe(false);

    fetchMock.mockResolvedValueOnce(jsonResponse(TITLE_1_AND_2_AND_48[2]));
    const t2 = await service.browseDivision(2, { subchapter: 'A' }, '2026-11-19', ctx);
    expect(t2.nodes).toHaveLength(1);
    expect(t2.nodes[0]?.subchapter).not.toMatch(/<[A-Za-z/]/);
    expect(t2.nodes[0]?.subchapter).toContain('Subchapter A—General Matters and Definitions');

    fetchMock.mockResolvedValueOnce(jsonResponse(TITLE_1_AND_2_AND_48[48]));
    const t48Ch1 = await service.browseDivision(48, { chapter: '1' }, '2026-11-19', ctx);
    expect(t48Ch1.nodes.map((n) => n.identifier)).toEqual(['1', '2']);
    const t48Ch2 = await service.browseDivision(48, { chapter: '2' }, '2026-11-19', ctx);
    expect(t48Ch2.nodes.map((n) => n.identifier)).toEqual(['201', 'Appendix A to Chapter 2']);
    expect(t48Ch2.nodes[1]).toMatchObject({
      chapter: 'Chapter 2—Defense Acquisition Regulations System',
      subchapter: null,
      appendix: 'Appendix A to Chapter 2',
      cfrCite: 'Appendix A to Chapter 2, Title 48',
    });
    const t48Ch51 = await service.browseDivision(48, { chapter: '51' }, '2026-11-19', ctx);
    expect(t48Ch51).toMatchObject({ matched: true, nodes: [] });
  });

  it('keeps subtitle, chapter, and subchapter null on top-level divisions, titles, and part leaves', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(TITLE_29_TREE));
    const ctx = createMockContext();
    const top = await service.browseStructure(29, undefined, '2026-11-23', ctx);
    expect(
      top.every((n) => n.subtitle === null && n.chapter === null && n.subchapter === null),
    ).toBe(true);
    const leaves = await service.browseStructure(29, '1910', '2026-11-23', ctx);
    expect(
      leaves.every((n) => n.subtitle === null && n.chapter === null && n.subchapter === null),
    ).toBe(true);
    // All three calls (top, leaves) used one fetch.
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockResolvedValueOnce(
      jsonResponse({ meta: { date: '2026-11-23' }, titles: [{ number: 29, name: 'Labor' }] }),
    );
    const { date, nodes } = await service.listTitleNodes(ctx);
    expect(date).toBe('2026-11-23');
    expect(nodes[0]).toMatchObject({ subtitle: null, chapter: null, subchapter: null });
  });
});
