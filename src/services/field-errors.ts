/**
 * @fileoverview Field-level errors returned by Federal Register and eCFR searches.
 * @module services/field-errors
 */
import { z } from '@cyanheads/mcp-ts-core';

const report = z.array(z.tuple([z.string(), z.union([z.string(), z.array(z.string())])]));

/** Preserve the original HTTP error when the body provides no usable field report. */
export function fieldErrors(body: unknown) {
  if (typeof body !== 'string') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch (error) {
    if (error instanceof SyntaxError) return [];
    throw error;
  }
  if (!parsed || typeof parsed !== 'object' || !('errors' in parsed)) return [];
  const { errors } = parsed;
  if (!errors || typeof errors !== 'object' || Array.isArray(errors)) return [];
  // Parse entries so every field name survives, including names with prototype semantics.
  const entries = report.safeParse(Object.entries(errors));
  return entries.success ? entries.data : [];
}
