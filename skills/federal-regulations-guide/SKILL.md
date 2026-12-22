---
name: federal-regulations-guide
description: Research rulemaking history, codified CFR text, and public comments with regulations_* tools. Use when tracing a rule across sources, finding the publication behind a CFR source note, checking comment deadlines, or assessing public-comment evidence.
license: Apache-2.0
metadata:
  author: "cyanheads"
  version: "1.4"
---

## Scope

Use the Federal Register for published proposals, final rules, notices, presidential documents, and pre-publication filings (`regulations_list_public_inspection`); eCFR for codified regulatory text at a current or historical date; and Regulations.gov for docket search, docket records, and public comments. A proposal or final-rule publication alone does not establish what the CFR says at the date being researched.

Federal Register and eCFR research is keyless. Docket search, docket detail, and comment retrieval (`regulations_search_dockets`, `regulations_get_docket`, `regulations_find_comments`) need REGULATIONS_GOV_API_KEY. Without it, continue with published documents, public-inspection filings, embedded comment metadata, and CFR text; identify the docket and comment evidence you could not inspect.

The server reads records. It neither submits comments nor downloads and parses attachment files. Statutes and court decisions require other sources.

## Identifiers

| Handle | Obtain it from | Use it for |
|:-------|:---------------|:-----------|
| FR document number | documentNumber in regulations_search_rules, regulations_list_open_comments, or regulations_list_public_inspection, frDocNum on a docket document, or documentNumber in a correction link | Read the publication or provisional filing with regulations_get_document. For a published document, use its number to locate comments with regulations_find_comments. Printed "FR Doc." and "FR Doc No:" prefixes are accepted |
| Printed docket number | docketIds on Federal Register results or document detail | Find related Federal Register publications with regulations_search_rules; this is not necessarily a Regulations.gov docket ID |
| RIN | regulationIdNumbers on Federal Register results or detail | Follow related rulemaking publications with regulations_search_rules |
| Executive order number | presidential.number on a presidential document (proclamation and determination numbers appear there too) | Find the order itself with regulations_search_rules executive_order_number; a full-text query on the number matches every document that cites it |
| Regulations.gov docket ID | regulations_search_dockets (including citizen petitions and nonrulemaking dockets absent from the Federal Register); regulationsGovDocketId on discovery results; docketId on regulations_get_document | Read the docket (search its documents with search_term) or list docket-wide comments |
| Regulations.gov document ID | regulationsGovDocumentId on Federal Register results or detail; documentId in a docket | List comments on that document, or read its files and attachments with regulations_get_docket document_id |
| Document object ID | objectId on a document in regulations_get_docket | List comments on that document; never substitute a docket's or comment's object ID |
| Comment ID | commentId in regulations_find_comments list results | Read that comment's body, status, and attachment URLs |
| CFR location | cfrReferences supplies title and part; regulations_browse_cfr lists a title's divisions, a division's parts and standalone appendices, and a part's sections and complete appendix identifiers | Read codified text with regulations_get_cfr_section |
| CFR version date | date on a row from regulations_browse_cfr versions mode | Read the version with regulations_get_cfr_section, subject to the removal and coverage limits below |

## Gates

1. **Choose the comment scope before retrieving evidence.** Document comments concern one publication; docket-wide comments can span several documents. Treat a docket named like `<AGENCY>_FRDOC_0001` as a warning to prefer the document-specific handle for that publication's comments. When the Federal Register omits the Regulations.gov document ID, try fr_document_number directly. The missing link alone tells you nothing about how many people commented.

2. **Read comments before characterizing their arguments.** A list supplies neither bodies nor attachment details. Open individual comment records. When attachmentOnly is true, retrieve and read the attachment separately before summarizing its substance; a cover note is not the submission. A false flag does not establish that attachments add no evidence. Preserve withdrawn or restricted status and the stated reason. Check the abstract even when duplicateComments is 1. It can identify a mass-mail campaign and give a separate copy count. Report those figures separately from the number of records inspected. When attributing a government submission, distinguish govAgency from the agency running the docket. Treat subtype and category as agency-supplied submission labels, whose meanings differ across agencies.

3. **Establish coverage before asserting absence or completeness.** Inspect scope, filters, pagination, and truncation notices. A docket-wide comment count of zero means the docket exists on Regulations.gov and holds no posted comments matching the request; a docket ID Regulations.gov does not hold, such as a printed docket number, answers not_found instead. An empty list under a filter says nothing about the unfiltered docket, so drop the filter to see it. A document-level count of zero checks nothing about the document: broaden from a document to its rulemaking docket when appropriate. For CFR search, read sourceScope and countBasis: a section_versions count is not a count of distinct sections. A missing or partial result is not evidence that no regulation or public reaction exists.

4. **Finish the relevant text before quoting a conclusion from it.** Federal Register bodies and CFR reads return text windows. Follow the returned next offset when the answer depends on text beyond the window. A whole-part read does not inline appendix bodies. Single-section reads omit enclosing part, subpart, and subject-group Authority and Source notes; read the whole part when those notes matter.

5. **Keep dates and pending changes attached to conclusions.** Use the date returned with CFR text. Historical reads start in 2017, and current text can trail today's date; do not substitute today's date or infer text outside coverage. A paragraph cite reads its whole section; inspect the requested paragraph within that text. Check `notice` on every CFR read (`regulations_get_cfr_section` and `regulations://cfr/...`) for section- or appendix-specific eCFR `<XREF>` pending-amendment markers. Current numeric-part reads also return part-level `pendingRules` (published FR final rules effective after the served date; omitted on historical, alphanumeric-part, and chapter-appendix reads, and best-effort when the Federal Register fails — check `notice` before treating absence as none). Open a pending rule with `regulations_get_document` before attributing a part-level change to a specific section.

   If `corrections` flags the requested snapshot, keep its text and date in the historical account. Read the same location on `errorCorrected` before describing the correction. An enclosing part or subpart reference can affect a different provision. A failed check leaves the correction history uncertain.

6. **Resolve appendix names before reading them.** Copy the complete appendix identifier from regulations_browse_cfr or a whole-part read, including wording such as “Appendix A-1 to Part 50.” Include the enclosing part when there is one. For an appendix listed alongside parts in a division, pass the title and appendix alone. A null part on a version or search hit is the signal to omit it.

7. **Check related publications before advising on a comment deadline.** Treat commentsCloseOn as metadata for that publication, and check related publications before relying on it as the current deadline. Search the complete RIN or printed docket number for related publications and read relevant extensions. The closing day is inclusive in US Eastern time; null comment-period status means unknown. Include notices when the task concerns all opportunities for public comment, since the default open-comment listing covers proposed and final rules. A significance filter excludes documents with no recorded determination. Omit that filter to cover them. When checking pre-publication filings for a whole department, check the notice for a direct-slug fallback that leaves sub-agencies unchecked.

8. **Date comment counts independently.** Use `commentCountCheckedAt` when the Federal Register supplies it. The publication date and close date cannot tell you when the count was collected. A received count may differ from publicly posted records.

## Workflows

### Trace a rulemaking into codified text

Find the document with regulations_search_rules or regulations_list_public_inspection and open its documentNumber with regulations_get_document. Read editorialNote first for a withdrawal or delay. When prePublication is true, describe the text as provisional and any publication date as scheduled. Check again for the published version before citing it as published. Read dispositionNotes for later action. Missing notes leave status unknown. Open each documentNumber in corrections and use correctionOf to check the original. When a number is absent, retain the URL for follow-up. Follow the complete RIN or printed docket number to locate related proposals, final rules, corrections, or extensions. Verify each candidate's identity and substance rather than assuming similar titles establish a relationship. Use the affected CFR title and part to browse the relevant sections, then read the CFR snapshot needed for the question. Keep the published rule and codified text separately cited.

### Work backward from a CFR requirement

Search codified text with regulations_browse_cfr, narrow a title to a division’s parts and appendices by subtitle, chapter, or subchapter in structure mode when the part is unknown, or start from a known cite. For a historical hierarchy, supply the title and date together. The index of all titles is current only. Read the section and, when needed, its enclosing Authority and Source notes. Take a Federal Register page citation together with the date printed beside it to regulations_search_rules. A cited page may fall inside a publication, and several publications can share a page; open the candidates before attributing the amendment. This server's page-citation lookup starts in 1994. Check the returned coverage notice before interpreting an unresolved older citation as evidence the publication is absent.

### Find when codified text changed

List a part's or one section's versions with regulations_browse_cfr in versions mode, then read an earlier text by passing a row's date to regulations_get_cfr_section. A removed row's date reads nothing, so use the previous row's date for the last text; a row dated before 2017 is the text in force when coverage begins and reads at the start of 2017. A source note's Federal Register cites omit editorial changes, so the versions list, not the note, is the record of when the text changed.

### Assess public comments and nonrulemaking dockets

For citizen petitions, guidance folders, or nonrulemaking dockets that never publish in the Federal Register, discover the docket with keyed regulations_search_dockets and pass its docketId to regulations_get_docket or regulations_find_comments (never pass a docket objectId as document_object_id). For one known publication, regulations_find_comments can resolve its FR number directly. Use regulations_get_docket when the task needs supporting materials, several rule documents, or the wider docket context. Compare the Federal Register document's embedded supporting list with its reported total before treating it as complete; an unknown total establishes no completeness. Follow the docket to retrieve additional supporting materials. In a large docket, find a supporting document by search_term and open its download URLs and attachments with document_id. Select the relevant document handles or the docket-wide scope, then open comment details and relevant attachments. An attachment listed with no downloadable file is withheld for the reason it states; report it as unread rather than describing its content. State which scope, filters, and records support the assessment; do not treat an initial page as representative of the entire corpus.

### Retrieve a large result set

For counts by agency, document type, topic or period, use the matching facet in regulations_search_rules. Use totalCount for the number of documents. A document may have several agencies or topics, and some documents lack a category. An empty bucket list alone does not establish zero matches.

When Federal Register navigation is capped, split the publication dates into smaller windows. For docket documents, narrow by search term or document type. For a subtype filter, copy the exact label from subtypeCounts. These counts precede that filter. For labels containing commas, page without subtype or search_term and check each document’s subtype. Text search can miss matches. Deduplicate overlapping windows by document number or ID and report any remaining gap.

For a comment list that exceeds 40 pages, restart with `cursor: "*"`. Keep the same target, filters and page size, omit the page number and pass each `nextCursor` back as `cursor`. This changes the order from newest posting first to modification time then document ID. Continue through empty pages with a cursor, since the next window can overlap the last one. Check the final notice for incomplete coverage if too many records share a timestamp. Compare distinct comment IDs with the initial count. Changes during the walk can cause skips or repeats.

Start with ordinary search terms and inspect sourceScope. Do not assume the same Boolean or quoted-phrase syntax works across all three sources.
