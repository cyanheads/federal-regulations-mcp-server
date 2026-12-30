/**
 * @fileoverview Exercise pre-validation on raw MCP arguments.
 * @module tests/helpers/call-wire
 */

import { runToolContract } from '@cyanheads/mcp-ts-core/testing';

/** Accept client spellings and malformed values outside the advertised schema. */
export function callWire(
  definition: Parameters<typeof runToolContract>[0],
  args: Record<string, unknown>,
) {
  return runToolContract(definition, args);
}
