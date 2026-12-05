/**
 * @fileoverview regulations_get_cfr_section — read the codified text at a CFR
 * location via eCFR, current or as of a past date: one section, a whole part, or
 * one appendix. Mirror row lookup is the primary path for a current single
 * section; historical dates, whole-part fetches, appendix reads, a title the
 * mirror holds at an older issue than eCFR's latest, and a cold mirror fall back
 * to the live eCFR versioner. Keyless.
 *
 * An appendix is a location in the same hierarchy as a section, reached the same
 * way and answered in the same shape, so it is an input to this tool rather than
 * a tool of its own. It is addressed by the identifier eCFR writes verbatim —
 * free-form prose, not a letter — which is what regulations_browse_cfr emits.
 *
 * A section cite is resolved the way people write one ("61", "§ 141.61",
 * "141.61(c)", "40 CFR 141.61") by `readSection`, a part the way `normalizePart`
 * reads one ("Part 141"), and every read returns its text as one bounded
 * character window, on the same paging contract as regulations_get_document's
 * full text. A date is checked against the title's up-to-date date before any
 * text request goes out.
 * @module mcp-server/tools/definitions/get-cfr-section.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdown } from '@cyanheads/mcp-ts-core/utils';
import {
  appendixCite,
  describePartRewrite,
  normalizePart,
  sectionCite,
} from '@/services/ecfr/cite.js';
import {
  ECFR_EARLIEST_DATE,
  getEcfrService,
  outsideCoverageMessage,
} from '@/services/ecfr/ecfr-service.js';
import { citedTitle, readSection } from '@/services/ecfr/read-section.js';
import type { EcfrSectionIndexEntry } from '@/services/ecfr/types.js';
import { getFederalRegisterService } from '@/services/federal-register/federal-register-service.js';
import type { PendingPartRule } from '@/services/federal-register/types.js';
import { windowText } from '@/services/text-window.js';
import { isoDate } from './date-input.js';
import { clampSize, joinNotices, MAX_CHARS_LIMIT, maxCharsInput } from './size-limit.js';

const NUMERIC_PART = /^\d+$/;

export const getCfrSectionTool = tool('regulations_get_cfr_section', {
  title: 'regulations_get_cfr_section',
  description:
    'Read the codified text at a CFR location via eCFR — current or as of a past date. Answers "what does 40 CFR 50.1 say today?" and "...as of 2019-01-01?". Three locations: title + part + section for one section; title + part alone for the whole part, with its Authority and Source notes, an index of its sections, and the names of its appendices; title + appendix for one appendix, passing the identifier exactly as regulations_browse_cfr emits it. A section can be written as people cite it — "61", "§ 141.61", "141.61(c)", or the full cite "40 CFR 141.61" in part 141 all read 40 CFR 141.61 — and a part as "Part 141"; the response names the identifier it read. Text comes back as a window of up to 64,000 characters (max_chars raises it to 200,000) with the total length and, when text remains, the offset to resume from; whole parts run to millions of characters, so page with offset or read a single section. eCFR retains historical versions from 2017 through the title\'s up-to-date date; a date outside that window is rejected with the window named. Current single-section reads are served from a synced local mirror when it holds the title\'s latest eCFR issue; the source is reported. Any eCFR `<XREF>` pending-amendment markers on the location are relayed in notice across all dates, and current numeric-part reads also list published Federal Register final rules on the part taking effect after the served date in pendingRules (best-effort, part-level scope).',
  annotations: { readOnlyHint: true, idempotentHint: true },
  input: z.object({
    title: z
      .number()
      .int()
      .min(1)
      .max(50)
      .describe('CFR title number (1–50). E.g. 40 for "Protection of Environment".'),
    part: z
      .string()
      .optional()
      .describe(
        'CFR part within the title (e.g. "50"). Parts can be alphanumeric; a leading "Part" or "Pt." is dropped ("Part 141" reads part 141). Required unless appendix is given, where it is optional but recommended: an appendix identifier is unique within a part, not within a title, so without a part eCFR picks one of the matches. Obtain from regulations_browse_cfr or a Federal Register document\'s cfrReferences.',
      ),
    section: z
      .union([z.literal(''), z.string().describe('Section identifier (e.g. "50.1").')])
      .optional()
      .describe(
        'Section within the part, normally written part.section as eCFR identifies it ("141.61"). Also accepted: the number alone ("61" in part 141), a leading "§" or "Sec.", a paragraph cite ("141.61(c)"), which reads the whole section, and the full cite this tool returns as cfrCite ("40 CFR 141.61", "14 CFR 241 § 25"), whose title has to match title. Identifiers eCFR writes differently are read as given — 14 CFR 241 numbers its sections "25" and "1-1". Omit to fetch the entire part. Cannot be combined with appendix.',
      ),
    appendix: z
      .union([
        z.literal(''),
        z.string().describe('Appendix identifier (e.g. "Appendix A-1 to Part 50").'),
      ])
      .optional()
      .describe(
        'Appendix identifier, verbatim as eCFR writes it — the `appendix` field or the leading phrase of the `cfrCite` on a regulations_browse_cfr appendix node or search hit. It is free-form prose, not a letter: "Appendix A-1 to Part 50", "Appendix A to Subpart C of Part 4", "Schedule I to Part 789", "Special Federal Aviation Regulation No. 88". Pass the whole phrase; a short form such as "A-1" matches nothing. Cannot be combined with section.',
      ),
    date: z
      .union([z.literal(''), isoDate()])
      .optional()
      .describe(
        "Point-in-time date, ISO 8601 (YYYY-MM-DD). Default current. eCFR serves 2017-01-01 through the title's up-to-date date, usually a few days behind today; a date outside that window is rejected, naming the window.",
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        'Character offset into the text where the window starts (default 0). Pass bodyTextNextOffset from the previous call to read on, or a sections[].offset from a whole-part read to jump to that section.',
      ),
    max_chars: maxCharsInput(
      MAX_CHARS_LIMIT,
      (bounds) => `Most text characters to return in this window (${bounds}).`,
    ),
  }),
  output: z.object({
    cfrCite: z
      .string()
      .describe(
        'Assembled cite — "40 CFR 50.1" for a section, "40 CFR 50" for a part, "Appendix A-1 to Part 50, Title 40" for an appendix (eCFR\'s own form, leading with the identifier this tool takes back as `appendix`).',
      ),
    title: z.number().describe('CFR title number.'),
    part: z
      .string()
      .nullable()
      .describe(
        'CFR part; null only for an appendix that hangs off a chapter, subchapter, or subtitle rather than a part.',
      ),
    section: z
      .string()
      .nullable()
      .describe(
        'Section identifier that was read — the resolved form when the input was written differently ("141.61" for "§ 141.61(c)"); null when a whole part or an appendix was fetched.',
      ),
    appendix: z
      .string()
      .nullable()
      .describe('Appendix identifier; null when a section or whole part was fetched.'),
    heading: z
      .string()
      .describe(
        'Section, part, or appendix heading — for a whole part, the part\'s own ("PART 141—NATIONAL PRIMARY DRINKING WATER REGULATIONS").',
      ),
    hierarchyPath: z
      .string()
      .describe(
        'Human-readable hierarchy path, title down to the location read ("Title 40 › Chapter I › Subchapter D › Part 141 › Subpart G › § 141.61"). When eCFR cannot supply it, only the cited levels ("Title 40 › Part 141 › § 141.61"), and notice says so.',
      ),
    date: z.string().describe('The issue/point-in-time date the text reflects (ISO 8601).'),
    source: z
      .enum(['mirror', 'live'])
      .describe('Provenance: the synced mirror, or the live eCFR API.'),
    authority: z
      .string()
      .nullable()
      .optional()
      .describe(
        'The part\'s Authority — the statutes it is issued under, without the "Authority:" label; null when the part states none. Present only on a whole-part read. A subpart or subject group that states its own carries it on its sections[] entries; a single-section or appendix read carries no part- or subpart-level notes, so read the whole part for them.',
      ),
    sourceNote: z
      .string()
      .nullable()
      .optional()
      .describe(
        'The part\'s Source note — the Federal Register document it was issued in, without the "Source:" label ("40 FR 59570, Dec. 24, 1975, unless otherwise noted."), which holds for every section with no source citation of its own; null when the part states none. Not to be confused with source, which names the corpus that answered. Present only on a whole-part read; subpart and subject-group Source notes ride on sections[] entries.',
      ),
    notes: z
      .array(z.string().describe('One note, its label dropped.'))
      .optional()
      .describe(
        "The part's editorial, general, and OMB control-number notes, in document order; empty when it has none. Present only on a whole-part read.",
      ),
    bodyText: z
      .string()
      .describe(
        'One window of the location\'s text, starting at bodyTextOffset, XML stripped to plain text. A whole part\'s text is each section\'s heading and body in order. Paragraphs, subheadings, editorial notes, tables (one pipe-delimited line per row), figure references ("[Figure: /graphics/…]"), a section\'s own statutory authority and OMB control-number note, and its trailing source citation are kept in document order; part-, subpart-, and subject-group-level Authority and Source are not (see authority, sourceNote, and sections[]). Superscripts read ^x and subscripts _x, braced where the run would otherwise be ambiguous (3 × 10^−8, SO_2, CO_{2}e); a footnote reference or label reads [n]; diacritics and overlines are Unicode combining marks on their base character (x̄, R̅M̅). The source citation is the bracketed Federal Register history a section ends in ("[36 FR 22384, Nov. 25, 1971, as amended at 81 FR 68276, Oct. 3, 2016]") — to reach the rulemaking that produced this text, pass one of its cites from 1994 on to regulations_search_rules as citation ("81 FR 68276") with the date printed beside it as citation_date ("2016-10-03"). Empty when the offset is at or past the end, or where the location is a placeholder carrying nothing but its heading ("[Reserved]").',
      ),
    bodyTextOffset: z.number().describe('Character offset bodyText starts at.'),
    bodyTextLength: z.number().describe("Characters in the location's whole text."),
    bodyTextNextOffset: z
      .number()
      .optional()
      .describe(
        'Offset to pass as offset to read the next window — present only when text remains past this window.',
      ),
    sections: z
      .array(
        z
          .object({
            section: z.string().describe('Section identifier — pass as section to read it alone.'),
            heading: z.string().describe('Section heading.'),
            cfrCite: z.string().describe('Assembled cite for the section.'),
            offset: z
              .number()
              .describe(
                "Offset in the whole part's text where this section starts — pass as offset to read from it.",
              ),
            authority: z
              .string()
              .optional()
              .describe(
                "The Authority its subpart or subject group states for this section; absent when the part's authority applies.",
              ),
            sourceNote: z
              .string()
              .optional()
              .describe(
                "The Source note its subpart or subject group states for this section; absent when the part's sourceNote applies.",
              ),
          })
          .describe('One section of the part, without its text.'),
      )
      .optional()
      .describe(
        "Present only on a whole-part fetch — the part's sections whose text falls in this window, in order, without their text (bodyText carries it). A section that begins before the window and runs into it is included, so its offset can be below bodyTextOffset. Empty when the offset is past the end. To list every section and appendix of a part without reading its text, use regulations_browse_cfr in structure mode with title and part.",
      ),
    appendices: z
      .array(
        z
          .object({
            appendix: z.string().describe('Appendix identifier, for a follow-up read.'),
            heading: z.string().describe('Appendix heading.'),
          })
          .describe('One appendix in the part, named but not inlined.'),
      )
      .optional()
      .describe(
        "Present on a whole-part fetch when the part has appendices — their identifiers and headings, without their text. A part's appendices routinely run several times the length of its sections, so they are not inlined; call this tool again with `appendix` set to one of these identifiers to read it. Absent means the part has no appendices; a single-section or appendix fetch never carries this field.",
      ),
    pendingRules: z
      .array(
        z
          .object({
            documentNumber: z
              .string()
              .describe(
                'Federal Register document number — pass to regulations_get_document to read the rule.',
              ),
            citation: z
              .string()
              .nullable()
              .describe('Federal Register citation (e.g. "91 FR 72433"); null when unassigned.'),
            effectiveOn: z
              .string()
              .describe(
                'Effective date of the rule (ISO 8601), strictly after the eCFR text date served.',
              ),
            title: z.string().describe('Title of the published final rule.'),
          })
          .describe(
            'One published Federal Register final rule taking effect after the text served.',
          ),
      )
      .optional()
      .describe(
        'Published Federal Register final rules citing this CFR part whose effective date is strictly after `date`, sorted by `effectiveOn` ascending then document number. Part-level scope: a rule here affects this part and may or may not amend the specific section or appendix requested. Present only on current reads (when `date` is omitted) for numeric parts when at least one rule matches; omitted when none match, on historical reads, for chapter-level or alphanumeric parts, or when the Federal Register lookup degraded (see `notice`).',
      ),
  }),
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'That max_chars was above its ceiling, how a part or section written another way was resolved, eCFR `<XREF>` pending-amendment markers on the location, that hierarchyPath holds only the cited levels when eCFR could not supply the rest, Federal Register pendingRules degradation or >100 truncation, and guidance when the offset is at or past the end of the text.',
      ),
  },
  enrichmentTrailer: {
    notice: { render: (value) => (value === undefined ? '' : `> ${escapeMarkdownInline(value)}`) },
  },
  errors: [
    {
      reason: 'not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'No such title/part/section/appendix at that date, under the section as given or any form it resolves to.',
      recovery:
        'Verify the cite with regulations_browse_cfr (structure mode) and pass the identifier it lists — a section is normally part.section ("141.61"). The part, section, or appendix may not exist, may be reserved, or — for an appendix — may be named differently than the short form you passed.',
    },
    {
      reason: 'location_required',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Neither part nor appendix was given, so the call names no location to read.',
      recovery: 'Add the part to read, or the appendix identifier from regulations_browse_cfr.',
    },
    {
      reason: 'conflicting_target',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Both section and appendix were given. They name two different locations, and picking one silently would return text the call did not ask for.',
      recovery: 'Send section or appendix, not both; make two calls to read both.',
    },
    {
      reason: 'conflicting_title',
      code: JsonRpcErrorCode.ValidationError,
      when: 'section is written as a full cite ("21 CFR 141.61") naming a different title than title.',
      recovery:
        'Set title to the title the cite names, or pass the section without its title prefix ("141.61").',
    },
    {
      reason: 'date_out_of_range',
      code: JsonRpcErrorCode.ValidationError,
      when: "The requested date precedes eCFR historical coverage (2017-01-01) or is past the title's up-to-date date.",
      recovery: 'Use a date inside the window the error names, or omit date for the current text.',
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'eCFR returned a 5xx, timed out, or served an HTML error page (live path).',
      recovery: 'Retry after a brief wait; the eCFR API may be momentarily unavailable.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const service = getEcfrService();
    const part = normalizePart(input.part);
    const section = input.section?.trim() || undefined;
    const appendix = input.appendix?.trim() || undefined;
    const requestedDate = input.date?.trim() || undefined;

    if (section && appendix) {
      throw ctx.fail(
        'conflicting_target',
        `A section (${section}) and an appendix (${appendix}) name two different locations.`,
      );
    }
    const cited = section ? citedTitle(section) : undefined;
    if (cited !== undefined && cited !== input.title) {
      throw ctx.fail(
        'conflicting_title',
        `Section "${section}" cites title ${cited}, but title is ${input.title}.`,
      );
    }
    if (requestedDate && requestedDate < ECFR_EARLIEST_DATE) {
      throw ctx.fail(
        'date_out_of_range',
        `Date ${requestedDate} precedes eCFR coverage (~${ECFR_EARLIEST_DATE}).`,
      );
    }
    // The versioner serves a title up to its up-to-date date and 404s past it
    // with the same status as a missing location, so the bound is checked here,
    // against the cached titles list, before any text request goes out.
    if (requestedDate) {
      const upToDate = await service.upToDateAsOf(input.title, ctx);
      if (upToDate && requestedDate > upToDate) {
        throw ctx.fail(
          'date_out_of_range',
          outsideCoverageMessage(input.title, requestedDate, upToDate),
        );
      }
    }

    const size = clampSize(input.max_chars, MAX_CHARS_LIMIT, 'regulations_get_cfr_section', ctx);
    const paging = { offset: input.offset ?? 0, maxChars: size.value };
    const notices = size.notice ? [size.notice] : [];
    const partRewrite = describePartRewrite(input.part, part);
    if (partRewrite) notices.push(partRewrite);
    const cutWindow = (text: string) => {
      const cut = windowText(text, paging);
      if (cut.text === '' && cut.length > 0) {
        notices.push(
          `offset ${cut.offset} is past the end of the text, which is ${cut.length.toLocaleString('en-US')} characters long. Pass an offset below that, or omit offset to start from the beginning.`,
        );
      }
      return cut;
    };
    const finish = <T>(result: T): T => {
      const combined = joinNotices(...notices);
      if (combined) ctx.enrich.notice(combined);
      return result;
    };
    const decorateRead = async (
      target: Parameters<typeof service.hierarchyPath>[1],
      pendingPart: string | null,
      date: string,
      pendingAmendments: string[] | undefined,
    ): Promise<{ hierarchyPath: string; pendingRules?: PendingPartRule[] }> => {
      const shouldCheckPending =
        !requestedDate && pendingPart !== null && NUMERIC_PART.test(pendingPart);
      const [pathOutcome, pendingOutcome] = await Promise.allSettled([
        service.hierarchyPath(input.title, target, date, ctx),
        shouldCheckPending
          ? getFederalRegisterService().listPendingPartRules(input.title, pendingPart, date, ctx)
          : undefined,
      ]);
      if (pathOutcome.status === 'rejected') throw pathOutcome.reason;
      if (pendingOutcome.status === 'rejected') throw pendingOutcome.reason;
      const pathResult = pathOutcome.value;
      const pendingResult = pendingOutcome.value;
      if (pathResult.notice) notices.push(pathResult.notice);
      if (pendingAmendments?.length) notices.push(...pendingAmendments);
      if (pendingResult?.notice) notices.push(pendingResult.notice);
      return {
        hierarchyPath: pathResult.path,
        ...(pendingResult &&
          pendingResult.rules.length > 0 && { pendingRules: pendingResult.rules }),
      };
    };

    // Appendices are not mirrored — the index holds section text alone — so an
    // appendix read always goes to the live versioner.
    if (appendix) {
      const date = requestedDate ?? (await service.latestIssueDate(input.title, ctx));
      const result = await service.getAppendixText(input.title, part, appendix, date, ctx);
      if (!result) {
        throw ctx.fail(
          'not_found',
          `No codified text found for ${appendixCite(appendix, input.title)} as of ${date}.`,
          { title: input.title, part: part ?? null, appendix },
        );
      }
      const { hierarchyPath, pendingRules } = await decorateRead(
        { part: result.part ?? undefined, appendix: result.appendix },
        result.part,
        result.date,
        result.pendingAmendments,
      );
      return finish({
        cfrCite: appendixCite(result.appendix, input.title),
        title: input.title,
        part: result.part,
        section: null,
        appendix: result.appendix,
        heading: result.heading,
        hierarchyPath,
        date: result.date,
        source: 'live' as const,
        ...bodyFields(cutWindow(result.bodyText)),
        ...(pendingRules && { pendingRules }),
      });
    }

    // Past the appendix branch, a part is the only thing left that names a
    // location — a title on its own reads nothing.
    if (!part) {
      throw ctx.fail(
        'location_required',
        section
          ? `Section ${section} names no part, and a section number is unique only within one.`
          : `Title ${input.title} alone names no location to read.`,
      );
    }

    if (section) {
      const read = await readSection(input.title, part, section, requestedDate, ctx);
      if (!read.found) {
        const tried = read.alsoTried.length > 0 ? ` (also tried ${read.alsoTried.join(', ')})` : '';
        throw ctx.fail(
          'not_found',
          `No codified text found for ${sectionCite(input.title, part, read.section)} as of ${read.date}${tried}.`,
          { title: input.title, part, section, date: read.date },
        );
      }
      if (read.rewrite) notices.push(read.rewrite);
      const resolved = read.result.section ?? section;
      const { hierarchyPath, pendingRules } = await decorateRead(
        { part, section: resolved },
        part,
        read.result.date,
        read.result.pendingAmendments,
      );
      return finish({
        cfrCite: sectionCite(input.title, part, resolved),
        title: input.title,
        part,
        section: resolved,
        appendix: null,
        heading: read.result.heading,
        hierarchyPath,
        date: read.result.date,
        source: read.source,
        ...bodyFields(cutWindow(read.result.bodyText)),
        ...(pendingRules && { pendingRules }),
      });
    }

    // Whole part — always live: the mirror serves single current sections only.
    const date = requestedDate ?? (await service.latestIssueDate(input.title, ctx));
    const result = await service.getSectionText(input.title, part, undefined, date, ctx);
    if (!result) {
      throw ctx.fail(
        'not_found',
        `No codified text found for ${input.title} CFR ${part} as of ${date}.`,
        { title: input.title, part, section: null, date },
      );
    }
    const { hierarchyPath, pendingRules } = await decorateRead(
      { part },
      part,
      result.date,
      result.pendingAmendments,
    );
    const cut = cutWindow(result.bodyText);
    return finish({
      cfrCite: `${input.title} CFR ${part}`,
      title: input.title,
      part,
      section: null,
      appendix: null,
      heading: result.heading,
      hierarchyPath,
      date: result.date,
      source: 'live' as const,
      authority: result.authority ?? null,
      sourceNote: result.sourceNote ?? null,
      notes: result.notes ?? [],
      ...bodyFields(cut),
      sections: sectionsInWindow(result.sections ?? [], cut.offset, cut.offset + cut.text.length),
      ...(result.appendices ? { appendices: result.appendices } : {}),
      ...(pendingRules && { pendingRules }),
    });
  },

  format: (result) => {
    const lines: string[] = [];
    lines.push(
      `**${escapeMarkdownInline(result.cfrCite)} — ${escapeMarkdownInline(result.heading)}**`,
    );
    const section = result.section ? ` · § ${result.section}` : '';
    const appendix = result.appendix ? ` · appendix ${escapeMarkdownInline(result.appendix)}` : '';
    const whole = section || appendix ? '' : ' (whole part)';
    lines.push(`Title ${result.title} · Part ${result.part ?? 'n/a'}${section}${appendix}${whole}`);
    lines.push(
      `_${escapeMarkdownInline(result.hierarchyPath)}_ · as of ${result.date} · source: ${result.source}`,
    );
    // A whole part's own notes: the three fields ride together, and only there.
    if (result.notes) {
      lines.push(
        `Authority: ${escapeMarkdownInline(result.authority ?? 'none stated for the part')}`,
      );
      lines.push(
        `Source: ${escapeMarkdownInline(result.sourceNote ?? 'none stated for the part')}`,
      );
      if (result.notes.length > 0) {
        lines.push('Notes:');
        for (const note of result.notes) lines.push(`- ${escapeMarkdownInline(note)}`);
      }
    }

    const start = result.bodyTextOffset;
    const end = start + result.bodyText.length;
    const span = result.bodyText
      ? `characters ${start.toLocaleString('en-US')}–${end.toLocaleString('en-US')}`
      : `nothing from offset ${start.toLocaleString('en-US')}`;
    lines.push(
      `Text: ${span} of ${result.bodyTextLength.toLocaleString('en-US')} (bodyTextOffset ${start}, bodyTextLength ${result.bodyTextLength})`,
    );
    if (result.bodyTextNextOffset !== undefined) {
      lines.push(
        `More text follows — resume with offset=${result.bodyTextNextOffset} (bodyTextNextOffset).`,
      );
    }

    if (result.sections) {
      lines.push('');
      lines.push(
        '## Sections in this window (text below; pass `section` to read one alone, or its offset to jump to it)',
      );
      if (result.sections.length === 0) lines.push('- none');
      for (const s of result.sections) {
        const authority = s.authority ? ` · Authority: ${escapeMarkdownInline(s.authority)}` : '';
        const source = s.sourceNote ? ` · Source: ${escapeMarkdownInline(s.sourceNote)}` : '';
        lines.push(
          `- \`${s.section}\` · ${escapeMarkdownInline(s.cfrCite)} · offset ${s.offset} — ${escapeMarkdownInline(s.heading)}${authority}${source}`,
        );
      }
    }
    if (result.appendices) {
      lines.push('');
      lines.push(
        `## Appendices to this part (text not included — re-call with \`appendix\` to read one)`,
      );
      for (const a of result.appendices) {
        lines.push(
          `- ${markdown().inlineCode(a.appendix).build()} — ${escapeMarkdownInline(a.heading)}`,
        );
      }
    }
    if (result.pendingRules && result.pendingRules.length > 0) {
      lines.push('');
      lines.push(
        '## Pending Federal Register final rules on this part (part-level scope — each rule cites this part and takes effect after the served date; it may or may not amend this specific section or appendix; pass `documentNumber` to `regulations_get_document` to read it)',
      );
      for (const rule of result.pendingRules) {
        const citation = rule.citation ? ` · ${escapeMarkdownInline(rule.citation)}` : '';
        lines.push(
          `- ${markdown().inlineCode(rule.documentNumber).build()}${citation} · effective ${rule.effectiveOn} — ${escapeMarkdownInline(rule.title)}`,
        );
      }
    }
    // The window goes last and untrimmed: a window cut mid-text can end in
    // whitespace, and consecutive windows only rebuild the body if it survives.
    if (result.bodyText) lines.push('', '---', '', escapeMarkdownInline(result.bodyText));
    return [{ type: 'text', text: lines.join('\n') }];
  },
});

/** The window's output fields. */
function bodyFields(cut: ReturnType<typeof windowText>): {
  bodyText: string;
  bodyTextOffset: number;
  bodyTextLength: number;
  bodyTextNextOffset?: number;
} {
  return {
    bodyText: cut.text,
    bodyTextOffset: cut.offset,
    bodyTextLength: cut.length,
    ...(cut.nextOffset !== undefined && { bodyTextNextOffset: cut.nextOffset }),
  };
}

/**
 * The index entries whose text falls in `[start, end)`: every section starting
 * inside the window, plus the one the window opens in when it starts mid-section.
 * A whole part's index scales with the part — 40 CFR 52 lists 1,106 sections —
 * so it is cut to the window the same way the text is.
 */
function sectionsInWindow(
  index: EcfrSectionIndexEntry[],
  start: number,
  end: number,
): EcfrSectionIndexEntry[] {
  if (start >= end) return [];
  return index.filter((s, i) => {
    const next = index[i + 1]?.offset ?? Number.POSITIVE_INFINITY;
    return s.offset < end && next > start;
  });
}
