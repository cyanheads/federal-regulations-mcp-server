/**
 * @fileoverview Disposition notes and correction links shared by both published document views.
 * @module mcp-server/tools/definitions/document-treatment
 */

import { z } from '@cyanheads/mcp-ts-core';
import { markdownLink } from '@cyanheads/mcp-ts-core/utils';
import type { FrDocumentLink, FrDocumentTreatment } from '@/services/federal-register/types.js';
import { escapePipes } from './format-utils.js';

function linkSchema() {
  return z.object({
    url: z.string().describe('Federal Register API URL as published.'),
    documentNumber: z
      .string()
      .nullable()
      .describe(
        'Pass to regulations_get_document as document_number. Null if the URL identifies no usable number.',
      ),
  });
}

/** Fresh schemas keep each document view self-contained on tools/list. */
export function documentTreatmentFields() {
  return {
    dispositionNotes: z
      .string()
      .nullable()
      .describe(
        'Federal Register disposition notes, including revocations where recorded. A missing note leaves status unknown.',
      ),
    corrections: z
      .array(linkSchema().describe('One correction to this document.'))
      .nullable()
      .describe(
        'Corrections the Federal Register lists for this document. Empty when it lists none, null when unavailable.',
      ),
    correctionOf: linkSchema()
      .nullable()
      .describe('Original document this correction refers to, or null if no link is recorded.'),
  };
}

function renderLink({ documentNumber, url }: FrDocumentLink): string {
  return markdownLink(documentNumber ?? url, url);
}

/** Keep the original CRLFs even inside a single physical Markdown table row. */
export function formatDocumentTreatment(doc: FrDocumentTreatment): string[] {
  const parts: string[] = [];
  if (doc.dispositionNotes) {
    const notes = doc.dispositionNotes.split('\r').map(escapePipes).join('&#13;');
    parts.push(`Disposition: ${notes}`);
  }
  if (doc.corrections) {
    parts.push(`Corrections: ${doc.corrections.map(renderLink).join(', ') || 'none listed'}`);
  }
  if (doc.correctionOf) parts.push(`Correction of: ${renderLink(doc.correctionOf)}`);
  return parts;
}
