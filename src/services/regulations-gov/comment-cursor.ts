/**
 * @fileoverview Stateless Regulations.gov comment walks. The last modification
 * second is inclusive, so a new window replays through the last emitted ID.
 * @module services/regulations-gov/comment-cursor
 */

import { hash } from 'node:crypto';
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import type { JsonApiList, RawCommentAttributes } from './types.js';

const id = z.string().regex(/^[A-Za-z0-9_-]+$/);
const timeMs = z
  .int()
  .min(Date.parse('0001-01-01T00:00:00Z'))
  .max(Date.parse('9999-12-31T23:59:59.999Z'));
const marker = z.strictObject({ id, time: timeMs });
const second = (ms: number) => Math.floor(ms / 1000);
const position = z.strictObject({
  page: z.int().positive(),
  total: z.int().positive(),
  // Present from page two on. Track the first second to detect a saturated window.
  history: z.strictObject({ first: timeMs, last: marker }).optional(),
  // Present after the first window, even once the overlap has been consumed.
  boundary: marker.optional(),
  replay: z.boolean(),
});
type Position = z.infer<typeof position>;

const eastern = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'America/New_York',
  dateStyle: 'short',
  timeStyle: 'medium',
});

const pageSchema = z.object({
  meta: z.object({
    totalElements: z.int().nonnegative(),
    pageSize: z.int().optional(),
    pageNumber: z.int().optional(),
    numberOfElements: z.int().optional(),
  }),
  data: z.array(
    z.object({
      id,
      attributes: z.object({
        lastModifiedDate: z.iso.datetime({ offset: true }).transform(Date.parse).pipe(timeMs),
      }),
    }),
  ),
});

/** A rejected filter or a response that cannot certify a safe continuation. */
export function cursorUnavailable(message: string): McpError {
  return new McpError(JsonRpcErrorCode.SerializationError, message, {
    reason: 'cursor_unavailable',
  });
}

/** Bind the checksum to the normalized query without copying search text into the token. */
function encode(state: Position, query: string): string {
  const payload = Buffer.from(JSON.stringify(state)).toString('base64url');
  return `${hash('sha256', query + payload)}.${payload}`;
}

function decode(token: string, query: string, ceiling: number): Position | null {
  const separator = token.indexOf('.');
  if (separator < 0) return null;
  const payload = token.slice(separator + 1);
  if (token.slice(0, separator) !== hash('sha256', query + payload)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payload, 'base64url').toString());
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  const result = position.safeParse(parsed);
  if (!result.success) return null;
  const state = result.data;
  if (
    state.page > ceiling ||
    (state.page === 1 ? state.history !== undefined : !state.history) ||
    (state.page === 1 && !state.replay) ||
    (state.replay && !state.boundary) ||
    (state.history &&
      (state.history.last.time < state.history.first ||
        (state.boundary && second(state.history.first) < second(state.boundary.time)))) ||
    Buffer.from(JSON.stringify(state)).toString('base64url') !== payload
  ) {
    return null;
  }
  return state;
}

/** Open before resolving the document. A null result means the cursor cannot be used for this query. */
export function openCommentCursor(token: string, query: string, ceiling: number) {
  const state = token === '*' ? undefined : decode(token, query, ceiling);
  if (state === null) return null;
  const page = state?.page ?? 1;
  const boundary = state?.boundary;
  return {
    page,
    since: boundary && eastern.format(boundary.time),
    advance(raw: JsonApiList<RawCommentAttributes>, perPage: number) {
      const parsed = pageSchema.safeParse(raw);
      if (!parsed.success)
        throw cursorUnavailable('Missing or invalid comment ID, modification time or page data.');
      const { data, meta } = parsed.data;
      const totalCount = state?.total ?? meta.totalElements;
      const offset = (page - 1) * perPage;
      if (
        (meta.pageSize !== undefined && meta.pageSize !== perPage) ||
        (meta.pageNumber !== undefined && meta.pageNumber !== page) ||
        (meta.numberOfElements !== undefined && meta.numberOfElements !== data.length) ||
        data.length !== Math.max(0, Math.min(perPage, meta.totalElements - offset))
      ) {
        throw cursorUnavailable('Regulations.gov returned an inconsistent comment page.');
      }

      let last = state?.history?.last;
      /**
       * An offset replay can start before the previous page's final ID,
       * including across a digit-width change where the sort can't catch it.
       * A new inclusive window has no history and must see the boundary again.
       */
      const seen = new Set(last ? [last.id] : []);
      let first = state?.history?.first;
      let replay = state?.replay ?? false;
      let skip = 0;
      for (const row of data) {
        const time = row.attributes.lastModifiedDate;
        const commentId = row.id;
        if (
          seen.has(commentId) ||
          (boundary && second(time) < second(boundary.time)) ||
          (last &&
            (time < last.time ||
              (time === last.time && last.id.length === commentId.length && commentId < last.id)))
        ) {
          throw cursorUnavailable('Regulations.gov returned repeated or out-of-order comments.');
        }
        seen.add(commentId);
        first ??= time;
        last = { id: commentId, time };
        if (boundary && replay) {
          skip++;
          if (time > boundary.time || (commentId === boundary.id && time !== boundary.time))
            throw cursorUnavailable('The comment marking the overlap is missing.');
          if (commentId === boundary.id) replay = false;
        } else if (commentId === boundary?.id) {
          throw cursorUnavailable('Regulations.gov repeated the overlap marker.');
        }
      }

      const more = offset + data.length < meta.totalElements;
      if (replay && (!more || page === ceiling))
        throw cursorUnavailable('The comment marking the overlap is missing.');
      if (!more || !last || first === undefined) return { skip, totalCount };
      if (page === ceiling && second(first) === second(last.time)) {
        return { skip, totalCount, stalled: true };
      }

      const next: Position =
        page === ceiling
          ? { page: 1, total: totalCount, boundary: last, replay: true }
          : { page: page + 1, total: totalCount, history: { first, last }, boundary, replay };
      return { skip, totalCount, nextCursor: encode(next, query) };
    },
  };
}

/** A validated request for one upstream page. */
export type CommentCursor = NonNullable<ReturnType<typeof openCommentCursor>>;
