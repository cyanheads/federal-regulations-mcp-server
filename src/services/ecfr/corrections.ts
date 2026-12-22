/**
 * @fileoverview Match eCFR correction references to the location and version actually served.
 * @module services/ecfr/corrections
 */
import { z } from '@cyanheads/mcp-ts-core';
import type { CfrLocation, HierarchyPath } from './ecfr-service.js';

const hierarchySchema = z.object({
  title: z.string(),
  chapter: z.string().optional(),
  part: z.string().optional(),
  subpart: z.string().optional(),
  subject_group: z.string().optional(),
  section: z.string().optional(),
  appendix: z.string().optional(),
});

/**
 * The corrections API uses abbreviated identifiers even where the versioner
 * requires a full appendix name. Its version_type can say section on an appendix.
 */
function location(h: z.infer<typeof hierarchySchema>) {
  let { part, section, appendix } = h;
  if (appendix) {
    const supplement = /^(?:Part )?(\d+), Supp\. No\. (\d+)$/.exec(appendix);
    const letter = /^(\d+), Appendix ([A-Z])$/.exec(appendix);
    if (supplement) {
      part ??= supplement[1];
      appendix = `Supplement No. ${supplement[2]} to Part ${supplement[1]}`;
    } else if (letter) {
      part ??= letter[1];
      appendix = `Appendix ${letter[2]} to Part ${letter[1]}`;
    } else if (/^[A-Z]$/.test(appendix) && (part || h.chapter)) {
      appendix = part
        ? `Appendix ${appendix} to Part ${part}`
        : `Appendix ${appendix} to Chapter ${h.chapter}`;
    } else if (part && appendix.startsWith(`${part}.`)) {
      // For example, 26 CFR 1.754-1 is filed under appendix but names a section.
      section = appendix;
      appendix = undefined;
    } else {
      appendix = appendix.replace(
        /^Supp\. No\. (\d+) to part (\d+)$/i,
        'Supplement No. $1 to Part $2',
      );
    }
  }
  if (section && !part) {
    section = section.replaceAll('–', '-');
    // The versioner spells procurement clauses 252.225-7038 and labor sections 60-741.41.
    if (h.title === '48') section = section.replace(/^(\d+\.\d+)\.(\d+)$/, '$1-$2');
    if (h.title === '41') section = section.replace(/^(\d+)\.(\d+)-(\d+)$/, '$1-$2.$3');
    const dot = section.indexOf('.');
    if (dot > 0) part = section.slice(0, dot);
  }
  return { ...h, part, section, appendix };
}

/** Parse and normalize the admin response once, before caching it. */
export const correctionsDocument = z.object({
  ecfr_corrections: z.array(
    z.object({
      error_occurred: z.iso.date().nullable(),
      error_corrected: z.iso.date(),
      corrective_action: z.string(),
      fr_citation: z.string().nullish(),
      cfr_references: z.array(
        z.object({
          cfr_reference: z.string(),
          hierarchy: hierarchySchema.transform(location),
        }),
      ),
    }),
  ),
});

/** One title's correction records, with all references retained. */
export type TitleCorrections = z.infer<typeof correctionsDocument>['ecfr_corrections'];

/** The original citation and action are retained even when a reference covers multiple sections. */
export const correctionSchema = z
  .object({
    cfrReference: z.string().describe('CFR reference as eCFR published it.'),
    correctiveAction: z.string().describe('What eCFR changed to correct the error.'),
    errorOccurred: z.string().describe('First day of the error, inclusive.'),
    errorCorrected: z
      .string()
      .describe('First day of the correction, exclusive of the error interval.'),
    frCitation: z
      .string()
      .nullable()
      .describe('Federal Register citation, or null when unavailable.'),
  })
  .describe('An eCFR correction affecting the cited location on the served date.');

function includesSection(reference: string, section: string, part: string): boolean {
  if (reference === section) return true;
  const [first, last] = reference.split('--');
  if (!first || !last) return false;
  const number = (id: string) => {
    if (!id.startsWith(`${part}.`)) return;
    const suffix = id.slice(part.length + 1);
    return /^\d+$/.test(suffix) ? Number(suffix) : undefined;
  };
  const lower = number(first),
    upper = number(last),
    value = number(section);
  return (
    lower !== undefined &&
    upper !== undefined &&
    value !== undefined &&
    lower <= value &&
    value <= upper
  );
}

/** Keep exact matches even when ancestry cannot establish a section's enclosing subpart. */
export function correctionsForRead(
  records: TitleCorrections | undefined,
  title: number,
  target: CfrLocation,
  date: string,
  path: HierarchyPath,
) {
  const corrections: z.infer<typeof correctionSchema>[] = [];
  const notices: string[] = [];
  let missingAncestry = false;
  const dates = new Set<string>();
  if (!records)
    notices.push(
      'Could not check eCFR corrections for this text. Retry the read to check for corrections.',
    );
  for (const row of records ?? []) {
    const { error_occurred: start, error_corrected: end } = row;
    if (!start || date < start || date >= end) continue;
    for (const { cfr_reference, hierarchy: h } of row.cfr_references) {
      if (h.title !== String(title) || h.part !== target.part) continue;
      if (target.appendix) {
        if (h.appendix !== target.appendix) continue;
      } else if (target.section) {
        if (h.appendix) continue;
        if (h.section) {
          if (!target.part || !includesSection(h.section, target.section, target.part)) continue;
        } else if (h.subpart || h.subject_group) {
          if (path.notice) {
            missingAncestry = true;
            continue;
          }
          if (h.subpart && h.subpart !== path.subpart) continue;
          if (h.subject_group && h.subject_group !== path.subjectGroup) continue;
        }
      }
      corrections.push({
        cfrReference: cfr_reference,
        correctiveAction: row.corrective_action,
        errorOccurred: start,
        errorCorrected: end,
        frCitation: row.fr_citation ?? null,
      });
      dates.add(end);
    }
  }
  if (missingAncestry)
    notices.push(
      'eCFR could not check subpart or subject group corrections without the full hierarchy.',
    );
  for (const end of dates)
    notices.push(
      `eCFR corrected this location on ${end}. Read regulations_get_cfr_section with date="${end}" for the text on that date.`,
    );
  return { corrections: corrections.length ? corrections : undefined, notices };
}
