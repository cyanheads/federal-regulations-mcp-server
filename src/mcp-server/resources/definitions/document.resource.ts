/**
 * @fileoverview regulations://document/{documentNumber} — a single Federal
 * Register document's metadata and cross-source handles for clients that
 * support injectable context. Full text and notices are tool-only.
 * @module mcp-server/resources/definitions/document.resource
 */

import { resource, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  frDocumentNumber,
  normalizeFrDocumentNumber,
} from '@/services/federal-register/document-number.js';
import { getFederalRegisterService } from '@/services/federal-register/federal-register-service.js';
import { normalizeInputs } from '@/services/printed-inputs.js';

export const documentResource = resource('regulations://document/{documentNumber}', {
  name: 'federal-register-document',
  title: 'Federal Register document',
  description:
    'A published Federal Register document or provisional public-inspection filing by FR number. Check prePublication and editorialNote for withdrawals and provisional status. Published text controls. Empty filing lists and URLs mean unavailable. Includes metadata, citation and pages, disposition notes, correction links, EO 12866 significance, presidential-document identifiers (subtype, number, signing date, president), and the cross-source handles (Regulations.gov docket and document IDs, printed docket numbers, affected CFR parts, comment count, check time and comment URL) that chain into the search, comment, and codified-text tools. Omits full text and tool notices. Compare supportingDocuments with supportingDocumentsCount to spot a partial list. A null count leaves coverage unknown.',
  mimeType: 'application/json',
  /**
   * URI variables are percent-decoded once before `params` validation when
   * `decodeResourceParams: true` is enabled on `createApp()`, so a prefixed
   * form such as `FR%20Doc.%202024-07773` arrives decoded and `frDocumentNumber`
   * strips its leading printed prefix.
   */
  params: z.object({
    documentNumber: frDocumentNumber().describe(
      'Federal Register document number: "2024-07773" from 2010 on, older and correction numbers like "98-1572", "E9-25990", or "C1-2009-30484". Leading printed prefixes such as "FR Doc.", "FR Doc. No.", or "FR Doc No:" are accepted and stripped.',
    ),
  }),
  errors: [
    {
      reason: 'not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'Neither a published document nor a public-inspection filing exists with that number.',
      recovery:
        'Verify the number via regulations_search_rules or regulations_list_public_inspection. FR numbers look like "2024-07773", or "98-1572" and "E9-25990" before 2010.',
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Federal Register returned a 5xx, timed out, or served an HTML error page.',
      recovery: 'Retry after a brief wait; the Federal Register API may be momentarily down.',
    },
  ],

  async handler(raw, ctx) {
    const { input: params } = normalizeInputs(raw, ctx);
    const service = getFederalRegisterService();
    const detail = await service.getDocument(
      normalizeFrDocumentNumber(params.documentNumber),
      undefined,
      ctx,
    );
    // Drop the (absent) fullText field; the resource omits the body by contract.
    const { fullText: _omit, ...rest } = detail;
    return rest;
  },

  list: () => ({
    resources: [
      {
        uri: 'regulations://document/2025-14555',
        name: 'Example Federal Register document',
        title: 'Federal Register document',
        mimeType: 'application/json',
      },
    ],
  }),
});
