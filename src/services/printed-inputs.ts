/** @fileoverview Printed punctuation and labels shared by tool arguments and decoded resource parameters. */
import { type Context, z } from '@cyanheads/mcp-ts-core';
import { createCounter } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';

const spaces = /[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g;
const dashes = /[\u2010-\u2015\u2212]/g;
const wordDash = /(?<=[\p{L}\p{N}_])[\u2010-\u2015\u2212](?=[\p{L}\p{N}_])/gu;

/** One-for-one substitutions keep offsets stable when matching local text. */
export function foldSearch(text: string) {
  return text
    .replace(spaces, ' ')
    .replace(wordDash, '-')
    .replace(/[\u2018-\u201b]/g, "'")
    .replace(/[\u201c-\u201f]/g, '"');
}

const docket =
  /^\s*docket\s+(?:id\s+no\.?|no\.?|number|id)(?:\s*:\s*|\s+)([a-z0-9_]+(?:-[a-z0-9_]+)+)\s*$/i;
const rin = /^\s*rin(?:\s*:\s*|\s+)(\d{4}-[a-z]{2}\d{2})\s*$/i;
const citation = /^\s*(\d{1,3})\s*(?:fed\.?\s+reg\.?|f\.?\s?r\.?)\s*(\d{1,6}|\d{1,3},\d{3})\s*$/i;
const filing =
  /^(\S+)\s+Filed\s+(\d{1,2})([-/])(\d{1,2})\3(\d{2}(?:\d{2})?);\s*(?:0?[1-9]|1[0-2]):[0-5]\d\s*[ap]\.?m\.?$/i;

/** Leading label accepted even when the optional input rewrites are disabled. */
export const FR_DOC_PREFIX = /^fr\s+doc\.?(?:\s+no\.?:?)?\s*/i;

/** Check the day by round-tripping it. V8 rolls 2025-02-30 into March. */
function calendarDate(value: string) {
  const ms = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

function filingNumber(plain: string) {
  const line =
    plain.startsWith('[') && plain.endsWith(']')
      ? plain.slice(1, -1).replace(FR_DOC_PREFIX, '')
      : plain;
  const match = filing.exec(line);
  if (!match) return plain;
  const [, id, month, , day, year] = match;
  if (!id || !month || !day || !year) return plain;
  const date = `${year.padStart(4, '20')}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
  return calendarDate(date) ? id : plain;
}

function normalize(field: string, value: string) {
  if (field === 'query' || field === 'search_term') return foldSearch(value);
  const plain = value.replace(spaces, ' ').replace(dashes, '-');
  switch (field) {
    case 'docket_id': {
      const id = docket.exec(plain)?.[1];
      return id && /[a-z]/i.test(id) ? id : plain;
    }
    case 'rin':
      return rin.exec(plain)?.[1] ?? plain;
    case 'citation': {
      if (!/fed|,/i.test(plain)) return plain;
      return plain.replace(
        citation,
        (_, volume: string, page: string) => `${volume} FR ${page.replace(',', '')}`,
      );
    }
    case 'documentNumber':
    case 'document_number':
    case 'fr_document_number':
      return filingNumber(plain);
    default:
      return plain;
  }
}

/** Validate the normalized form but retain the caller's spelling until dispatch. Core can retry parsing. */
export function printedString(
  field: 'citation' | 'document_number' | 'docket_id' | 'document_id' | 'date',
  pattern: RegExp,
  message: string,
) {
  return z
    .string()
    .superRefine((raw, ctx) => {
      const value = getServerConfig().normalizeInputs ? normalize(field, raw) : raw;
      if (!pattern.test(value)) ctx.addIssue({ code: 'custom', message });
      else if (field === 'date' && !calendarDate(value))
        ctx.addIssue({ code: 'custom', message: 'Not a real calendar date (YYYY-MM-DD).' });
    })
    .meta({ pattern: pattern.source });
}

let rewrites: ReturnType<typeof createCounter> | undefined;

/** Count each changed argument once, including a label stripped after folding punctuation. */
export function normalizeInputs<T extends Record<string, unknown>>(raw: T, ctx: Context) {
  const input = { ...raw };
  const labels: string[] = [];
  if (getServerConfig().normalizeInputs) {
    for (const [field, value] of Object.entries(raw)) {
      if (field === 'cursor' || field === 'subtype') continue;
      if (field === 'agencies' && Array.isArray(value)) {
        const agencies = value.map((s: string) => normalize(field, s));
        if (agencies.every((s, i) => s === value[i])) continue;
        Object.assign(input, { agencies });
      } else if (typeof value === 'string') {
        const canonical = normalize(field, value);
        if (canonical === value) continue;
        if ((field === 'docket_id' || field === 'rin') && canonical.length < value.length)
          labels.push(field);
        Object.assign(input, { [field]: canonical });
      } else continue;
      ctx.log.info('Normalized printed input', { field });
      rewrites ??= createCounter(
        'regulations.input.rewrites',
        'Printed inputs normalized before lookup',
        '{rewrites}',
      );
      rewrites.add(1, { field });
    }
  }
  return {
    input,
    labelNotice: labels.length ? `Removed printed labels from ${labels.join(' and ')}.` : undefined,
  };
}
