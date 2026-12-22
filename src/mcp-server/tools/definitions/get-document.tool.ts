/**
 * @fileoverview regulations_get_document — fetch one Federal Register document by
 * FR number: full metadata plus the cross-source handles (Regulations.gov docket
 * and document IDs, printed docket numbers, affected CFR parts, comment count and
 * comment URL) that chain into the search, comment, and codified-text tools. The
 * stitching tool of this server. Keyless. The body comes back as a bounded
 * character window over the plain text, resumable by offset.
 * @module mcp-server/tools/definitions/get-document.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdownLink } from '@cyanheads/mcp-ts-core/utils';
import {
  frDocumentNumber,
  normalizeFrDocumentNumber,
} from '@/services/federal-register/document-number.js';
import { getFederalRegisterService } from '@/services/federal-register/federal-register-service.js';
import { normalizeInputs } from '@/services/printed-inputs.js';
import { documentTreatmentFields, formatDocumentTreatment } from './document-treatment.js';
import {
  formatAgencies,
  formatCommentPeriod,
  formatPresidential,
  formatPrintedPages,
  formatSignificant,
} from './format-utils.js';
import { presidentialSchema } from './presidential-schema.js';
import { clampSize, joinNotices, MAX_CHARS_LIMIT, maxCharsInput } from './size-limit.js';

export const getDocumentTool = tool('regulations_get_document', {
  title: 'regulations_get_document',
  description:
    "Fetch one published Federal Register document or provisional public-inspection filing by its FR document number — full metadata (title, type, agencies, abstract, action, effective/comment dates, RINs, disposition notes, correction links, EO 12866 significance, and for a presidential document its subtype, number, signing date, and president) plus the cross-source handles that make this a workflow server. The output carries the Regulations.gov docket ID (chain into regulations_get_docket or regulations_find_comments), the docket numbers the Federal Register prints (chain back into regulations_search_rules as docket_id), the comment count and comment URL, and the affected CFR parts (chain into regulations_get_cfr_section). Set include_full_text only when the rule body itself is needed: it returns the plain-text body as a window of up to 64,000 characters (max_chars raises it to 200,000), with the body's total length and, when text remains, the offset to resume from. Short documents return whole; major final rules run past a million characters, so page through with offset rather than reading them in one call.",
  annotations: { readOnlyHint: true, idempotentHint: true },
  input: z.object({
    document_number: frDocumentNumber().describe(
      'Federal Register document number, as regulations_search_rules returns it in documentNumber: "2024-07773" from 2010 on, older and correction numbers like "98-1572", "E9-25990", or "C1-2009-30484". Leading printed prefixes such as "FR Doc.", "FR Doc. No.", or "FR Doc No:" are accepted and stripped.',
    ),
    include_full_text: z
      .boolean()
      .optional()
      .describe(
        'When true, inline one window of the document body as plain text (see offset and max_chars). Omitted, the body URLs alone come back unless offset or max_chars is passed; fetch full text only when you need to read the rule itself, not just its metadata and cross-links.',
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        'Character offset into the plain-text body where the window starts (default 0). Pass the fullTextNextOffset from the previous call to read on. Implies include_full_text.',
      ),
    max_chars: maxCharsInput(
      MAX_CHARS_LIMIT,
      (bounds) =>
        `Most body characters to return in this window (${bounds}). Implies include_full_text.`,
    ),
  }),
  output: z.object({
    documentNumber: z.string().describe('Federal Register document number.'),
    title: z.string().describe('Document title.'),
    type: z.string().describe('Document type.'),
    abstract: z
      .string()
      .nullable()
      .describe('Abstract summary with _x subscripts and ^x superscripts, or null.'),
    action: z.string().nullable().describe('Action line (e.g. "Final rule."), or null.'),
    dates: z.string().nullable().describe('Free-text dates summary from the rule, or null.'),
    publicationDate: z
      .string()
      .describe('Publication date (ISO 8601). For filings this is scheduled or empty if unknown.'),
    prePublication: z
      .boolean()
      .describe(
        'True for a provisional filing. Published text controls. Empty URLs and lists on filings mean unavailable.',
      ),
    editorialNote: z
      .string()
      .nullable()
      .describe(
        'Editorial note on the filing, including withdrawals. Null for published documents.',
      ),
    filedAt: z
      .string()
      .nullable()
      .describe('ISO 8601 filing time if available, null for published documents.'),
    numPages: z
      .number()
      .nullable()
      .describe('Number of filing pages if listed, null for published documents.'),
    pdfUrl: z
      .string()
      .nullable()
      .describe('Public-inspection PDF if listed, null for published documents.'),
    citation: z
      .string()
      .nullable()
      .describe(
        'Where the document starts in the Federal Register ("89 FR 49101"); null when none is recorded, as for most of 1994.',
      ),
    startPage: z
      .number()
      .nullable()
      .describe('First Federal Register page the document is printed on; null when unrecorded.'),
    endPage: z
      .number()
      .nullable()
      .describe(
        'Last Federal Register page the document is printed on; null when unrecorded. A CFR source-note cite to any page from startPage to endPage points at this document.',
      ),
    effectiveOn: z.string().nullable().describe('Effective date (ISO 8601), or null.'),
    significant: z
      .boolean()
      .nullable()
      .describe(
        'Whether the Federal Register flags the document significant under EO 12866. A null means no determination is recorded, as for all presidential documents, most notices and some rules.',
      ),
    presidential: presidentialSchema(),
    ...documentTreatmentFields(),
    commentsCloseOn: z
      .string()
      .nullable()
      .describe(
        'Last day of the comment period this document printed (ISO 8601), inclusive, in Eastern time; null when it prints none. A later extension published as its own document is not reflected here.',
      ),
    commentPeriodOpen: z
      .boolean()
      .nullable()
      .describe(
        'Whether that comment period is open today: true through 11:59 PM Eastern on commentsCloseOn, false after it, null when commentsCloseOn is null.',
      ),
    agencies: z
      .array(
        z
          .object({
            name: z.string().describe('Agency name.'),
            slug: z
              .string()
              .nullable()
              .describe(
                'Federal Register agency slug accepted by regulations_search_rules and regulations_list_open_comments. Null when the Federal Register lists the agency by raw name only.',
              ),
          })
          .describe('One issuing agency.'),
      )
      .describe('Issuing agencies.'),
    regulationIdNumbers: z.array(z.string()).describe('Regulation Identifier Number(s) (RIN).'),
    cfrReferences: z
      .array(
        z
          .object({
            title: z.number().describe('CFR title number.'),
            part: z.string().describe('CFR part.'),
          })
          .describe('A single affected CFR title + part.'),
      )
      .describe('Affected CFR parts — chain into regulations_get_cfr_section.'),
    docketIds: z
      .array(z.string())
      .describe(
        'Docket numbers as the Federal Register prints them — an agency\'s own number ("REG-101355-26"), or an ID inside a wrapper ("Docket No. FAA-2026-8449"). Pass one to regulations_search_rules as docket_id for every Federal Register document in the docket. Not always a Regulations.gov ID: docketId is.',
      ),
    docketId: z
      .string()
      .nullable()
      .describe(
        "Regulations.gov docket ID — chain into regulations_get_docket / regulations_find_comments(docket_id). Null when the Federal Register supplies none. An <AGENCY>_FRDOC_0001 docket (EPA_FRDOC_0001 holds thousands of documents) is Regulations.gov's catch-all for Federal Register documents outside a rulemaking docket, so this document's comments come from regulationsGovDocumentId instead.",
      ),
    regulationsGovDocumentId: z
      .string()
      .nullable()
      .describe(
        'Regulations.gov document ID — pass as document_object_id to regulations_find_comments for the comments filed on this document alone. Null when absent.',
      ),
    commentCountCheckedAt: z
      .string()
      .nullable()
      .describe(
        'ISO 8601 time the Federal Register checked Regulations.gov, or null when unknown.',
      ),
    commentCount: z
      .number()
      .nullable()
      .describe(
        'Comments Regulations.gov received on this document as of commentCountCheckedAt, as the Federal Register reports it; null when the count is unavailable. Can exceed the comment records regulations_find_comments lists.',
      ),
    commentUrl: z
      .string()
      .nullable()
      .describe(
        'Regulations.gov page for submitting a comment on this document, as the Federal Register lists it. Null when it lists none, as it usually stops doing once the comment period closes.',
      ),
    supportingDocuments: z
      .array(
        z
          .object({
            title: z.string().describe('Supporting document title.'),
            documentId: z.string().describe('Regulations.gov document ID.'),
          })
          .describe('One related Regulations.gov supporting document.'),
      )
      .describe(
        'Supporting documents embedded by the Federal Register, which may be a partial list.',
      ),
    supportingDocumentsCount: z
      .number()
      .nullable()
      .describe('Total supporting documents reported by the Federal Register, or null if unknown.'),
    bodyHtmlUrl: z.string().describe('URL of the rendered HTML body.'),
    rawTextUrl: z.string().describe('URL of the plain-text body.'),
    htmlUrl: z.string().describe('Federal Register web URL for the document.'),
    fullText: z
      .string()
      .optional()
      .describe(
        'One window of the plain-text body with subscripts, superscripts, and bullets rendered as _x, ^x, and •. Starts at fullTextOffset, and is empty when the offset is at or past the end. Present only when full text was requested.',
      ),
    fullTextOffset: z
      .number()
      .optional()
      .describe('Character offset fullText starts at — present with fullText.'),
    fullTextLength: z
      .number()
      .optional()
      .describe('Characters in the whole plain-text body — present with fullText.'),
    fullTextNextOffset: z
      .number()
      .optional()
      .describe(
        'Offset to pass as offset to read the next window — present only when body text remains past this window.',
      ),
  }),
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance when the supporting-document list is partial, max_chars was above its ceiling, or the requested offset is at or past the end of the body.',
      ),
  },
  enrichmentTrailer: {
    notice: { render: (value) => (value === undefined ? '' : `> ${escapeMarkdownInline(value)}`) },
  },
  errors: [
    {
      reason: 'full_text_disabled',
      code: JsonRpcErrorCode.ValidationError,
      when: 'offset or max_chars was passed together with include_full_text: false.',
      recovery:
        'Drop include_full_text: false to read the body window, or drop offset and max_chars to skip the body.',
    },
    {
      reason: 'not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'Neither a published document nor a public-inspection filing exists with that number.',
      recovery:
        'Verify the number via regulations_search_rules or regulations_list_public_inspection. FR numbers look like "2024-07773", or "98-1572" and "E9-25990" before 2010.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Federal Register returned a 5xx, timed out, served an HTML error page, or failed to serve the body URL it published (include_full_text only).',
      recovery: 'Retry after a brief wait; the Federal Register API may be momentarily down.',
      thrownBy: 'service',
    },
  ],

  async handler(raw, ctx) {
    const { input } = normalizeInputs(raw, ctx);
    const windowed = input.offset !== undefined || input.max_chars !== undefined;
    if (input.include_full_text === false && windowed) {
      throw ctx.fail(
        'full_text_disabled',
        'offset and max_chars select a window of the body text, which include_full_text: false turns off.',
      );
    }
    const size = clampSize(input.max_chars, MAX_CHARS_LIMIT, 'regulations_get_document', ctx);
    const window =
      (input.include_full_text ?? windowed)
        ? { offset: input.offset ?? 0, maxChars: size.value }
        : undefined;

    const detail = await getFederalRegisterService().getDocument(
      normalizeFrDocumentNumber(input.document_number),
      window,
      ctx,
    );
    const offsetNotice =
      detail.fullText === '' && detail.fullTextLength
        ? `offset ${detail.fullTextOffset} is past the end of the body, which is ${detail.fullTextLength.toLocaleString('en-US')} characters long. Pass an offset below that, or omit offset to start from the beginning.`
        : undefined;
    const { supportingDocuments, supportingDocumentsCount, docketId } = detail;
    const docketGuidance = docketId
      ? ` Use regulations_get_docket with docket_id "${docketId}" and document_types ["Supporting & Related Material"] to browse the docket. This requires REGULATIONS_GOV_API_KEY. Use search_term to narrow the listing if needed.`
      : '';
    const supportingNotice =
      supportingDocumentsCount !== null && supportingDocumentsCount > supportingDocuments.length
        ? `The Federal Register lists ${supportingDocuments.length.toLocaleString('en-US')} of ${supportingDocumentsCount.toLocaleString('en-US')} supporting documents.${docketGuidance}`
        : undefined;
    const notice = joinNotices(size.notice, offsetNotice, supportingNotice);
    if (notice) ctx.enrich.notice(notice);
    return detail;
  },

  format: (result) => {
    const lines: string[] = [];
    if (result.editorialNote) lines.push(escapeMarkdownInline(result.editorialNote), '');
    lines.push(`**Pre-publication:** ${result.prePublication}`);
    if (result.prePublication) {
      lines.push(
        '**Public inspection (provisional). Published text controls.** Empty lists and URLs indicate unavailable information.',
      );
      lines.push(`Filed: ${result.filedAt ?? 'unknown'} · Pages: ${result.numPages ?? 'unknown'}`);
      if (result.pdfUrl) lines.push(`PDF: ${markdownLink(result.pdfUrl, result.pdfUrl)}`);
    }
    lines.push(`**${escapeMarkdownInline(result.title)}**`);
    lines.push(
      `**FR ${escapeMarkdownInline(result.documentNumber)}** · ${escapeMarkdownInline(result.type)} · ${escapeMarkdownInline(formatAgencies(result.agencies))} · ${result.prePublication ? 'scheduled' : 'published'} ${result.publicationDate || 'unknown'}`,
    );
    const printed = formatPrintedPages(result);
    if (printed) lines.push(`**Citation:** ${escapeMarkdownInline(printed)}`);
    if (result.presidential) {
      lines.push(
        `**Presidential document:** ${escapeMarkdownInline(formatPresidential(result.presidential))}`,
      );
    }
    const significance = formatSignificant(result.significant);
    lines.push(...formatDocumentTreatment(result));
    if (significance) lines.push(`**Significance:** ${significance}`);
    if (result.action) lines.push(`**Action:** ${escapeMarkdownInline(result.action)}`);
    if (result.dates) lines.push(`**Dates:** ${escapeMarkdownInline(result.dates)}`);
    if (result.effectiveOn) lines.push(`**Effective:** ${result.effectiveOn}`);
    if (result.commentsCloseOn) {
      lines.push(
        `**Comments close:** ${formatCommentPeriod(result.commentsCloseOn, result.commentPeriodOpen)}`,
      );
    }
    if (result.regulationIdNumbers.length)
      lines.push(`**RIN:** ${escapeMarkdownInline(result.regulationIdNumbers.join(', '))}`);
    if (result.abstract) lines.push(`\n${escapeMarkdownInline(result.abstract)}`);

    lines.push('\n## Cross-source handles');
    lines.push(
      result.docketId
        ? `- **Regulations.gov docket ID:** \`${result.docketId}\` → regulations_get_docket / regulations_find_comments(docket_id)`
        : '- **Regulations.gov docket ID:** not supplied by the Federal Register',
    );
    if (result.docketIds.length) {
      lines.push(
        `- **Printed docket numbers:** ${result.docketIds.map(escapeMarkdownInline).join('; ')} → regulations_search_rules(docket_id)`,
      );
    }
    if (result.regulationsGovDocumentId) {
      lines.push(
        `- **Regulations.gov document ID:** \`${result.regulationsGovDocumentId}\` → regulations_find_comments(document_object_id)`,
      );
    }
    lines.push(
      `- **Comment count:** ${result.commentCount ?? 'unknown'} → regulations_find_comments(fr_document_number="${result.documentNumber}")`,
    );
    if (result.commentCountCheckedAt)
      lines.push(`- **Count checked:** ${result.commentCountCheckedAt}`);
    if (result.commentUrl)
      lines.push(
        `- **Comment on Regulations.gov:** ${markdownLink(result.commentUrl, result.commentUrl)}`,
      );
    if (result.cfrReferences.length) {
      const cites = result.cfrReferences.map((c) => `${c.title} CFR ${c.part}`).join(', ');
      lines.push(
        `- **Affected CFR parts:** ${escapeMarkdownInline(cites)} → regulations_get_cfr_section`,
      );
    } else {
      lines.push('- **Affected CFR parts:** none listed');
    }
    if (result.supportingDocuments.length) {
      lines.push(
        `- **Supporting documents:** ${result.supportingDocuments.map((d) => escapeMarkdownInline(`${d.title} (${d.documentId})`)).join('; ')}`,
      );
    }
    lines.push(
      `- **Supporting documents count:** ${result.supportingDocumentsCount?.toLocaleString('en-US') ?? 'unknown'}`,
    );

    lines.push('\n## Body');
    if (result.bodyHtmlUrl)
      lines.push(`- HTML: ${markdownLink(result.bodyHtmlUrl, result.bodyHtmlUrl)}`);
    if (result.rawTextUrl)
      lines.push(`- Raw text: ${markdownLink(result.rawTextUrl, result.rawTextUrl)}`);
    if (result.htmlUrl)
      lines.push(`- Federal Register page: ${markdownLink(result.htmlUrl, result.htmlUrl)}`);
    if (result.fullTextLength !== undefined) {
      const start = result.fullTextOffset ?? 0;
      const end = start + (result.fullText?.length ?? 0);
      const span = result.fullText
        ? `characters ${start.toLocaleString('en-US')}–${end.toLocaleString('en-US')}`
        : `nothing from offset ${start.toLocaleString('en-US')}`;
      lines.push(
        `\n## Full text (${span} of ${result.fullTextLength.toLocaleString('en-US')}; fullTextOffset ${start}, fullTextLength ${result.fullTextLength})`,
      );
      if (result.fullTextNextOffset !== undefined) {
        lines.push(
          `More text follows — resume with offset=${result.fullTextNextOffset} (fullTextNextOffset).`,
        );
      }
      if (result.fullText) lines.push(`\n---\n\n${escapeMarkdownInline(result.fullText)}`);
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
