/**
 * @fileoverview Historical eCFR reference spellings against versioner identifiers.
 * @module tests/services/ecfr-corrections.test
 */
import { describe, expect, it } from 'vitest';
import { correctionsDocument, correctionsForRead } from '@/services/ecfr/corrections.js';

describe('eCFR correction references', () => {
  it.each([
    ['14', '60', '60, Appendix B', 'Appendix B to Part 60'],
    ['15', undefined, '740, Supp. No. 8', 'Supplement No. 8 to Part 740'],
    ['15', undefined, 'Part 744, Supp. No. 4', 'Supplement No. 4 to Part 744'],
    ['15', '748', 'Supp. No. 7 to part 748', 'Supplement No. 7 to Part 748'],
    ['48', undefined, 'D', 'Appendix D to Chapter 7'],
  ] as const)(
    'matches %s CFR %s %s to its versioner identifier',
    (title, part, appendix, canonical) => {
      const targetPart = title === '48' ? undefined : canonical.split(' ').at(-1);
      const records = reference({ title, part, appendix, ...(title === '48' && { chapter: '7' }) });
      const check = (name: string) =>
        correctionsForRead(
          records,
          Number(title),
          { part: targetPart, appendix: name },
          '2024-07-01',
          { path: 'path' },
        );
      expect(check(canonical).corrections).toHaveLength(1);
      expect(check(`${canonical}0`).corrections).toBeUndefined();
      if (targetPart)
        expect(
          correctionsForRead(records, Number(title), { part: targetPart }, '2024-07-01', {
            path: 'path',
          }).corrections,
        ).toHaveLength(1);
    },
  );
  it.each([
    ['15', '400', { section: '400.21--400.23' }, '400.22', '400.24'],
    ['17', '275', { section: '275.204(b)–1' }, '275.204(b)-1', '275.204(b)-2'],
    ['26', '1', { part: '1', appendix: '1.754-1' }, '1.754-1', '1.754-2'],
    ['29', '4044', { part: '4044', appendix: '4044.53' }, '4044.53', '4044.54'],
    ['14', '241', { part: '241', section: '25' }, '25', '26'],
    ['41', '60-741', { section: '60.741-41' }, '60-741.41', '60-741.42'],
    ['48', '252', { section: '252.225.7038' }, '252.225-7038', '252.227-7038'],
  ] as const)(
    'matches %s CFR part %s to a section and excludes its neighbor',
    (title, part, hierarchy, section, sibling) => {
      const records = reference({ title, ...hierarchy });
      const check = (s: string) =>
        correctionsForRead(records, Number(title), { part, section: s }, '2024-07-01', {
          path: 'path',
        });
      expect(check(section).corrections).toHaveLength(1);
      expect(check(sibling).corrections).toBeUndefined();
      expect(
        correctionsForRead(records, Number(title), { part: `${part}0`, section }, '2024-07-01', {
          path: 'path',
        }).corrections,
      ).toBeUndefined();
    },
  );
});
function reference(hierarchy: Record<string, string | undefined>) {
  return correctionsDocument.parse({
    ecfr_corrections: [
      {
        error_occurred: '2024-06-15',
        error_corrected: '2024-07-13',
        corrective_action: 'Restored',
        fr_citation: null,
        cfr_references: [{ cfr_reference: 'Reference', hierarchy }],
      },
    ],
  }).ecfr_corrections;
}
