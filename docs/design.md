# federal-regulations-mcp-server — Design

This server connects three official sources of US federal regulatory information. The **Federal Register** publishes proposed and final rules, notices and presidential documents. The **eCFR** supplies current and historical codified text. Both work without a key. **Regulations.gov** v4 supplies dockets and public comments with an API key.

---

## MCP Surface

### Tools

| Name | Description | Key Inputs | Source · Auth | Annotations |
|:-----|:------------|:-----------|:--------------|:------------|
| `regulations_search_rules` | Search the Federal Register for proposed rules, final rules, notices, and presidential documents — filter by agency, document type, date range, topic, CFR part, printed docket number, RIN, EO 12866 significance, effective date, and for presidential documents the executive order number, subtype, president, and signing date, ranked by relevance or date; or resolve a page cite to its documents. Facets count documents by category or period. Results include disposition notes and correction links. | `query`, `type`, `agencies`, `published_after`, `published_before`, `cfr_title`, `cfr_part`, `docket_id`, `rin`, `citation`, `citation_date`, `significant`, `effective_after`, `effective_before`, `executive_order_number`, `presidential_document_type`, `president`, `signed_after`, `signed_before`, `facet`, `order`, `per_page`, `page` | Federal Register · keyless | `readOnlyHint`, `openWorldHint` |
| `regulations_get_document` | Fetch one published document or public-inspection filing by FR number with metadata, agencies, RIN, effective/comment dates, EO 12866 significance, presidential-document identifiers, disposition notes, correction links, the cross-source handles (docket ID, affected CFR parts) that chain into the comment and codified-text tools, and on request a bounded, resumable window of the plain-text body. | `document_number`, `include_full_text`, `offset`, `max_chars` | Federal Register · keyless | `readOnlyHint`, `idempotentHint` |
| `regulations_browse_cfr` | List the CFR titles, a title's top-level divisions, a division's parts and standalone appendices (`subtitle`/`chapter`/`subchapter`, flattened and paged), or every section and appendix in a part (flattened, paged) to discover what exists before fetching section text, full-text-search the codified CFR for sections matching a phrase, one row per distinct cite, or list the dates a part's or one section's text changed (`versions`). | `mode`, `title`, `subtitle`, `chapter`, `subchapter`, `part`, `section`, `query`, `date`, `changed_since`, `page`, `per_page` | eCFR · keyless | `readOnlyHint`, `openWorldHint` |
| `regulations_get_cfr_section` | Read the codified text at a CFR location via eCFR — a section, a whole part, or an appendix — current or as of a past date, as one bounded, resumable window of text, relaying `<XREF>` pending-amendment markers in `notice` and listing upcoming part-level Federal Register final rules in `pendingRules` on current numeric-part reads. "What does 40 CFR 50.1 say today / as of 2019-01-01?" | `title`, `part`, `section`, `appendix`, `date`, `offset`, `max_chars` | eCFR · keyless | `readOnlyHint`, `idempotentHint` |
| `regulations_search_dockets` | Search Regulations.gov dockets by full-text term, agency acronym, and docket type (`Rulemaking` or `Nonrulemaking`), discovering citizen petitions and nonrulemaking dockets absent from the Federal Register alongside rulemaking dockets. | `search_term`, `agency_id`, `docket_type`, `per_page`, `page` | Regulations.gov · **key required** | `readOnlyHint`, `openWorldHint` |
| `regulations_get_docket` | Pull a rulemaking docket from Regulations.gov by docket ID (e.g. `EPA-HQ-OAR-2025-0194`): docket metadata plus the documents filed in it (NPRM, final rule, supporting materials), searchable by text, document type and subtype; or read one document by ID for its file download URLs and attachments. | `docket_id`, `document_id`, `search_term`, `document_types`, `subtype`, `per_page`, `page` | Regulations.gov · **key required** | `readOnlyHint`, `idempotentHint` |
| `regulations_find_comments` | Fetch public comments on a Federal Register document or a docket from Regulations.gov, resolving comment bodies and flagging when the substance lives in an attachment. The unique corpus — what citizens and organizations actually submitted. | `docket_id`, `document_object_id`, `fr_document_number`, `comment_id`, `search_term`, `posted_after`, `posted_before`, `cursor`, `per_page`, `page` | Regulations.gov · **key required** | `readOnlyHint`, `openWorldHint` |
| `regulations_list_open_comments` | Tracking tool: documents currently open for public comment — proposed rules and comment-requesting final rules by default, notices on request — soonest closing first, filterable by agency, topic and significance. "What can I still weigh in on?" Federal Register's open-comment window is the spine; each row carries the Regulations.gov IDs, comment count, and comment URL the FR embeds. | `query`, `type`, `agencies`, `closing_before`, `significant`, `per_page`, `page` | Federal Register · keyless | `readOnlyHint`, `openWorldHint` |
| `regulations_list_public_inspection` | List Federal Register documents filed for public inspection before formal publication (current or a historical federal business day), filtered and paged locally by query, agency, document type, and regular vs. special filing. | `date`, `query`, `agencies`, `type`, `special_filing`, `per_page`, `page` | Federal Register · keyless | `readOnlyHint`, `openWorldHint` |

9 tools. Tools 1–4 and 8–9 work with **no key** (keyless core); tools 5–7 (`search_dockets`, `get_docket`, `find_comments`) require `REGULATIONS_GOV_API_KEY` and fail with an actionable `auth_required` contract error when it is absent. Tool 8 runs keyless on the Federal Register, comment counts included — they are embedded in the Federal Register documents.

### Resources

| URI Template | Description | Pagination |
|:-------------|:------------|:-----------|
| `regulations://document/{documentNumber}` | Metadata from `regulations_get_document`, including filing status, editorial notes, disposition notes, correction links and cross-source handles. Omits full text and tool notices. Accepts printed `FR Doc.` prefixes. Stable-URI context injection. | No |
| `regulations://cfr/{title}/{part}/{section}` | Codified text of a current CFR section (same payload as `regulations_get_cfr_section` at the current date and its default window; the section resolves the same way, relaying eCFR corrections, `<XREF>` pending-amendment markers in `notice` and `pendingRules` on numeric parts). | No |

Both resources mirror a tool's `get` output for clients that support injectable context; every datum is reachable through the tool surface, so tool-only clients lose nothing. `createApp({ decodeResourceParams: true })` percent-decodes URI template variables once before `params` schema validation, so encoded values such as `FR%20Doc.%202024-07773` and `%C2%A7%20141.61` arrive decoded without per-resource decoding helpers. Each declares the reasons its own path can raise — `not_found` and `upstream_unavailable` (plus `conflicting_title` on the CFR resource) — with hints scoped to what a URI template can address (the CFR-section hint names sections and drops the tool's appendix clause, since an appendix identifier is prose and has no path segment). Both share their tool's service call, so declaring nothing would emit the service's reason with no hint behind it. Resource failures arrive at the JSON-RPC level (`error.data.reason`) rather than inside a result envelope.

### Prompts

None in v1. The workflows (trace a rule end-to-end, summarize a comment corpus) are better served by the cross-source tool chain than by a static template; revisit a `regulations_rulemaking_trace` prompt if a recurring framing emerges.

---

## Overview

**federal-regulations-mcp-server** is the missing third pillar of US primary law for the fleet. Case law (`courtlistener`) and statutes (`congressgov` / `openstates`) are covered; the regulatory/administrative layer — where agencies turn statutes into binding rules — was not. Agencies issue far more law by volume than Congress; this closes that gap.

The service layer selects the API behind each tool. `regulations_get_document` returns the Regulations.gov docket and document IDs and the affected CFR parts when the Federal Register supplies them. Use those IDs to look up the docket or comments and those parts to find the codified text. Some documents have neither.

**Audience:** regulatory and compliance analysts, policy researchers, lawyers, journalists, lobbyists, and agents answering "what is agency X proposing on topic Y," "what does the current CFR say," "what did the public comment on this rule," and "trace this rule from proposal → comments → final → codified text."

**Composes with** `congressgov` (the statute a rule implements), `courtlistener` (a rule challenged or construed in court), and `usaspending` (the programs and dollars a rule touches).

---

## Requirements

- **Three sources, three auth states.** Federal Register (keyless), eCFR (keyless), Regulations.gov v4 (free `api.data.gov` key via the `X-Api-Key` header). The keyless core (FR + eCFR, tools 1–4 + 8–9) is a complete, hostable product on its own; the Regulations.gov leg (docket search + dockets + comments) layers on top.
- **Single shared `api.data.gov` key** for the Regulations.gov leg — same hosting pattern as `congressgov`/`census`, not per-user. Stays hostable. 1,000 requests/hour per key.
- **Keyless tools never require the key.** The three keyed tools (`search_dockets`, `get_docket`, `find_comments`) must detect a missing key and return an actionable `auth_required` error naming the env var and the signup URL — not a generic 401 passthrough or a silent empty result. `list_open_comments` needs no key: the comment counts and Regulations.gov IDs it shows are embedded in the Federal Register documents, and `keyed` only says whether the Regulations.gov tools can follow up.
- **eCFR codified full text is mirrored, not paginated live** (see Services → eCFR mirror). The Federal Register search/document data and the Regulations.gov docket/comment data stay live — they are volatile (the FR publishes daily; comments arrive continuously) and, for Regulations.gov, key-rate-limited.
- **Pagination limits are explicit.** Federal Register searches can reach whole pages within 10,000 items. Regulations.gov serves 40 pages per query. Comment retrieval can continue across queries with a cursor. A past-end notice distinguishes an exhausted result from a query with no matches.
- **Comment bodies can be attachment-only.** An empty body or a recognized short cover note accompanied by attachments is flagged so the agent knows to read the files. Substantive inline text stays intact, and a false flag does not establish that the attachments add no evidence.
- **No DataCanvas.** Comment corpora are text (retrieval/summarization, not SQL aggregation); rule lists are a discovery surface (search → open a rule). Results return inline with honest truncation. (Confirmed by the 2026-05-31 DataCanvas-fit audit.)
- **No `govinfo`.** GPO ships its own official GovInfo MCP server for the broad CFR/USCODE catalog. This server stays focused on the *regulatory workflow* — rulemaking, comments, and point-in-time CFR — which the GPO catalog wrapper does not center on.
- Read-only throughout. No write operations (Regulations.gov comment *submission* requires a separate authenticated flow and is deliberately excluded).
- Display identity is the hyphenated machine name `federal-regulations-mcp-server` on every surface (`createApp` `title`, manifest `display_name`) — never Title Case. Already set correctly in `src/index.ts`.

---

## Services

| Service | Wraps | Auth | Used By |
|:--------|:------|:-----|:--------|
| `FederalRegisterService` | Federal Register API v1 (`federalregister.gov/api/v1`) | none | `search_rules`, `get_document`, `list_open_comments`, `list_public_inspection`, plus `get_cfr_section` / `cfr-section` resource (`pendingRules`) |
| `EcfrService` | eCFR API (`ecfr.gov/api`) — versioner + search + admin | none | `browse_cfr`, `get_cfr_section`, eCFR mirror sync |
| `RegulationsGovService` | Regulations.gov API v4 (`api.regulations.gov/v4`) | `X-Api-Key` | `search_dockets`, `get_docket`, `find_comments` |

Each source is its own service with independent base URL, auth, retry, and rate-limit handling. Tools compose across services internally; the agent never sees the service boundary. Init/accessor pattern (`getFederalRegisterService()` etc.), constructed in `setup()`.

**Resilience (all three):** every service method runs its full fetch+parse pipeline through `runUpstream` (`src/services/upstream-failure.ts`), which arms a deadline for each attempt, wraps them in `withRetry` from `@cyanheads/mcp-ts-core/utils`, and draws all of it down the request's shared budget (below). Backoff calibration: 200–500ms base for FR/eCFR (ephemeral failures), 1–2s for Regulations.gov (rate-limited — honor `Retry-After` on 429). FR and eCFR fetch through `fetchWithTimeout`, which maps a non-OK status to a code and a failed connection to `ServiceUnavailable`; Regulations.gov branches on `response.status` itself and wraps its raw call in `fetchUpstream` for the same connection-level classification. Every leg then re-codes the 500 and 501 that mapping calls `InternalError`, so the whole 5xx range retries and answers alike, and Regulations.gov's 429 opts out of retry through the call's own `isTransient` predicate rather than a wire-visible flag. The response handler detects HTML error pages (FR and eCFR both serve HTML error pages on some failures) and throws transient errors rather than `SerializationError`. eCFR section text is XML — the service parses `<DIV*>`/`<HEAD>`/`<P>` into structured text + headings.

**Character references decode through one module.** `src/services/character-references.ts` serves the Regulations.gov comment bodies and search snippets, both eCFR extractors (versioner XML and structure/search labels), and the Federal Register body's numeric references. A named reference resolves through the `entities` package's strict (semicolon-required) decoder, so every name in the HTML standard decodes and an unknown one — including an inherited object property such as `&constructor;` — stays as written. A numeric reference decodes only when it names a Unicode scalar value; 0, a surrogate, or anything past U+10FFFF stays as written instead of producing a NUL, a lone surrogate, or a `RangeError`. Tags are stripped first and the decode is one pass, so `&lt;b&gt;` reads as the text `<b>` and `&amp;lt;` decodes once. The Federal Register body keeps its five XML names (`amp`, `apos`, `gt`, `lt`, `quot`) and leaves `&nbsp;`/`&copy;` as written. *Decision:* hand-kept name tables were replaced rather than extended, because each missed a name somewhere (comment bodies rendered `&bull;` literally) and the plain-object lookups resolved inherited property names to function source. Measured over 12 live parts from 12 titles (8,675 sections and appendices, ~115 MB of XML) and 451,000 structure and search strings, the eCFR extractors' text did not change, so the mirror's `INGEST_VERSION` stayed put.

**No response on this surface goes through a framework parser, and none may.** Every JSON body is read with `JSON.parse` and every XML body with the scanner in `src/services/ecfr/xml.ts`. That is not incidental: `@cyanheads/mcp-ts-core`'s `jsonParser`/`xmlParser` bound their input at 1 MiB of text, and the documents here run three to five orders of magnitude past it — a whole title's XML is ~157 MB, and even a single title's structure JSON is ~9 MB. Both would be rejected outright. A `maxBytes` override exists, but sizing one to the largest CFR title is picking a number against a corpus that grows, so the parsers stay unused rather than raised. Swapping either read onto a framework parser breaks the biggest titles first and the small ones never, which is the shape of failure a smoke test misses.

### One budget per request, not one deadline per attempt

A per-attempt deadline does not bound a tool call, and bounding the wrong thing is what let a hung upstream run past the point where any answer was still useful. Attempts multiply — four of them at 15s each, plus backoff, is already past a client's timeout — and so do the calls a tool makes: `get_cfr_section` reads the issue date, then the text, then the hierarchy, each with a retry loop of its own, so its worst case was the sum of three retry budgets. Measured against a local origin that accepts connections and never answers, that was 62s for the Federal Register tools, 83s for the eCFR ones on a hung JSON leg and 243s on a hung XML leg, and unbounded on the Regulations.gov leg, which carried no deadline at all.

The ceiling those have to fit under is the client's request timeout. The MCP TypeScript SDK's `DEFAULT_REQUEST_TIMEOUT_MSEC` is 60s, and neither this server nor `@cyanheads/mcp-ts-core` overrides it, so 60s is what a default client waits before giving up with nothing on the wire.

So the clock belongs to the *request*, not to the attempt or the call. `requestBudget(ctx)` (`src/services/request-budget.ts`) starts a 45-second budget at a request's first upstream call and hands the same one to every service, call, attempt, and backoff that follows — keyed on the handler `Context`, the one object all of them already share. Each attempt is armed with the shorter of its leg's own deadline and what the budget has left, and the budget's signal drives the retry loop, so a spent budget both ends the loop and cuts short a backoff already sleeping. Decisions inside that:

- **45 seconds, as a constant, not an env var.** The number that matters is the client's timeout, which the server cannot see; 45s leaves room under the only value specified anywhere for the transport and the client's own overhead. An env var would add a knob to `server.json` and `manifest.json` for a value no deployment has a better basis to pick.
- **A deadline is not a cancellation, and the two answer differently.** The attempt signal composes the caller's own, so both abort the same fetch, and they are told apart by identity — the attempt's own abort reason, and `ctx.signal` — never by the rejection's text, which differs per runtime. A deadline is the upstream failing to respond, so it leaves as a `Timeout` that `withUpstreamReason` stamps `upstream_unavailable`. A caller abort has nothing to recover and nothing to advertise, so it passes through with whatever classification the layer that caught it gave it (the table below).
- **Reading the body is inside the deadline.** `fetchWithTimeout` clears its own timer once headers arrive (cyanheads/mcp-ts-core#341), so a peer that answers and then stalls the stream was unbounded on every leg. The attempt signal covers the fetch and the `.text()`/`.json()` after it, which is also why it keeps working if the framework's own deadline later grows to cover the body.
- **Ingest is not a request.** The mirror's sync claims its context for `ingestBudget` where the context is built, so the whole run stays unbounded — not only the whole-title read that asks for the 10-minute deadline outright, but the titles list its title loop is built from, which goes through the ordinary JSON helper. It runs from the `mirror:init`/`mirror:refresh` CLI or the opt-in refresh cron against ~150 MB payloads, with no client waiting on the answer and nothing to gain from cutting it short.

Measured the same way afterwards, every tool on all three services answers `upstream_unavailable` at 45s, having made two to four attempts first — each leg's 15–20s attempt deadline fits inside the budget more than once, so a hung peer is still retried, which is what a deadline is for. A slow *success* is untouched: a peer answering in 14s still answers in 14s, and a two-call tool in 28s.

### Error contracts — what carries a reason, and what does not

Each definition's `errors[]` is its advertised failure surface: a caller switches on `data.reason` to decide what to do next, and reads `data.recovery.hint` (mirrored into `content[]` as a `Recovery:` line) to know what that is. A declared reason nothing raises is worse than no entry at all — the tool advertises a signal the caller waits for and never gets, leaving it to parse message text.

**Every reason declared on this surface is raised, and it is attached wherever the failure is first known.** Two places qualify, covering different failures:

- **The handler**, via `ctx.fail(reason, …)` — for anything decided from the inputs, or from a value a service returned: `conflicting_target`, `conflicting_title`, `location_required`, `target_required`, `multiple_targets`, `query_required`, `title_required_for_part`, `invalid_division_scope`, `versions_scope_required`, `type_conflict`, `facet_with_citation`, `subtype_contains_comma`, the `auth_required` its `hasKey()` gate raises, `date_out_of_range` on the read tool, the `not_found` a service reports by returning `null` (`getSectionText`, `getAppendixText`, `resolveFrDocument`), the `not_found` for a `find_comments` ID shaped like no Regulations.gov ID, and `filter_requires_list_mode` / `date_range_inverted` on the list filters.
- **The service**, by putting `reason` in the thrown error's `data` — for anything decided from an upstream response, which no handler sees. The handler factory fills the calling definition's declared `recovery` for that reason, so one service throw carries each tool's own hint, and adds nothing where the caller declares none. This is how `rate_limited`, the `auth_required` a rejected key produces, the Regulations.gov `not_found` (404, and the 400 that reports an unparseable ID), the search `date_out_of_range`, `title_not_found`, the Federal Register `not_found`, and `upstream_unavailable` reach the wire.

**`auth_required` is the one reason both places raise, because the failure has two shapes.** The `hasKey()` gate names a key that was never configured; a key that *is* configured and rejected by Regulations.gov is the same problem one step further on, and the declared recovery — set a working key — is the answer to both. Only the gate used to say so: a rejected key came back as a bare `Forbidden` with nothing to switch on, for exactly the case the recovery was written for. api.data.gov answers a key it will not accept with 403 (`API_KEY_INVALID`, and `API_KEY_MISSING` for a request carrying none) and reserves 401 for the same class, so the service raises the reason on either status, as `Unauthorized` — the code both tools declare `auth_required` against, not the `Forbidden` a 403 maps to. That is the same trade `withUpstreamReason` makes for a `Timeout`: a contract naming a code the wire contradicts is the defect, and the status it lost survives in the message, which is also the only thing separating the two shapes. The upstream body is deliberately *not* captured on this branch — a rejected-credential response is the one place an upstream tends to echo what it was sent.

**`rate_limited` says what to do and how long to wait.** The reason reached the wire from the start; the hint did not, so a caller got a bare "rate limit hit" while the tool's declared recovery sat unread in the definition. It now carries the declared hint like every sibling branch; when the upstream sent a `Retry-After`, the throw sets the hint itself (`ctx.recoveryFor('rate_limited')` with the wait appended), because the fill would carry the declared text alone: the header already reaches the JSON surface as `data.retryAfter`, but a client reading `content[]` sees the `Recovery:` line and nothing else, so the number has to be in it. What the throw no longer carries is `data.retryable: false`. That flag is `withRetry`'s opt-out *and* the client's own backoff hint, and both tools declare this failure retryable — so the decision not to retry-storm a spent shared key moved to the call's `isTransient` predicate (`retryTransportOnly`), where it steers the retry loop without telling the caller the opposite of the contract.

**`upstream_unavailable` is stamped on the way out of a service, not raised by a handler.** The failure it names is produced below every handler — a 5xx, a network error, or a missed deadline is classified inside the fetch call, and `withRetry` exhausts its attempts and re-wraps before the error surfaces — so nothing on that path knows the calling tool's contract, and the answer used to reach the caller with the right code and a null `reason`, for exactly the failure most worth retrying. Every service fetch helper therefore passes its retry pipeline through `withUpstreamReason` (`src/services/upstream-failure.ts`), which stamps the reason and the caller's own hint onto a transport failure and passes everything else through untouched.

Two decisions inside that helper:

- **Only `ServiceUnavailable` and `Timeout` count as transport failures.** A 404, a 400, a 401, or a 429 is an answer, and each already carries a reason of its own that must not be overwritten. This is also what keeps a genuine 5xx from reading as "no such location": `getSectionText` reports a missing cite by returning `null`, and only ever does so for a versioner 404 or a zero-section parse, so a 503 stays a 503 and never surfaces as `not_found`.
- **A `Timeout` is re-coded to `ServiceUnavailable` when the reason is stamped.** The reason is declared against one code on every definition that carries it, and a contract naming a code the wire contradicts is worse than one that loses the split between "did not answer in time" and "answered 503". That split survives in the message — built from the deadline that was missed — and in the `cause` chain.

**The stamp needs something to stamp, and one service has to raise it itself.** Federal Register and eCFR call `fetchWithTimeout`, which raises a `ServiceUnavailable` for a request that never produced a response, so `withUpstreamReason` finds a transport failure already classified. Regulations.gov cannot use that helper: it branches on `response.status` — reading the body of a 400 to tell an unparseable ID from a malformed filter, and reading the `Retry-After` off a 429 — and `fetchWithTimeout` throws every non-2xx before the caller sees the `Response` (its `expectedStatuses` option only lowers the log severity of that throw, it does not hand the response back). Its request therefore goes through `fetchUpstream`, the other half of `upstream-failure.ts`: a thin wrapper that keeps the raw call and its branches, and converts a rejection from the fetch itself into the same `ServiceUnavailable`. Without it, a DNS failure or a refused connection reached the caller as a bare `InternalError` with no reason — the branches never ran, because no `Response` existed for them to read.

The wrapper classifies by **position, not by message**. Reaching its catch means no response was ever produced, which is the condition the reason names; matching the text would be a rule per runtime, since Bun answers both a refused connection and an unresolvable host with the one message "Unable to connect. Is the computer able to access the url?" and no `cause` at all, while Node says "fetch failed" and keeps the syscall detail a level below that — neither putting `ECONNREFUSED`/`ENOTFOUND` where the framework's patterns for them look. What the wrapper does not add is a deadline, and for a while nothing else did either: this leg was bounded by `ctx.signal` alone, so an upstream that accepted the connection and then said nothing held the request open for as long as it pleased, once per retry. `runUpstream` supplies the deadline the status branching ruled out, as a signal composed into the request rather than a helper that consumes the response — every branch above still reads a live `Response`. An abort is the one rejection the wrapper re-throws untouched, which is what an attempt deadline needs it to do: the layer that armed the deadline is the one that can tell its own expiry from the caller ending its own request, and the table below records the latter as carrying no reason rather than as an unreachable upstream.

**Not every 5xx arrives as a transport failure, so two of them are re-coded.** Both HTTP helpers map 500 and 501 to `InternalError` and the rest of the range to `ServiceUnavailable`. That split is right for a status→code map — "the server has a bug" is not "the server is down" — but every definition here declares `upstream_unavailable` for *a 5xx*, so the commonest status an upstream actually serves contradicted the contract it was declared under: `InternalError` on the wire, no reason, no hint, and no retry, sitting beside a 502 that answered `upstream_unavailable` and was retried three times. `rethrowTransportFailure` (`upstream-failure.ts`) re-raises those as `ServiceUnavailable`, and every fetch helper on all three services routes its call through it. It is keyed on **`data.status`, not on the code or the message**: only the two helpers that read a real `Response` set that field, so a caller abort (an `InternalError` carrying `errorSource: 'FetchAborted'` and no status) and a programmer error (no `data` at all) cannot reach the branch — which is the point, since both are `InternalError` too and neither is an unreachable upstream. It runs *inside* the retry loop, so the re-coded 500 is retried on the same terms as the 503 it now matches.

**Errors outside the fetch wrapper carry their own reasons.** `withUpstreamReason` sees only what the retry pipeline throws.

- **eCFR** needs a valid `meta.date` for the title index and current live search. Without one `datedTitles()` raises `upstream_unavailable`. Named titles use their own bounds. An absent version count or a missing part needed for a section citation also raises `upstream_unavailable`.
- **The Federal Register document-body leg** (`include_full_text`) fetches a URL the API just published in the document's own metadata. Every status it answers with is a transport failure, because the document number was already resolved by the fetch before it — so no status here names a caller mistake. Left to the status→code map, a 404 on that URL reached the caller as `NotFound` with no reason, which reads as "no such FR document" on a tool whose only declared `not_found` means exactly that.

**What deliberately carries no reason**, because no declared entry describes it and inventing one would advertise a signal with no meaning:

| Failure | Code on the wire | Why it stays undeclared |
|:--------|:-----------------|:------------------------|
| Input rejected by the Zod schema — a title outside 1–50, a malformed FR document number, a date that is not ISO 8601, a `per_page` or `max_chars` below its floor or fractional | `InvalidParams` | Rejected at the schema boundary before any handler runs, and the validation error already names the field. A `per_page` or `max_chars` above its ceiling is not among them while clamping is on: it is served at the ceiling with a notice (Design Decisions). |
| A response body that is neither valid JSON nor a recognizable HTML error page | `ValidationError` | A parse failure, not an unreachable upstream — a baseline code, free to bubble. |
| Caller cancellation via `ctx.signal` | `RequestCancelled` (-32011) on every leg | The caller ended the request; there is nothing to recover. The framework's handler factories settle any throw raised after the request's signal fired as `RequestCancelled`, whatever the leg threw. That is not what a *deadline* answers, which is the distinction `runUpstream` keeps: an expiry the caller did not ask for is an upstream that failed to respond, and leaves as `upstream_unavailable`. |
| A 404 from an eCFR endpoint that always exists (`titles.json`, `ancestry`) | `NotFound`, or absorbed | A 404 is translated only where it can mean "no such record" — the versioner `full` and `structure` routes, and the Regulations.gov single-resource routes. `ancestry` decorates a read whose text is already in hand, so any failure of it — a 404 included, since the read just proved the location exists — keeps the read: `hierarchyPath` falls back to the cited levels (`Title 40 › Part 141 › § 141.61`) and `notice` says the rest are missing. One attempt, no retry, 8 s (or the budget's remainder). A caller cancellation propagates. |
| A 4xx rejecting a request this server built, not one the caller described — an eCFR search rejection naming a field other than `date`, an ordinary Regulations.gov 400 other than `Invalid ID:` or a rejected comment cursor query, any other 4xx on a route with no lookup semantics | `InvalidParams` / `InvalidRequest` | The upstream is faulting a query the handler assembled, so there is no input the caller can change; the rejection text it sent is the useful part and rides the message. A reason here would advertise a recovery that does not exist. |

`tests/tools/error-contracts.test.ts` holds the invariant: it drives the real services against a fetch harness and asserts on `structuredContent.error.data.reason` and the `Recovery:` line, so a reason that stops reaching the wire fails a test instead of going quiet. Each row is a wire assertion, not a branch assertion — a test that reached into the handler would pass while the answer stayed blank, which is the shape every defect above took.

### eCFR mirror (MirrorService — T2)

The codified CFR is large (~50 titles, hundreds of MB of XML; Title 40 alone is ~157 MB) but changes far less often than it is queried. It is mirrored once into an embedded SQLite + FTS5 index and queried as the primary path for section lookup and CFR full-text search, rather than paginating the live eCFR versioner per request.

**Backend split (note for later phases):** build-time ingest uses **`better-sqlite3`** (the framework's optional peer dep, already resolvable — `@cyanheads/mcp-ts-core` declares `better-sqlite3@^12` as an optional peer); runtime reads go through Bun's built-in **`bun:sqlite`**. This has two downstream implications to carry into hosting/packaging phases: (1) Docker builds run `--ignore-scripts` so `better-sqlite3`'s native build must be handled deliberately (or the init runs on a Bun base image where `bun:sqlite` covers reads and `better-sqlite3` is dev-only for the ingest CLI); (2) the mirror DB file and any `better-sqlite3` native artifacts are excluded from the `.mcpb` bundle via `.mcpbignore`.

**Schema** (via `defineMirror` / `sqliteMirrorStore`):

```ts
sqliteMirrorStore({
  path: config.mirrorPath,
  primaryKey: 'id',                 // `${title}:${part}:${section}` (e.g. "40:50:50.1")
  columns: {
    id: 'TEXT',
    title: 'INTEGER',               // CFR title number
    part: 'TEXT',                   // CFR part (string — parts can be alphanumeric)
    section: 'TEXT',                // section identifier (e.g. "50.1")
    heading: 'TEXT',                // § heading
    hierarchy: 'TEXT',             // JSON: chapter/subchapter/subpart path from ancestry
    body_text: 'TEXT',             // section text, XML stripped to plain text
    issue_date: 'TEXT',            // eCFR issue date the row was sourced from (ISO 8601)
  },
  fts: ['heading', 'body_text'],   // FTS5 external-content index for CFR full-text search
  indexes: [{ columns: ['title', 'part'] }, { columns: ['issue_date'] }],
})
```

The mirror spec leaves the optional store limits unset. Search binds at most a title and a part, uses the applied `per_page` as its SQL limit (up to 2,000), and derives the offset from `page`. A section read fetches one ID. The live 10,000-hit search window does not apply to the local index.

The `sync` ingester walks the eCFR `/versioner/v1/titles.json` list, then per title pulls `/versioner/v1/full/{date}/title-{n}.xml`, parses each `<DIV8 TYPE="SECTION">` into a row, and resolves hierarchy from the structure/ancestry endpoints. `checkpoint` = the max `issue_date` seen (lexicographically monotonic ISO date); `cursor` = the in-progress title number for resuming an interrupted init.

**PAPERCUT TO DESIGN AROUND — aux/FTS tables created idempotently at sync start, NOT via a framework migration.** The framework MirrorService **skips migrations on a brand-new DB**, so any auxiliary table (and, depending on store internals, an FTS5 contentless/external-content table) created through a `migration` step fails the cold `mirror:init` with `no such table`. Therefore: declare FTS columns in the store spec where the framework's own schema-gen handles them, and for **any** server-owned auxiliary table — e.g. a `cfr_part_index` lookup table for fast title/part browsing, or a denormalized counts table — create it with `CREATE TABLE IF NOT EXISTS` **inside the `sync` routine itself** (run once at the top of the first yielded page), via the raw handle (`await mirror.raw()`), not in a `migrations` block. Idempotent DDL at sync start is the contract; a migration-created aux table is the failure mode. Maintain the aux table from the `sync` mapping (or SQLite triggers), same as any mirror-owned secondary structure.

**Readiness + live fallback.** The mirror read path (`get_cfr_section`, `browse_cfr` in `search` mode) gates on `await mirror.ready()` (true once a full init has *ever* completed, even mid-refresh). When not ready (cold, never-completed init), both tools **fall back to the live eCFR API** — the versioner `/full/` endpoint for section text, the `/search/v1/results` endpoint for full-text search — so the server is useful before the mirror finishes and during a failed refresh. This keeps the keyless core functional on a fresh deploy.

**The rows have a version, and a stale index is not served.** The columns are stable but their *contents* depend on the ingester that wrote them, and a database on disk outlives the code that produced it — an upgraded server pointed at an older index would keep serving wrong rows with no outward sign. So the ingester stamps an `ingest_version` into `cfr_mirror_meta`, and `mirrorReady()` reports false when the stored value is below the current one (including when it is absent, which is every index built before the marker). Every read path already has a live-eCFR fallback for a cold mirror and takes the same route here; `mirror:verify` prints a warning naming `mirror:refresh` as the fix. Version 2: a section's part comes from its enclosing `<DIV5 TYPE="PART">` instead of the section number cut at its first dot, which filed 14 CFR 241's dotless sections under parts named after the section. Version 3: `body_text` carries the `<CITA>` source citation and the figure references the extractor now emits. Version 4: `body_text` renders super/subscripts as `^x`/`_x`, footnote markers as `[n]`, and `<AC>` diacritics and `<E T="7503">` overlines as combining marks, drops the stray space after an inline element, and keeps a section's `<SECAUTH>` and `<APPRO>` (24% of sections across a 23-document sample). Version 5: per-section `<XREF>` pending-amendment markers are persisted in the auxiliary table `cfr_section_xrefs` (`(id, title, position, text)` with primary key `(id, position)` and index on `title`, created idempotently alongside `cfr_part_index` and `cfr_mirror_meta` at sync start and rewritten per title in the same transaction) and returned by `mirrorGetSection` so mirror and live single-section reads emit the same pending-amendment notices; pre-v5 stores stay stale until `mirror:refresh` populates them. What separates a bump from mere staleness is whether the stored row contradicts what the read tool says it holds — a row without its citation answers a cite with different text than the live path returns for that same cite (41% of sections across four whole titles), and the tool's `bodyText` contract states the citation is there, so the row is wrong rather than behind.

The stamp certifies the rows, so it is written only once a run has re-derived **every title the index holds** — not merely when the title loop ends. A run abandoned halfway, one narrowed by `ECFR_MIRROR_TITLES`, and one that skipped a title on a failed fetch each leave rows behind that this ingester never wrote, and stamping over them would certify exactly the wrong data as current. A run that leaves a title untouched logs which one and leaves the index stale.

A re-ingest also has to *remove* what it no longer writes. Row IDs are `title:part:section`, so a corrected part yields a new ID and an upsert alone leaves the old row in place — the fix would land and the wrong answer would survive. Each title's page therefore carries tombstones for every row the index holds for that title that this pass is not rewriting, which covers both the migration and sections genuinely withdrawn upstream, and the title's `cfr_part_index` rows are rebuilt rather than merged. Records and tombstones are applied together in one transaction, so a title is never half-rewritten.

**A pass may tombstone only what it read in full.** Deleting every row a pass did not rewrite is correct when the pass read the whole title and destructive when it did not: a response that arrives partial — a dropped stream, a proxy answering 200 with the first N bytes — parses to a prefix of the title's sections, and everything past the cut is deleted as though it had been withdrawn upstream. The loss is silent, because the run reports complete and `mirrorScope()` still lists the title, so searches scoped to it are answered locally from a corpus that no longer holds the answer. A prefix is indistinguishable from a title that genuinely shrank, so the question is asked of the document rather than of the row count: a versioner response is a single XML document under one root element whose closing tag is the last thing in it, so a body truncated anywhere is missing it, and content served in place of a document (an error page, a JSON fault) opens no element at all. The root is read from the document rather than named in code — what the versioner calls its root is upstream's to change, while "the root that opened is closed" holds either way. A title that fails the check is logged and left exactly as it was. A document that parses to **no** sections is left alone for the same reason by a second guard: a non-reserved title always has sections, so an empty parse is a document the walk could not read.

**Readiness is necessary, not sufficient — coverage decides.** `ECFR_MIRROR_TITLES` makes a *ready* mirror a partial one, and a partial index queried outside its scope returns an empty result set from a corpus that never held the answer. So `browse_cfr` search reads the ingested title set out of `cfr_part_index` and uses the mirror only when that set covers the request: a `title` filter must be in the set, and an all-titles query is served only by an unscoped mirror. Everything else routes live — the contract section reads already follow on a mirror miss. The answering corpus and its coverage come back on every search as `source` + `sourceScope`, so an empty result is legible.

**Coverage is per title, and so is freshness.** The in-process refresh is opt-in, so a mirror built once keeps serving that issue's rows as current: a June mirror answered 14 CFR 1.1 with the light-sport aircraft definition a July amendment removed, and 14 CFR 1216.102 after the August issue withdrew it. So every current read also asks whether each title it would answer from is at that title's latest issue: the title's `cfr_part_index.issue_date` (what the ingest stamped on its rows) against its `latest_issue_date` in the titles document `EcfrService` already caches for 15 minutes — per request, with no upstream request beyond that cached read. An older title is read live: section reads (tool and resource) and title-scoped searches, and an all-titles search uses the mirror only when it is complete and every title in it is current. *Decision:* the per-title date, not the sync `checkpoint`, which is the latest date any title reached — an index checkpointed 2026-06-08 held title 1 rows from 2024-05-17. *Decision:* the ingest rewrites a title's `cfr_part_index` rows only after the runner has committed its section rows, so a run aborted or failed between reading a newer issue and writing it leaves the index at the older date: the date may trail the rows (a live read) but never lead them (older text served as current). *Decision:* `latest_issue_date`, not `latest_amended_on`, because an issue can change a section under an old amendment date (title 1's 2026-08-10 issue changed § 17.2 while `latest_amended_on` stayed 2022-12-29), and it is the value both the ingester and the live path's "current" read use. A title the titles document does not name counts as not current, and a titles document that cannot be read fails the read as the live path would, since every current read needs it. A mirror search reports `date` as the titles document's index date, the value a current live search reports: a mirror that answers only for titles at their latest issue holds exactly the text in effect that day, and `sourceScope` names it. Without a refresh, a whole-Code mirror therefore sends most all-titles searches live, since eCFR re-issues some title most business days.

**Scheduling + bootstrap (server-owned).** The in-process refresh is opt-in: `setup()` registers it on a cron via `schedulerService` only on an HTTP start with `ECFR_MIRROR_REFRESH_CRON` set, and logs why when it registers nothing (unset, stdio, or a cron expression `node-cron` rejects). `node-cron` is a regular dependency, so the job survives the image's `--omit=peer` install. A refresh is a full re-harvest, not an incremental one — the ingester reads every configured title's whole XML each run (title 40 alone: 157 MB of XML, ~1 GB peak RSS, a multi-second event-loop stall while its rows are written) — which is why it is off unless asked for, and why a tick on a mirror that has never completed `mirror:init` is skipped with a log line rather than becoming a full in-process build; a mirror an older ingester wrote still refreshes, since that run re-derives it. Teardown stops the job, aborts and awaits a run in flight, then closes the store. Init runs **out-of-band** via a `mirror:init` CLI script (idempotent, resumable from the persisted cursor) — never on startup; a full title sweep can take a long time and must not block the server. The three lifecycle scripts (`mirror:init`, `mirror:refresh`, `mirror:verify`) plus the shared `_mirror-context.ts` shim travel in `package.json` `files[]` and are copied into the Docker runtime stage (Bun image, with the `@/`→`./dist/` tsconfig shim) so `docker exec bun run mirror:init` resolves.

**Sections only.** The ingester walks `<DIV8 TYPE="SECTION">` and ignores `<DIV9 TYPE="APPENDIX">`. Appendices are addressed by a verbatim identifier and read deliberately rather than searched in bulk, and one read is a single live versioner call — while their bulk is unbounded relative to the sections (40 CFR 50's appendices are ~9× its section XML), so indexing them buys little and costs a lot. The cost is that the mirror cannot match appendix text, which is indistinguishable from "no such appendix" unless said — so `browse_cfr`'s mirror `sourceScope` says it, `get_cfr_section` routes every appendix read live, and mirror search hits report `appendix: null`.

**Why mirror eCFR but not FR/Regulations.gov:** the CFR is a bounded, slowly-changing corpus queried by exact cite — a perfect mirror fit. Federal Register documents and Regulations.gov dockets/comments are unbounded, volatile, and (Regulations.gov) key-rate-limited; mirroring them buys nothing and goes stale immediately. They stay live.

---

## Config

| Env Var | Required | Description |
|:--------|:---------|:------------|
| `REGULATIONS_GOV_API_KEY` | No (keyless core works without it) | `api.data.gov` key for `search_dockets`, `get_docket`, and `find_comments`. Free at https://api.data.gov/signup/. Without it, those three tools return `auth_required`. `list_open_comments` always reads the keyless Federal Register, including its embedded comment counts. |
| `FEDERAL_REGISTER_BASE_URL` | No | Override the Federal Register API base. Default `https://www.federalregister.gov/api/v1`. |
| `ECFR_BASE_URL` | No | Override the eCFR API base. Default `https://www.ecfr.gov/api`. |
| `REGULATIONS_GOV_BASE_URL` | No | Override the Regulations.gov API base. Default `https://api.regulations.gov/v4`. |
| `ECFR_MIRROR_PATH` | No | Filesystem path for the eCFR SQLite mirror DB. Default a data dir under the project (e.g. `./data/ecfr-mirror.sqlite`). |
| `ECFR_MIRROR_REFRESH_CRON` | No | Cron expression for an in-process mirror refresh (HTTP only). Unset — the default — registers no job. |
| `ECFR_MIRROR_TITLES` | No | Comma-separated CFR titles to mirror (e.g. `21,40`). Unset mirrors all 50. |
| `REGULATIONS_NORMALIZE_INPUTS` | No | `z.stringbool()`, default `true`. Accept printed identifiers, date punctuation, search text, labeled dockets and RINs, complete filing lines and grouped page citations. |
| `REGULATIONS_CLAMP_LIMITS` | No | `z.stringbool()`, default `true`. Serve a `per_page` or `max_chars` above its ceiling at the ceiling, with a notice. `false` advertises the ceiling as a schema maximum and rejects a larger value instead. |
| `REGULATIONS_RESOLVE_AGENCIES` | No | `z.stringbool()`, default `true`. Resolve Federal Register agency names and acronyms to slugs and include sub-agencies in public inspection. `false` skips the catalog and limits public inspection to direct slug matches. |

`server-config.ts` loads `.env` before caching these values, preserving variables already supplied by the process. A missing file is valid; other read failures raise `ConfigurationError`. It parses values with a Zod schema via `parseEnvConfig`, mapping schema paths → env var names so a config error names the variable. `REGULATIONS_GOV_API_KEY` is `z.string().optional()` — its absence is a valid (keyless-core) deployment, enforced per-tool at call time, not at startup.

Adding `REGULATIONS_GOV_API_KEY` (and any other env var) requires the matching entries in **`server.json`** (`environmentVariables[]`, `required: false`) and **`manifest.json`** (`mcp_config.env` + `user_config`); `lint:packaging` verifies the names match.

---

## Tool Detail

`src/services/printed-inputs.ts` checks normalized spellings against the original patterns before dispatch. Handlers normalize the arguments and record one `regulations.input.rewrites` increment per changed field, without logging its value. Schema repair may parse more than once. Decoded resource parameters use the same path. Cursor tokens and case-sensitive document subtypes pass through unchanged. Turning off `REGULATIONS_NORMALIZE_INPUTS` disables these printed-input rewrites. Framework repairs for blank optional inputs, padding and option case still apply. Local comparison still folds both strings, keeping the offsets of the source text.

When agency resolution is enabled, exact slug, name and acronym matches take priority. A unique normalized name can also match after removing country or article prefixes, expanding `&` to `and`, or reading “Department of Energy” and “department-of-energy” as “Energy Department”. Ambiguous names never pick an arbitrary agency. Unknown document filters pass through so a new slug can work before the catalog refreshes.

### The paging contract

`regulations_search_rules`, `regulations_search_dockets`, `regulations_get_docket`, and `regulations_find_comments` without a cursor in list mode page the same way, through `pageSpan()` in `src/mcp-server/tools/definitions/paging.ts`, in the shape `regulations_list_open_comments` already used. `total` is `totalCount`, or `documentCount` on `get_docket`; the ceiling is the last page the upstream serves.

Every `per_page` below, and `max_chars` on the two text-window reads, passes through `src/mcp-server/tools/definitions/size-limit.ts` (the field schema, the clamp, its notice, and its counter; `tests/tools/size-limit.test.ts` is its seam). `totalPages`, `nextPage`, `cap`, `truncated`, the past-end notice, and the `fullTextNextOffset` / `bodyTextNextOffset` windows all follow the applied size, not the requested one.

| Size | Floor | Ceiling | Default |
|---|---|---|---|
| `search_rules` `per_page` | 2 | 500 | 20 |
| `list_open_comments` / `list_public_inspection` `per_page` | 1 | 1,500 | 20 |
| `browse_cfr` `per_page` | 1 | 2,000 | 20 |
| `search_dockets` / `get_docket` / `find_comments` `per_page` | 5 | 250 | 25 |
| `get_document` / `get_cfr_section` `max_chars` | 1 | 200,000 | 64,000 (applied in the handler, not a schema default) |

Above its ceiling a size is served at the ceiling and the response's `notice` leads with `Requested per_page 501; applied per_page 500, the largest this tool serves.` (raw numbers, no separators, so they paste back; `max_chars` reads the same). Any other notice on the call — past-end, truncation, empty result, cite rewrite, hierarchy fallback — follows it in the same string. A clamp writes a `ctx.log` info line (`Clamped per_page` / `Clamped max_chars`, with `tool`, `requested`, `applied`) and adds 1 to the counter `regulations.size.clamps` (unit `{clamps}`, attribute `mcp.tool.name`). It applies only where the size is used: `browse_cfr` in search mode, a division- or part-filtered structure listing, and versions mode, not the unpaged top-level structure listings; `get_docket` and `find_comments` in list mode, not detail. A floor, a fraction, or a non-number still rejects (`Send per_page as a whole number.`).

| Signal | Rule |
|---|---|
| `page` max | Regulations.gov supports 40 pages per query. Ordinary Federal Register search allows `floor(10000 / applied per_page)` and rejects deeper pages before I/O. Citation matches page locally. |
| `totalPages` | `min(ceil(total / per_page), ceiling)`, zero when nothing matched. |
| `nextPage` | `page + 1`, present only when `page < totalPages`. |
| `truncated` | Set on every page when the count exceeds `ceiling × per_page`, and on Federal Register searches when the count reaches the 10,000 lower bound. `cap` names the reachable count. Narrow publication dates on Federal Register searches. For Regulations.gov, a larger page can extend coverage, and `find_comments` also offers a cursor. |
| Past-end page | `total > 0` and `page > totalPages`: a notice naming the last page at this `per_page`, with no advice to drop filters. No `truncated`, no `nextPage`. |
| Empty | `total == 0`: the tool's own empty-result notice. |

`totalPages` and `nextPage` appear in the enrichment trailer as `Total pages` and `Next page`. Use the total to distinguish an empty result from a past-end page. A later page within reach does not by itself mean truncation. Comment cursor mode uses `nextCursor` alone for continuation.

### 1. `regulations_search_rules`

Search the Federal Register — the daily journal of proposed rules, final rules, notices, and presidential documents, 1994→present. The primary discovery entry point.

**API:** `GET /documents.json` (Federal Register). Confirmed live: `count`, `total_pages`, `next_page_url`, `results[]` with the requested `fields[]`.

**Input schema:**
```ts
query: z.string().optional()
  .describe('Full-text search across document title and body (FR `conditions[term]`). Omit to browse by filters alone (e.g. all EPA proposed rules in a date range).'),
type: z.array(z.enum(['PRORULE', 'RULE', 'NOTICE', 'PRESDOCU'])).optional()
  .describe('Document types to include. PRORULE=Proposed Rule, RULE=Final Rule, NOTICE=Notice, PRESDOCU=Presidential Document. Omit for all types.'),
agencies: z.array(z.string()).optional()
  .describe('Filter by Federal Register agency slugs, catalog or official names, or acronyms such as EPA. Names and acronyms resolve when enabled and the catalog is available; agencies[].slug on a result supplies the upstream identifier.'),
published_after: z.union([z.literal(''), isoDate()]).optional()   // isoDate(): YYYY-MM-DD pattern + real-calendar-day refinement
  .describe('Earliest publication date (YYYY-MM-DD). Narrow the publication window with published_before to reach matches beyond the 10,000-item window.'),
published_before: z.union([z.literal(''), isoDate()]).optional()
  .describe('Latest publication date, ISO 8601 (YYYY-MM-DD), a real calendar day.'),
cfr_title: z.number().int().min(1).max(50).optional()   // FR conditions[cfr][title]
cfr_part: z.string().optional()                         // FR conditions[cfr][part]: a part or a range ("140-143"); Part/pt. prefix dropped (normalizePart in services/ecfr/cite.ts, shared with browse_cfr and get_cfr_section); needs cfr_title
docket_id: z.string().optional()                        // FR conditions[docket_id]: matches the printed docket_ids, not the Regulations.gov docket
rin: z.string().optional()                              // FR conditions[regulation_id_number]
citation: z.union([z.literal(''), frCitation()]).optional()        // "89 FR 49102" — volume FR page ("F.R.", either case)
citation_date: z.union([z.literal(''), isoDate()]).optional()      // the date the source note prints beside the cite
significant: z.boolean().optional()                     // FR conditions[significant]=1 | 0, never another value (FR reads only 1 as true; 0 matches only documents flagged not significant); a missing determination on a rule, notice or presidential document matches neither
effective_after: z.union([z.literal(''), isoDate()]).optional()    // FR conditions[effective_date][gte]
effective_before: z.union([z.literal(''), isoDate()]).optional()   // FR conditions[effective_date][lte]
executive_order_number: z.number().int().min(1).optional()         // FR conditions[executive_order_numbers][] — bare digits only
presidential_document_type: z.array(z.enum(['determination', 'executive_order', 'memorandum', 'notice', 'other', 'presidential_order', 'proclamation'])).optional()  // one conditions[presidential_document_type][] per value; `notice` is a presidential notice, not type NOTICE
president: z.string().optional()                        // FR conditions[president]=<slug>; open string so a new administration's slug works without a release
signed_after: z.union([z.literal(''), isoDate()]).optional()       // FR conditions[signing_date][gte]; signing precedes publication by days to weeks
signed_before: z.union([z.literal(''), isoDate()]).optional()      // FR conditions[signing_date][lte]
facet: z.enum(['agency', 'type', 'topic', 'monthly', 'quarterly', 'yearly']).optional()
order: z.enum(['relevance', 'newest', 'oldest']).optional()
  .describe('Result order. Defaults to relevance with a query, newest without one. relevance without a query falls back to newest first; oldest lists the earliest publications first. Ignored with citation, whose matches come in page order.'),
per_page: perPageInput(PER_PAGE, (bounds) => `Results per page (${bounds}).`),
                                                        // minimum 2, default 20, maximum 500
page: z.number().int().min(1).optional().default(1)
  .describe('Page number, starting at 1. Search pages must end within 10,000 items at the applied page size. Citation matches page locally.'),
```

**Output:**
```ts
{
  totalCount: number,                 // FR `count` — total matches up to 10,000 (ElasticSearch window); true total may be higher
  results: Array<{
    documentNumber: string,           // chaining → regulations_get_document
    title: string,
    type: string,                     // "Proposed Rule" | "Rule" | "Notice" | "Presidential Document"
    abstract: string | null,
    publicationDate: string,          // ISO 8601
    citation: string | null,          // "89 FR 49101"; null where the FR records no pages (most of 1994)
    startPage: number | null,         // FR start_page; the FR's 0 for "unrecorded" becomes null
    endPage: number | null,
    agencies: Array<{ name: string; slug: string | null }>,  // from raw agencies[]; slug chains back into the agencies filter
    docketIds: string[],              // docket numbers as the FR prints them → the docket_id filter
    regulationsGovDocketId: string | null,    // regulations_dot_gov_info.docket_id → get_docket / find_comments
    regulationsGovDocumentId: string | null,  // regulations_dot_gov_info.document_id → find_comments(document_object_id)
    commentCount: number | null,      // regulations_dot_gov_info.comments_count — keyless
    commentCountCheckedAt: string | null, // checked_regulationsdotgov_at, independent of comments_count
    commentUrl: string | null,        // FR comment_url, relayed verbatim (the FR serves http://)
    regulationIdNumbers: string[],    // RIN(s) → the rin filter
    cfrReferences: Array<{ title: number; part: string }>,  // chaining → regulations_get_cfr_section; a numeric FR part is stringified
    commentsCloseOn: string | null,   // last day of the period this document printed, inclusive, Eastern time
    commentPeriodOpen: boolean | null,  // commentsCloseOn >= today's Eastern date; null without a close date
    effectiveOn: string | null,
    significant: boolean | null,      // FR significant (EO 12866); null when no determination is recorded
    dispositionNotes: string | null,
    corrections: Array<{ url: string, documentNumber: string | null }> | null,
    correctionOf: { url: string, documentNumber: string | null } | null,
    presidential: {                   // null unless type is "Presidential Document"
      type: string | null,            // FR subtype name: "Executive Order", "Proclamation", …
      number: string | null,          // FR presidential_document_number (an EO, a proclamation, or a determination such as "2026-22"); "" → null; an EO number passes back as executive_order_number
      signingDate: string | null,     // FR signing_date
      president: { name: string; slug: string } | null,  // FR president { name, identifier }; null unless both present; the slug passes back as the president filter
    } | null,
    htmlUrl: string,
  }>,
  facets?: Array<{ key: string; name: string; count: number }>,
  // enrichment (the paging contract above):
  totalPages: number,                 // limited by floor(10000 / per_page) for upstream searches
  nextPage?: number,                  // present while a later page holds matches
  truncated?: boolean,                // saturated count or matches beyond the last reachable page
  shown?: number,                     // results returned this page (with truncated)
  cap?: number,                       // last reachable page × applied per_page (with truncated)
  notice?: string,                    // per_page above its ceiling, empty result, page past the end, or truncation guidance
}
```

**Counts.** `GET /documents/facets/{facet}` receives the resolved search filters. `yearly` and `quarterly` counts sum to `totalCount`. `monthly` pairs with a parallel `facets/yearly` request under the same deadline for `totalCount`, normalizes monthly keys to `YYYY-MM-01`, and recovers a dropped final month (when `day(start) >= day(end)` or a same-day window returns `{}`) from `yearly - monthly` after verifying per-year sums and date bounds (throwing `upstream_unavailable` on inconsistent totals). Other categories (`agency`, `type`, `topic`) can overlap or leave out documents, so they also use a parallel yearly request under the same deadline. HTTP 200 `{}` on a period facet is a valid zero-match response (`totalCount: 0`, `facets: []`); malformed payloads still throw `upstream_unavailable`. Empty buckets alone do not establish a zero total. Periods omit zeroes and sort chronologically. Other buckets sort by count descending then key. Agency keys are slugs. Facet mode ignores ordering and paging, returns `results: []` and `totalPages: 0`, and has no continuation or truncation.

`format()` renders a Markdown table with the FR number, type, title, agencies, publication date and comment close (open or closed). Each agency appears as `Name (slug)` when it has a slug. A second row carries the citation and pages, printed dockets, Regulations.gov IDs, comment count and check time, CFR parts, RINs, presidential details, significance, abstract and effective date when recorded. For example, `presidential: Executive Order 14192, signed 2025-01-31, Donald Trump (donald-trump)` uses “Presidential document” when the type is missing. Significance reads `significant (EO 12866)` or `not significant (EO 12866)`. Disposition notes, correction links and the comment URL follow when available, then the document URL. Paging details follow the table.

**Subsequent action.** Search, citation lookups and document detail request `disposition_notes`, `corrections` and `correction_of` directly, with no follow-up fetch. Both output formats preserve multiline notes and links. A missing note leaves status unknown. An empty `corrections` list differs from an unavailable list (`null`). The link retains its URL even when no document number can be established.

**Order.** Ordinary searches send the canonical `order` value. An omitted or empty selection uses `relevance` when `query` is set and `newest` otherwise. Explicit `relevance` without a term returns newest first. The Federal Register silently ignores an unknown order, so the server validates it before sending. In a search for “PFAS drinking water” filtered to rules on 2026-12-29, the PFAS National Primary Drinking Water Regulation (2024-07773) ranked first by relevance, 14th by newest and 26th by oldest among 39 matches.

**Errors:**
| Reason | Code | When | Recovery |
|:-------|:-----|:-----|:---------|
| `upstream_unavailable` | `ServiceUnavailable` | FR 5xx / timeout / HTML error page | Retry after a brief wait; the Federal Register API may be momentarily down. |
| `invalid_filter` | `ValidationError` | An ambiguous agency acronym, or an FR 400 whose body names rejected fields (`{"errors":{"agencies":"invalid value"}}`) | Choose a listed candidate slug for an ambiguous acronym. Otherwise correct the named parameter: an agency slug from `agencies[].slug`, a lowercase president slug, or a real `YYYY-MM-DD` day. |
| `type_conflict` | `ValidationError` | A presidential filter (`executive_order_number`, `presidential_document_type`, `president`, `signed_after` / `signed_before`) with a `type` that leaves out `PRESDOCU`; `significant` with `type` of `PRESDOCU` alone; or `significant` with any presidential filter | Add `PRESDOCU` to `type` (or omit `type`) for the presidential filters; drop `significant` when searching presidential documents. |
| `date_range_inverted` | `ValidationError` | `published_after` later than `published_before`, `signed_after` later than `signed_before`, or `effective_after` later than `effective_before` | Swap the two dates so the start falls on or before the end; passing the same date for both selects that single day. |
| `title_required_for_part` | `ValidationError` | `cfr_part` with no `cfr_title` | Add the title the part belongs to (e.g. cfr_title 40 with cfr_part 141), or drop cfr_part to search every title. |
| `facet_with_citation` | `ValidationError` | Facets cannot count a locally matched citation page | Remove `facet` or the citation pair. |
| `citation_incomplete` | `ValidationError` | `citation` or `citation_date` alone, or the pair with `published_after`/`published_before` | Pass the pair together and drop the date window, which a cite replaces. |
| `citation_out_of_range` | `ValidationError` | Volume below 59 (the API starts in 1994), or a `citation_date` year other than volume + 1935 | Pair the cite with the date its source note prints; pre-1994 cites cannot be resolved. |
| `page_out_of_window` | `ValidationError` | An ordinary search page ends beyond item 10,000 at the applied `per_page` | Use the last page named in the error or narrow publication dates and restart at page 1. Citation lookups page locally. |

`title_required_for_part`, `citation_incomplete`, `citation_out_of_range`, `page_out_of_window`, and `type_conflict` are thrown before any request, like `date_range_inverted`. The FR's own answer to a part with no title — `{"cfr":"CFR title must be between 1 and 50"}` — names the wrong parameter, so the reason and recovery follow `regulations_browse_cfr`'s, in this tool's parameter names.

**CFR, docket, and RIN filters** pass through to FR conditions and AND with everything else. `docket_id` matches the docket numbers the FR prints (`docket_ids`, wrapped or bare), not the Regulations.gov docket: `IRS-2026-0925` finds nothing while its printed `REG-101355-26` finds the document, and no FR condition reaches the Regulations.gov ID. A fragment matches every docket or RIN containing it (`FAA-2026` → 589), hence the "complete ID" guidance. A part with a letter (`1203a`) is a FR 400 that `invalid_filter` names as `cfr_part`. The significance, effective-date, and presidential filters AND in the same way, the citation pair's day request included; `citation_incomplete` still rejects only `published_after` / `published_before` beside a cite.

**Presidential and significance filters.** `executive_order_number` sends bare digits: `EO 14192` and `014192` answer 0 with HTTP 200. An unknown `presidential_document_type` or `president` is an FR 400, which `invalid_filter` names as the parameter (`signing_date` and `effective_date` name whichever bound was set), with a per-field hint for `president`. `significant` goes out as `1` or `0` and nothing else. `fields[]` on every FR document request (search, citation day, single document) carries `significant`, `subtype`, `presidential_document_number`, `signing_date`, and `president`; the last is set on every document (the president in office at publication), so it is read only on presidential documents. *Decision:* a nested `presidential` object rather than flat fields, which keeps four null keys and a misleading `president` off every rule row. *Decision:* `number` comes from `presidential_document_number`, which equals `executive_order_number` on every numbered EO and also numbers proclamations and determinations. *Decision:* `president` stays an open string, so a new administration's slug works without a release. *Decision:* `type_conflict` rejects combinations the Federal Register answers with 0, `significant` beside a presidential filter with `type` omitted included (same zero, same reason). *Decision:* the signing window is kept beside the publication window, because documents signed 2025-01-20 through 01-31 include 15 of 68 that published after the 31st. *Decision:* flat `cfr_title` / `cfr_part` rather than a nested `cfr` object — they mirror `browse_cfr`'s `title` / `part`, a title alone is a filter the FR honors, and an optional nested object is a form-client hazard.

**Citation resolution.** A CFR source note prints each cite with its date ("89 FR 49102, June 11, 2024"), and the FR API has no citation condition (`conditions[citation]` is "not a valid field") while full-text search does not match a cite. `searchCitation` lists the cited day in one `conditions[publication_date][is]` request (the heaviest day from 1994 to 2026-09-24 holds 344 documents) and keeps the documents whose `start_page ≤ page ≤ end_page`, ordered by start page and paged locally. Source-note cites usually land mid-document (`89 FR 32744` is inside 2024-07773, pp. 32532–32757), and about one page in ten is shared, so every document on the page comes back. A `start_page` of 0 — most of volume 59 — never matches. With `citation` set, the empty notice explains the miss instead of the generic one: the day's page span (and whether the page falls between documents), a day whose documents carry no page ranges, or a day with no documents. *Decision:* the date is required. It is always printed beside the cite, and it makes resolution one deterministic request; a date-less cite would need a year bisection or the GovInfo link redirect, which silently picks one document on a shared page.

`date_range_inverted` is thrown before any request: the Federal Register answers an inverted window with an empty success, which read as "nothing matched, widen the date range." Equal dates are a one-day window, and `''` on either side skips the check as it skips the filter.

`invalid_filter` maps each FR field to the parameter the caller set — `agencies` → `agencies`, `publication_date` → whichever of `published_after`/`published_before` was sent (`citation_date` in citation mode), `term` → `query`, `cfr` → `cfr_part` (or `cfr_title` with no part), `docket_id` → `docket_id`, `regulation_id_number` → `rin` — and names a field with no mapping as the FR spells it. The raw upstream body is not echoed. A 400 without a parseable non-empty `errors` object keeps the framework's classification (`InvalidParams`). The 400 is not retried. Calendar-invalid dates (`2025-13-45`, `2025-02-30`), which the FR also answers with a 400, are rejected at the schema before any request.

Zero matches is a successful empty result, not an error — the search ran and the answer is "nothing." The recovery guidance rides a `notice` enrichment on that response, naming every active filter (`query "PFAS", cfr_title 40, cfr_part 141, …`) and, when `docket_id` or `rin` is set, that they take a complete, FR-printed value.

**`commentPeriodOpen` is computed, and on the Eastern calendar.** The close date alone read as "open" to a model — every closed proposal carries one too — and a model cannot reliably compare a date against a "today" it does not know. A period runs through 11:59 PM Eastern on the close date (Regulations.gov encodes FR close date 2023-05-30 as `2023-05-31T03:59:59Z`), so `easternToday()` (`src/services/federal-register/comment-period.ts`, `America/New_York` via `Intl`) is the reference; the eCFR tools keep their UTC `today()`. The value reflects the close date this document printed — an extension published as its own document is not seen.

---

### 2. `regulations_get_document`

Fetch a Federal Register document by number. Use any Regulations.gov IDs to read the docket or comments. Use the affected CFR parts to look up codified text. A missing ID leaves Regulations.gov coverage unknown.

**API:** `GET /documents/{document_number}.json` (Federal Register). Confirmed live: `body_html_url`, `full_text_xml_url`, `raw_text_url`, `dates`, `action`, `regulation_id_number_info`, and a `regulations_dot_gov_info` block carrying `docket_id`, `document_id`, `comments_count`, `comments_url`, `supporting_documents[]`.

Only a published metadata 404 triggers `GET /public-inspection-documents/{document_number}.json`. A second 404 establishes a miss. Malformed or mismatched filings fail with `upstream_unavailable`. A body failure never starts a second metadata lookup. Filing text is provisional. The tool reads plain text on request and the resource returns metadata alone. `publicationDate` holds the scheduled date when available. Empty string fields and empty lists can reflect missing publication data. Read `editorialNote` first for withdrawals.

**Input schema:**
```ts
document_number: frDocumentNumber()   // FR_DOCUMENT_NUMBER_PATTERN (with FR Doc. / FR Doc No: prefix stripped), shared with the document resource and find_comments
  .describe('Federal Register document number, as regulations_search_rules returns it in documentNumber: "2024-07773" from 2010 on, older and correction numbers like "98-1572", "E9-25990", or "C1-2009-30484". Leading printed prefixes such as "FR Doc.", "FR Doc. No.", or "FR Doc No:" are accepted and stripped.'),
include_full_text: z.boolean().optional()
  .describe('When true, inline one window of the document body as plain text (see offset and max_chars). Omitted, the body URLs alone come back unless offset or max_chars is passed.'),
offset: z.number().int().min(0).optional()
  .describe('Character offset into the plain-text body where the window starts (default 0). Pass the fullTextNextOffset from the previous call to read on. Implies include_full_text.'),
max_chars: maxCharsInput(MAX_CHARS_LIMIT, (bounds) => `Most body characters to return in this window (${bounds}). Implies include_full_text.`),
                                      // bounds: "at least 1, default 64,000, capped at 200,000 with a notice"; with REGULATIONS_CLAMP_LIMITS=false, "1–200,000, default 64,000"
```

`include_full_text` has no schema default so the handler can tell an explicit `false` from an omitted flag: `offset` or `max_chars` alone implies the window, and either one beside an explicit `false` fails as `full_text_disabled` rather than silently dropping one of the two instructions.

**Output:**
```ts
{
  documentNumber: string,
  prePublication: boolean,
  filedAt: string | null,
  editorialNote: string | null,
  pdfUrl: string | null,
  numPages: number | null,
  title: string,
  type: string,
  abstract: string | null,
  action: string | null,              // e.g. "Notification of public hearing."
  dates: string | null,               // free-text dates summary from the rule
  publicationDate: string,
  citation: string | null,            // "89 FR 49101"; with startPage / endPage, null where unrecorded
  startPage: number | null,
  endPage: number | null,
  effectiveOn: string | null,
  commentsCloseOn: string | null,     // last day of the period, inclusive, Eastern time
  commentPeriodOpen: boolean | null,  // as on search_rules
  significant: boolean | null,        // as on search_rules
  dispositionNotes: string | null,
  corrections: Array<{ url: string, documentNumber: string | null }> | null,
  correctionOf: { url: string, documentNumber: string | null } | null,
  presidential: { type, number, signingDate, president } | null,  // as on search_rules; null unless a presidential document
  agencies: Array<{ name: string; slug: string | null }>,
  regulationIdNumbers: string[],      // RIN(s)
  cfrReferences: Array<{ title: number; part: string }>,  // → regulations_get_cfr_section
  // Cross-source handles (the point of the tool):
  docketIds: string[],                // printed docket numbers → search_rules(docket_id)
  docketId: string | null,            // Regulations.gov docket (regulations_dot_gov_info.docket_id) → get_docket / find_comments; an <AGENCY>_FRDOC_0001 docket is a catch-all
  regulationsGovDocumentId: string | null,  // regulations_dot_gov_info.document_id → find_comments(document_object_id)
  commentCount: number | null,        // regulations_dot_gov_info.comments_count — comments received; can exceed the records find_comments lists
  commentCountCheckedAt: string | null,
  commentUrl: string | null,          // FR comment_url; usually dropped once the period closes
  supportingDocuments: Array<{ title: string; documentId: string }>,  // embedded Regulations.gov preview
  supportingDocumentsCount: number | null,  // upstream total, null when unavailable; zero stays zero
  bodyHtmlUrl: string,
  rawTextUrl: string,
  htmlUrl: string,
  // Present only when full text was requested:
  fullText?: string,                  // one window of the plain-text body; '' when offset is at or past the end
  fullTextOffset?: number,            // where the window starts
  fullTextLength?: number,            // characters in the whole body
  fullTextNextOffset?: number,        // present only while body text remains — pass as offset
}
// enrichment: notice — partial supporting list, max_chars clamp, or offset at/past the end; notices compose
```

**The body is a character window, not the whole text.** A major final rule's plain text runs past a million characters (2024-07773 is ~1.2 M; 2024-25382 ~5.7 M), which overruns a client context in one call and rides both `structuredContent` and `content[]`. Offsets index the rendered plain text after stripping NUL characters. A window never splits a surrogate pair, so consecutive windows concatenate back to the exact body. The raw-text endpoint's `<pre>` envelope is stripped, links reduce to their text, email addresses the published body carries as Cloudflare `[email protected]` placeholders are decoded from their `data-cfemail` value (served on a `<span>` inside the link or on the `<a>` itself), and character references decode in one pass, so an escaped one (`&amp;lt;`) stays literal and one naming no character (`&#xD800;`) is left as written. GPO `<INF>` and `<SUP>` runs use the same `_x` and `^x` notation as eCFR, with braces where needed (`CO_{2}e`); `<bullet>` becomes `•`. Recognized source tags are rendered before character references decode, preserving escaped literal tags, unrelated markup, indentation, and line breaks. Abstracts use the same GPO notation. Only the run notation is shared with eCFR; its whitespace normalization and tag stripping would corrupt Federal Register text.

The same GPO renderer handles abstracts, action and dates. The plain-text codes can differ from their names. For example, the XML for `2024-07773` places `>` in a DOI where plain text contains `<ls-thn-eq>`. Leave unknown codes intact.

**The embedded supporting list is a preview.** `supportingDocumentsCount` carries the Federal Register's reported total, independent of the number of embedded entries. A larger count adds a partial-list notice to the tool. When the true Regulations.gov `docketId` is present, that notice directs the caller to `regulations_get_docket` with `document_types: ["Supporting & Related Material"]`, noting the key requirement. An unknown total remains null, so an absent count never asserts completeness. The document resource relays the same count beside the list.

The document resource returns the same disposition and correction data. Use `corrections[].documentNumber` to open a correction and `correctionOf.documentNumber` to open its original, when supplied.

`format()` opens with the title, FR number, type, agencies as `Name (slug)`, publication date and citation. Presidential details, disposition notes and correction links precede significance, action, dates, the comment deadline with its open or closed status, RINs and abstract. **Cross-source handles** lists the Regulations.gov docket ID, printed docket numbers, Regulations.gov document ID, comment count and URL, CFR parts, supporting documents and the follow-up tools. **Body** links to the source. When requested, **Full text** names the character span and total length, gives `resume with offset=N` while text remains and prints the window.

**Errors:**
| Reason | Code | When | Recovery |
|:-------|:-----|:-----|:---------|
| `full_text_disabled` | `ValidationError` | `offset` or `max_chars` passed with `include_full_text: false` | Drop include_full_text: false to read the body window, or drop offset and max_chars to skip the body. |
| `not_found` | `NotFound` | No publication or inspection filing with that number | Verify the number via regulations_search_rules or regulations_list_public_inspection. FR numbers look like "2024-07773", or "98-1572" and "E9-25990" before 2010. |
| `upstream_unavailable` | `ServiceUnavailable` | FR 5xx / timeout / HTML error page | Retry after a brief wait; the Federal Register API may be momentarily down. |

**Document numbers take every shape the Federal Register issues.** One pattern, `FR_DOCUMENT_NUMBER_PATTERN` = `^[A-Za-z]?[0-9]{1,4}-[0-9]{1,6}(-[0-9]{1,6})?$` in `src/services/federal-register/document-number.ts`, serves this tool, correction links, the `regulations://document/{documentNumber}` resource, and `regulations_find_comments`' `fr_document_number`:

| Shape | Example | Years seen |
|---|---|---|
| `YYYY-N` | `2024-07773` | 2010– |
| `YY-N` | `98-1572` | 1994–2008 |
| `YY-N-N` | `94-31556-2` | 1994–1999 |
| letter + 1–2 digits, `-N` | `E9-25990`, `X94-100621` | 1994–2010, 2026 |
| letter + digit, `-YYYY-N` | `C1-2009-30484` | 2010– |

A lowercase letter prefix is accepted and uppercased before the request, since both upstreams serve only the uppercase form (the Federal Register 404s `e9-25990`; Regulations.gov's `filter[frDocNum]` is case-sensitive). `frDocumentNumber()` also strips printed Federal Register filing-line prefixes (`FR Doc.`, `FR Doc. No.`, `FR Doc No:`, matched case-insensitively via anchored `FR_DOC_PREFIX` in `z.preprocess`) before validating against `FR_DOCUMENT_NUMBER_PATTERN`, keeping the advertised JSON Schema `type` and `pattern` unchanged on `tools/list`. Because `createApp({ decodeResourceParams: true })` decodes URI template parameters once before validation, `regulations://document/FR%20Doc.%202024-07773` resolves identically. A number that fails the pattern — a Regulations.gov document ID, `90 FR 12345`, a trailing space — is rejected by the input schema, so it is an `InvalidParams` naming the field rather than a contract reason.

*Decision:* the pattern admits all five shapes rather than only the post-2010 `YYYY-N`, because `regulations_search_rules` returns every shape as `documentNumber` and a result must open with the tool it points to. The old pattern rejected every document from 1994–2009 plus every correction.

---

### 3. `regulations_browse_cfr`

Three modes over the eCFR. `structure` lists the 50 titles, a title's top-level divisions (chapters or subtitles), the parts and standalone appendices under optional `subtitle`, `chapter`, and/or `subchapter` filters, or every section and appendix in a specified part. Division and part listings are flattened and paged. `search` returns matching sections and appendices with their hierarchy paths, one row per distinct cite. `versions` lists the dates a part's or one section's text changed, or what changed across a title since a date. All three feed `regulations_get_cfr_section`. Read a version at its `date`, using 2017-01-01 for earlier dates and the preceding version of the same provision for a removal.

**API:** `structure` → eCFR `/versioner/v1/titles.json` (the 50 titles) and `/versioner/v1/structure/{date}/title-{n}.json` (one title's tree). `versions` → `/versioner/v1/versions/title-{n}.json` (below). `search` → the mirror's FTS5 index when it holds every title the request covers at that title's latest issue, otherwise eCFR `/search/v1/results`. Both confirmed live; the search API returns `type`, `hierarchy`, two parallel heading maps, `full_text_excerpt`, `score`, and per-version `starts_on`/`ends_on`. The heading maps are not interchangeable — `hierarchy_headings` holds each level's structural label (`Part 51`, `§ 51.190`) and `headings` holds its name (`Ambient air quality monitoring requirements.`), so the hit's `heading` comes off `headings` and its `hierarchyPath` takes the part's name from the same map; and a `type: "Appendix"` hit carries no `hierarchy.section` at all, identifying itself through `hierarchy.appendix`. Its scope filters are `hierarchy[title]` and `hierarchy[part]` (a `conditions[…]` parameter is rejected outright; `hierarchy[part]` with no `hierarchy[title]` is refused with `{"title":["must be specified if specifying hierarchy"]}`, and part matching is exact and case-sensitive — `1203a` hits where `1203A` and `058` silently return zero). It indexes every *version* of every section — so a query must carry a `date` to select the versions in effect that day, or it matches superseded text alongside current text. Even dated it answers one hit per version: each amendment and cross-reference change is its own hit (`meta.description` reads "Changes to sections matching …"), every one with `ends_on: null` — `lead service line` in title 40 answers 151 hits covering 95 distinct sections and appendices. No parameter restricts it to one hit per section (probed live: `current`, `current_only`, `latest`, `version`, `collapse`, `distinct`, `group_by`, and `change_types[]` are unpermitted; `order` and `paginate_by` change nothing; `/counts/hierarchy` stops at subject groups). Paging is 1-based `page` over `per_page`; `total_count` stops at 10,000 and a page reaching past the 10,000th hit answers 400 `can only paginate through 10,000 results`, while a page past the last answers 200 with no results. Coverage starts 2017-01-03 and ends at `meta.date` on the titles document, which is what an undated "current" search pins to.

**Input schema:**
```ts
mode: z.enum(['structure', 'search', 'versions'])
  .describe('"structure": browse titles, divisions, parts, sections and appendices. "search": find codified text. "versions": list changes by part, section or title since a date.'),
title: z.number().int().min(1).max(50).optional()
  .describe('CFR title number (1–50). Structure mode: omit to list all 50 titles; provide it alone to list the title\'s top-level divisions (chapters, or subtitles); pair with subtitle, chapter, and/or subchapter to list matching parts and standalone appendices; or pair with part to list that part\'s sections and appendices. Search mode: optional filter restricting matches to that title — e.g. 40 for environmental rules, 21 for food and drugs. Versions mode: required, with part or changed_since.'),
subtitle: z.string().optional()
  .describe('Structure mode: list parts and standalone appendices under this subtitle within the title (e.g. "A", "Subtitle A", "Subt. B"). Matched case-insensitively after stripping an optional prefix; blank counts as omitted. Requires title and cannot be combined with part; ignored in search and versions modes.'),
chapter: z.string().optional()
  .describe('Structure mode: list parts and standalone appendices under this chapter within the title — Roman or Arabic numerals (e.g. "XVII", "Chapter XVII", "Ch. I", "1"). Matched case-insensitively after stripping an optional prefix; blank counts as omitted. Requires title and cannot be combined with part; ignored in search and versions modes.'),
subchapter: z.string().optional()
  .describe('Structure mode: list parts and standalone appendices under this subchapter within the title (e.g. "D", "Subchapter D", "Subch. A"). Combine with subtitle or chapter when a title repeats subchapter letters across divisions. Requires title and cannot be combined with part; ignored in search and versions modes.'),
part: z.string().optional()
  .describe('CFR part within the title, in every mode — structure mode lists every section and appendix in the part, flattened and paged by page/per_page (cannot be combined with subtitle, chapter, or subchapter); search mode restricts matches to text inside that part; versions mode lists the part\'s versions, appendices included. Requires title; a part on its own is rejected. Parts can be alphanumeric ("1203a", "16A") and are matched exactly once a leading "Part" or "Pt." is dropped, so pass the identifier as eCFR writes it — "58" ("Part 58" also reads as 58), not "058".'),
section: z.string().optional()
  .describe('Versions mode: list one section\'s versions rather than its part\'s ("141.61"). Requires part. "61", "§ 141.61", "141.61(c)", and "40 CFR 141.61" resolve to the section, with a notice. Ignored in other modes.'),
query: z.union([z.literal(''), z.string().min(2)]).optional()
  .describe('Full-text search phrase (search mode, required in that mode). Ignored in structure and versions modes.'),
date: z.union([z.literal(''), isoDate()]).optional()   // a real calendar day
  .describe('Point-in-time date, ISO 8601 (YYYY-MM-DD). Defaults to current. The title index always reports its own date. With a title, structure mode honors the date for historical hierarchy and rejects a date past the title\'s up-to-date date; search matches only the text in effect that day and always runs against the live API, since the mirror holds current text alone. Ignored in versions mode, where each row carries its own date.'),
changed_since: z.union([z.literal(''), isoDate()]).optional()      // sent as issue_date[gte]
  .describe('Versions mode: keep only versions published by an eCFR issue dated on or after this day (YYYY-MM-DD). With title alone, lists what changed across the title. Ignored in other modes.'),
page: z.number().int().min(1).optional().default(1)
  .describe('Page of search results, versions, or a division or part listing. Title and top-level division listings are unpaged. Live search reaches the first 10,000 hits.'),
per_page: perPageInput(PER_PAGE, (bounds) => `Rows per page (${bounds}).`),
                                                        // minimum 1, default 20, maximum 2,000
```

**Output (structure mode):**
```ts
{
  mode: 'structure',
  date: string,                       // resolved point-in-time date
  nodes: Array<{                      // the 50 titles; a title's direct children; one page of a division's parts and standalone appendices; or one page of a part's leaves
    type: string,                     // above a part: "title" | "subtitle" | "chapter"; in a division listing: "part" | "appendix"; in a part listing: "section" | "appendix"
    identifier: string,               // e.g. "40", "I", "1910", "50.1", "Appendix A-1 to Part 50"
    label: string,                    // plain text — eCFR's inline <em>/<sub>/<span> and entities reduced to text
    description: string | null,       // label_description, plain text
    reserved: boolean,
    cfrCite: string | null,           // → regulations_get_cfr_section: "29 CFR 1910" (part), "40 CFR 50.1" (section; "14 CFR 241 § 25" for one
                                      //   numbered without its part), "Appendix A-1 to Part 50, Title 40" (appendix);
                                      //   null on a level with no read path
    appendix: string | null,          // on an appendix node, the identifier to pass back as the read tool's `appendix`
    subtitle: string | null,          // division listing: the enclosing subtitle's label ("Subtitle B—Regulations Relating to Labor")
    chapter: string | null,           // division listing: the enclosing chapter's label ("Chapter XVII—Occupational Safety and Health Administration, Department of Labor")
    subchapter: string | null,        // division listing: the enclosing subchapter's label ("Subchapter D—Water Programs")
    subpart: string | null,           // part listing: the enclosing subpart's label ("Subpart A—General")
    subjectGroup: string | null,      // part listing: the enclosing subject group's heading
  }>,
  // enrichment on a division- or part-filtered listing: page, totalCount, shown, truncated, notice (per_page above its ceiling leads it)
}
```

**A division listing stops at parts.** With `title` and one or more of `subtitle`, `chapter` and `subchapter`, `EcfrService.browseDivision` walks the cached tree in document order. It includes parts and appendices outside parts, preserving reserved flags, verbatim appendix identifiers and enclosing division labels. Stopping at parts keeps their own appendices in the part listing. A missing title or an accompanying part fails with `invalid_division_scope`. Spelled-out or abbreviated level prefixes (`Subtitle`, `Subt.`, `Chapter`, `Ch.`, `Chap.`, `Subchapter`, `Subch.`) are stripped and matched case-insensitively. The formatter groups rows by their enclosing division. A notice distinguishes an empty division from an unmatched filter and lists available divisions for the latter.

**The title index is current only.** Read its nodes and `meta.date` from one snapshot. A different requested date adds a notice alongside any unpaged guidance. Without a usable index date the call fails with `upstream_unavailable` and leaves the response uncached.

**A part's listing is its leaves, flattened and paged.** A part's own children are mostly subparts and subject groups — 70% of non-reserved parts across nine sampled titles (2,159 of 3,079) nest their sections that way — and neither has a read path, so listing one level down left most parts unenumerable except by a whole-part text read running to megabytes. The structure document already holds every leaf, so the part listing walks it: sections and appendices in document order, each naming the subpart and subject group around it (within a part eCFR nests no deeper than subpart › subject group › leaf, and a subject group can sit directly under the part). `hed1` headings and childless containers (a reserved subpart) list nothing. A subject group's identifier is minted by eCFR (`generated_id`), so it is named by its heading and never shown as an identifier. The flattened listing runs to 3,120 leaves (~1.4 MB) for 40 CFR 63 and 3,774 for 26 CFR 1, so it pages on the same `page`/`per_page` as search. This is the one outline surface: `regulations_get_cfr_section`'s `sections[]` index covers only the text window it returns.

**A section cites the way the read tool cites it.** A part listing knows the part, so a section node cites through `sectionCite`: `40 CFR 141.61` when the identifier carries its part, `14 CFR 241 § 01` when it does not. A bare `${title} CFR ${identifier}` cited 14 CFR 241's sections as `14 CFR 01`, a string that names a different part and matched neither the read tool's `cfrCite` nor a search hit's.

**One structure read per title and date.** `EcfrService` holds the parsed structure document keyed by title and resolved date, so consecutive pages of a part, and the parts of one title, cost one upstream read: walking 40 CFR 63's 3,120 leaves at `per_page` 50 was 63 downloads of the same 9.4 MB document (941 KB gzipped, the largest of the 49 non-reserved titles). An undated browse resolves its date from the cached titles document, so a title's new issue changes the key and is read fresh — the same `latest_issue_date` signal the mirror's freshness check reads. Entries lapse after the titles document's 15-minute horizon, at most 4 are held (oldest out first), and a failed read or a 404 is never stored. *Decision:* the whole document rather than one part's flattened listing, because browsing a second part of the same title would otherwise download it again.

**Output (search mode):**
```ts
{
  mode: 'search',
  source: 'mirror' | 'live',          // provenance — mirror (synced index) or the live eCFR search API
  sourceScope: string,                // what that corpus covers — the mirror's titles, or the live index at its date,
                                      // narrowed by whichever of title and part the call supplied
  date: string,                       // the day whose text was searched — on the mirror too, the titles
                                      //   document's index date, since it answers only for current titles
  results: Array<{
    title: number,
    part: string | null,              // null for an appendix outside any part
    section: string | null,
    appendix: string | null,          // on an appendix hit, the identifier to pass back as the read tool's `appendix`;
                                      //   always null on a mirror hit — the index holds section text only
    heading: string,                  // the node's name, off the `headings` map (e.g. "Ambient air quality monitoring requirements.")
    hierarchyPath: string,            // live: "Title 40 › Chapter I › Subchapter C › Part 51 — Requirements for Preparation, Adoption, and Submittal of Implementation Plans › § 51.190"
                                      // mirror: "Title 14 › Part 25 › § 25.1043" (structural only — the index stores no level names)
    excerpt: string,                  // full_text_excerpt (matched snippet)
    cfrCite: string,                  // → regulations_get_cfr_section; an appendix hit cites the appendix
                                      //   ("Appendix C to Part 58, Title 40"), not the part around it
  }>,                                 // one row per section or appendix, however many of its versions matched
  // enrichment: totalCount, countBasis ('sections' | 'section_versions'), page, shown, truncated, notice
}
```

**Output (versions mode):**
```ts
{
  mode: 'versions',
  versions: Array<{                   // this page, in eCFR's order: document order by identifier, oldest first within each
    type: string,                     // "section" | "appendix"; treat an unknown type as passthrough
    identifier: string,               // "141.61"; on an appendix row, the identifier regulations_get_cfr_section takes as `appendix`, verbatim
    heading: string,                  // eCFR `name`, plain text ("§ 141.61 Maximum contaminant levels for organic contaminants.")
    part: string | null,              // null for an appendix outside any part
    subpart: string | null,           // an identifier ("G"), not the structure-mode label; null when in none
    cfrCite: string,                  // → regulations_get_cfr_section, as structure mode cites the same node
    date: string,                     // effective date, subject to the coverage and removal limits above
    issueDate: string,                // the eCFR issue that published it, which can postdate `date`; changed_since filters on it
    substantive: boolean,             // false on an editorial re-issue
    removed: boolean,                 // true on the row that removed the section or appendix
  }>,
  latestAmendmentDate: string | null, // newest `date` across every listed version, not just this page; null when none matched
  // enrichment: totalCount (eCFR's result_count), page, shown, truncated, notice
}
```

`format()`: structure mode → a markdown list of nodes with their cites, a part listing grouped under subpart › subject group lines; search mode → a list of hits (cite · heading · excerpt) under a `source` + `sourceScope` provenance line; versions mode → a `**CFR versions** (mode: versions, latest amendment: <date|none>)` header, then one line per row (date · cite · heading · type and identifier, part, subpart, issue date, `substantive` / `not substantive (editorial re-issue)`), with a flag on a row dated before 2017-01-01 (in force when eCFR coverage begins; read it at 2017-01-01) and on a removed row (reading at its date finds nothing; the previous row's date reads the last text). Paging and count context rides the enrichment trailer.

**Versions mode answers "when did this text change", which the source note does not.** A section's source note lists Federal Register cites, and an editorial re-issue is absent from it (40 CFR 141.61's 2025-09-10 version); the versioner's listing is the record of text changes. **API:** `GET /versioner/v1/versions/title-{n}.json` with `part`, `section`, `issue_date[gte]`, and `page`. Scope is refused before any request unless it names `title` plus `part` or `changed_since`, and `section` requires `part`. `section` goes through the read tool's own normalization (`stripCitePrefix`, `sectionCandidates`): `"61"`, `"§ 141.61"`, `"141.61(c)"`, and `"40 CFR 141.61"` all resolve to 141.61, one upstream request per form tried until a form has versions, and the `notice` names the rewrite in the read tool's words. `query` and `date` are ignored.

eCFR serves the listing in fixed 1,000-row pages (`per_page` is unpermitted upstream: 400), so the tool reads up to three consecutive upstream pages within the shared 45 s budget. A 1,900-row request for page 2 spans pages 2–4 upstream. The tool converts the `meta.result_count` string to numeric `totalCount`. `latest_amendment_date` is absent on an empty set. An unknown part or section answers 200 with zero rows, and a `§` in `section` answers 404, which the tool strips before sending and reads as an empty set. An `amendment_date` filter is a 400 and the row field equals `date`, so it is dropped. A response with no `result_count` is `upstream_unavailable`. Notices: the next page and how to raise `per_page` (`Part 141 of title 40 holds N versions; this is page p of last. Request page p+1 …`), a page past the end naming the last page, and an empty set, which says to omit `changed_since` or to verify the cite with `structure` mode; a section rewrite notice leads whichever applies.

*Decision:* title alone requires `changed_since` — title 40 holds 60,251 versions over 61 upstream pages. *Decision:* `section` requires `part`, since a dotless number is unique only within its part. *Decision:* eCFR's order stands, and `latestAmendmentDate` answers "when did it last change", so no re-sort is needed. *Decision:* an empty set is a notice, not an error. *Decision:* non-substantive rows are kept and flagged. *Decision:* `date` is kept verbatim: a pre-2017 row reads at 2017-01-01 with no fabricated `readDate` field.

**Search pages by section, not by version.** eCFR's index answers one hit per section version, so passing its pages through repeated a section across rows and pages, and `totalCount` counted versions (151 for 95 sections on `lead service line` / title 40). With no parameter that returns one hit per section, the service reads the hit list in relevance order 1,000 hits at a time — one request for a first page on all but the broadest queries, ~1 s and ~190 KB compressed — and keeps each section once, where its best-scoring version ranked. A page is a slice of that collapsed list, read one row past the page so `truncated` is exact; that keeps paging coherent where collapsing inside each upstream page would not (a page shrinking silently, a section reappearing three pages later). `totalCount` counts sections (`countBasis: "sections"`) once the whole list has been read, and is eCFR's own version count (`countBasis: "section_versions"`, disclosed in the notice) until then — no estimate of the distinct count is fabricated. The mirror holds one row per section and pages by offset with an exact count. One upstream limit survives the collapse: eCFR orders equal-scoring hits differently between identical requests deep in a broad query's list — two reads of `shall`'s 10,000 hits held 9,598 and 9,625 distinct sections, with the first 5,000 hits identical — so pages near the window's end can shift between calls, as eCFR's own paging does.

**The 10,000-hit window applies to live search.** If the page starts beyond the first 10,000 hits, `page_out_of_window` fires before the search request. If collapsing repeated versions puts the page out of reach, the error names the last reachable page after reading the window. When `total_count` reaches 10,000 the notice warns that the count may be higher and suggests narrowing the query. While another page exists the notice names it and suggests a larger `per_page` only below 2,000. For a fully counted result, a page past the end returns no rows and names the last page. Only a query with no matches receives the “No CFR sections matched” notice.

**Errors:**
| Reason | Code | When | Recovery |
|:-------|:-----|:-----|:---------|
| `query_required` | `ValidationError` | `mode='search'` with no `query` | Provide a `query` phrase for search mode, or switch to `mode='structure'` to browse. |
| `title_not_found` | `NotFound` | Structure mode where eCFR publishes no tree for the title at that date (reserved title, or a date before coverage — both confirmed live as a versioner 404), or where the part is absent from the tree it does publish | Omit `part` to list the whole title, or omit both to list every title; a reserved title and a date before ~2017 publish no tree at all. |
| `title_required_for_part` | `ValidationError` | `part` given with no `title`, any mode | Add the title the part belongs to (e.g. title 40 with part 58), or drop `part`. |
| `invalid_division_scope` | `ValidationError` | Structure mode with `subtitle`, `chapter`, or `subchapter` given without `title` or alongside `part` | Pass `title` with `subtitle`, `chapter`, or `subchapter` (and no `part`) to list matching parts and standalone appendices, or pass `title` with `part` alone to list that part's sections and appendices. |
| `versions_scope_required` | `ValidationError` | Versions mode with no `title`; with a `title` but neither `part` nor `changed_since`; or with a `section` but no `part` | Pass `title` with `part` (and optionally `section`) for a part's or section's history, or `title` with `changed_since` for what changed across the title. |
| `conflicting_title` | `ValidationError` | Versions mode with `section` written as a full cite (`"21 CFR 141.61"`) naming a different title than `title` | Set `title` to the title the cite names, or pass the section without its title prefix (`"141.61"`). |
| `date_out_of_range` | `ValidationError` | Structure mode, `date` past the title's `up_to_date_as_of`; search mode, `date` before 2017-01-03 or past the current index date | Pick a date inside the window the error names, or omit `date` to browse or search the current text. |
| `page_out_of_window` | `ValidationError` | Live search page that starts past the 10,000 hits eCFR pages through | Request an earlier page (the message names the last reachable one when known), or narrow the search to bring its matches under 10,000. |
| `upstream_unavailable` | `ServiceUnavailable` | A live eCFR failure such as a timeout or 5xx, a missing index date or version count, or a missing part needed for a cite | Retry after a short wait. |

Zero matches is a successful empty result carrying a `notice`, not an error; the notice names the corpus that was searched so the caller can tell "no such regulation" from "wrong corpus."

`part` scopes both modes and requires `title` in both: part numbers repeat across the Code, the versioner tree is fetched one title at a time, and eCFR refuses `hierarchy[part]` on its own. A part alone used to be dropped silently — structure mode listed all 50 titles, search mode searched the whole Code — so it is now `title_required_for_part`. A leading "Part " and surrounding whitespace are stripped before either backend sees the value, and a value left blank by that is no filter at all; case and leading zeros are left alone, because `26 CFR 16A` and `14 CFR 1203a` are real parts and folding either would rewrite the caller's request into a different one. A survey of the 2,014 distinct part identifiers across titles 7, 12, 21, 26, 40, 45, 48, and 49 found none that begins with a zero, none that begins with a non-digit, and none carrying whitespace — so the strip can never turn a real part into another one.

**Appendices are reachable from both modes.** A structure-mode appendix node used to carry `cfrCite: null` — visible but with no read path — and a search-mode appendix hit cited its parent part, which resolves to sections that do not contain the matched text. Both now emit the same handle: an `appendix` field holding eCFR's verbatim identifier, and a `cfrCite` in eCFR's own appendix form that leads with it. The mirror never produces one (it indexes `<DIV8 TYPE="SECTION">` text alone), so its `sourceScope` says appendices are not indexed — otherwise an appendix that exists and an appendix that does not both read as zero matches.

The two provenances build `hierarchyPath` differently and say so in the field description. A live hit pairs the part's label with the name eCFR returns beside it; a mirror hit stays structural, because the ingested columns carry no level names. Only the part is named: chapter and subchapter numbers are not caller-supplied anywhere, and naming every level ran the path past 300 characters and the rendered page 34–59% larger on a 50-hit page, against 13–22% for the part alone.

In structure mode `date_out_of_range` is checked against the title's `up_to_date_as_of` (from the cached titles list) before the structure request, because the versioner answers a date past it with a 404 that otherwise reads as `title_not_found`; that 404's body is also classified, for a window that moves between the check and the read. `date` is a real calendar day (`isoDate()`), so `2025-02-30` is refused at input validation. In search mode `date_out_of_range` is raised from eCFR's own 400, but the message is not a passthrough: eCFR names its earliest indexed date when a date is too early and says only "not currently available" when a date is too late, so the service appends the full window (`2017-01-03` through the current index date) either way. Passing today's date is the common way to hit the late end.

---

### 4. `regulations_get_cfr_section`

The tool and section resource check `/admin/v1/corrections/title/{title}.json` in parallel with ancestry and any pending-rule request. Successful lists are cached per title for 24 hours. A failed check adds a notice and leaves the text intact. Cancellation propagates. Match the served date from `errorOccurred` inclusive through `errorCorrected` exclusive. A missing start cannot establish that interval. Use the location fields because `version_type` can say section on a part or appendix. A part includes every reference within it. A section includes its own and enclosing references. An appendix takes only its own. Use the raw ancestry identifiers for subparts and subject groups. If ancestry fails, retain known matches and flag uncertain ones.

Read the codified text at a CFR location via eCFR — current or as of a past date. Three locations: one section, a whole part, or one appendix. Answers "what does 40 CFR 50.1 say today?", "...as of 2019-01-01?", and "what does Appendix A-1 to Part 50 say?"

**API:** mirror FTS/row lookup by `${title}:${part}:${section}` (primary), or eCFR `/versioner/v1/full/{date}/title-{n}.xml?part={part}&section={section}` (fallback / historical / part-level). Confirmed live: the versioner returns section XML (`<DIV8 TYPE="SECTION">` with `<HEAD>` and `<P>` children) carrying a `hierarchy_metadata` citation.

**Appendices** come from the same endpoint under `?appendix={identifier}` (`&part=` optional), and are always live — the mirror indexes sections only. Confirmed live across titles: every appendix is a `<DIV9 TYPE="APPENDIX">` node whatever it hangs off, and the filter takes the `N` identifier **verbatim** — a short form such as `A-1` 404s. That identifier is free-form prose, not a letter: of the ~4,100 appendix nodes in the Code, ~1,480 do not begin with the word "Appendix" (`Schedule I to Part 789`, `Exhibit A to Subpart A of Part 1806`, `Special Federal Aviation Regulation No. 88`), so no short form round-trips and the browse output is the source of the string. Most hang off a part (~2,370) or a subpart inside one (~1,700); ~24 hang off a chapter, subchapter, or subtitle and have no part, which is why `part` is optional on this tool and nullable in its output. Identifiers are unique within a part, not within a title — 14 CFR carries seven appendices named `Special Federal Aviation Regulation No. 97`, one per part — so `part` disambiguates and eCFR picks one of the matches without it. An appendix-filtered response is a bare `<DIV9>` with no `<DIV5>` around it, so the part is recovered from the node's `hierarchy_metadata` path.

**An appendix is often nothing but its table.** Extracting only `<P>`/`<FP>` paragraphs answers a table or editorial-note appendix with an empty `bodyText` and no signal that anything was dropped — across a twelve-part sample that was 61% of appendix nodes. The extractor therefore also emits `<TABLE>` (caption, then one pipe-delimited line per row), the flush-paragraph variants (`<FP-1>`, `<FP1-2>`), and an editorial note's `<HED>`/`<PSPACE>`, all in document order.

Two ways a block tag is not what it looks like, both of which the extractor has to name. A block ends at the first closer of its own name, so a variant tag name has to be matched in full: reading `<FP-2>` as `FP` runs on to the next `</FP>`. And the same family is written self-closing where it stands for spacing or a rule rather than for text — `<PSPACE/>`, `<FP-DASH/>`, `<P/>` — which must not open a block at all, for the same reason in the other direction: it would run on to the next closing tag of that name and take the blocks between with it, flattening their paragraph breaks and dropping any figure among them. Across five whole titles the self-closing shape reaches 6 nodes, all in Title 40 — rare enough that a sample drawn from smaller titles reads as though it does not occur.

**Every scan is linear, malformed input included.** A tag never spans another `<` — the rule `stripHtml` already follows — and a block's end is a lookup in a one-pass index of closer positions (`CloserIndex` in `src/services/ecfr/xml.ts`) whose per-name cursor only moves forward, rather than a lazy search from each opener. The old patterns rescanned to the end from every `<` with no `>` and every block opener with no closer, so 16× the input cost ~250× the time. Versioner XML escapes a literal `<`, so this changed no well-formed output: old and new extraction were byte-identical across 29 real documents (174.5 M characters, 17,796 sections and appendices). Search excerpts do not escape it — 40 CFR 142.62's reads `systems <500 <strong>service</strong> connections`, which the old label pattern cut to `systems service connections`. Rendering costs ~25% more parse time over the same sample (1.9 s → 2.4 s), against a whole-title fetch measured in minutes.

**Inline markup renders instead of flattening.** Superscripts (`<sup>`, `<SU>`, `<E T="51">`/`"53"`) read `^x` and subscripts (`<sub>`, `<E T="52">`/`"54"`) `_x`, braced when the run holds a space or a letter or digit follows it (`CO_{2}e`), bare otherwise (`10^−8`, `SO_2`). *Decision:* ASCII rather than Unicode super/subscript characters — Unicode has no subscript for most letters, capitals, or `.`, and the mirror's `unicode61` tokenizer treats `₂` as a token character, so `PM₂.₅` would stop matching `pm 2`. A sign-only run (`−`, `+`, `±`) joins the same-kind run beside it across whitespace (`3 × 10<sup>−</sup> <sup>8</sup>` → `3 × 10^−8`) and nothing else merges, so two footnote letters `^d ^e` stay two. `[n]` marks a footnote only on a structural signal — `<SU>` before `<FTREF/>`, or `<SU>` opening a paragraph — because a table's `<sup>1</sup>` marker is indistinguishable from an exponent. Inline elements (`<I>`, `<B>`, `<E>`, `<em>`, `<strong>`, the runs, `<AC>`, `<FTREF>`) add no separator, so `Paragraph (<E T="01">a</E>)` reads `(a)` rather than `( a)`; every other tag is still a space (`MCL<br></br>(mg/l)` → `MCL (mg/l)`, `8<FR>1/2</FR>` → `8 1/2`). The Code nests no run inside another (none in 166 MB sampled), so a run opened inside a run reads as the outer one's text. Structure and search labels are left as plain text: section headings write the same `PM10` with an `<E>` code that is not a subscript, and marking only one surface would make browse and read headings disagree.

**Diacritics and overlines are combining marks.** `<AC T="…"/>` follows the character it modifies, almost always across a newline (`<I>x⏎<AC T="8"/></I>`), and renders as the mark(s) eCFR's own renderer prints after the base, with the whitespace between them dropped — across a closing `</I>` or `</E>` too — so the section reads `x̄ is the sample mean`. The code table (`b` dot above, `8` macron, `i` dot then overline, `3` circumflex, `g` macron below, `6` tilde, `j` dot then tilde, `2` grave; `1` `4` `7` `9` from GPO's XML guide) follows the renderer, which overrides the guide's `~` for code `8`; any other code, including the `I` the renderer prints nothing for, adds no mark. `<E T="7503">` is an overline span, so each character in it takes U+0305 (`R̅M̅`, "Average RM value"). FTS tokens do not change (`remove_diacritics 2` indexes `x̄` as `x`), so a search for `x` or `x̄` still finds the row.

**A whole part carries its heading, Authority, Source, and notes.** A part's `<DIV5>` preamble holds its `<HEAD>` (`PART 141—NATIONAL PRIMARY DRINKING WATER REGULATIONS`), its `<AUTH>` and `<SOURCE>`, and part-level `<EDNOTE>` / `<NOTE>` / `<APPRO>`; none sits inside a section, so no read returned them. A whole-part read now returns them as `heading`, `authority`, `sourceNote` (labels dropped; the Source is named `sourceNote` because `source` already names the answering corpus), and `notes`. A subpart or subject group states its own Authority or Source for the sections under it — 10 CFR 20 has no part-level Source, and each of its subparts carries one — so those ride on the `sections[]` entries they govern, the nearest level winning for each of the two independently. A part-level note written after the part's first subpart (10 CFR 205 carries a Source after Subpart W) governs what follows it rather than the whole part. *Decision:* single-section and appendix reads carry none of these, on either path. A section-filtered versioner response is a bare `<DIV8>` with no preamble, and fetching the part to decorate one section costs ~61× the bytes (40 CFR 141: 1.9 MB vs 31 KB); storing the notes in the mirror would answer the same cite with or without its Source depending on which corpus replied — the split the marker-3 bump exists to prevent. A section's own `<SECAUTH>` (its statutory authority) and `<APPRO>` (its OMB control number) are different: they sit inside the `<DIV8>`, and stay in its `bodyText` in document order, ahead of the `<CITA>`.

Across 23 sampled documents (titles 1, 10, 11 and 20 parts; 16,622 sections) the rendering, the marks, and the section notes change the stored text of 24% of sections, which is why the ingest marker moves to 4.

**Source citations and figure references carry too.** Every section and appendix ends in a `<CITA>` giving the Federal Register cites that established and amended it (`[36 FR 22384, Nov. 25, 1971, as amended at 81 FR 68276, Oct. 3, 2016]`). That string is the bridge from codified text back to `regulations_search_rules` / `regulations_get_document`, so it carries verbatim as a trailing line rather than being parsed into structured FR numbers — a caller passes one cite from it as `citation` and the date printed beside it as `citation_date` (see citation resolution under `regulations_search_rules`). A figure is an `<img src="/graphics/…">` the versioner references but does not inline; it renders as `[Figure: /graphics/…]` in document order, because a node whose whole content is one otherwise reads back identical to `[Reserved]`. What comes back empty now is only a node whose XML holds nothing but its heading: `[Reserved]` in all but a handful of agency variants on the same shape (16 CFR 460.7 is `[Research]`).

Measured over four whole titles (3, 4, 11, 16 — 2,994 sections, 143 appendices): section `bodyText` grew 1.48% in total, +37 characters on the mean section, with 41% of sections carrying a citation at all; appendix `bodyText` grew 6.4%, and the 77 appendices reading back blank in that sample dropped to zero. Citations are the bulk of the increase; figures are what it buys.

That 41% is also why the ingest marker moves to 3. A mirror row written by the previous ingester holds the shorter body, and a current single-section read is served from the mirror when one is ready — so the same cite would answer with the citation or without it depending only on which corpus replied, with `source` naming the corpus but nothing saying its text was short. A marker bump routes every read live until `mirror:refresh` re-derives the rows, which is the one state in which the `bodyText` contract holds for both answers.

**Input schema:**
```ts
title: z.number().int().min(1).max(50)
  .describe('CFR title number (1–50). E.g. 40 for "Protection of Environment".'),
part: z.string().optional()
  .describe('CFR part within the title (e.g. "50"). Parts can be alphanumeric; a leading "Part" or "Pt." is dropped. Required unless appendix is given, where it is optional but recommended. Obtain from regulations_browse_cfr or from a Federal Register document\'s cfrReferences.'),
section: z.union([z.literal(''), z.string()]).optional()
  .describe('Section within the part, normally part.section ("141.61"); "61", "§ 141.61", "Sec. 141.61", "141.61(c)", and the full cite this tool returns ("40 CFR 141.61", "14 CFR 241 § 25") also resolve. Omit to fetch the entire part. Cannot be combined with appendix.'),
appendix: z.union([z.literal(''), z.string()]).optional()
  .describe('Appendix identifier, verbatim as eCFR writes it (e.g. "Appendix A-1 to Part 50") — from a regulations_browse_cfr appendix node or search hit. Cannot be combined with section.'),
date: z.union([z.literal(''), isoDate()]).optional()   // a real calendar day
  .describe("Point-in-time date, ISO 8601 (YYYY-MM-DD). Default current. eCFR serves 2017-01-01 through the title's up-to-date date; a date outside that window is rejected, naming the window."),
offset: z.number().int().min(0).optional()
  .describe('Character offset where the window starts (default 0) — bodyTextNextOffset, or a sections[].offset.'),
max_chars: maxCharsInput(MAX_CHARS_LIMIT, (bounds) => `Most text characters to return in this window (${bounds}).`),
                                      // bounds: "at least 1, default 64,000, capped at 200,000 with a notice"; with REGULATIONS_CLAMP_LIMITS=false, "1–200,000, default 64,000"
```

**Output:**
```ts
{
  cfrCite: string,                    // "40 CFR 50.1" · "40 CFR 50" · "Appendix A-1 to Part 50, Title 40"
                                      //   a section number that does not embed its part names the part:
                                      //   "14 CFR 241 § 25", never "14 CFR 25"
  title: number,
  part: string | null,                // null only for an appendix hanging off a chapter/subchapter/subtitle
  section: string | null,             // the identifier read (resolved form when the input was written
                                      //   differently); null when a whole part or an appendix was requested
  appendix: string | null,            // null when a section or whole part was requested
  heading: string,                    // "§ 50.1 Definitions."; a whole part's own "PART 141—…"
  hierarchyPath: string,              // "Title 40 › Chapter I › Subchapter C › Part 50"; when eCFR's ancestry lookup fails,
                                      //   only the cited levels ("Title 40 › Part 50", "Title 40 › Part 141 › § 141.61",
                                      //   "Title 14 › Part 241 › § 25", "Title 40 › Part 50 › Appendix A-1 to Part 50";
                                      //   without a part, "Title 40 › Appendix A-1 to Part 50") and `notice` says so
  date: string,                       // the issue/point-in-time date the text reflects (ISO 8601)
  source: 'mirror' | 'live',          // provenance; an appendix read is always live
  authority?: string | null,          // whole part only: the part's Authority, label dropped; null when none
  sourceNote?: string | null,         // whole part only: the part's Source note, label dropped; null when none
  notes?: string[],                   // whole part only: part-level EDNOTE / NOTE / APPRO text
  bodyText: string,                   // one window of the text, XML stripped to plain text; paragraphs, HD
                                      //   subheadings, editorial notes, tables (pipe-delimited rows), a section's
                                      //   own SECAUTH / APPRO, the trailing <CITA> source citation, and figure
                                      //   references kept in document order; ^x / _x runs, [n] footnote markers,
                                      //   combining marks for diacritics and overlines
  bodyTextOffset: number,             // where the window starts
  bodyTextLength: number,             // characters in the whole text
  bodyTextNextOffset?: number,        // present only while text remains past the window
  sections?: Array<{                  // whole part only: the sections whose text falls in this window
    section: string;
    heading: string;
    cfrCite: string;
    offset: number;                   //   where the section starts in the part's whole text
    authority?: string;               //   a subpart's or subject group's own; absent when the part's applies
    sourceNote?: string;              //   likewise
  }>,
  appendices?: Array<{                // present on a whole-part fetch when the part has appendices
    appendix: string;                 //   → pass back as this tool's `appendix` input
    heading: string;
  }>,
  corrections?: Array<{ cfrReference: string; correctiveAction: string; errorOccurred: string; errorCorrected: string; frCitation: string | null }>,
  pendingRules?: Array<{              // current numeric-part reads only (date omitted) when ≥1 FR final rule cites the part with effectiveOn > date
    documentNumber: string;           //   → regulations_get_document
    citation: string | null;
    effectiveOn: string;              //   strictly after served `date`, sorted ascending then documentNumber
    title: string;
  }>,
}
```

Enrichment: `notice` — that `max_chars` was above its ceiling, how a part or section written another way resolved, that `hierarchyPath` holds only the cited levels when eCFR could not supply the rest, eCFR `<XREF>` pending-amendment markers on the location, Federal Register `pendingRules` degradation or >100 truncation, and guidance when `offset` is past the end (all composed into one string, in that order; `notice` is last-wins). The resource carries the same fallback, `<XREF>`, and `pendingRules` signals in its `notice` and `pendingRules` field.

**`<XREF>` pending-amendment markers surface in `notice` without altering `bodyText`.** eCFR embeds `<XREF>` elements in section and appendix XML when an amendment is queued against a specific location. `extractPendingAmendments` (`src/services/ecfr/xml.ts`) scans `<XREF>` blocks via `readBlocks` (backed by `CloserIndex` for linear-time parsing on malformed input), strips nested tags, decodes entities, deduplicates in document order, and keeps them outside `BODY_BLOCK_NAME` so `bodyText` and whole-part `sections[].offset` stay unchanged. On single-section and appendix reads, the location's markers ride `notice` across all dates; on whole-part reads, each section's markers are prefixed with `§ <section>: ` and deduplicated; on mirror-served reads, per-section markers are persisted in `cfr_section_xrefs` (`INGEST_VERSION` 5) and returned by `mirrorGetSection` for live/mirror parity.

**Current numeric-part reads surface upcoming part-level FR final rules (`pendingRules`).** Alongside `hierarchyPath` (run concurrently via `Promise.allSettled` after the text is in hand), current reads (`date` omitted) on numeric parts (`/^\d+$/`) call `FederalRegisterService.listPendingPartRules(title, part, date, ctx)` against `/documents.json` with `conditions[type][]=RULE`, `conditions[cfr][title]`, `conditions[cfr][part]`, and `conditions[effective_date][gte]=date+1` (`per_page=100`). Non-numeric parts (rejected by FR with HTTP 400), historical reads, and chapter-level appendices skip the lookup with zero requests. Each cache miss gets one attempt under an 8 s deadline inside its own request’s 45 s budget. Concurrent callers can cancel independently. Only successful checks enter the 15-minute, 64-entry cache keyed on `(title, part, afterDate)`. An incomplete response, upstream failure or spent budget leaves the CFR text readable with a `notice` pointing to `regulations_search_rules`. A caller abort propagates. If more than 100 rules match, the first 100 appear with a truncation notice. `pendingRules` is omitted when empty or degraded. A rule can cite the part without amending the particular section or appendix requested.

A ready mirror must have the `cfr_section_xrefs` table. A successful query can return no markers. A failed query fails the read because the server cannot establish whether the section carries a pending amendment. An index without ingest metadata stays unready.

**The hierarchy path decorates a read; it never fails one.** `EcfrService.hierarchyPath` runs after the text is final, so its cost lands on an answer already in hand. On any ancestry failure other than the caller's own cancellation — a 5xx, the deadline, a 404, an unparseable body, an HTML error page, a 200 with no `ancestors` — the path falls back to the levels the cite names and the notice reads: `hierarchyPath lists only the cited levels (title, part, section or appendix): eCFR's hierarchy lookup failed, so the chapter, subchapter, and subpart are missing. Retry the call for the full path.` A caller cancellation during the lookup propagates (`RequestCancelled`). Mirror-served sections behave the same way, since their path is always resolved live. *Decision:* one attempt under an 8 s deadline, clamped to what is left of the request's 45 s budget. The lookup runs after the text is final, sampled healthy calls answer in 0.23–0.42 s, and 8 s clears the versioner's ~5 s slow band; retrying a decoration cost 4 attempts on a 503 and the whole remaining budget on a hang. *Decision:* a 404 takes the same fallback, because ancestry 404s only for a nonexistent location, which the read just disproved.

`format()`: header (cite, heading, hierarchy path, effective date, `source`), a whole part's Authority, Source, and notes, the window's span and resume offset, the section index and appendix handles for a part, then the window's text last and untrimmed so consecutive windows rebuild the body from `content[]` as exactly as from `structuredContent`.

**Section cites resolve the way people write them.** The versioner and the mirror match a section identifier exactly, so `"61"`, `"§ 141.61"`, and `"141.61(c)"` in part 141 used to answer `not_found` for a section in force. `readSection` (`src/services/ecfr/read-section.ts`) strips a leading `§` / `§§` / `Sec.` / `Section` first — none of the 227,498 section identifiers in the Code begins with one — then tries the value as given, and only on a miss drops trailing paragraph designators longest-prefix first, then joins a dotless number to its part. Rewriting never runs before the as-given lookup: 1,511 identifiers contain parentheses and 15 end in a group (`26 CFR 48.4061(a)`, `17 CFR 240.11a1-1(T)`, `39 CFR 956.1 (Rule 1)`), and the 48 dotless ones (all 14 CFR 241: `25`, `1-1`) resolve as given. No dotless identifier contains a parenthesis, so a dotless paragraph cite skips straight to its bare number. Extra live lookups are capped at three: the versioner answers in ~0.2 s or ~5 s and every lookup shares the 45 s budget, and past the cap the intermediate forms give way before the bare section. The resolved identifier goes out in `section`, `cfrCite`, and the ancestry lookup, with a `notice` saying how; the resource resolves identically, with `createApp({ decodeResourceParams: true })` decoding percent-encoded URI segments (`%C2%A7%20141.61` → `§ 141.61`) once before schema validation.

**The cites this server writes read back.** Every `cfrCite` sits beside "→ regulations_get_cfr_section", so `40 CFR 141.61`, `40 C.F.R. 141.61`, and the dotless `14 CFR 241 § 25` all resolve as `section`: a leading `<title> CFR ` or `<title> C.F.R. ` naming the call's `title` is stripped together with a following `<part> §` naming its part, before the first lookup and at no extra lookup — none of the 59,771 section identifiers in titles 7, 14, 40, and 48 contains `CFR` or begins with digits and a space. A cite naming another title fails `conflicting_title` before any request, naming both numbers. `part` goes through the `normalizePart` that `regulations_browse_cfr` and `regulations_search_rules`' `cfr_part` share (a leading `Part` / `Pt.`, surrounding whitespace), moved to `src/services/ecfr/cite.ts` so the resource uses it too, and the `notice` names each rewrite. *Decision:* a new `conflicting_title` rather than `conflicting_target`, whose recovery (send section or appendix, not both) is wrong for a title clash.

**Text is one bounded window.** A whole-part read used to return the part's text twice — joined into `bodyText` and again per section in `sections[]` — and `format()` rendered both, so 40 CFR 141 came to 4.8 MB and 40 CFR 52 to 42 MB. The text now travels once, as a window on `regulations_get_document`'s contract (64,000 characters by default, 200,000 at most, resumable by offset), and `sections[]` is a text-free index cut to the window: 40 CFR 52 has 1,106 sections, and a full index would itself run past one window. The window applies to single-section and appendix reads too — 36 sections of 40 CFR 52 exceed 64,000 characters, and § 52.220a alone is 727,255. Listing a part's sections without reading them is `regulations_browse_cfr` structure mode's job.

**The upper date bound is `up_to_date_as_of`.** The versioner serves a title through its `up_to_date_as_of`, not its `latest_issue_date` (Title 1's latest issue was 2026-08-10 while it read at every day to 2026-09-18), and 404s the day after with the same status as a missing location. The tool checks a `date` against that bound — from the titles list, cached 15 minutes, so the check adds no request per call — before any text request, and answers `date_out_of_range` naming the window. The past-date 404's body (`"…is past the title's most recent issue date of …"`) is classified the same way as a fallback, since `{"error":"No matching content found."}` is the only other 404 body and means `not_found`.

**Whole-part reads name appendices, they do not inline them.** A part's appendices routinely outweigh its sections — measured against the live versioner, 40 CFR 50's run to ~9× the section XML (580 KB vs 67 KB) and 12 CFR 1026's to ~3.5× (2.9 MB vs 848 KB), and 40 CFR 60 adds 4.4 MB on top of 9.2 MB. Folding them into every whole-part read would multiply the response for callers who wanted the sections; the identifiers cost nothing and are what a caller needs to read one deliberately.

**Errors:**
| Reason | Code | When | Recovery |
|:-------|:-----|:-----|:---------|
| `not_found` | `NotFound` | No such title/part/section/appendix at that date, under the section as given or any form it resolves to | Verify the cite with regulations_browse_cfr (structure mode) and pass the identifier it lists — a section is normally part.section ("141.61"). The part, section, or appendix may not exist, may be reserved, or — for an appendix — may be named differently than the short form passed. |
| `location_required` | `ValidationError` | Neither `part` nor `appendix` given | Add the part to read, or the appendix identifier from regulations_browse_cfr. |
| `conflicting_target` | `ValidationError` | Both `section` and `appendix` given | Send one or the other; make two calls to read both. |
| `conflicting_title` | `ValidationError` | `section` is a full cite naming another title (`"21 CFR 141.61"` with `title` 40) | Set title to the title the cite names, or pass the section without its title prefix. |
| `date_out_of_range` | `ValidationError` | `date` precedes eCFR historical coverage (2017-01-01) or is past the title's up-to-date date | Use a date inside the window the error names, or omit `date` for the current text. |
| `upstream_unavailable` | `ServiceUnavailable` | eCFR 5xx / timeout / HTML error page (live path) | Retry after a brief wait; the eCFR API may be momentarily unavailable. |

---

### 5. `regulations_search_dockets`  · **key required**

Search Regulations.gov dockets by full-text `search_term`, optionally narrowed by `agency_id` and `docket_type`. Discovers citizen petitions, guidance folders, and nonrulemaking dockets that never publish in the Federal Register, alongside rulemaking dockets. Returned `docketId` values chain into `regulations_get_docket` and `regulations_find_comments`.

**API:** `GET /v4/dockets?filter[searchTerm]={term}&page[size]={per_page}&page[number]={page}` (plus optional `filter[agencyId]` uppercased and `filter[docketType]`). `sort` is omitted so Regulations.gov's relevance ranking stands. List items carry `lastModifiedDate` rather than the single-docket endpoint's `modifyDate`.

**Input schema:**
```ts
search_term: z.string().trim().min(1)
  .describe('Full-text search terms for Regulations.gov dockets (required, non-empty). Results stay in Regulations.gov relevance order.'),
agency_id: z.string().optional()
  .describe('Regulations.gov agency acronym (e.g. "FDA", "EPA"), uppercased before sending; blank values are treated as absent. Unknown acronyms return 0 dockets rather than an error.'),
docket_type: z.enum(['Rulemaking', 'Nonrulemaking']).optional()
  .describe('Filter by "Rulemaking" (proposed/final rules) or "Nonrulemaking" (citizen petitions, notices, guidance). Case and surrounding spaces are normalized. Omit or send "" for both.'),
per_page: perPageInput(PER_PAGE, (bounds) => `Dockets per page (${bounds}). Regulations.gov requires a minimum page size of 5.`),
page: z.number().int().min(1).max(40).optional().default(1)
  .describe('Page number (1–40, default 1). Regulations.gov serves 40 pages (up to 10,000 dockets at per_page 250).'),
```

**Output:**
```ts
{
  dockets: Array<{
    docketId: string,                 // → regulations_get_docket / regulations_find_comments
    title: string,
    docketType: string | null,        // "Rulemaking" | "Nonrulemaking" | null
    agencyId: string | null,          // e.g. "FDA", "EPA"
    lastModifiedDate: string | null,  // ISO 8601
    highlightedContent?: string,      // matching passages, stripped of upstream highlighting
  }>,
  // enrichment (the paging contract above): totalCount, totalPages, nextPage?, truncated?, shown?, cap?, notice?
}
```

*Decision:* docket `objectId` is deliberately omitted from `DocketSummary` so callers cannot pass a docket's object ID into `regulations_find_comments`' `document_object_id`.

`format()`: markdown table (`Docket ID (→ get_docket / find_comments)` · Title · Type · Agency · Last Modified), with a match row when the upstream supplied a passage, followed by the enrichment trailer.

**Errors:**
| Reason | Code | When | Recovery |
|:-------|:-----|:-----|:---------|
| `auth_required` | `Unauthorized` | `REGULATIONS_GOV_API_KEY` not configured, or Regulations.gov rejected the key | Set the REGULATIONS_GOV_API_KEY env var to a working key (free at https://api.data.gov/signup/). The Federal Register and eCFR tools work without it. |
| `rate_limited` | `RateLimited` | Regulations.gov 429 (1,000 req/hr per key) | Wait and retry — the per-key hourly limit was hit. |
| `upstream_unavailable` | `ServiceUnavailable` | Regulations.gov 5xx / timeout | Retry after a brief wait. |

---

### 6. `regulations_get_docket`  · **key required**

Pull a rulemaking docket from Regulations.gov by docket ID — the docket's metadata and the documents filed in it (NPRM, final rule, supporting materials) — or read one document by document ID for its file download URLs and attachments. The docket is the folder that holds a rule's whole paper trail; its documents' object IDs feed `regulations_find_comments`.

**Two modes, selected by which ID is given.** Exactly one of `docket_id` (list mode) and `document_id` (detail mode) selects the mode, counted before any request; a blank (`""`) value of either counts as absent. Both keep the `^[A-Za-z0-9_-]+$` schema pattern (anything else is a `-32602` schema rejection) and are uppercased before the request, so a lowercase ID is served and echoed uppercase.

**API:** list → `GET /v4/dockets/{docketId}` (metadata) + `GET /v4/documents?filter[docketId]={id}` (the documents in it), with `filter[searchTerm]` when `search_term` is set and `sort=-postedDate` dropped in that case, so Regulations.gov's relevance order stands (without a term the list is `-postedDate`). Detail → `GET /v4/documents/{id}?include=attachments`, one request. Confirmed live: docket `data.attributes` carries `docketType`, `title`, `agencyId`, `rin`, `objectId`, `program`, `dkAbstract`, `modifyDate`; documents are JSON:API `data[]` with `attributes` (`documentType`, `title`, `postedDate`, `objectId`, `frDocNum`, `commentEndDate`, `withdrawn`). The list never carries `fileFormats`; the single-document route does, with `docAbstract`, `pageCount`, and `restrictReasonType`.

**Input schema:**
```ts
docket_id: z.union([z.literal(''), z.string().regex(/^[A-Za-z0-9_-]+$/)]).optional()
  .describe('List mode: Regulations.gov docket ID (e.g. "EPA-HQ-OAR-2025-0194"). Obtain from regulationsGovDocketId on a regulations_search_rules or regulations_list_open_comments row, or docketId from regulations_get_document. The printed docketIds on those tools are not always Regulations.gov IDs ("REG-101355-26" is the IRS\'s own number for docket IRS-2026-0925). Exactly one of docket_id / document_id.'),
document_id: z.union([z.literal(''), z.string().regex(/^[A-Za-z0-9_-]+$/)]).optional()
  .describe('Detail mode: one document by Regulations.gov document ID (e.g. "EPA-HQ-OW-2022-0114-3084") — documentId from a docket listing, or regulationsGovDocumentId from regulations_get_document. Returns its download URLs and attachments. Pass it alone, without docket_id or the list filters.'),
search_term: z.string().optional()
  .describe('List mode: keep only the docket\'s documents whose text matches, as Regulations.gov full-text search reads it, ranked by relevance instead of newest first. Combines with document_types.'),   // trimmed; blank or whitespace-only = omitted
subtype: z.string().optional()         // one case-sensitive label in list mode
document_types: z.array(z.enum(['Proposed Rule', 'Rule', 'Notice', 'Supporting & Related Material', 'Other'])).optional()
  .describe('List mode: filter the docket\'s documents to these types. Omit for all. A docket often contains hundreds of "Supporting & Related Material" items — filter to "Proposed Rule"/"Rule" to find the rule documents themselves.'),   // an empty array counts as no filter
per_page: perPageInput(PER_PAGE, (bounds) => `Documents per page (${bounds}). Regulations.gov requires a minimum page size of 5.`),
                                      // bounds: "at least 5, default 25, capped at 250 with a notice"; with REGULATIONS_CLAMP_LIMITS=false, "5–250, default 25"
page: z.number().int().min(1).max(40).optional().default(1)
  .describe('Page number (1–40, default 1). Regulations.gov serves 40 pages, so a docket listing reaches 40 × per_page documents (10,000 at per_page 250); totalPages and nextPage in the response say how far this one goes. Beyond that, narrow with search_term or document_types.'),
```

**Output:**
```ts
{
  mode: 'list' | 'detail',            // which mode produced this result
  // List mode. subtypeCounts is present only when the upstream supplies the aggregation.
  docketId?: string,
  title?: string,
  docketType?: string | null,         // e.g. "Rulemaking"
  agencyId?: string | null,           // e.g. "EPA"
  rin?: string | null,                // "Not Assigned" when none
  abstract?: string | null,           // dkAbstract
  modifyDate?: string | null,
  objectId?: string | null,           // docket object ID
  documentCount?: number,             // documents matching search_term, document_types and subtype, before pagination (totalElements from the documents query)
  subtypeCounts?: Array<{ subtype: string; count: number }>,
  // Detail mode:
  document?: {
    documentId: string,
    docketId: string | null,
    title: string | null,
    documentType: string | null,
    postedDate: string | null,
    frDocNum: string | null,          // → regulations_get_document
    objectId: string | null,          // → regulations_find_comments(document_object_id)
    withdrawn: boolean | null,
    reasonWithdrawn: string | null,
    subtype: string | null,
    commentEndDate: string | null,
    commentPeriodOpen: boolean | null,
    abstract: string | null,          // docAbstract
    pageCount: number | null,         // null when absent or 0 — a file never has zero pages
    fileFormats: { format: string; fileUrl: string; size: number | null }[],   // the main file; [] when none
    attachments: { title: string; formats: { format: string; fileUrl: string; size: number | null }[]; restrictReasonType: string | null }[],  // docOrder; withheld ones kept with formats []
    restrictReasonType: string | null,  // why the document's content is withheld, e.g. "Copyrighted"
  },
  documents?: Array<{                 // list mode
    documentId: string,               // Regulations.gov document ID
    objectId: string,                 // chaining → regulations_find_comments (document_object_id)
    title: string,
    documentType: string,
    subtype: string | null,
    postedDate: string,
    frDocNum: string | null,          // chaining back → regulations_get_document
    commentEndDate: string | null,    // the UTC instant the period ends: 2023-05-31T03:59:59Z is 11:59 PM Eastern, FR close date 2023-05-30
    commentPeriodOpen: boolean | null,  // Regulations.gov's own openForComment, relayed; null when absent
    withdrawn: boolean,
  }>,
  // enrichment (the paging contract above; list mode, so all optional in the schema):
  totalPages?: number,                // min(ceil(documentCount / per_page), 40)
  nextPage?: number,                  // present while a later page holds documents
  truncated?: boolean,                // documentCount > 40 × per_page — some documents are on no page
  shown?: number,                     // with truncated
  cap?: number,                       // 40 × per_page (with truncated)
  notice?: string,                    // per_page above its ceiling, no documents matched, page past the end, truncation guidance, or a document with no main file
}
```

`filter[subtype]` selects a single exact label. `meta.aggregations.subtype` reflects the text and document-type filters before subtype selection or paging. Its counts may omit unclassified documents, so `documentCount` comes from the filtered result total. A subtype miss can still return available labels.

`format()`: the header line ends `(list mode)` / `(detail mode)`. List mode: docket header (ID, title, agency, RIN, type), then a table of documents (type · subtype · title · posted · comment-close · `Document ID (→ document_id)` · object ID for comment lookup). Surfaces each document's `objectId` so the agent can pull comments on a specific document. The empty-docket notice suggests dropping `document_types` only when it was set; truncation guidance names the reachable count, then `per_page` (below 250), then `search_term` or `document_types`. Detail mode: `**Document <ID> — <title>** (detail mode)`, a line of type · posted date · docket · FR number · withdrawn, a line with the object ID (→ find_comments), `pages`, and `restrictReasonType`, the abstract, `## Files` with each format as a link and its byte size (or `_No main file._`), then `## Attachments (<N>)` rendered as `regulations_find_comments` renders comment attachments (`file withheld · restrictReasonType: …` for a withheld one).

**Notices.** Detail, no main file but attachments: the content is in N attachments, plus how many of them have no downloadable file. Detail, no file and no attachment: the document has no downloadable file or attachment, naming the reason when withheld. List, nothing matched under a term: `Docket <ID> returned no documents matching "<term>". Loosen or drop search_term to see the docket's other documents.` (with `document_types`, the wording names both). List, past the end: the docket holds N documents, `of the requested document_types` and `matching "<term>"` when those are set, so the last page is …

**Errors:**
| Reason | Code | When | Recovery |
|:-------|:-----|:-----|:---------|
| `auth_required` | `Unauthorized` | `REGULATIONS_GOV_API_KEY` not configured, or Regulations.gov rejected the key | Set the REGULATIONS_GOV_API_KEY env var to a working key (free at https://api.data.gov/signup/). The Federal Register and eCFR tools work without it. |
| `target_required` | `ValidationError` | Neither `docket_id` nor `document_id` given | Provide `docket_id` to list a docket's documents, or `document_id` to read one document's files. |
| `multiple_targets` | `ValidationError` | Both given | Keep one: `document_id` alone reads that document in detail, `docket_id` alone lists the docket it belongs to. |
| `filter_requires_list_mode` | `ValidationError` | `search_term`, `subtype` or `document_types` given with `document_id` | Drop the filters to read the document by `document_id`, or replace `document_id` with `docket_id` to list the documents the filters match. |
| `subtype_contains_comma` | `ValidationError` | Regulations.gov splits a label at commas | Page without `subtype` or `search_term` and check each document’s subtype. Text search can miss matches. |
| `not_found` | `NotFound` | No docket exists with that `docket_id`, or no document with that `document_id` (a 404, or the 400 `Invalid ID`) | Pass the Regulations.gov docket ID — regulationsGovDocketId on a regulations_search_rules or regulations_list_open_comments row, or docketId from regulations_get_document — not an entry of the printed docketIds; format is like "EPA-HQ-OAR-2025-0194". A document ID adds a sequence number ("EPA-HQ-OAR-2025-0194-0001"): documentId from a docket listing. |
| `rate_limited` | `RateLimited` | Regulations.gov 429 (1,000 req/hr per key) | Wait and retry — the per-key hourly limit was hit. |
| `upstream_unavailable` | `ServiceUnavailable` | Regulations.gov 5xx / timeout | Retry after a brief wait. |

---

### 7. `regulations_find_comments`  · **key required**

Fetch public comments on a Federal Register document or a Regulations.gov docket — the unique corpus of what citizens and organizations actually submitted. Resolves comment bodies and **flags when the real content is in an attachment** rather than inline text.

**API:** list → `GET /v4/comments?filter[commentOnId]={objectId}` (comments on a specific document) or `filter[docketId]={id}` (all comments in a docket), `sort=-postedDate` by default or `sort=lastModifiedDate,documentId` with a cursor, narrowed by `filter[searchTerm]` (comment text, stemmed) and `filter[postedDate][ge]` / `[le]` (inclusive, `yyyy-MM-dd` only — a datetime is a 400). Detail → `GET /v4/comments/{commentId}?include=attachments` for the body. Document resolution → `GET /v4/documents/{documentId}` (a document ID to its `objectId` and `docketId`; 404 when missing) and `GET /v4/documents?filter[frDocNum]={number}` (exact, case-sensitive match on the FR number). Confirmed live:
- The list endpoint returns `comment: ''` (empty string) for every record — the body is never populated at list level. A caller must hit the detail endpoint to get the body.
- Under `filter[searchTerm]`, each list hit carries `highlightedContent`: an HTML snippet of the matched passages, matches wrapped in `<mark><em>`, fragments joined by `&hellip;&nbsp;`, at most ~1,600 characters. Without a search term it is `''`.
- The detail endpoint returns `comment` as an HTML string. For attachment-primary comments the value is a stub (e.g., "See Attached", "See attached", or a docket-reference cover line such as `"See attached file regarding Docket ID: <docket-id>"` with an optional `"; <title>"` matching `NAME_OR_TITLE`), not `null`; for comments with genuine inline text it contains the body. The handler HTML-strips the value (line-breaking tags to newlines, then every character reference through the shared decoder) and treats recognized cover notes as attachment-signaling (`isStubBody` in `regulations-gov-service.ts`).
- The detail endpoint names the receipt date `receiveDate` and also carries `postmarkDate`, `duplicateComments`, and an `abstract` that may report a campaign copy count even when `duplicateComments` is 1. Keep the figures separate. `govAgency` and `govAgencyType` describe a submitting government body. `reasonWithdrawn` explains a withdrawal when supplied.
- Top-level comment `attributes.fileFormats` is always `null` (in both list and detail). Attachments are under `relationships.attachments.data[]` (IDs) and `included[]` (full records with `attributes.fileFormats[].fileUrl`) — only present when the detail request includes `?include=attachments`.
- `meta` returns `totalElements`, `totalPages`, `hasNextPage`, `pageNumber`, `pageSize`.

**Input schema (one of the targeting params is required):**
```ts
docket_id: z.string().optional()
  .describe('Fetch all comments in a docket by Regulations.gov docket ID (e.g. "EPA-HQ-OAR-2025-0194") — regulationsGovDocketId on a regulations_search_rules or regulations_list_open_comments row, or docketId from regulations_get_document, not an entry of the printed docketIds. Broadest scope. One of docket_id / document_object_id / fr_document_number / comment_id is required.'),
document_object_id: z.string().optional()
  .describe('Fetch comments on one specific Regulations.gov document, by its object ID (16 hex characters, e.g. "0900006485883ec6") or its document ID (e.g. "EPA-HQ-OW-2022-0114-0027", the regulationsGovDocumentId from regulations_get_document). Narrower than docket_id — comments usually attach to the docket\'s primary (proposed-rule) document.'),
fr_document_number: z.union([z.literal(''), frDocumentNumber()]).optional()
  .describe('Convenience: fetch comments on the Regulations.gov document carrying a Federal Register number (e.g. "2023-05471"; older numbers like "E9-25990" and leading printed prefixes such as "FR Doc." or "FR Doc No:" are accepted too). Saves a manual get_document → get_docket hop.'),
comment_id: z.string().optional()
  .describe('Fetch one comment\'s full detail and attachments by its Regulations.gov comment ID (e.g. "EPA-HQ-OAR-2025-0194-31102"). Use to read a single comment\'s body after finding it in a list. Takes none of the list filters.'),
search_term: z.string().optional()
  .describe('List mode: keep only comments whose text matches (stemmed full-text search). Each hit then carries highlightedContent.'),
posted_after: z.union([z.literal(''), isoDate()]).optional()
  .describe('List mode: earliest posted date, inclusive, YYYY-MM-DD.'),
posted_before: z.union([z.literal(''), isoDate()]).optional()
  .describe('List mode: latest posted date, inclusive, YYYY-MM-DD. The same date as posted_after selects that one day.'),
per_page: perPageInput(PER_PAGE, (bounds) => `Comments per page (${bounds}). Regulations.gov requires a minimum page size of 5.`),
                                      // bounds: "at least 5, default 25, capped at 250 with a notice"; with REGULATIONS_CLAMP_LIMITS=false, "5–250, default 25"
cursor: z.string().optional(),         // "*" starts a walk, then pass the preceding nextCursor
page: z.number().int().min(1).meta({ maximum: 40 }).optional().default(1)
  .describe('Page 1–40 in newest-posted order. With a cursor, omit page or use 1.'),
```

**Output (list):**
```ts
{
  mode: 'list',
  totalCount: number,                 // initial meta.totalElements throughout a cursor walk
  target: string,                     // what was queried (docket / document / FR doc), plus the active filters
  comments: Array<{
    commentId: string,                // chaining → comment_id for full detail
    title: string,                    // e.g. "Comment from Gates, Andrew"
    documentType: string,             // "Public Submission"
    postedDate: string,
    agencyId: string | null,
    objectId: string,
    withdrawn: boolean,
    highlightedContent?: string,      // search_term only: the matched passages, tags stripped and references decoded, relayed whole
    // NOTE: The list endpoint returns NEITHER comment body NOR attachment info — comment is always '',
    // relationships block is absent, and fileFormats is always null. The only fields that identify
    // substantive content at list level are title and documentType. Always use comment_id detail mode
    // (GET /v4/comments/{id}?include=attachments) to get body text and attachment URLs.
  }>,
  // enrichment (the paging contract above):
  totalPages?: number,                // ordinary paging only, at most 40
  nextPage?: number,                  // ordinary paging only, while a later page holds comments
  nextCursor?: string,                // cursor mode only, including overlap-only pages with more to read
  truncated?: boolean,                // beyond 40 ordinary pages, or a cursor walk that cannot advance
  shown?: number,                     // truncated ordinary lists only
  cap?: number,                       // 40 × per_page, truncated ordinary lists only
  notice?: string,                    // no comments, page past the end, or truncation guidance
}
```

**A single posting day can exceed 40 pages.** Ordinary lists retain newest-posted order and point to cursor mode when truncated. With `cursor: "*"`, sort by `lastModifiedDate,documentId`. Each continuation repeats the normalized target, filters and applied page size. One call reads one list page. After page 40, if more matches remain, restart at page 1 using the inclusive `filter[lastModifiedDate][ge]` in Eastern time. Skip overlap through the last returned ID in upstream order, even across several pages.

An overlap page can be short or empty. Follow `nextCursor` while present and check `truncated` when it stops. A timestamp that fills the entire window can prevent forward progress. A walk holds no snapshot, so edits during retrieval can skip or repeat records. Both list and detail headings name their mode.

**Output (detail, when `comment_id` is given):**
```ts
{
  mode: 'detail',
  commentId: string,
  title: string,
  docketId: string | null,
  commentOnDocumentId: string | null,
  postedDate: string,
  receivedDate: string | null,        // upstream receiveDate
  postmarkDate: string | null,        // passed through; null when the agency records none
  duplicateComments: number | null,
  abstract: string | null,
  govAgency: string | null,
  govAgencyType: string | null,
  reasonWithdrawn: string | null,
  submitterName: string | null,       // firstName + lastName, when public
  organization: string | null,
  subtype: string | null,             // agency-supplied submission class, not an inferred submitter identity
  category: string | null,            // agency-supplied category, when recorded
  bodyText: string | null,            // `comment` field, HTML-stripped; cover notes are preserved
  attachmentOnly: boolean,            // attachments exist (withheld ones count) AND bodyText is empty or a recognized short cover note
  attachments: Array<{
    title: string;
    formats: Array<{ format: string; fileUrl: string; size: number | null }>;  // from included[].attributes.fileFormats; empty when the file is withheld
    restrictReasonType: string | null;  // why the file is withheld (e.g. "Copyrighted"); null when Regulations.gov gives no reason
  }>,                                 // every attachment in upload order (docOrder), withheld ones included
  withdrawn: boolean,
  restrictReason: string | null,      // set when the comment is restricted
}
```

`format()`: list mode → a table (commenter · type · posted · agency · object ID · comment ID), each search hit followed by a `↳ Match:` row carrying its `highlightedContent`, with a note that comment bodies are only available via the detail mode (`comment_id`); detail mode → a header with the posted, received, and postmark dates and `duplicateComments`, the campaign abstract, submitting government agency and withdrawal reason when supplied, then the body text (HTML-stripped), or, when `attachmentOnly`, an explicit "the substance of this comment is in N attachment(s)" notice followed by the attachment titles and download URLs. A withheld attachment renders as `- **<title>**: file withheld · restrictReasonType: Copyrighted` (`none` when upstream gives no reason); a downloadable one adds `· restrictReasonType: <value>` only when one is set, and the notice gains `M of them have no downloadable file (see restrictReasonType).` when M attachments have no file. **The attachment-only flag must reach both client surfaces** (it goes in the structured output and the `format()` text), so an agent never mistakes a stub body for substantive inline text.

**Errors:**
| Reason | Code | When | Recovery |
|:-------|:-----|:-----|:---------|
| `auth_required` | `Unauthorized` | `REGULATIONS_GOV_API_KEY` not configured | Set the REGULATIONS_GOV_API_KEY env var (free key at https://api.data.gov/signup/). The Federal Register and eCFR tools work without it. |
| `target_required` | `ValidationError` | None of docket_id / document_object_id / fr_document_number / comment_id given | Provide one targeting parameter — a docket ID, a document object ID, an FR document number, or a comment ID. |
| `multiple_targets` | `ValidationError` | More than one of the four targeting parameters given | Keep the single target you meant and drop the rest; to read a comment found in a docket listing, call again with `comment_id` alone. |
| `filter_requires_list_mode` | `ValidationError` | `search_term`, `posted_after`, `posted_before`, or `cursor` given with `comment_id` | Drop the filters to read the comment by comment_id, or replace comment_id with docket_id, document_object_id, or fr_document_number to list the comments the filters match. |
| `invalid_cursor` | `ValidationError` | Malformed cursor, changed target, filters or effective page size, or page above 1 | Repeat the original request with its continuation or restart with `cursor: "*"`. |
| `cursor_unavailable` | `SerializationError` | Rejected boundary filter or an upstream page that cannot safely continue the walk | Restart or narrow the request and disclose any coverage gap. |
| `date_range_inverted` | `ValidationError` | The start of a date range is later than its end | Swap the two dates so the start falls on or before the end; passing the same date for both selects that single day. |
| `not_found` | `NotFound` | The target docket, document, or comment does not exist on Regulations.gov (a `docket_id` that lists no comments is looked up to tell), or no Regulations.gov document carries the FR number | Verify the ID or number; a docket ID goes in docket_id, and a missing Federal Register link leaves coverage unknown. When `fr_document_number` finds no match, use `docket_id` if known. |
| `rate_limited` | `RateLimited` | Regulations.gov 429 | Wait and retry — the per-key hourly limit (1,000/hr) was hit. |
| `upstream_unavailable` | `ServiceUnavailable` | Regulations.gov 5xx / timeout | Retry after a brief wait. |

**A document target resolves before the list runs, and an unmatched one is an error, never an empty success.** Regulations.gov answers `filter[commentOnId]=<anything>` with zero comments as a normal success, so a wrong handle used to read as "this document drew no comments." `document_object_id` takes a 16-hex object ID as-is and resolves anything else through `GET /documents/{id}` (404 → `not_found`). A `docket_id`, `document_object_id`, or `comment_id` with a character outside `[A-Za-z0-9_-]` names no record and is `not_found` without a request: sent anyway, `..` in a URL path reaches the API root, an encoded `/` draws a 403 that reads as a rejected key, and whitespace in a filter draws a 500. `fr_document_number` resolves through the exact `filter[frDocNum]` match, uppercased first because the filter is case-sensitive, and zero hits is `not_found`. *Decision:* the earlier `filter[searchTerm]` lookup with a first-hit fallback is gone — a text search ranks documents that merely quote the number (Executive Order 14192 resolved to an EPA supporting document reproducing it). A resolved document with no comments of its own — a final rule, a hearing notice — still lists 0 total, and the empty-result notice names the resolved document and its docket as the `docket_id` to widen with. A `docket_id` that lists nothing is most often a docket number the Federal Register prints (`REG-101355-26` for docket `IRS-2026-0925`), which Regulations.gov answers with an empty success, so an empty docket list makes one `GET /dockets/{id}` lookup (a non-empty list, or a page past the end of one, makes none). A docket Regulations.gov does not hold is `not_found` — `Regulations.gov has no docket <ID>, so there are no comments to list.`, with a recovery pointing at `regulationsGovDocketId` / `get_document`'s `docketId` rather than a printed `docketIds` entry. An existing docket answers `totalCount` 0: unfiltered, the notice says the docket exists but holds no posted comments and to check that its comment period has opened; under a filter, only that the filter may be loosened, since an empty list under a filter says nothing about the unfiltered docket. An empty `document_object_id` or FR-number list is unchanged: no existence check, and the notice still points at the docket. *Decision:* the existence check runs only on an empty docket list, so the common path pays no extra request.

**Withheld attachments are kept, in upload order.** `attachments` lists every attachment by Regulations.gov `docOrder` (one without it goes last), including those with no downloadable file. Dropping them had listed 4 of the 8 attachments on `EPA-HQ-OW-2022-0114-1759`, in arbitrary order with the "Comment" itself last; now all 8 come back, "Comment" first, the four copyrighted appendices kept with empty `formats` and their `restrictReasonType`. *Decision:* kept rather than dropped, so a stub body whose only attachments are withheld still reads `attachmentOnly: true` and the caller knows where the substance went.

**IDs are case-insensitive.** `docket_id`, `comment_id`, and a document ID passed as `document_object_id` are uppercased before any request and echoed uppercase (`target` reads `docket EPA-HQ-OW-2022-0114` for `epa-hq-ow-2022-0114`), as is `get_docket`'s `docket_id`. A lowercase comment or document ID used to answer `not_found`. A 16-hex object ID is still sent lowercase, and a value with a character outside `A-Z a-z 0-9 _ -` still answers `not_found` with no request, quoting the value as given.

**Filters are validated before any request.** A blank `cursor` counts as absent. An empty `search_term` / `posted_after` / `posted_before` counts as absent, as does a whitespace-only `search_term` (Regulations.gov answers one with the unfiltered set); a `search_term` is sent trimmed. A window whose start falls after its end is `date_range_inverted` (equal dates are a one-day window), and any filter beside `comment_id` is `filter_requires_list_mode` rather than ignored.

The four targeting parameters are mutually exclusive. The handler counts the non-empty ones before doing any work, so neither zero nor two can resolve by branch order; two used to return detail mode for the `comment_id` and drop the rest without a word. Each value is trimmed first, as Regulations.gov trims a padded filter value, so an empty or whitespace-only string counts as absent — form-based clients send `""` for a field the caller left untouched, the same reason `query`, `date`, and `section` accept a `''` literal elsewhere in this surface.

The rule stays out of the advertised `inputSchema`. Expressing it as a JSON Schema `oneOf` of four `required` branches validates cleanly for a single target but rejects two shapes the handler accepts — `{docket_id, comment_id: ""}` matches two branches and fails — and replaces both typed errors with `must match exactly one schema in oneOf`, accompanied by `must have required property …` errors naming the parameters a caller should *remove*. JSON Schema cannot express "exactly one non-empty," so the constraint lives in the tool description, all four field descriptions, and the handler.

---

### 8. `regulations_list_open_comments`  · keyless

Tracking tool: documents currently open for public comment, filterable by type, agency, topic and significance, soonest closing first. "What can I still weigh in on?" Runs on the Federal Register's open-comment window (keyless); each row carries the Regulations.gov IDs, comment count, and comment URL the FR document embeds.

**API:** `GET /documents.json?conditions[comment_date][gte]={today}&conditions[type][]=…&per_page=2000` (Federal Register). The Regulations.gov IDs and count come from each FR document's own `regulations_dot_gov_info` block and the URL from its `comment_url` (no Regulations.gov call, so no key and no rate-limit cost). *Decision:* both are requested whether or not a key is set. They are keyless FR data that `get_document` already returned unkeyed; the block roughly doubles the upstream response (226 open proposed and final rules on 2026-09-25: 179 KB without it, 345 KB with it), one request per call that keyed deployments already paid.

**"Today" is the Eastern date.** `asOf` comes from `easternToday()`, the date in `America/New_York`: a period is open through 11:59 PM Eastern on its close date, and the UTC date dropped close-day documents from the window from 8 PM EDT (7 PM EST) on, while they were still taking comments. `daysRemaining` is 0 on the close day.

**The window is fetched whole and sorted locally.** The FR cannot order by comment date — `order=comment_date` (or `comments_close_on`, `closing`) silently falls back to `newest` — so sorting one FR page put documents closing tomorrow on later pages. The service requests the whole window at the FR's 2,000-row page maximum, deduplicates the results, applies the optional significance filter and sorts the matches by `commentsCloseOn` then document number, and the tool pages it locally. Measured windows: 1,038 documents across all three types on 2026-09-22, at most 1,204 on eight sampled dates from 2020 to 2026, so one request covers every window seen; a larger window pages on in 2,000-row requests to the FR's 10,000-item limit (a page reaching past it is a 400), and at that limit the response is `truncated`. Only the 10,000 most recently published documents enter the local filter, so an earlier closing date can be missing.

**Input schema:**
```ts
query: z.string().optional()
  .describe('Full-text filter across open documents. Omit to apply only the other filters, including the default document types.'),
type: z.array(z.enum(['PRORULE', 'RULE', 'NOTICE'])).optional()
  .describe('Document types to include … Default, and when empty: ["PRORULE", "RULE"].'),
agencies: z.array(z.string()).optional()
  .describe('Filter by Federal Register agency slugs, catalog or official names, or acronyms such as EPA, resolved as in regulations_search_rules. Every row supplies agencies[].slug for reuse.'),
closing_before: z.union([z.literal(''), isoDate()]).optional()
  .describe('Only documents whose comment period closes on or before this date, ISO 8601 (YYYY-MM-DD), a real calendar day. Use to find deadlines you need to act on soon.'),
significant: z.boolean().optional(),  // true and false both exclude undetermined documents
per_page: perPageInput(PER_PAGE, (bounds) => `Documents per page (${bounds}).`),
                                      // minimum 1, default 20, maximum 1,500
page: z.number().int().min(1).max(10_000).optional().default(1)
  .describe('Page number, default 1. Pages run over the whole open window in closing-date order; totalPages and nextPage in the response say how far it goes.'),
```

`type` defaults to proposed rules plus final rules: on 2026-09-22 the RULE window held 31 open final rules — 3 direct final rules (withdrawn on significant adverse comment) and 25 interim or final rules requesting comment. `NOTICE` (818 that day) is opt-in. `PRESDOCU` is left out: no presidential document had an open comment period. Each type goes out as its own `conditions[type][]`; the FR honors the combination (189 + 31 = 220, and with NOTICE 1,038, the untyped total).

**Output:**
```ts
{
  asOf: string,                       // today's date in Eastern time — the window's lower bound (ISO 8601)
  keyed: boolean,                     // REGULATIONS_GOV_API_KEY set — whether get_docket / find_comments can follow up
  results: Array<{                    // this page, closing soonest first; same-day closes by document number
    documentNumber: string,           // → regulations_get_document
    title: string,
    type: string,                     // "Proposed Rule" | "Rule" | "Notice"; "Unknown" when the FR omits it
    agencies: Array<{ name: string; slug: string | null }>,
    publicationDate: string,
    commentsCloseOn: string,          // always set (rows without one are dropped)
    daysRemaining: number,            // computed from commentsCloseOn − asOf; 0 on the close day
    docketIds: string[],              // printed docket numbers → search_rules(docket_id)
    regulationsGovDocketId: string | null,    // → get_docket / find_comments
    regulationsGovDocumentId: string | null,  // → find_comments(document_object_id)
    commentCount: number | null,      // from FR's regulations_dot_gov_info; null when the Federal Register supplies no count
    commentCountCheckedAt: string | null,
    commentUrl: string | null,        // FR comment_url
    significant: boolean | null,       // null when the Federal Register gives no determination
    cfrReferences: Array<{ title: number, part: string }>, // affected parts only, excluding chapter-only references
  }>,
}
// enrichment:
//   totalCount   documents after filtering the fetched window
//   totalPages   pages at this per_page
//   nextPage?    present only while documents remain past this page
//   truncated? / shown? / cap?   set when the FR reported its 10,000-document maximum
//   notice?      clamp, exclusions, empty or past-end page, truncation and agency rewrites
```

`format()`: a table in window order (closing soonest first) — title · type · agencies · published · closes · days-left · comment count (or "—") · docket IDs · Regulations.gov (docket, document, comment URL, or "—") · significance · affected CFR parts. Every agency renders as `Name (slug)` (slug omitted when null) and every docket ID renders, each list joined on `; ` (a single FR docket ID can carry commas: "FAR Case 2026-003, Docket No. FAR-2026-0003, Sequence No. 1") and pipe-escaped. The header says whether the key is set. `ctx.enrich.truncated()` rewrites `notice`, so the handler composes every notice source — clamping, significance exclusions, empty window, page past the end (naming the last page), truncation and agency rewrites — into one string and writes it once.

A missing significance determination can occur on proposed and final rules as well as notices. Filtering by either boolean excludes undetermined rows and reports the number excluded from the fetched window. A truncated window cannot establish a count for the entire corpus.

**Errors:**
| Reason | Code | When | Recovery |
|:-------|:-----|:-----|:---------|
| `upstream_unavailable` | `ServiceUnavailable` | FR 5xx / timeout | Retry after a brief wait. |
| `invalid_filter` | `ValidationError` | FR 400 naming rejected fields — `agencies` → `agencies`, `comment_date` → `closing_before` (the window's lower bound is the server's own date) | Same per-field hint as `regulations_search_rules`. |

(No `auth_required` — this tool never requires the key. No `no_results` either — nothing being open is a successful empty result with a `notice`, and so is a page past the end of the window.)

---

### 9. `regulations_list_public_inspection`  · keyless

List Federal Register documents filed for public inspection before formal publication — regular filings posted the prior business day and special filings posted earlier. Omit `date` for the current list, or pass `YYYY-MM-DD` for a historical federal business day (late 2011 onward; weekends, holidays, and future dates are empty).

**API:** `GET /public-inspection-documents/current.json` (when `date` is omitted) or `GET /public-inspection-documents.json?conditions[available_on]=YYYY-MM-DD` (when `date` is set). Both endpoints return the entire day's filings (~100–200 records) and ignore upstream filter and paging parameters, so `query`, `agencies`, `type`, `special_filing`, and `page`/`per_page` run locally in the tool handler. `agencies` resolves through `AgencyResolver` first (same catalog names and unambiguous acronyms as `regulations_search_rules` and `regulations_list_open_comments`, with rewrites logged and noted via `agencyNotice`).

**Input schema:**
```ts
date: z.union([z.literal(''), isoDate()]).optional()
  .describe('Public-inspection availability date, ISO 8601 (YYYY-MM-DD), a real calendar day. Omit (or pass "") for the current public-inspection list.'),
query: z.string().optional()
  .describe('Case-insensitive keyword filter applied locally: all whitespace-separated words must appear across the document title and issuing agency names.'),
agencies: z.array(z.string()).optional()
  .describe('Agency slugs, exact names or acronyms. Includes sub-agencies with a catalog and matches slugs directly without one.'),
type: z.array(z.enum(['PRORULE', 'RULE', 'NOTICE', 'PRESDOCU'])).optional()
  .describe('Document types to include (mapped to Federal Register labels: Rule, Proposed Rule, Notice, Presidential Document). Omit or pass [] for all types.'),
special_filing: z.boolean().optional()
  .describe('Filter by filing type: true keeps only special filings, false keeps only regular filings, omit to return both.'),
per_page: perPageInput(PER_PAGE, (bounds) => `Documents per page (${bounds}).`),  // 1–1,500, default 20
page: z.number().int().min(1).optional().default(1)
  .describe('Page number (at least 1, default 1). Pages run over the filtered daily list.'),
```

**Output:**
```ts
{
  regularFilingsUpdatedAt: string | null,
  specialFilingsUpdatedAt: string | null,
  results: Array<{
    documentNumber: string,           // opens the filing or published version via regulations_get_document
    editorialNote: string | null,     // read first for withdrawals and other filing changes
    title: string,
    type: string,                     // "Rule" | "Proposed Rule" | "Notice" | "Presidential Document" | "Unknown"
    agencies: Array<{ name: string; slug: string | null }>,
    filingType: string | null,        // "regular" | "special" | null
    filedAt: string | null,
    publicationDate: string | null,
    docketNumbers: string[],          // frequently empty pre-publication
    pdfUrl: string | null,
    htmlUrl: string | null,
    numPages: number | null,
  }>,
  // enrichment: totalCount, totalPages, nextPage?, notice?
}
```

`format()`: header with `regularFilingsUpdatedAt` and `specialFilingsUpdatedAt`, then a markdown table (Title + `[FR <documentNumber>]` · Type · Agency · Filing · Filed · Publishes · Pages · Dockets · Links).

**Errors:**
| Reason | Code | When | Recovery |
|:-------|:-----|:-----|:---------|
| `invalid_filter` | `ValidationError` | Unknown agency or ambiguous acronym with no unique top-level match | Use the suggested agency slugs. |
| `upstream_unavailable` | `ServiceUnavailable` | FR 5xx / timeout / HTML error page | Retry after a brief wait; the Federal Register API may be momentarily down. |

---

## Workflow Analysis

The cross-source chains are the reason this is one server. Each row is one tool call; the handles that thread them come from the tool outputs above.

### "Trace a rule end to end" (the flagship workflow)
| # | Call | Tool | Handle used |
|:--|:-----|:-----|:------------|
| 1 | Find the proposed rule on a topic | `regulations_search_rules(query, type=['PRORULE'])` | → `documentNumber` |
| 2 | Open it; read its cross-source handles | `regulations_get_document(document_number)` | → `docketId`, `cfrReferences` |
| 3 | Pull the public comments on it | `regulations_find_comments(fr_document_number)` | (resolves docket internally) |
| 4 | Find the resulting final rule | `regulations_search_rules(query, type=['RULE'])` | → `cfrReferences` |
| 5 | Read the codified text it produced | `regulations_get_cfr_section(title, part, section)` | (the rule's effect on the books) |

### "What does the CFR say on X?" (keyless, mirror-backed)
| # | Call | Tool |
|:--|:-----|:-----|
| 1 | Full-text search the codified CFR | `regulations_browse_cfr(mode='search', query)` |
| 2 | Read the matching section (current or historical) | `regulations_get_cfr_section(title, part, section, date?)` |

### "What's agency X proposing right now?" (keyless)
| # | Call | Tool |
|:--|:-----|:-----|
| 1 | List that agency's documents open for comment | `regulations_list_open_comments(agencies=['…'])` |
| 2 | Open one for the full proposal | `regulations_get_document(document_number)` |

### "Read the public reaction to a docket" (keyed)
| # | Call | Tool | Handle used |
|:--|:-----|:-----|:------------|
| 1 | Discover a rulemaking or nonrulemaking docket (e.g. citizen petition) | `regulations_search_dockets(search_term, agency_id?, docket_type?)` | → `docketId` |
| 2 | Pull the docket and its documents | `regulations_get_docket(docket_id)` | → document `objectId` |
| 3 | List comments on the primary document | `regulations_find_comments(document_object_id)` | → `commentId`; fetch detail to inspect body and attachments |
| 4 | Read a specific comment (incl. attachments) | `regulations_find_comments(comment_id)` | (attachment URLs when attachment-only) |
| 5 | Find a supporting document by text, or open one's files | `regulations_get_docket(docket_id, search_term)`, then `regulations_get_docket(document_id)` | → download URLs and attachments |

### "Check what is filed for publication tomorrow" (keyless)
| # | Call | Tool | Handle used |
|:--|:-----|:-----|:------------|
| 1 | List current (or historical) public-inspection filings | `regulations_list_public_inspection(agencies?, type?, special_filing?, query?)` | → `documentNumber`, `pdfUrl`, `htmlUrl` |
| 2 | Check the editorial note and available text | `regulations_get_document(document_number)` | Treat the filing as provisional while `prePublication` is true |

### "When did this CFR text change?" (keyless)
| # | Call | Tool |
|:--|:-----|:-----|
| 1 | List the dates a section's text changed | `regulations_browse_cfr(mode='versions', title, part, section)` |
| 2 | Read the text as of a version's `date` | `regulations_get_cfr_section(title, part, section, date)` |

### Cross-server (composes-with)
- The statute a rule implements → `congressgov` (RIN/agency → authorizing bill).
- A rule challenged in court → `courtlistener` (CFR cite / agency → opinions).
- The programs and dollars a rule touches → `usaspending` (agency → awards).

---

## Implementation Order

1. **Config + server setup** — `server-config.ts` (the env vars above; `REGULATIONS_GOV_API_KEY` optional), wire `createApp()` (identity already correct).
2. **`FederalRegisterService`** — keyless client (search, get-document, open-comment-window), retry/timeout, HTML-error detection, raw-text body → plain-text window.
3. **`EcfrService`** — keyless client (titles, structure, versioner full-text, search API), XML section parsing.
4. **Keyless tools** — `regulations_search_rules`, `regulations_get_document`, `regulations_browse_cfr` (live-search path first), `regulations_get_cfr_section` (live path first), `regulations_list_open_comments`. This is a shippable keyless v1.
5. **eCFR mirror** — `defineMirror` schema + `sync` ingester (with idempotent aux-table DDL at sync start), `mirror:init`/`refresh`/`verify` scripts, `schedulerService` refresh wiring, `ready()`-gated read path in `browse_cfr`/`get_cfr_section` with live fallback.
6. **`RegulationsGovService`** — keyed client (`X-Api-Key`), 429/Retry-After handling, JSON:API unwrapping, the missing-key → `auth_required` guard.
7. **Keyed tools** — `regulations_get_docket`, `regulations_find_comments` (incl. attachment resolution).
8. **Resources** — `regulations://document/{documentNumber}`, `regulations://cfr/{title}/{part}/{section}`.
9. **Tests** — per service + per tool, including: a sparse FR payload (empty `regulation_id_numbers`, null `comments_close_on`), an attachment-only comment (stub or empty `comment`, attachment formats from included records), a missing-key call to a keyed tool (`auth_required`), and a truncation case for both pagination ceilings.

Each step is independently testable; steps 2–4 ship a working keyless server before any key or mirror work.

---

## Design Decisions

**Keyless core, keyed comments — a sequencing split, not a scope cut.** Federal Register + eCFR are keyless and are conceptually "the rules" — they form a clean, hostable product with no key at all (tools 1–4 + 8–9). Regulations.gov (the `api.data.gov` key, docket search, the comment corpus, the pagination pain) layers on as tools 5–7 (`search_dockets`, `get_docket`, `find_comments`). The server identity is "federal regulations" either way. The three keyed tools must fail with an actionable `auth_required` contract error when the key is absent — naming the env var and the signup URL — never a generic 401 passthrough or a silent empty result. `list_open_comments` is keyless end to end: what's open, and each document's Regulations.gov IDs and comment count, all come from the Federal Register; `keyed` tells a caller whether the Regulations.gov tools can follow up.

**Discover links without a key.** The Federal Register can supply `regulations_dot_gov_info` (docket ID, document ID, comment count, supporting documents), `comment_url` and `cfr_references` in a single document response. Chapter-only references supply no part. The formatter pairs the available IDs and parts with the tools that accept them. If `regulationsGovDocumentId` is missing, `regulations_find_comments` can still look up a document by `fr_document_number`. For example, `05-23745` resolves to `FDA-1994-F-0027-0001`.

**eCFR is mirrored; FR and Regulations.gov are not.** The CFR is a bounded, slowly-changing corpus queried by exact cite — the textbook MirrorService fit (≈10⁴–10⁵ sections, FTS5-searchable). Federal Register documents and Regulations.gov dockets/comments are unbounded, volatile, and (Regulations.gov) rate-limited; a mirror would go stale immediately and buy nothing. They stay live behind retrying services.

**Mirror aux tables are created idempotently in `sync`, never via a migration.** The framework MirrorService skips migrations on a brand-new DB, so an aux/FTS table created through a `migration` step fails cold `mirror:init` with `no such table`. Declared FTS columns go in the store spec (framework schema-gen handles them); any server-owned auxiliary table is `CREATE TABLE IF NOT EXISTS` at the top of the `sync` routine via the raw handle. This is the one framework papercut this server is explicitly built around.

**Mirror has a live fallback, so the keyless core works on a cold deploy.** `get_cfr_section` and `browse_cfr` search gate on `mirror.ready()` and fall back to the live eCFR versioner/search endpoints when the mirror has never completed an init (or a refresh failed). A fresh deploy is useful immediately; the mirror is a latency/throughput optimization, not a hard dependency. Historical point-in-time reads and whole-part fetches always use the live versioner (the mirror holds current text only).

**No DataCanvas.** Comment corpora are text — summarizing 4,000 comments is retrieval/summarization, not SQL aggregation; rule lists are a discovery surface (search → open). Results return inline with honest truncation. (Per the 2026-05-31 DataCanvas-fit audit; a `dataframe_query` tool would be dead output here.)

**No comment submission, no `govinfo`.** Submitting a comment is a write requiring a separate authenticated Regulations.gov flow — excluded (read-only server). GovInfo's broad CFR/USCODE catalog is GPO's own MCP server; this server stays on the regulatory *workflow*.

**Truncation fields are optional in the output schema.** The framework only populates `truncated`/`shown` when a cap is hit, so declaring them required would throw `-32007` on every non-truncated result. `totalCount` stays required (via the total enricher); `truncated`/`shown` are optional and set only at the ceiling. This is the standard capped-list contract.

**Agencies are `{ name, slug }`, read from raw `agencies[]`.** The `agencies` filter takes slugs, so a result that carried only names handed callers a value the filter rejects. `agency_names` is not index-aligned with `agencies[]` (it repeats parent departments), so slugs are never zipped against it; `name` falls back to `raw_name`, and `slug` is null for the ~1% of entries the FR carries by raw name alone.

**Agency resolution is optional and bounded.** With `REGULATIONS_RESOLVE_AGENCIES=true`, the service resolves case-insensitive slugs, exact names, acronyms (including fallback acronyms — `FinCEN`, `NEH`, `IMLS`, `ACL`, `BFS`, `CBP`, `USPTO`, `USITC`, `OSMRE`, `EXIM`, `CNCS`, and `BEA` — seeded only when the target slug is present in the loaded catalog and the catalog does not already claim that acronym, preserving `TD` → `financial-crimes-enforcement-network`), and unique normalized official names against `/agencies.json`. A shared acronym selects its sole parentless agency; otherwise `invalid_filter` lists candidate slugs. Rejected values suggest names and slugs for the catalog agencies that maximize shared non-generic words per unresolved value independently (ties broken by total shared non-function words, punctuation stripped, deduplicated alphabetically, and omitted when only generic words match), joined after a single period. Successful catalogs are cached for 24 hours, and a cold lookup has a two-second deadline within the request budget. Published-document queries pass unrecognized values through to the Federal Register. Public inspection filters locally, so it rejects unknown values with a healthy catalog and discloses direct-only matching when the catalog is unavailable. Disabling resolution skips the lookup. Rewrites appear in the tool notice, log, and counter. Cancellation and exhausted request budgets propagate. Other filter rejections come from the FR's authoritative 400 field report; calendar-invalid dates fail schema validation before a request.

**Search order defaults on `query`.** Always sending `newest` ranked the defining rule for a topical query behind recent incidental mentions; `relevance` is the default with a query and `newest` without, and the resolved value is sent explicitly so behavior does not ride an undocumented upstream default.

**Over-ceiling sizes are clamped, not rejected.** A page size or text window is an output ceiling; a caller asking for more than the server serves gets the most it serves and a notice naming both sizes, instead of a failed call and a retry. The advertised schema keeps the floor and drops the maximum (`multipleOf(1)` enforces whole numbers, since `.int()` advertises the safe-integer ceiling as `maximum`). `REGULATIONS_CLAMP_LIMITS=false` restores the strict schema maximum, so a value one past the ceiling fails `invalid_arguments`. `page` bounds stay rejections: they are upstream navigation limits, and a page past the end already answers with a notice. The mechanics are in the paging contract above.

**Page-size floors differ by tool.** Regulations.gov requires a minimum of 5. `search_rules` keeps its server minimum of 2 even though the Federal Register accepts 1. The two local Federal Register listings and paged CFR results start at 1.

**Open-comment deadlines need a local sort.** The Federal Register cannot sort by comment date. A document closing tomorrow could be several pages back in publication order. Fetch the available window, filter by significance, sort by deadline and page locally. `truncated` signals the Federal Register’s 10,000-document limit regardless of key availability.

**Open comments default to proposed and final rules; notices are opt-in.** Direct final and interim final rules take comment and a direct final rule's deadline decides whether it takes effect, so leaving them out hid deadlines that matter most. Notices with comment periods outnumber both together about four to one, so they are a `type` away rather than the default.

**Full text is a 64,000-character window.** Every sampled document of ten printed pages or fewer fits it whole (the largest, 2026-18927, ~60 k characters), while major rules run to millions; an offset window keeps one call inside a client's context, and a heading outline was rejected because single sections outrun any cap (143 k characters at `h3` in 2024-07773).

**Division-filtered CFR browsing walks the cached title tree above part level.** `browse_cfr` structure mode accepts `subtitle`, `chapter`, and/or `subchapter` with `title` (and no `part`; otherwise `invalid_division_scope`) to return flattened, paged `part` and standalone `appendix` nodes carrying their enclosing division labels, avoiding megabyte-sized unpaged title trees while handling every CFR nesting shape (direct parts under subtitles, chapterless subchapters, Arabic chapters).

**Docket search omits docket `objectId`.** `regulations_search_dockets` wraps `GET /v4/dockets` so citizen petitions and nonrulemaking dockets that never publish in the Federal Register are discoverable, and deliberately drops the docket's own `objectId` from its output so callers pass `docketId` to `get_docket` / `find_comments` rather than misusing a docket `objectId` as `document_object_id`.

**Public-inspection filings filter and page locally.** Federal Register's `/public-inspection-documents/current.json` and `?conditions[available_on]=date` return the entire day's filings (~100–200) and ignore upstream filter/paging params, so `regulations_list_public_inspection` resolves `agencies` via `AgencyResolver` and applies `query`, `agencies`, `type`, `special_filing`, and `page`/`per_page` locally. The catalog’s `child_slugs` give all descendants by recursive traversal. Match filings once, before computing totals and paging. When resolution is disabled or unavailable, report direct-only matching and check each unmatched value against the entire daily list before applying other filters.

**Printed `FR Doc.` prefixes strip at validation; resource params decode once at the framework boundary.** `frDocumentNumber()` strips `FR Doc.` / `FR Doc. No.` / `FR Doc No:` via `z.preprocess` while preserving the advertised regex on `tools/list`, and `createApp({ decodeResourceParams: true })` decodes percent-encoded URI template variables once before validation for both resources.

**Pending CFR changes surface from two orthogonal signals.** Section/appendix `<XREF>` markers are extracted outside `BODY_BLOCK_NAME` (preserving `bodyText` and `sections[].offset`), persisted per section in `cfr_section_xrefs` (`INGEST_VERSION` 5) for live/mirror parity, and relayed in `notice` on all reads; current numeric-part reads also run a best-effort, cached, 8 s single-attempt Federal Register lookup (`listPendingPartRules`) to list published final rules taking effect after the served `date` in `pendingRules` (part-level scope, capped at 100, degrading to a `notice` rather than failing the CFR read).

**Docket-reference cover lines count as attachment-only stubs.** `isStubBody` recognizes `"See attached file regarding Docket ID: <id>"` (with optional `"; <title>"` matching `NAME_OR_TITLE`) alongside empty bodies and submitter-introduction cover notes so `attachmentOnly: true` triggers reliably without swallowing substantive inline prose.

**Tool input aliases.** Framework pre-validation resolves these names before validation. Only canonical names appear in `tools/list`.

| Tool | Accepted aliases |
|---|---|
| `regulations_search_rules`, `regulations_list_open_comments`, `regulations_list_public_inspection` | `limit` → `per_page`, `agency` → `agencies`, `document_type` → `type` |
| `regulations_search_dockets` | `limit` → `per_page`, `agency` → `agency_id`, `query` → `search_term` |
| `regulations_get_docket` | `limit` → `per_page`, `document_type` → `document_types`, `query` → `search_term` |
| `regulations_find_comments` | `limit` → `per_page`, `query` → `search_term` |
| `regulations_browse_cfr` | `limit` → `per_page`, `as_of` or `as_of_date` → `date` |
| `regulations_get_cfr_section` | `as_of` or `as_of_date` → `date` |

Send only one spelling of a field. Public inspection takes a filing day, so it has no snapshot aliases. The CFR aliases leave version history’s `changed_since` independent. The same floors, caps and `REGULATIONS_CLAMP_LIMITS` rules apply to `limit` and `per_page`. Neither `regulations_get_document` nor `regulations_get_cfr_section` accepts `limit` for `max_chars`.

Aliases accept equivalent key styles such as `asOfDate`. An empty string means omission for `order`, `docket_type` and optional array filters such as `agency` and `document_type`. Whitespace alone and empty document types inside arrays still fail.

`parseToolArguments` accepts unique option matches regardless of case or surrounding spaces, including array entries. It can also wrap a lone nonblank string without commas or newlines as a one-item array. These repairs run separately. On a Federal Register search, `document_type: ["rule"]` matches `RULE`, but the lone string must be `"RULE"`. Each source keeps its own document types. A presidential subtype belongs in `presidential_document_type`.

---

## Known Limitations

- **Federal Register navigation ends at the last page that fits in 10,000 items.** At 499 per page, 20 pages reach 9,980 records. A `count` of 10,000 is a lower bound. Narrow publication dates for deeper searches. `list_open_comments` fetches its upstream window at 2,000 per page before filtering and paging locally.
- **Regulations.gov serves 40 pages per query.** At 250 per page that reaches 10,000 records. `find_comments` can continue with a cursor, subject to the timestamp and ordering constraints in § 7. For `get_docket` narrow with `search_term` or `document_types`. For `search_dockets` narrow by agency, type or search term.
- **Comment bodies can be attachment-only.** Detail responses carry stub text such as "See Attached" or an empty body when attachments hold the substance. `find_comments(comment_id)` flags `attachmentOnly` and returns attachment download URLs; list responses expose neither the body nor attachment presence. The server does not fetch or parse attachment binaries; callers retrieve the files separately.
- **eCFR historical coverage starts ~2017.** Point-in-time reads before 2017-01-01 are rejected as `date_out_of_range`; the server can't synthesize CFR text that eCFR doesn't retain.
- **Regulations.gov coverage is agency-dependent.** Not every FR document has a Regulations.gov docket, and not every docket accepts comments. `commentCount`/`docketId` are null when absent — the server reports the gap rather than fabricating a docket.
- **Regulations.gov rate limit (1,000 req/hr per shared key).** A heavy comment-retrieval session can hit it; `search_dockets`/`find_comments`/`get_docket` surface `rate_limited` distinctly from other 5xx so the agent can back off rather than retry-storm.

---

## API Reference

### Federal Register (keyless) — `GET https://www.federalregister.gov/api/v1/documents.json`
- **Filters** (`conditions[...]`): `term` (full text), `type[]` (PRORULE/RULE/NOTICE/PRESDOCU), `agencies[]` (agency slug), `publication_date[gte|lte|is]` (`is` serves citation resolution), `comment_date[gte|lte]` (open-comment window), `cfr[title]`, `cfr[part]`, `docket_id`, `regulation_id_number`, `executive_order_numbers[]` (bare digits only; `EO 14192` and `014192` answer 0 with HTTP 200), `presidential_document_type[]` (an unknown value is a 400), `president` (an unknown slug is a 400), `signing_date[gte|lte]`, `significant` (`1` / `0`; the Federal Register reads only `1` as true, and `0` matches only documents flagged not significant), `effective_date[gte|lte]`.
- **Field selection:** `fields[]` — request only what's needed. Key fields: `document_number`, `title`, `type`, `abstract`, `publication_date`, `agencies` (objects with `name`, `raw_name`, `slug`; an entry carried by `raw_name` alone has no slug — e.g. "Office of the Secretary"), `docket_ids`, `regulation_id_numbers`, `cfr_references`, `comments_close_on`, `effective_on`, `disposition_notes`, `corrections`, `correction_of`, `significant`, `subtype`, `presidential_document_number`, `signing_date`, `president` (set on every document — the president in office at publication — so read only on presidential documents), `html_url`, `regulations_dot_gov_info`, `body_html_url`/`full_text_xml_url`/`raw_text_url` (single-doc).
- **Pagination.** The API serves `per_page` from 1 to 2,000. A larger size or a page ending past item 10,000 returns HTTP 400. `count` stops at 10,000. A page within the limit but beyond the matches returns no rows. Direct `page=N` requests work even when `next_page_url` carries `search_after_cursor`.
- **Single document:** `GET /documents/{document_number}.json`. Returns both `regulations_dot_gov_info` (single-docket convenience block) AND a `dockets[]` array when multiple dockets are present; handler should prefer `regulations_dot_gov_info.docket_id` and `regulations_dot_gov_info.document_id` for the primary cross-source handles.
- **Public inspection:** `GET /public-inspection-documents/current.json` (latest daily list) and `GET /public-inspection-documents.json?conditions[available_on]=YYYY-MM-DD` (historical business day, late 2011 onward). Returns `{ count, regular_filings_updated_at, special_filings_updated_at, results[] }` with the whole day's filings; upstream ignores filter/paging parameters, so filtering and paging happen locally.
- **Agencies reference:** `GET /agencies.json`, with `name`, `slug`, `short_name`, and `parent_id`, supplies optional name/acronym resolution. Unknown values remain subject to the document endpoint's validation.
- **Order:** `order=relevance|newest|oldest`. An unrecognized value is silently ignored (200) — including `comment_date`, so there is no server-side comment-deadline order.
- **400s:** a rejected condition answers `{"errors":{"<field>":"<message>"}}`, one key per rejected field (`agencies`: "invalid value" — the body never says which slug; `publication_date` / `comment_date`: "… is not a valid date."). A bad `type` or an unknown `order` is not a 400.

### eCFR (keyless) — `https://www.ecfr.gov/api`
- **Titles:** `GET /versioner/v1/titles.json` → the 50 titles with `latest_amended_on`, `latest_issue_date`, `up_to_date_as_of`, `reserved`.
- **Structure:** `GET /versioner/v1/structure/{date}/title-{n}.json` → the title's whole tree down to every section and appendix (`identifier`, `label`, `label_description`, `type`, `reserved`, `generated_id` on subject groups, `children`, `descendant_range`); labels carry inline markup (`<em>`, `<sub>`, `<span>`) and entities (`&amp;`, `&lt;`).
- **Ancestry:** `GET /versioner/v1/ancestry/{date}/title-{n}.json?part={p}&section={s}` → the full hierarchy path for a cite (used to build `hierarchyPath`; a failure falls back to the cited levels, see `regulations_get_cfr_section`).
- **Versions:** `GET /versioner/v1/versions/title-{n}.json?part={p}&section={s}&issue_date[gte]={d}&page={n}` → `{content_versions[], meta}`. Rows carry `date`, `amendment_date` (equal to `date`), `issue_date`, `identifier`, `name`, `part`, `subpart`, `type`, `substantive`, `removed`; `meta` carries `result_count` (a string), `latest_amendment_date`, `latest_issue_date`, and past 1,000 rows `page` / `per_page` / `total_pages`. Pages are a fixed 1,000 rows; `per_page` and an `amendment_date` filter are unpermitted (400).
- **Full text:** `GET /versioner/v1/full/{date}/title-{n}.xml?part={p}&section={s}` → section/part XML (`<DIV8 TYPE="SECTION">` with `<HEAD>`/`<P>`; carries `hierarchy_metadata` citation). `{date}` is the point-in-time date (YYYY-MM-DD).
- **Search:** `GET /search/v1/results?query={q}&date={d}&per_page={n}&page={p}` → one hit per matching section version (`hierarchy`, `hierarchy_headings`, `headings`, `full_text_excerpt`, `score`, `starts_on`, `ends_on`); `meta` has `total_count` (capped at 10,000), `total_pages`, `current_page`. A page reaching past the 10,000th hit answers 400. Keyless full-text search — the live fallback for `browse_cfr` search before the mirror is ready.

### Regulations.gov v4 (key required) — `https://api.regulations.gov/v4`, header `X-Api-Key: {key}`
- **JSON:API shape:** every record is `{ type, id, attributes: {...} }`; lists are `data[]`, `meta` carries `totalElements`, `hasNextPage`, and `aggregations` (facet counts by `documentType`/`agencyId`).
- **Documents:** `GET /documents?filter[searchTerm]={q}&filter[docketId]={id}&filter[documentType]={t}&page[size]={n}&page[number]={p}&sort=-postedDate`; `filter[frDocNum]={number}` is an exact, case-sensitive match on the FR number (`E9-25990` hits, `e9-25990` does not); `GET /documents/{documentId}` returns one document (404 when missing), and `?include=attachments` adds its attachments. Attributes: `docketId`, `documentType`, `subtype`, `title`, `postedDate`, `commentEndDate`, `objectId`, `frDocNum`, `withdrawn`, `openForComment`; the single-document route also carries `fileFormats`, `docAbstract`, `pageCount`, and `restrictReasonType` (the list never carries `fileFormats`). `sort` overrides `filter[searchTerm]` relevance order, so a text search drops `sort`.
- **Dockets:** search `GET /dockets?filter[searchTerm]={q}&filter[agencyId]={a}&filter[docketType]={t}&page[size]={n}&page[number]={p}` (attributes: `docketId`, `docketType`, `title`, `agencyId`, `lastModifiedDate`, `objectId`, `highlightedContent`; omit `sort` to preserve relevance order); single docket `GET /dockets/{docketId}` (attributes: `docketType`, `title`, `agencyId`, `rin`, `objectId`, `program`, `dkAbstract`, `modifyDate`).
- **Comments:** list `GET /comments?filter[commentOnId]={documentObjectId}` or `filter[docketId]={id}`, `sort=-postedDate` or `sort=lastModifiedDate,documentId` with an inclusive `filter[lastModifiedDate][ge]` when a walk restarts, optionally `filter[searchTerm]` (hits carry `highlightedContent`) and `filter[postedDate][ge]` / `[le]` (`yyyy-MM-dd`). Detail `GET /comments/{commentId}?include=attachments`. **Critical shape (confirmed live):** `attributes.comment` is always `''` (empty string) at list level — the body is never populated in list responses. In detail responses, `comment` contains HTML body text (substantive for citizen comments) or a stub string like "See Attached" / "See attached" for attachment-primary submissions. `attributes.fileFormats` is always `null` at both list and detail level — attachments live in `relationships.attachments.data[]` (ID list) and `included[]` (full records with `attributes.fileFormats[].fileUrl`), only present when `?include=attachments` is specified on the detail call.
- **Constraints:** `page[size]` **minimum 5**, maximum 250; **max 40 pages per query** (10,000 records at 250; `page[number]=41` is a 400, "Page number parameter is greater than allowed. Maximum value is 40.") — comment walks can restart at the last modification timestamp using the [inclusive date filter](https://open.gsa.gov/api/regulationsgov/#searching-for-comments-1). `meta.totalPages` is `min(ceil(totalElements / page[size]), 40)`, and a page past it within 40 returns `data: []`. Rate limit **1,000 req/hr per key**; 429 carries `Retry-After`. Invalid key → **HTTP 403**, `{ error: { code: "API_KEY_INVALID", message } }`.
- **Two statuses mean "no such record", and 400 is overloaded (confirmed live).** A single-resource lookup whose ID is well formed but matches nothing answers **404** (`"The docket with the specified ID could not be found."`); one whose ID the API cannot parse answers **400** with `{"errors":[{"status":"400","title":"Invalid ID: NO-SUCH-DOCKET-XYZ"}]}`. The same 400 also carries genuine caller mistakes — `"Invalid filter field name: bogusFilter"`, `"Page size parameter must be a positive number of 5 or greater."` — so the service discriminates on the `Invalid ID:` title, not on the status: that one maps to `not_found` with the tool's recovery hint, and every other 400 keeps its `InvalidParams` classification and upstream body. List endpoints never take this path — a bogus `filter[docketId]` returns **200** with `data: []`.

### Cross-source key map
| Handle | Lives on | Chains to |
|:-------|:---------|:----------|
| FR `document_number` | FR search/document/public-inspection (`pendingRules` on `get_cfr_section`) | `regulations_get_document`, `regulations_find_comments(fr_document_number)` |
| `docket_id` | `regulations_search_dockets`, FR `docket_ids` / `regulations_dot_gov_info.docket_id` | `regulations_get_docket`, `regulations_find_comments(docket_id)` |
| Regulations.gov document `objectId` | `get_docket` documents[] | `regulations_find_comments(document_object_id)` |
| Regulations.gov document ID | `get_document` `regulationsGovDocumentId` / `get_docket` documents[] | `regulations_find_comments(document_object_id)` (resolved to the object ID), `regulations_get_docket(document_id)` (files + attachments) |
| Executive order number | `presidential.number` on a presidential document | `regulations_search_rules(executive_order_number)` |
| `versions[].date` | `regulations_browse_cfr` versions mode | `regulations_get_cfr_section(date)` |
| `cfr_references` (title + part) | FR document | `regulations_get_cfr_section`, `regulations_browse_cfr` |
| `commentId` | `find_comments` list | `regulations_find_comments(comment_id)` (detail + attachments) |

---

## Review pass

**Reviewer:** independent design review (2026-06-13). All API probes run live against the real endpoints.

### Changes made

**1. Federal Register search window**

The last reachable page depends on the applied page size. `page_out_of_window` reports that page before any HTTP request. The reachable count and the 10,000-item count ceiling can differ when the page size does not divide 10,000.

**2. `regulations_find_comments` comment body / attachment detection corrected (tool detail + API Reference)**

Live probing revealed two critical errors in the original design:

- **List endpoint returns neither body text nor attachment info.** `attributes.comment` is always `''` (empty string) in list responses; the `relationships` block is absent entirely (not present, not empty — the JSON:API `relationships` key does not appear in list items); `attributes.fileFormats` is always `null`. The body, attachment existence, and attachment URLs are only available from the detail endpoint (`GET /v4/comments/{id}?include=attachments`). The original design implied `hasInlineBody` could be derived from the list response; this is not possible. Replaced with a documented warning comment in the output schema noting that `comment_id` detail mode is required.
- **Attachment-primary submissions can have a cover note or an empty body.** `attachmentOnly` is true when attachments exist and `bodyText` is empty or a recognized cover note. The original body remains available; substantive inline text keeps the flag false.
- **`fileFormats` location corrected.** Top-level `attributes.fileFormats` is always `null` on comment records (list and detail). Attachment download URLs live in `included[].attributes.fileFormats[].fileUrl` (only present when `?include=attachments`). The output schema's `attachments[].formats[]` field was corrected from `url` to `fileUrl` to match the live API shape.
- The API Reference Comments row was rewritten to document all three of these behaviors precisely.

**3. eCFR structure node types expanded**

The design listed only `"title" | "chapter" | "subchapter" | "subpart" | "part" | "section"` as node types. Live probing of title-40 structure confirmed additional types: `appendix`, `subject_group`, `hed1`. The `type` field description was updated to reflect the full observed set and to note unknown types should be treated as passthrough.

**4. eCFR title field added**

`latest_issue_date` is present on every title object in `/versioner/v1/titles.json` but was missing from the API Reference. Added.

**5. FR single-document `dockets` array noted**

Live probing of the single-document endpoint confirmed it returns both `regulations_dot_gov_info` (convenience block for the primary docket) AND a `dockets[]` array. The API Reference was updated to note this and to steer the implementation toward `regulations_dot_gov_info.*` for the primary cross-source handles.

### Items confirmed correct (no change needed)

- Truncation fields `truncated`/`shown` are `.optional()` throughout — correct, avoids `-32007` ValidationError on non-truncated results.
- `REGULATIONS_GOV_API_KEY` is `z.string().optional()` with per-tool enforcement — correct keyless-core split.
- Regulations.gov `page[size]` minimum of 5 — confirmed live (400 error on size=3).
- Regulations.gov `page[number]` max of 40 (10,000 records at `page[size]` 250) — confirmed live: `meta.totalPages` caps at 40 and page 41 is a 400.
- eCFR `<DIV8 TYPE="SECTION">` XML structure with `hierarchy_metadata` citation attribute — confirmed live.
- Mirror aux-table idempotent creation (`CREATE TABLE IF NOT EXISTS` in `sync` routine, not migrations) — correctly documented; this is the build-correctness requirement.
- Identity: `federal-regulations-mcp-server` (hyphenated, no Title Case) — already set correctly.
- No DataCanvas — confirmed appropriate; comment corpora and rule lists are not analytical SQL workloads.
- Regulations.gov 403 on invalid key (not 401) — confirmed in API Reference.
- `commentOn` field in comment detail routes to `commentOnDocumentId` in the output — mapping confirmed live.
