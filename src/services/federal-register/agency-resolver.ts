/** @fileoverview Optional name and acronym resolution against the Federal Register agency catalog. */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import {
  JsonRpcErrorCode,
  McpError,
  timeout,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { fetchWithTimeout } from '@cyanheads/mcp-ts-core/utils';
import { requestBudget } from '../request-budget.js';

const CATALOG_TTL_MS = 24 * 60 * 60 * 1_000;
const LOOKUP_TIMEOUT_MS = 2_000;

/**
 * Common acronyms missing from the Federal Register's `short_name` field.
 * Seeded only for existing slugs when the catalog has no such acronym.
 */
const FALLBACK_ACRONYMS: ReadonlyArray<readonly [acronym: string, slug: string]> = [
  ['fincen', 'financial-crimes-enforcement-network'],
  ['neh', 'national-endowment-for-the-humanities'],
  ['imls', 'institute-of-museum-and-library-services'],
  ['acl', 'community-living-administration'],
  ['bfs', 'bureau-of-the-fiscal-service'],
  ['usitc', 'international-trade-commission'],
  ['cbp', 'u-s-customs-and-border-protection'],
  ['uspto', 'patent-and-trademark-office'],
  ['osmre', 'surface-mining-reclamation-and-enforcement-office'],
  ['exim', 'export-import-bank'],
  ['cncs', 'corporation-for-national-and-community-service'],
  ['bea', 'economic-analysis-bureau'],
];

const FUNCTION_WORDS = new Set([
  'of',
  'the',
  'and',
  'for',
  'in',
  'on',
  'to',
  'by',
  'at',
  'as',
  'or',
  'an',
  'with',
  'from',
  'under',
  'into',
]);

/** Generic structural and country words that can break ties but cannot match on their own. */
const GENERIC_WORDS = new Set([
  'agency',
  'agencies',
  'administration',
  'american',
  'america',
  'authority',
  'board',
  'bureau',
  'center',
  'centers',
  'commission',
  'committee',
  'corporation',
  'council',
  'department',
  'division',
  'federal',
  'foundation',
  'government',
  'institute',
  'institutes',
  'interagency',
  'national',
  'office',
  'offices',
  'program',
  'programs',
  'service',
  'services',
  'states',
  'system',
  'systems',
  'united',
  'us',
]);

const agencyCatalog = z
  .array(
    z.object({
      child_slugs: z.array(z.string().min(1)).optional(),
      name: z.string().min(1),
      parent_id: z.number().nullable(),
      short_name: z.string().nullable(),
      slug: z.string().min(1),
    }),
  )
  .min(1);

type Agency = z.infer<typeof agencyCatalog>[number];

/** One changed agency filter, for the calling tool's notice and metrics. */
export interface AgencyRewrite {
  original: string;
  slug: string;
}

interface Catalog {
  byAcronym: Map<string, Agency[]>;
  byName: Map<string, Agency>;
  byNormalized: Map<string, Agency | null>;
  bySlug: Map<string, Agency>;
  searchable: Array<{ agency: Agency; tokens: Set<string> }>;
}

function normalizedName(name: string): string {
  const words = name
    .toLowerCase()
    .replaceAll('&', ' and ')
    .trim()
    .split(/[\s-]+/);
  let start = 0;
  while (start < words.length) {
    const word = words[start];
    if (word === 'the' || word === 'us' || word === 'u.s.') start++;
    else if (word === 'united' && words[start + 1] === 'states') start += 2;
    else if (word === 'u' && words[start + 1] === 's') start += 2;
    else break;
  }
  if (words[start] === 'department' && words[start + 1] === 'of') {
    start += words[start + 2] === 'the' ? 3 : 2;
    words.push('department');
  }
  return words.slice(start).join(' ');
}

function suggestionTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  for (const word of text
    .toLowerCase()
    .replace(/['’.]/g, '')
    .split(/[^a-z0-9]+/)) {
    if (word.length > 1 && !FUNCTION_WORDS.has(word)) tokens.add(word);
  }
  return tokens;
}

function suggest(values: string[], catalog: Catalog): string {
  const matched = new Set<Agency>();
  for (const value of values) {
    const specificTokens: string[] = [];
    const genericTokens: string[] = [];
    for (const token of suggestionTokens(value)) {
      (GENERIC_WORDS.has(token) ? genericTokens : specificTokens).push(token);
    }
    if (!specificTokens.length) continue;
    let bestSpecific = 0;
    let bestTotal = 0;
    let best: Agency[] = [];
    for (const { agency, tokens } of catalog.searchable) {
      let specific = 0;
      for (const token of specificTokens) {
        if (tokens.has(token)) specific++;
      }
      if (specific === 0 || specific < bestSpecific) continue;
      let total = specific;
      for (const token of genericTokens) {
        if (tokens.has(token)) total++;
      }
      if (specific > bestSpecific || total > bestTotal) {
        bestSpecific = specific;
        bestTotal = total;
        best = [agency];
      } else if (total === bestTotal) {
        best.push(agency);
      }
    }
    for (const agency of best) matched.add(agency);
  }
  if (!matched.size) return '';
  const names = [...matched]
    .sort((a, b) => a.name.localeCompare(b.name, 'en'))
    .map(({ name, slug }) => `${name} (${slug})`);
  return ` Related agencies: ${names.join(', ')}.`;
}

function indexCatalog(agencies: Agency[]): Catalog {
  const byNormalized = new Map<string, Agency | null>();
  const bySlug = new Map<string, Agency>();
  const byName = new Map<string, Agency>();
  const byAcronym = new Map<string, Agency[]>();
  for (const agency of agencies) {
    bySlug.set(agency.slug.toLowerCase(), agency);
    byName.set(agency.name.toLowerCase(), agency);
    const normalized = normalizedName(agency.name);
    if (normalized) byNormalized.set(normalized, byNormalized.has(normalized) ? null : agency);
    if (!agency.short_name) continue;
    const key = agency.short_name.toLowerCase();
    const matches = byAcronym.get(key);
    if (matches) matches.push(agency);
    else byAcronym.set(key, [agency]);
  }
  for (const [key, slug] of FALLBACK_ACRONYMS) {
    if (byAcronym.has(key)) continue;
    const agency = bySlug.get(slug);
    if (agency) byAcronym.set(key, [agency]);
  }
  const searchable = [...bySlug.values()].map((agency) => ({
    agency,
    tokens: suggestionTokens(agency.name),
  }));
  return { bySlug, byName, byAcronym, byNormalized, searchable };
}

/** Only public inspection filters locally, without an upstream validator for unknown values. */
function resolveValues(values: string[], catalog: Catalog, target: 'documents' | 'inspection') {
  const rewrites: AgencyRewrite[] = [];
  const errors: string[] = [];
  const agencies: string[] = [];
  for (const value of values) {
    const key = value.toLowerCase();
    let agency = catalog.bySlug.get(key) ?? catalog.byName.get(key);
    const matches = catalog.byAcronym.get(key);
    if (!agency && matches) {
      const eligible =
        matches.length === 1 ? matches : matches.filter((match) => match.parent_id === null);
      if (eligible.length === 1) agency = eligible[0];
      if (!agency) {
        const candidates = matches.map((match) => match.slug).sort();
        errors.push(
          `Agency acronym "${value}" is ambiguous. Choose a Federal Register agency slug: ${candidates.join(', ')}.`,
        );
        if (target === 'documents') break;
        continue;
      }
    }
    agency ??= catalog.byNormalized.get(normalizedName(value)) ?? undefined;
    if (!agency && target === 'inspection') {
      errors.push(`Unknown Federal Register agency "${value}".${suggest([value], catalog)}`);
      continue;
    }
    const slug = agency?.slug ?? value;
    if (slug !== value) rewrites.push({ original: value, slug });
    agencies.push(slug);
  }
  if (errors.length) {
    throw validationError(errors.join(' '), {
      reason: 'invalid_filter',
      parameters: ['agencies'],
      ...(target === 'documents' && {
        recovery: { hint: 'Pass one of the candidate Federal Register agency slugs in agencies.' },
      }),
    });
  }
  return { agencies, rewrites };
}

/** One cache per Federal Register service, scoped to its configured upstream. */
export class AgencyResolver {
  private cached?: { catalog: Catalog; expiresAt: number };
  private readonly url: string;

  constructor(url: string) {
    this.url = url;
  }

  private async load(ctx: Context): Promise<Catalog | undefined> {
    const budget = requestBudget(ctx);
    const checkRequest = () => {
      ctx.signal.throwIfAborted();
      if (budget.expired() || budget.signal.aborted) {
        throw timeout('Agency lookup exhausted the request’s upstream budget.', {
          reason: 'upstream_unavailable',
          errorSource: 'RequestBudget',
        });
      }
    };
    checkRequest();
    const cached = this.cached;
    if (cached && Date.now() < cached.expiresAt) return cached.catalog;

    let raw: unknown;
    try {
      const response = await fetchWithTimeout(this.url, budget.attemptMs(LOOKUP_TIMEOUT_MS), ctx, {
        signal: budget.signal,
      });
      raw = await response.json();
    } catch (error) {
      checkRequest();
      if (error instanceof SyntaxError || error instanceof TypeError) return undefined;
      if (!(error instanceof McpError)) throw error;
      if (error.cause instanceof Error && error.cause.name === 'AbortError') throw error.cause;
      // Only the configured catalog URL and its redirects are validated here.
      if (
        error.code === JsonRpcErrorCode.ValidationError ||
        error.code === JsonRpcErrorCode.Timeout ||
        error.code === JsonRpcErrorCode.ServiceUnavailable ||
        typeof error.data?.status === 'number'
      ) {
        return undefined;
      }
      throw error;
    }
    checkRequest();
    const parsed = agencyCatalog.safeParse(raw);
    if (!parsed.success) return undefined;
    const catalog = indexCatalog(parsed.data);
    this.cached = { catalog, expiresAt: Date.now() + CATALOG_TTL_MS };
    return catalog;
  }

  /** Resolve once per call. Missing catalog entries go to the document API unchanged. */
  async resolve(
    values: string[] | undefined,
    ctx: Context,
  ): Promise<{
    agencies: string[] | undefined;
    rewrites: AgencyRewrite[];
    suggestions?: () => string;
  }> {
    if (!values?.length) return { agencies: values, rewrites: [] };
    const catalog = await this.load(ctx);
    ctx.signal.throwIfAborted();
    if (!catalog) return { agencies: values, rewrites: [] };

    const resolved = resolveValues(values, catalog, 'documents');
    return {
      ...resolved,
      suggestions: () =>
        suggest(
          resolved.agencies.filter((v) => !catalog.bySlug.has(v.toLowerCase())),
          catalog,
        ),
    };
  }

  /** Resolve and expand against one snapshot. Missing hierarchy data requires direct matching. */
  async resolveForInspection(values: string[], ctx: Context) {
    const catalog = await this.load(ctx);
    ctx.signal.throwIfAborted();
    if (!catalog) return;
    const { agencies, rewrites } = resolveValues(values, catalog, 'inspection');
    // Set iteration visits appended descendants once, even for overlapping branches or cycles.
    const slugs = new Set(agencies.map((slug) => slug.toLowerCase()));
    for (const slug of slugs) {
      const children = catalog.bySlug.get(slug)?.child_slugs;
      if (!children) return;
      for (const child of children) slugs.add(child.toLowerCase());
    }
    return { slugs, rewrites };
  }
}
