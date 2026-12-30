<div align="center">
  <h1>@cyanheads/federal-regulations-mcp-server</h1>
  <p><b>Search and trace US federal rules across the Federal Register (proposed/final rules, notices, and presidential documents), the eCFR (codified, point-in-time CFR full text and amendment history, locally mirrored), and Regulations.gov (rulemaking dockets, document files, and public comments) via MCP. STDIO or Streamable HTTP.</b>
  <div>9 Tools • 3 Resources</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.9.0-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/federal-regulations-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/federal-regulations-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/federal-regulations-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/federal-regulations-mcp-server/releases/latest/download/federal-regulations-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22federal-regulations-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Ffederal-regulations-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://federal-regulations.caseyjhand.com/mcp](https://federal-regulations.caseyjhand.com/mcp)

</div>

---

## Overview

US federal regulations from the Federal Register, the eCFR, and Regulations.gov. Search proposed and final rules, trace a rule from proposal through public comments to codified text, and read any CFR section as it stands today or stood on a past date.

### Tools

| Tool | Description |
|:---|:---|
| `regulations_search_rules` | Search Federal Register proposed rules, final rules, notices, and presidential documents by query, type, agency, date range, CFR part, docket number, RIN, significance, effective date, and executive order number, president, or signing date, resolve a page cite to its document, or count documents by category or period |
| `regulations_get_document` | Fetch one published Federal Register document or public-inspection filing by number, with disposition notes, correction links, docket IDs, CFR parts, citation, significance, comment count, and comment URL that chain into other tools |
| `regulations_browse_cfr` | List CFR titles, a title's top-level divisions, a division's parts and appendices, or every section and appendix in a part, full-text-search the codified CFR, or list when a part's or section's text changed |
| `regulations_get_cfr_section` | Read codified CFR text for a section, whole part, or appendix, current or as of a past date, with eCFR corrections, pending-amendment markers and upcoming part-level final rules |
| `regulations_search_dockets` | Search Regulations.gov rulemaking and nonrulemaking dockets (including citizen petitions) by query, agency acronym, and docket type (key required) |
| `regulations_get_docket` | Pull a rulemaking docket and its filed documents from Regulations.gov, or read one document's files and attachments (key required) |
| `regulations_find_comments` | Fetch public comments on a document or docket, or one comment's full body and attachments (key required) |
| `regulations_list_open_comments` | List documents currently open for public comment, soonest closing first, with significance and affected CFR parts |
| `regulations_list_public_inspection` | List Federal Register documents filed for public inspection before formal publication, current or for a historical business day |

### Resources

| Resource | Description |
|:---|:---|
| `regulations://document/{documentNumber}` | One Federal Register document's metadata and cross-source handles |
| `regulations://cfr/{title}/{part}/{section}` | Codified text of a current CFR section |
| `skill://federal-regulations-guide/SKILL.md` | Guide to tracing rulemaking, CFR text, and public-comment evidence across sources |

The two data resources mirror `regulations_get_document` and `regulations_get_cfr_section`. The [federal-regulations guide](./skills/federal-regulations-guide/SKILL.md) also ships with plugin installs, npm, Docker, and the desktop bundle.

## Capability reference

By default, you can paste printed punctuation in identifiers, dates and search text. Complete filing lines, grouped page cites such as `89 Fed. Reg. 49,102`, and labels such as `Docket No. FAA-2025-1908` and `RIN 2120-AL82` also work. In search text, dashes between word characters become hyphens and standalone dashes stay intact. Set `REGULATIONS_NORMALIZE_INPUTS=false` to retain original outbound spelling and validation. Local text comparisons still fold punctuation on both sides.

### `regulations_search_rules` <sub>tool</sub>

- Optional full-text `query`, filtered by `type` (`PRORULE` / `RULE` / `NOTICE` / `PRESDOCU`), `agencies` (Federal Register slugs, exact catalog names, or acronyms such as `EPA`), `published_after` / `published_before`, `cfr_title` + `cfr_part` (a part number or range such as `140-143`; `cfr_part` needs `cfr_title`, else `title_required_for_part`), `docket_id` (a docket number as the Federal Register prints it), `rin`, `significant` (the Federal Register's EO 12866 flag: `true` and `false` each match only documents with a determination), and `effective_after` / `effective_before`, all combined
- Agency matches are case-insensitive. `Department of Energy` and `department-of-energy` both resolve to `energy-department`. Common acronyms such as `CBP` and `USPTO` work alongside catalog abbreviations. A shared acronym resolves to its sole top-level agency when one exists (`DOE` → `energy-department`). Otherwise `invalid_filter` lists candidate slugs. Rewrites appear in `notice`. `REGULATIONS_RESOLVE_AGENCIES=false` restores slug-only behavior. If the agency catalog is unavailable, the original filters go to the Federal Register
- For ordinary searches, omit `order` or send `""` to get `relevance` with a query and `newest` without one. Use `oldest` to read in publication order
- Presidential documents narrow by `executive_order_number` (bare digits, `14192`), `presidential_document_type` (`executive_order`, `proclamation`, `memorandum`, `determination`, `notice`, `presidential_order`, `other`), `president` (a slug such as `donald-trump`), and a `signed_after` / `signed_before` window, which differs from the publication window because signing precedes publication. These filters beside a `type` that leaves out `PRESDOCU`, or `significant` beside them or beside `type` of `PRESDOCU` alone, fail with `type_conflict`
- `citation` (`"89 FR 49102"`) with `citation_date` (the date its source note prints beside it) returns the documents printed on that page, in page order, volume 59 (1994) onward, narrowed by any other filter. A cite missing its date, or combined with the publication date window, fails with `citation_incomplete`; a volume before 59 or a date from another year fails with `citation_out_of_range`. When no document spans the page, the notice gives that day's page range
- `facet` returns counts by `agency`, `type`, `topic`, `monthly`, `quarterly` or `yearly`. Read `facets` for the buckets and `totalCount` for the document count. Categories can overlap or omit documents. Periods omit zeroes. This mode ignores paging and ordering, leaves `results` empty and returns `totalPages: 0`. Combining it with `citation` fails with `facet_with_citation`
- Each result carries `documentNumber`, `citation` / `startPage` / `endPage`, `agencies[].slug`, the printed `docketIds`, `regulationsGovDocketId` and `regulationsGovDocumentId`, `commentCount`, `commentCountCheckedAt`, `commentUrl`, `commentsCloseOn` with `commentPeriodOpen` (open through 11:59 PM Eastern on the close date), `regulationIdNumbers`, `significant` (null when no determination is recorded), `presidential` (`type`, `number`, `signingDate`, and `president`; null unless the document is a presidential document), and `cfrReferences` for the follow-up tools. Search and citation results include `dispositionNotes`, `corrections` and `correctionOf`. A missing disposition note leaves the document’s status unknown. The Federal Register can supply the check time and received count independently. Both can be null.
- `per_page` starts at 2, defaults to 20 and caps at 500. Ordinary searches can request pages 1 through `floor(10000 / applied per_page)`. Page 500 at 20 works. At 499 the last page is 20, covering 9,980 matches. A request beyond that window fails with `page_out_of_window`. To resume a walk previously clamped at 100, pass `per_page: 100`.
- Follow `nextPage` through `totalPages`. If the count reaches 10,000 (a lower bound) or exceeds the reachable rows, `truncated` and `cap` signal the limit. Narrow the publication dates to reach the remaining matches. A reversed publication, signing, or effective date window fails with `date_range_inverted`. A rejected filter returns `invalid_filter`

---

### `regulations_get_document` <sub>tool</sub>

- `document_number` in any form the Federal Register issues: `2024-07773` from 2010 on, older and correction numbers such as `98-1572`, `E9-25990`, or `C1-2009-30484`, and printed prefixes such as `FR Doc.`, `FR Doc. No.`, or `FR Doc No:`; `include_full_text` adds the plain-text body as one window of `max_chars` (default 64,000; above 200,000 serves 200,000 with a notice) starting at `offset`, and passing either of those implies it
- A published document takes precedence. If none exists, the tool checks public inspection. `prePublication: true` marks provisional text and a scheduled `publicationDate` (empty if unknown). Check `editorialNote` for withdrawal or delay. `filedAt`, `pdfUrl` and `numPages` can be null. Empty strings and lists in a filing can mean the publication metadata is unavailable
- Returns metadata plus the handles other tools take: the Regulations.gov `docketId` and `regulationsGovDocumentId`, the printed `docketIds`, `citation` / `startPage` / `endPage`, `commentCount`, `commentCountCheckedAt`, `commentUrl`, `commentPeriodOpen`, `significant`, `presidential` for a presidential document, and `cfrReferences`. With text, `fullTextLength` and `fullTextNextOffset` (present while text remains) page the body; a major final rule runs past a million characters
- Read `dispositionNotes` for later action on a document. Follow `corrections` to subsequent corrections or `correctionOf` back to the original. Each link carries its `url` and a `documentNumber` when identifiable. Pass that number as `document_number`. An empty `corrections` list means none were listed, while `null` means the list was unavailable
- `supportingDocumentsCount` is the upstream total (`null` when unknown), while `supportingDocuments` is the embedded list. A larger total produces a partial-list notice; follow the docket through `regulations_get_docket` with `document_types: ["Supporting & Related Material"]` to retrieve more (key required)
- Abstracts, action, dates and full text render GPO subscripts as `_x`, superscripts as `^x`, and bullets as `•`. Full-text offsets count the rendered text after removing NUL characters, with line breaks and indentation preserved

---

### `regulations_browse_cfr` <sub>tool</sub>

- Both CFR tools accept `as_of` or `as_of_date` in place of `date`. Send one spelling only. Versions mode ignores the snapshot date and filters by `changed_since` on the issue date
- `mode: "structure"` lists the 50 titles at the current index date. If you requested a different date, a notice gives the index date. Supply `title` for the top-level divisions at a particular `date`
- With `title`, filter by `subtitle`, `chapter` or `subchapter` to list parts and appendices outside parts in document order, with enclosing division labels. A division filter without `title` or alongside `part` fails with `invalid_division_scope`. With `title` and `part`, list sections and appendices within the part, with `subpart` and `subjectGroup`
- `mode: "search"` requires a full-text `query`. Narrow by `title`, `part` (requires `title`) or `date`. Search, versions and division or part listings accept `per_page` from 1, default 20, capped at 2,000. Title and top-level division lists return whole. To resume a walk previously clamped at 50, pass `per_page: 50`
- Versions mode takes `title` with `part` (and optionally `section`, written as `regulations_get_cfr_section` accepts it) or with `changed_since` (`YYYY-MM-DD`: versions published by an eCFR issue on or after it, across the whole title when no `part` is given); any other scope fails with `versions_scope_required`, and a `section` citing another title fails with `conflicting_title`. `versions[]` rows carry `cfrCite`, `heading`, `part`, `subpart`, `date`, `issueDate`, `substantive`, and `removed`, in eCFR's order (by identifier, oldest first within each), and `latestAmendmentDate` covers the whole filtered set. Pass a row's `date` as `date` to `regulations_get_cfr_section` to read that version: a row dated before 2017-01-01 reads at 2017-01-01, and a removed row's date reads nothing
- Search rows carry `cfrCite`, `heading`, `hierarchyPath`, and `excerpt`, one row per distinct cite. Search and version rows use `part: null` for appendices outside parts. Pass `title` and the full appendix identifier to `regulations_get_cfr_section`, omitting `part` in that case. `source` (`mirror` / `live`) and `sourceScope` name the corpus that answered and what it covers, and `countBasis` says whether `totalCount` counts `sections` or `section_versions`; live search reaches eCFR's first 10,000 hits only (`page_out_of_window` past them)

---

### `regulations_get_cfr_section` <sub>tool</sub>

- One section (`title` + `part` + `section`), a whole part (`section` omitted), or one appendix (`appendix`, verbatim as `regulations_browse_cfr` emits it, e.g. `Appendix A-1 to Part 50`). `section` also takes cites as people write them (`"61"`, `"§ 141.61"`, `"141.61(c)"`) and the `cfrCite` the server returns (`"40 CFR 141.61"`, `"14 CFR 241 § 25"`; a cite naming another title fails with `conflicting_title`), `part` takes `"Part 141"`, and `date` reads text from 2017-01-01 through the title's up-to-date date
- Text comes back as one `bodyText` window (`max_chars` default 64,000, above 200,000 serves 200,000 with a notice, from `offset`), paged by `bodyTextLength` and `bodyTextNextOffset`. A whole-part read adds `heading`, `authority`, `sourceNote`, `notes`, a `sections[]` index (each carrying its `offset` and any subpart/subject-group Authority or Source), and `appendices` without their text; `source` (`mirror` / `live`) reports provenance
- `hierarchyPath` runs from the title down to the location read; if eCFR cannot supply it, the read still answers with the cited levels (`Title 40 › Part 141 › § 141.61`) and `notice` says so. Any eCFR `<XREF>` pending-amendment markers on the location are relayed in `notice` across single-section, appendix, and whole-part reads (mirror-persisted). Current numeric-part reads (`date` omitted) also include optional `pendingRules` — published Federal Register final rules citing the part that take effect after `date` (part-level scope, capped at 100 with a notice; best-effort with a degradation `notice` on Federal Register failure)
- `corrections` identifies later eCFR corrections that apply to the served date and location. The text stays as served. For each reference, `errorOccurred` is inclusive and `errorCorrected` exclusive. Read the same location on `errorCorrected` to compare. Check `notice` for an incomplete lookup
- Superscripts read `^x` and subscripts `_x` (`3 × 10^−8`, `CO_{2}e`), footnote markers `[n]`, and diacritics and overlines are combining marks (`x̄`)

---

### `regulations_search_dockets` <sub>tool</sub> · key required

- Required full-text `search_term`, optionally narrowed by `agency_id` (Regulations.gov acronym such as `"FDA"` or `"EPA"`, uppercased; unknown acronyms return 0 dockets) and `docket_type` (`"Rulemaking"` or `"Nonrulemaking"`, omit or send `""` for both). `per_page` from 5 (default 25; above 250 serves 250 with a notice), `page` 1–40
- Returns `dockets[]` (`docketId`, `title`, `docketType`, `agencyId`, `lastModifiedDate`, and `highlightedContent` when a matching passage is available) in Regulations.gov relevance order, discovering citizen petitions and nonrulemaking dockets that never publish in the Federal Register alongside rulemaking dockets. `docketId` chains into `regulations_get_docket` and `regulations_find_comments`
- `totalPages` and `nextPage` page the results; `truncated` marks sets larger than the 40 pages Regulations.gov serves reach (40 × `per_page`, 10,000 at 250). Fails with `auth_required`, `rate_limited`, or `upstream_unavailable`

---

### `regulations_get_docket` <sub>tool</sub> · key required

- Exactly one of `docket_id` (list mode) or `document_id` (detail mode): neither fails with `target_required`, both with `multiple_targets`, and `search_term`, `subtype` or `document_types` beside `document_id` with `filter_requires_list_mode`. IDs are case-insensitive
- List mode takes `docket_id`, the Regulations.gov docket ID (e.g. `EPA-HQ-OAR-2025-0194`) — `regulationsGovDocketId` on a search or open-comments row, `docketId` from `regulations_get_document` or `regulations_search_dockets`, not a printed `docketIds` entry. `search_term` keeps the documents whose text matches, ranked by relevance instead of newest first; `document_types` filters to `Proposed Rule`, `Rule`, `Notice`, `Supporting & Related Material`, or `Other`, and combines with it; `per_page` from 5 (default 25; above 250 serves 250 with a notice), `page` 1–40
- List mode returns the docket's metadata, `documentCount`, and `documents[]`, each with a nullable `subtype`, an `objectId` for `regulations_find_comments`, a `frDocNum` back to `regulations_get_document`, and `commentPeriodOpen` as Regulations.gov reports it. `totalPages` and `nextPage` page the documents; Regulations.gov serves 40 pages, so `truncated` marks a docket larger than 40 × `per_page` (10,000 at 250)
- Use one case-sensitive `subtype` label from `subtypeCounts`. The counts reflect `search_term` and `document_types` before filtering by subtype. Unclassified documents can be missing from the buckets. Labels containing commas return `subtype_contains_comma` because Regulations.gov splits them. `search_term` can miss matches. Page through the docket without `subtype` or `search_term` and check each document’s subtype
- Detail mode takes `document_id` (`documentId` from a listing, or `regulationsGovDocumentId` from `regulations_get_document`) and returns one `document` with `fileFormats` (the main file's download URLs), `attachments` in upload order with withheld ones kept, `pageCount`, `abstract`, `subtype`, `commentEndDate`, `commentPeriodOpen`, `withdrawn`, `reasonWithdrawn`, and `restrictReasonType`. A document whose content is only in attachments, or that has no file at all, gets a notice saying so

---

### `regulations_find_comments` <sub>tool</sub> · key required

- Exactly one of `docket_id`, `document_object_id`, `fr_document_number`, or `comment_id`; list scopes take `per_page` from 5 (default 25; above 250 serves 250 with a notice) and `page` 1–40
- `document_object_id` takes an object ID (`0900006485883ec6`) or a document ID (`EPA-HQ-OW-2022-0114-0027`). `fr_document_number` accepts printed `FR Doc.` / `FR Doc No:` prefixes, resolves to the Regulations.gov document carrying that exact number, and answers `not_found` when none does. Docket, document, and comment IDs are case-insensitive
- A `docket_id` with zero matching comments is looked up: a docket Regulations.gov does not hold (a printed docket number such as `REG-101355-26`) answers `not_found`, and an existing docket answers an empty list with a notice
- Lists narrow by comment text with `search_term`, and each hit then carries `highlightedContent`, the matched passages. `posted_after` / `posted_before` set an inclusive posted-date window. A backwards window fails with `date_range_inverted`, and filters passed with `comment_id` fail with `filter_requires_list_mode`
- A missing `regulationsGovDocumentId` leaves coverage unknown. Try `fr_document_number` directly. For example, `05-23745` resolves to `FDA-1994-F-0027-0001`
- The heading and `mode` identify `list` or `detail`. Lists return comment summaries without body text. `comment_id` returns the body, submitter, agency-supplied `subtype` and `category` (`null` when absent), `receivedDate`, `postmarkDate`, `govAgency`, `govAgencyType`, `reasonWithdrawn`, `duplicateComments`, `abstract` (can report a mass-mail campaign count even when `duplicateComments` is 1), and `attachments` in upload order. `attachmentOnly: true` identifies attachments accompanied by an empty body or a recognized short cover note (including `"See attached file regarding Docket ID: ..."` cover lines); substantive inline text stays false. An attachment whose file is withheld stays in the list with empty `formats` and its `restrictReasonType` (e.g. `Copyrighted`).
- By default, lists show newest postings first. Follow `nextPage` through `totalPages`. The 40-page limit reaches 10,000 comments at 250 per page. If the list is `truncated`, restart with `cursor: "*"` to reach later results, even within one posting day
- Cursor mode sorts by modification time and document ID. Pass each `nextCursor` back as `cursor` with the same target, filters and applied page size. Omit `page`. Follow the cursor even on short or empty pages while it skips overlap. `totalCount` stays at the initial count. Edits during a walk can cause skips or repeats. If one timestamp fills a window and blocks progress, the response ends with `truncated` and an incomplete-coverage notice
- A malformed cursor, changed query or page above 1 returns `invalid_cursor`. Restart with `cursor: "*"`. If Regulations.gov rejects the cursor query or returns inconsistent boundary data, `cursor_unavailable` signals that the walk cannot continue safely

---

### `regulations_list_open_comments` <sub>tool</sub>

- Optional `query`, `type` (`PRORULE`, `RULE`, `NOTICE`; default `["PRORULE", "RULE"]`), `agencies` (slugs, exact catalog names, or acronyms, resolved as in `regulations_search_rules`), `closing_before` and `significant`. `per_page` starts at 1, defaults to 20 and caps at 1,500
- Rows sort by closing date, soonest first, and carry `commentsCloseOn`, `daysRemaining`, `documentNumber`, the printed `docketIds`, `regulationsGovDocketId` and `regulationsGovDocumentId`, `commentCount`, `commentCountCheckedAt`, `commentUrl`, `cfrReferences` and `significant`. `cfrReferences` lists affected CFR parts and excludes chapter-only references. A missing determination is `null` even on some rules. Filtering by either boolean excludes undetermined documents before paging and reports their count in the fetched window. `asOf` is today's date in Eastern time, so a document stays listed through its close day. `totalPages` and `nextPage` page the window; `truncated` means the Federal Register's 10,000-document limit was reached
- Keyless. `keyed` reports whether `REGULATIONS_GOV_API_KEY` is set, which `regulations_get_docket` and `regulations_find_comments` need to follow up on a row

---

### `regulations_list_public_inspection` <sub>tool</sub>

- Optional `date` (`YYYY-MM-DD`, omit for the current public-inspection list; federal business days from late 2011 onward), filtered locally by `query` (all words across title and agency names), `agencies` (slugs, exact catalog names, or acronyms resolved as in `regulations_search_rules`), `type` (`PRORULE` / `RULE` / `NOTICE` / `PRESDOCU`), and `special_filing` (`true` special, `false` regular). `per_page` starts at 1, defaults to 20 and caps at 1,500. `page` defaults to 1
- Returns `regularFilingsUpdatedAt`, `specialFilingsUpdatedAt`, and `results[]` (`documentNumber`, `title`, `type`, `agencies`, `filingType`, `editorialNote`, `filedAt`, `publicationDate`, `docketNumbers`, `pdfUrl`, `htmlUrl`, `numPages`), paged by `totalPages` and `nextPage`. `documentNumber` chains into `regulations_get_document` even before publication. Check `editorialNote` for a withdrawal before relying on the scheduled date
- With the agency catalog available, a department includes filings by all its sub-agencies. An unknown or ambiguous filter returns `invalid_filter`. When catalog resolution is disabled or unavailable, only direct slugs match. Check `notice` for incomplete coverage and unchecked values. A failed filings request returns `upstream_unavailable`

---

### `regulations://document/{documentNumber}` <sub>resource</sub>

- `documentNumber` in any Federal Register form (`2024-07773`, `98-1572`, `E9-25990`), including printed `FR Doc.` / `FR Doc No:` prefixes (percent-encoded URI segments are decoded via `decodeResourceParams: true`)
- `docketId`, `regulationsGovDocumentId`, the printed `docketIds`, `cfrReferences`, `citation`, `commentCount`, and `commentUrl` chain into the search, comment, and CFR tools
- The resource returns the metadata from `regulations_get_document`, including `prePublication`, `editorialNote`, `commentCountCheckedAt`, disposition notes and correction links. It omits the body and tool notices. Compare `supportingDocuments` with `supportingDocumentsCount` to spot a partial list. A null count leaves coverage unknown.

---

### `regulations://cfr/{title}/{part}/{section}` <sub>resource</sub>

- Sections only, at the current date and the tool's default 64,000-character window; the `part` and `section` segments resolve the way the tool resolves them (`"Part 141"`; `"61"`, `"§ 141.61"`, `"40 CFR 141.61"`, percent-encoded URI segments decoded)
- `source` (`mirror` / `live`) reports provenance, `corrections` lists applicable eCFR corrections when found, and `notice` reports incomplete correction checks, part/section rewrites, eCFR `<XREF>` pending-amendment markers, hierarchy fallback, and `pendingRules` degradation or >100 truncation. Numeric parts also include optional `pendingRules` (published FR final rules on the part taking effect after `date`, part-level scope). `bodyTextNextOffset` marks a section longer than the window; read the rest through `regulations_get_cfr_section` with `offset`

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

Federal Register / eCFR / Regulations.gov-specific:

- One workflow over three official sources: the agent calls regulatory verbs (`search_rules`, `get_cfr_section`, `find_comments`) rather than three API clients
- Follow a proposal through comments to a final rule and its codified text using the Regulations.gov IDs and affected CFR parts supplied by the Federal Register, when available
- Keyless core: the six Federal Register and eCFR tools need no key. `regulations_search_dockets`, `regulations_get_docket`, and `regulations_find_comments` need `REGULATIONS_GOV_API_KEY` (free at [api.data.gov/signup](https://api.data.gov/signup/), 1,000 requests/hour) and fail with `auth_required`, naming the variable and signup URL, when it is missing or rejected
- Locally mirrored codified CFR: the eCFR syncs into embedded SQLite + FTS5 for exact-cite reads and full-text search, and falls back to the live API for historical dates, whole parts, appendices, titles outside the mirror, and titles eCFR has re-issued since the mirror last synced them
- A 45-second budget per request, shared by every upstream call, retry, and backoff, so a stalled source answers with `upstream_unavailable` inside a client's timeout

Agent-friendly output:

- Provenance: `source: "mirror" | "live"` on every CFR read, plus a `sourceScope` line on search naming what the corpus covers
- Paging exposes `totalPages` and `nextPage` or, for comment walks, `nextCursor`. A page past the end of a nonempty result names the last page. Check `truncated` and `notice` before treating a result as complete
- Attachment-aware comments: `attachmentOnly` flags attachments accompanied by an empty body or a recognized cover note. Download URLs are included when available

## Getting started

Connect to the hosted instance:

```sh
claude mcp add --transport http federal-regulations-mcp-server https://federal-regulations.caseyjhand.com/mcp
```

Or run it locally:

```sh
claude mcp add federal-regulations-mcp-server -- npx -y @cyanheads/federal-regulations-mcp-server
```

For other clients, add this to your MCP configuration file:

```json
{
  "mcpServers": {
    "federal-regulations-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/federal-regulations-mcp-server"]
    }
  }
}
```

Set optional `REGULATIONS_GOV_API_KEY` to enable docket and comment tools; get a free key at [api.data.gov/signup](https://api.data.gov/signup/). The Federal Register and eCFR tools work without it. For Docker or a source build, see [Running the server](#running-the-server).

## Configuration

| Variable | Description | Default |
|:---|:---|:---|
| `REGULATIONS_GOV_API_KEY` | api.data.gov key for `regulations_search_dockets`, `regulations_get_docket`, and `regulations_find_comments`. | none |
| `FEDERAL_REGISTER_BASE_URL` | Federal Register API v1 base URL. | `https://www.federalregister.gov/api/v1` |
| `ECFR_BASE_URL` | eCFR API base URL. | `https://www.ecfr.gov/api` |
| `REGULATIONS_GOV_BASE_URL` | Regulations.gov API v4 base URL. | `https://api.regulations.gov/v4` |
| `ECFR_MIRROR_PATH` | Path to the eCFR SQLite mirror database. | `./data/ecfr-mirror.sqlite` |
| `ECFR_MIRROR_REFRESH_CRON` | Cron expression for an in-process mirror refresh (HTTP transport only), e.g. `0 4 * * 0`. Each run re-harvests every configured title in full. | none (no job) |
| `ECFR_MIRROR_TITLES` | Comma-separated CFR titles to mirror (e.g. `21,40`). Reads and searches outside the set, and all-titles searches, go to the live eCFR API. | all 50 titles |
| `REGULATIONS_NORMALIZE_INPUTS` | Normalize printed punctuation, identifier labels, filing lines and page citations before lookup. | `true` |
| `REGULATIONS_CLAMP_LIMITS` | Serve a `per_page` or `max_chars` above its ceiling at the ceiling, with a notice. `false` advertises the ceiling as a schema maximum and rejects a larger value instead. | `true` |
| `REGULATIONS_RESOLVE_AGENCIES` | Resolve agency names and acronyms to slugs and include sub-agencies in public-inspection filters. `false` skips the catalog and uses slugs only. | `true` |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | HTTP server port. | `3010` |
| `MCP_AUTH_MODE` | Authentication: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (`debug`, `info`, `warning`, `error`, etc.). | `info` |
| `STORAGE_PROVIDER_TYPE` | Storage backend: `in-memory`, `filesystem`, `supabase`, `cloudflare-kv/r2/d1`. | `in-memory` |
| `OTEL_ENABLED` | Enable [OpenTelemetry](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry). | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

See [`.env.example`](./.env.example) for the full list of optional overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

Requires [Bun v1.5.0](https://bun.sh/) or higher (or Node.js v24+).

```sh
git clone https://github.com/cyanheads/federal-regulations-mcp-server.git
cd federal-regulations-mcp-server && bun install
cp .env.example .env
```

- **Build and run:**

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:stdio
  # or
  bun run start:http
  ```

- **Build or refresh the eCFR mirror** (out of band and idempotent; the CFR tools use the live eCFR API until the first build completes):

  ```sh
  bun run mirror:init      # full build, resumable (scope with ECFR_MIRROR_TITLES)
  bun run mirror:refresh   # re-harvest every configured title against the latest eCFR issues
  bun run mirror:verify    # report row counts and the last-synced issue date
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck   # Lint, format, typecheck, security, changelog sync
  bun run test       # Vitest test suite
  ```

### Docker

```sh
docker run --rm -e REGULATIONS_GOV_API_KEY=your-key -p 3010:3010 ghcr.io/cyanheads/federal-regulations-mcp-server:latest
```

The Dockerfile defaults to HTTP transport, stateless session mode, and logs to `/var/log/federal-regulations-mcp-server`. Build the mirror inside a running container with `docker exec <container> bun run mirror:init`, and mount a volume over `/usr/src/app/data` so it survives recreation. OpenTelemetry peer dependencies are installed by default; build with `--build-arg OTEL_ENABLED=false` to omit them.

## Project structure

| Directory | Purpose |
|:---|:---|
| `src/index.ts` | `createApp()` entry point: registers tools and resources, inits the three services, and schedules the mirror refresh when `ECFR_MIRROR_REFRESH_CRON` is set. |
| `src/config` | Server-specific environment variable parsing and validation with Zod. |
| `src/mcp-server/tools` | Tool definitions (`*.tool.ts`), the nine `regulations_*` tools. |
| `src/mcp-server/resources` | Resource definitions (`*.resource.ts`), the document and CFR-section resources. |
| `src/services/federal-register` | Federal Register API v1 client (keyless). |
| `src/services/ecfr` | eCFR API client (keyless): versioner, structure, search, section XML parsing, and cite resolution. |
| `src/services/ecfr-mirror` | eCFR codified-text mirror (SQLite + FTS5) and the opt-in refresh job. |
| `src/services/regulations-gov` | Regulations.gov v4 client (`X-Api-Key`): dockets and comments. |
| `src/services` | Shared request budget, text windowing, character-reference decoding, and upstream-failure handling. |
| `scripts/ecfr-mirror-*.ts` | Out-of-band mirror lifecycle: `init`, `refresh`, `verify`. |
| `tests/` | Unit and integration tests mirroring `src/`. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for request-scoped logging, `ctx.state` for tenant-scoped storage
- Register new tools and resources via the barrels in `src/mcp-server/*/definitions/index.ts`
- Wrap external API calls: validate raw → normalize to the domain type → return the output schema; never fabricate missing upstream fields

## Data disclaimer

eCFR content is "authoritative but unofficial" per the Office of the Federal Register, not the official legal edition of the Code of Federal Regulations; verify against [govinfo.gov](https://www.govinfo.gov/app/collection/cfr) for legal research. This server is not affiliated with or endorsed by the Office of the Federal Register, the Government Publishing Office, or the General Services Administration.

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

Apache-2.0 — see [LICENSE](LICENSE) for details.
