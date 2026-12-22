/**
 * @fileoverview Input schema for date inputs — the Federal Register date filters
 * and the eCFR tools' point-in-time `date`.
 * @module mcp-server/tools/definitions/date-input
 */

import { printedString } from '@/services/printed-inputs.js';

/**
 * An ISO 8601 date that is a real calendar day. The Federal Register answers
 * `2025-13-45` or `2025-02-30` with a 400, so both are refused here, before a
 * request goes out. The refinement adds no JSON Schema keyword: the advertised
 * shape stays the `YYYY-MM-DD` pattern. A fresh schema per call keeps each
 * field's JSON Schema inline rather than shared by reference.
 */
export function isoDate() {
  return printedString(
    'date',
    /^\d{4}-\d{2}-\d{2}$/,
    'Pass a date as YYYY-MM-DD, such as 2024-04-26.',
  ).describe('ISO 8601 date (YYYY-MM-DD).');
}
