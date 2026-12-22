/**
 * @fileoverview Server-specific environment configuration for
 * federal-regulations-mcp-server. Lazy-parsed Zod schema, separate from the
 * framework's own config. Maps the three data-source base URLs, the optional
 * Regulations.gov API key, the eCFR mirror settings, and whether an over-ceiling
 * page size or text window is clamped or rejected.
 *
 * `REGULATIONS_GOV_API_KEY` is optional: the keyless core (Federal Register +
 * eCFR tools) is a complete deployment without it. The three Regulations.gov
 * tools enforce its presence per-call (an actionable `auth_required` error), so
 * its absence is a valid startup state, not a configuration failure.
 *
 * @module config/server-config
 */

import process from 'node:process';
import { z } from '@cyanheads/mcp-ts-core';
import { parseEnvConfig } from '@cyanheads/mcp-ts-core/config';
import { configurationError } from '@cyanheads/mcp-ts-core/errors';

const ServerConfigSchema = z.object({
  /** api.data.gov key for the Regulations.gov leg. Absent = keyless-core deployment. */
  regulationsGovApiKey: z
    .string()
    .optional()
    .describe(
      'api.data.gov key for the Regulations.gov tools (search_dockets, get_docket, find_comments).',
    ),
  federalRegisterBaseUrl: z
    .string()
    .url()
    .default('https://www.federalregister.gov/api/v1')
    .describe('Federal Register API v1 base URL.'),
  ecfrBaseUrl: z.string().url().default('https://www.ecfr.gov/api').describe('eCFR API base URL.'),
  regulationsGovBaseUrl: z
    .string()
    .url()
    .default('https://api.regulations.gov/v4')
    .describe('Regulations.gov API v4 base URL.'),
  ecfrMirrorPath: z
    .string()
    .default('./data/ecfr-mirror.sqlite')
    .describe('Filesystem path for the eCFR SQLite mirror database.'),
  ecfrMirrorRefreshCron: z
    .string()
    .optional()
    .describe(
      'Cron expression for an in-process eCFR mirror refresh (HTTP transport only). Unset registers no job. Each run re-harvests every configured title in full.',
    ),
  ecfrMirrorTitles: z
    .string()
    .optional()
    .describe(
      'Comma-separated CFR title numbers to scope the mirror to (e.g. "21,40"). Omit to mirror all 50 titles. A partial mirror still serves its baked titles from the index; cites outside the set fall through to the live eCFR API.',
    ),
  clampLimits: z
    .stringbool()
    .default(true)
    .describe(
      'Serve a per_page or max_chars above its ceiling at the ceiling, with a notice. false advertises and enforces the ceiling as a schema maximum instead.',
    ),
  normalizeInputs: z.stringbool().default(true),
  resolveAgencies: z
    .stringbool()
    .default(true)
    .describe(
      'Resolve Federal Register agency names and acronyms and include sub-agencies in public inspection. Set false to match only direct slugs in public inspection.',
    ),
});

export type ServerConfig = z.infer<typeof ServerConfigSchema>;

let _config: ServerConfig | undefined;

/**
 * Lazily parse and cache the server config from the environment. Throws a
 * `ConfigurationError` when the environment file cannot be read or a
 * configured value fails validation.
 */
export function getServerConfig(): ServerConfig {
  if (_config) return _config;

  // The mirror reads its path during import, before createApp loads .env.
  // Native loading keeps variables supplied by the process environment.
  try {
    process.loadEnvFile();
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      throw configurationError('Failed to load .env from the working directory.', undefined, {
        cause: error,
      });
    }
  }

  _config = parseEnvConfig(ServerConfigSchema, {
    regulationsGovApiKey: 'REGULATIONS_GOV_API_KEY',
    federalRegisterBaseUrl: 'FEDERAL_REGISTER_BASE_URL',
    ecfrBaseUrl: 'ECFR_BASE_URL',
    regulationsGovBaseUrl: 'REGULATIONS_GOV_BASE_URL',
    ecfrMirrorPath: 'ECFR_MIRROR_PATH',
    ecfrMirrorRefreshCron: 'ECFR_MIRROR_REFRESH_CRON',
    ecfrMirrorTitles: 'ECFR_MIRROR_TITLES',
    clampLimits: 'REGULATIONS_CLAMP_LIMITS',
    normalizeInputs: 'REGULATIONS_NORMALIZE_INPUTS',
    resolveAgencies: 'REGULATIONS_RESOLVE_AGENCIES',
  });
  return _config;
}
