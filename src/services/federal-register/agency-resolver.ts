/** @fileoverview Optional name and acronym resolution against the Federal Register agency catalog. */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import { timeout, validationError } from '@cyanheads/mcp-ts-core/errors';
import { requestBudget } from '../request-budget.js';

const CATALOG_TTL_MS = 24 * 60 * 60 * 1_000;
const LOOKUP_TIMEOUT_MS = 2_000;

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
}

function normalizedName(name: string): string {
  const words = name.toLowerCase().trim().replaceAll('&', ' and ').split(/\s+/);
  let start = 0;
  while (start < words.length) {
    const word = words[start];
    if (word === 'the' || word === 'us' || word === 'u.s.') start++;
    else if (word === 'united' && words[start + 1] === 'states') start += 2;
    else break;
  }
  if (words[start] === 'department' && words[start + 1] === 'of') {
    start += words[start + 2] === 'the' ? 3 : 2;
    words.push('department');
  }
  return words.slice(start).join(' ');
}

function suggest(values: string[], catalog: Catalog): string {
  const words = new Set(
    values
      .flatMap((v) => normalizedName(v).split(/[\s-]+/))
      .filter((w) => w && !['department', 'of', 'the', 'and'].includes(w)),
  );
  const names = [...catalog.bySlug.values()]
    .filter((a) =>
      normalizedName(a.name)
        .split(/[\s-]+/)
        .some((w) => words.has(w)),
    )
    .map((a) => a.name);
  return names.length ? ` Related agencies: ${names.join(', ')}.` : '';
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
  return { bySlug, byName, byAcronym, byNormalized };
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

    const lookup = new AbortController();
    const timer = setTimeout(
      () => lookup.abort(new DOMException('Agency catalog lookup timed out.', 'TimeoutError')),
      budget.attemptMs(LOOKUP_TIMEOUT_MS),
    );
    const signal = AbortSignal.any([budget.signal, lookup.signal]);
    let raw: unknown;
    try {
      const response = await fetch(this.url, { signal });
      if (response.ok) raw = await response.json();
      else await response.body?.cancel();
    } catch (error) {
      checkRequest();
      if (error instanceof Error && error.name === 'AbortError' && !signal.aborted) throw error;
      if (!signal.aborted && !(error instanceof TypeError || error instanceof SyntaxError))
        throw error;
      return undefined;
    } finally {
      clearTimeout(timer);
    }
    checkRequest();
    if (signal.aborted) return undefined;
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
          resolved.agencies.filter((v) => !catalog.bySlug.has(v)),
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
