/**
 * @fileoverview regulations://cfr/{title}/{part}/{section} — codified text of a
 * current CFR section, the same payload as regulations_get_cfr_section at the
 * current date and its default window, for clients that support injectable
 * context. Mirror-backed with a live eCFR fallback, and the part and section
 * resolve the way the tool resolves them ("Part 141"; "61", "§ 141.61",
 * "141.61(c)", "40 CFR 141.61"). Every datum is also
 * reachable through the tool surface, which is where a section longer than one
 * window is paged: a resource read takes no offset.
 *
 * Sections only. An appendix is addressed by a free-form phrase ("Appendix A-1
 * to Part 50"), not by a path segment, so it stays on the tool surface rather
 * than becoming a URI template whose last component is an encoded sentence.
 * @module mcp-server/resources/definitions/cfr-section.resource
 */

import { resource, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { joinNotices } from '@/mcp-server/tools/definitions/size-limit.js';
import { describePartRewrite, normalizePart, sectionCite } from '@/services/ecfr/cite.js';
import { getEcfrService } from '@/services/ecfr/ecfr-service.js';
import { citedTitle, readSection } from '@/services/ecfr/read-section.js';
import { getFederalRegisterService } from '@/services/federal-register/federal-register-service.js';
import { DEFAULT_WINDOW_CHARS, windowText } from '@/services/text-window.js';

const NUMERIC_PART = /^\d+$/;

export const cfrSectionResource = resource('regulations://cfr/{title}/{part}/{section}', {
  name: 'cfr-section',
  title: 'CFR section (current)',
  description:
    'Codified text of a current CFR section by title/part/section (e.g. regulations://cfr/40/50/50.1). Mirrors regulations_get_cfr_section at the current date and its default 64,000-character window — mirror-backed with a live eCFR fallback. The part and section resolve as the tool resolves them ("Part 141"; "61", "§ 141.61", "141.61(c)", "40 CFR 141.61"); `part` and `section` name what was read and `notice` says how, relays any eCFR `<XREF>` pending-amendment markers, notes when hierarchyPath holds only the cited levels, and reports Federal Register pendingRules degradation or >100 truncation. Numeric parts also include `pendingRules` (published Federal Register final rules on the part taking effect after `date`, part-level scope) when at least one matches. When bodyTextNextOffset is present the section runs past the window — read on through regulations_get_cfr_section with that offset. Sections only; read an appendix through regulations_get_cfr_section with its `appendix` input.',
  mimeType: 'application/json',
  params: z.object({
    title: z
      .string()
      .regex(/^\d{1,2}$/)
      .describe('CFR title number (1–50).'),
    part: z.string().describe('CFR part (e.g. "50"); a leading "Part" is dropped.'),
    section: z.string().describe('Section identifier (e.g. "50.1").'),
  }),
  errors: [
    {
      reason: 'not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'No such title/part/section in the current CFR, under the section as given or any form it resolves to.',
      recovery:
        'Verify the cite with regulations_browse_cfr (structure mode) and pass the identifier it lists — a section is normally part.section ("141.61"). The part or section may not exist or may be reserved.',
    },
    {
      reason: 'conflicting_title',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The section is written as a full cite ("21 CFR 141.61") naming a different title than the URI.',
      recovery:
        'Put the title the cite names in the URI, or pass the section without its title prefix ("141.61").',
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'eCFR returned a 5xx, timed out, or served an HTML error page (live path, mirror not ready or missing the section).',
      recovery: 'Retry after a brief wait; the eCFR API may be momentarily unavailable.',
      thrownBy: 'service',
    },
  ],

  async handler(params, ctx) {
    const titleNum = Number.parseInt(params.title, 10);
    const written = params.part;
    const part = normalizePart(written) ?? written;
    const section = params.section;
    const cited = citedTitle(section);
    if (cited !== undefined && cited !== titleNum) {
      throw ctx.fail(
        'conflicting_title',
        `Section "${section}" cites title ${cited}, but title is ${titleNum}.`,
      );
    }
    const read = await readSection(titleNum, part, section, undefined, ctx);
    if (!read.found) {
      const tried = read.alsoTried.length > 0 ? ` (also tried ${read.alsoTried.join(', ')})` : '';
      throw ctx.fail(
        'not_found',
        `No codified text found for ${sectionCite(titleNum, part, read.section)} as of ${read.date}${tried}.`,
        { title: titleNum, part, section, date: read.date },
      );
    }
    const resolved = read.result.section ?? section;
    const [pathOutcome, pendingOutcome] = await Promise.allSettled([
      getEcfrService().hierarchyPath(titleNum, { part, section: resolved }, read.result.date, ctx),
      NUMERIC_PART.test(part)
        ? getFederalRegisterService().listPendingPartRules(titleNum, part, read.result.date, ctx)
        : undefined,
    ]);
    if (pathOutcome.status === 'rejected') throw pathOutcome.reason;
    if (pendingOutcome.status === 'rejected') throw pendingOutcome.reason;
    const path = pathOutcome.value;
    const pending = pendingOutcome.value;
    const cut = windowText(read.result.bodyText, { offset: 0, maxChars: DEFAULT_WINDOW_CHARS });
    const notice = joinNotices(
      describePartRewrite(written, part),
      read.rewrite,
      path.notice,
      ...(read.result.pendingAmendments ?? []),
      pending?.notice,
    );
    return {
      cfrCite: sectionCite(titleNum, part, resolved),
      title: titleNum,
      part,
      section: resolved,
      appendix: null,
      heading: read.result.heading,
      hierarchyPath: path.path,
      date: read.result.date,
      source: read.source,
      bodyText: cut.text,
      bodyTextOffset: cut.offset,
      bodyTextLength: cut.length,
      ...(cut.nextOffset !== undefined && { bodyTextNextOffset: cut.nextOffset }),
      ...(pending && pending.rules.length > 0 && { pendingRules: pending.rules }),
      ...(notice && { notice }),
    };
  },

  list: () => ({
    resources: [
      {
        uri: 'regulations://cfr/40/50/50.1',
        name: 'Example CFR section (40 CFR 50.1)',
        title: 'CFR section (current)',
        mimeType: 'application/json',
      },
    ],
  }),
});
