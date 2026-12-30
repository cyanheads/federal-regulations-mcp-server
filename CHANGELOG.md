# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [0.9.0](changelog/0.9.x/0.9.0.md) — 2026-12-29 · ⚠️ Breaking

Federal Register searches accept seven more agency acronyms and hyphenated names. Federal Register and eCFR rate limits now report retry delays in seconds.

## [0.8.2](changelog/0.8.x/0.8.2.md) — 2026-12-23

Monthly Federal Register facets recover dropped final months and accept empty period responses, agency lookup adds five acronyms and ranks rejection suggestions by specific words, and seven tools accept common input aliases.

## [0.8.1](changelog/0.8.x/0.8.1.md) — 2026-12-22

Federal Register searches can count matches by category or period, and document lookups can retrieve provisional filings before publication.

## [0.8.0](changelog/0.8.x/0.8.0.md) — 2026-12-15 · ⚠️ Breaking

Comment cursors let you retrieve more than 10,000 Regulations.gov comments posted on the same day.

## [0.7.0](changelog/0.7.x/0.7.0.md) — 2026-12-05

Add Regulations.gov docket search and Federal Register public-inspection tools, CFR division part browsing, pending-rule and XREF amendment notices, and opt-in usage reports.

## [0.6.2](changelog/0.6.x/0.6.2.md) — 2026-11-13

Search by agency name or acronym and see the upstream total for supporting documents.

## [0.6.1](changelog/0.6.x/0.6.1.md) — 2026-10-29

Search executive orders and other presidential documents by number, president, and signing date, list a CFR section's amendment dates, search a docket's documents for file downloads, and clamp oversized page sizes instead of rejecting them.

## [0.6.0](changelog/0.6.x/0.6.0.md) — 2026-10-28

Publish a regulatory research guide over MCP, adopt mcp-ts-core 0.13.18, and repair desktop bundle packaging.

## [0.5.4](changelog/0.5.x/0.5.4.md) — 2026-10-25

Preserve upstream text and links in Markdown responses, and update mcp-ts-core to 0.13.16.

## [0.5.3](changelog/0.5.x/0.5.3.md) — 2026-10-08

mcp-ts-core 0.13.6 → 0.13.14: tool error results carry their request ID, upstream failure messages name the API by origin only, numeric strings and nulls are accepted for number and optional fields, the server.json HTTP entry starts the HTTP transport, and the Docker image installs dependencies on the build platform.

## [0.5.2](changelog/0.5.x/0.5.2.md) — 2026-09-25

eCFR text renders superscripts, subscripts, footnote markers, and diacritics; whole-part reads return the part's heading, Authority, Source, and notes; the cfrCite the server returns reads back as section input; and a mirrored title behind eCFR's latest issue is read live. Existing mirrors need a mirror:refresh.

## [0.5.1](changelog/0.5.x/0.5.1.md) — 2026-09-25

regulations_search_rules filters by CFR part, printed docket number, and RIN and resolves a CFR source-note cite to its document; Federal Register rows carry keyless Regulations.gov IDs, comment counts, and comment URLs, plus whether the comment period is open.

## [0.5.0](changelog/0.5.x/0.5.0.md) — 2026-09-25 · ⚠️ Breaking

regulations_find_comments gains text and posted-date filters and resolves documents by exact FR number or document ID; list tools share one paging contract to each upstream's real page ceiling; older FR document numbers are accepted.

## [0.4.0](changelog/0.4.x/0.4.0.md) — 2026-09-22 · ⚠️ Breaking

CFR section text is now a bounded, resumable window (breaking), structure mode lists a part's sections and appendices flattened, search collapses per-version repeats, and the mirror refresh cron actually runs.

## [0.3.0](changelog/0.3.x/0.3.0.md) — 2026-09-22 · ⚠️ Breaking

Agencies now expose Federal Register slugs (breaking), full text pages by offset, and the open-comment window covers final rules in true closing-date order.

## [0.2.5](changelog/0.2.x/0.2.5.md) — 2026-09-20

HTTP deployments now declare stateless session mode explicitly, and markdown table cells with a backslash render correctly.

## [0.2.4](changelog/0.2.x/0.2.4.md) — 2026-08-22

Plugin manifests now stay version-aligned with the package, and packaging checks block future drift.

## [0.2.3](changelog/0.2.x/0.2.3.md) — 2026-08-22 · ⚠️ Breaking

Request budgets and SDK v2 update keep upstream failures actionable within client timeouts; strict tool inputs and structured error schemas are now breaking client-visible behavior.

## [0.2.2](changelog/0.2.x/0.2.2.md) — 2026-08-09

Connect-level failures, rejected Regulations.gov keys, and 500/501 responses across all three upstream services now classify and retry as their declared upstream_unavailable/auth_required/rate_limited reasons instead of a bare InternalError, and the eCFR mirror sync no longer throws on a mid-sync upstream failure.

## [0.2.1](changelog/0.2.x/0.2.1.md) — 2026-08-10

Declared not_found/upstream_unavailable/title_not_found reasons now reach callers on every tool and resource, the eCFR mirror guards against ingesting truncated title documents, CFR body text carries source citations and figure references (mirror re-ingest required), and scripts/ plus tests/ are now typechecked.

## [0.2.0](changelog/0.2.x/0.2.0.md) — 2026-08-10 · ⚠️ Breaking

regulations_get_cfr_section reads CFR appendices by verbatim identifier, with appendix handles surfaced from regulations_browse_cfr; the eCFR mirror now files dotless-numbered sections under their correct part and versions its ingest so stale rows fall back to live eCFR.

## [0.1.4](changelog/0.1.x/0.1.4.md) — 2026-08-09

regulations_find_comments rejects multiple targeting parameters and Regulations.gov invalid-ID 400s map to not_found; regulations_browse_cfr search mode gains a part filter and live search hits name the part in hierarchyPath.

## [0.1.3](changelog/0.1.x/0.1.3.md) — 2026-08-09

regulations_browse_cfr search fixes (title filter, date, partial-mirror scoping) plus mcp-ts-core ^0.10.9 → ^0.11.1 and dependency-hygiene overrides that clear 20 audit advisories.

## [0.1.2](changelog/0.1.x/0.1.2.md) — 2026-06-20

mcp-ts-core ^0.10.6 → ^0.10.9 — ctx.content media collector, sharper Canvas SQL gate errors, fresh-scaffold devcheck guards, plus a new dependency-specifier devcheck step.

## [0.1.1](changelog/0.1.x/0.1.1.md) — 2026-06-15

Public hosted endpoint at federal-regulations.caseyjhand.com/mcp

## [0.1.0](changelog/0.1.x/0.1.0.md) — 2026-06-13

Initial release — 7 tools and 2 resources over the Federal Register, eCFR (locally mirrored), and Regulations.gov, with cross-source rule tracing.
