/**
 * @fileoverview Test helper: read a resource through the framework's resource
 * handler factory (`createWorkerHandler` with `decodeResourceParams: true`,
 * matching `src/index.ts`) and return the parsed JSON-RPC reply or its error.
 *
 * A resource definition's `handler(...)` called directly returns the throw
 * site's `McpError` as built, without the declared `recovery` the factory fills
 * in for a failure whose `data.reason` names an `errors[]` entry. Resources have
 * no contract runner, so this serves the definition from `createWorkerHandler`
 * and sends it a 2026-07-28 `resources/read` request — the path the `api-testing`
 * skill prescribes for asserting a resource's wire envelope.
 *
 * @module tests/helpers/read-resource
 */

import type { AnyResourceDefinition } from '@cyanheads/mcp-ts-core';
import { createWorkerHandler } from '@cyanheads/mcp-ts-core/worker';

/** Protocol revision the request is sent under, in both header and envelope. */
const PROTOCOL_VERSION = '2026-07-28';

/** The JSON-RPC error of a failed `resources/read`. */
export interface ResourceReadError {
  code: number;
  data?: Record<string, unknown> & { reason?: string; recovery?: { hint?: string } };
  message: string;
}

/** The parsed JSON-RPC reply of a `resources/read` request. */
export interface ResourceReadReply {
  error?: ResourceReadError;
  result?: { contents?: Array<{ mimeType?: string; text?: string; uri?: string }> };
}

/**
 * Read `uri` from a server holding only `definition` (with
 * `decodeResourceParams: true`) and return the parsed JSON-RPC reply.
 */
export async function readResourceOverWire(
  definition: AnyResourceDefinition,
  uri: string,
): Promise<ResourceReadReply> {
  const handler = createWorkerHandler({
    name: 'resource-read-test',
    title: 'resource-read-test',
    decodeResourceParams: true,
    tools: [],
    resources: [definition],
    prompts: [],
  });
  const response = await handler.fetch(
    new Request('http://localhost/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': PROTOCOL_VERSION,
        'mcp-method': 'resources/read',
        'mcp-name': uri,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'resources/read',
        params: {
          uri,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': PROTOCOL_VERSION,
            'io.modelcontextprotocol/clientCapabilities': {},
            'io.modelcontextprotocol/clientInfo': { name: 'resource-read-test', version: '0.0.0' },
          },
        },
      }),
    }),
    { LOG_LEVEL: 'error' },
    { waitUntil: () => undefined, passThroughOnException: () => undefined } as never,
  );
  const text = await response.text();
  const json = text.startsWith('{')
    ? text
    : (text
        .split('\n')
        .find((line) => line.startsWith('data:'))
        ?.slice('data:'.length) ?? '');
  return JSON.parse(json) as ResourceReadReply;
}

/**
 * Read `uri` from a server holding only `definition`, and return the JSON-RPC
 * error it answers with. Throws when the read succeeds, since every caller is
 * asserting a failure.
 */
export async function readResourceError(
  definition: AnyResourceDefinition,
  uri: string,
): Promise<ResourceReadError> {
  const reply = await readResourceOverWire(definition, uri);
  if (!reply.error) {
    throw new Error(`Expected ${uri} to fail; it answered ${JSON.stringify(reply)}`);
  }
  return reply.error;
}
