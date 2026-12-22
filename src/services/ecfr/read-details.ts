/**
 * @fileoverview Shared metadata for tool and resource reads of codified text.
 * @module services/ecfr/read-details
 */
import type { Context } from '@cyanheads/mcp-ts-core';
import { getFederalRegisterService } from '@/services/federal-register/federal-register-service.js';
import { correctionsForRead } from './corrections.js';
import { type CfrLocation, getEcfrService } from './ecfr-service.js';

/** Run independent lookups under the same request budget, preserving the served date and the order of notices. */
export async function readDetails(
  title: number,
  target: CfrLocation,
  read: { date: string; pendingAmendments?: string[] },
  current: boolean,
  ctx: Context,
) {
  const service = getEcfrService();
  const { part } = target;
  const { date } = read;
  const [pathOutcome, pendingOutcome, correctionOutcome] = await Promise.allSettled([
    service.hierarchyPath(title, target, date, ctx),
    current && part && /^\d+$/.test(part)
      ? getFederalRegisterService().listPendingPartRules(title, part, date, ctx)
      : undefined,
    service.titleCorrections(title, ctx),
  ]);
  if (pathOutcome.status === 'rejected') throw pathOutcome.reason;
  if (pendingOutcome.status === 'rejected') throw pendingOutcome.reason;
  if (correctionOutcome.status === 'rejected') throw correctionOutcome.reason;
  ctx.signal.throwIfAborted();
  const path = pathOutcome.value;
  const pending = pendingOutcome.value;
  const { corrections, notices } = correctionsForRead(
    correctionOutcome.value,
    title,
    target,
    date,
    path,
  );
  return {
    notices: [path.notice, ...(read.pendingAmendments ?? []), pending?.notice, ...notices],
    fields: {
      hierarchyPath: path.path,
      ...(pending?.rules.length && { pendingRules: pending.rules }),
      ...(corrections && { corrections }),
    },
  };
}
