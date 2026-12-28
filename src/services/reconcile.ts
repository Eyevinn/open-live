import type { FastifyBaseLogger } from 'fastify';
import { config } from '../config.js';
import { getDb, isDbConnected } from '../db/index.js';
import { StromClient } from '../lib/strom.js';
import { getStromToken } from '../lib/strom-token.js';
import { sweepGuestsOnProductionEnd } from './guest-sweep.js';
import { stoppedStatus } from '../lib/production-health.js';
import { retireActiveTamsKeys } from '../lib/tams-credentials.js';
import type { ProductionDoc } from '../db/types.js';
import { trackProductionFlow } from './flow-health.js';
import { runDeactivation } from '../routes/productions.js';

/**
 * Startup reconciliation: cross-reference each production's stored stromFlowId
 * against the live Strom flow list so the DB reflects reality after a restart.
 *
 * - Productions with a stromFlowId still present AND running in Strom → mark active
 * - Productions that were 'active' whose flow is still listed but not running
 *   (it stopped on a pipeline error) → ended with 'flow-error' through the
 *   regular deactivate path, which tears down the dead flow (#697). Never
 *   restored to active.
 * - Productions that were 'active' whose flow is gone → mark 'ended' (#255)
 * - Productions stuck in 'activating' (no live flow) → mark inactive
 *
 * If Strom is unreachable, productions are left as-is (we can't know the truth).
 *
 * Extracted from main.ts so it can be unit-tested without triggering the
 * server-entry side effects of importing main.ts (issue #255).
 */
export async function reconcileProductionStatuses(
  log: FastifyBaseLogger,
): Promise<void> {
  if (!isDbConnected()) {
    log.debug('[reconcile] Database not connected — skipping');
    return;
  }
  const db = getDb();

  let liveFlows: import('../lib/strom.js').Flow[];
  let liveFlowIds: Set<string>;
  let runningFlowIds: Set<string>;
  try {
    const stromToken = await getStromToken(config.stromToken);
    const strom = new StromClient({ baseUrl: config.stromUrl, token: stromToken });
    ({ flows: liveFlows } = await strom.flows.list());
    liveFlowIds = new Set(liveFlows.map((f) => f.id));
    runningFlowIds = new Set(liveFlows.filter((f) => f.running === true).map((f) => f.id));
    log.debug({ count: liveFlowIds.size }, '[reconcile] Fetched Strom flows');
  } catch (err) {
    log.warn({ err }, '[reconcile] Could not reach Strom — skipping');
    return;
  }

  // Build a map from production ID → flow ID using the description tag every
  // Open Live flow carries: properties.description = "prod:PROD_ID".
  // This catches flows whose ID was never written back to the production doc.
  const flowByProdId = new Map<string, string>();
  for (const flow of liveFlows) {
    const desc = (flow.properties as { description?: string } | undefined)?.description ?? '';
    const match = /^prod:(.+)$/.exec(desc);
    if (match) flowByProdId.set(match[1], flow.id);
  }

  let result: Awaited<ReturnType<typeof db.find>>;
  try {
    result = await db.find({ selector: { type: 'production' } });
  } catch (err) {
    log.warn({ err }, '[reconcile] CouchDB unreachable — skipping');
    return;
  }
  for (const doc of result.docs as ProductionDoc[]) {
    // A flow is alive if the stored stromFlowId exists in Strom, OR if a flow
    // tagged with this production's ID is present (covers the case where the
    // stromFlowId write failed after the flow was created).
    const liveFlowId = (doc.stromFlowId && liveFlowIds.has(doc.stromFlowId))
      ? doc.stromFlowId
      : (flowByProdId.get(doc._id) ?? null);

    if (liveFlowId && !runningFlowIds.has(liveFlowId)) {
      // The flow is still listed but stopped (#697): never revive the
      // production. One that was on air ends with 'flow-error' through the
      // regular deactivate path (flow, recording and TAMS teardown); one that
      // never got there resets to inactive the same way. Anything else is left
      // alone.
      if (doc.status === 'active' || doc.status === 'activating') {
        await endStoppedFlowProduction(doc, liveFlowId, log);
      }
    } else if (liveFlowId && (doc.status !== 'active' || doc.stromFlowId !== liveFlowId)) {
      try {
        // Shared-GPU accrual (issue #500): the flow is still live after a restart,
        // so PRESERVE the recorded start — the settle sweep then accrues the hours
        // that elapsed across the downtime from here, resuming from the recorded
        // start, not from zero. If the doc predates this field (was active before
        // the upgrade), stamp `now` so accrual begins from the restart rather than
        // never. A doc already `active` with the same flow id is not rewritten
        // here at all, so its `activatedAt` is untouched.
        await db.insert({
          ...doc,
          stromFlowId: liveFlowId,
          status: 'active',
          activatedAt: doc.activatedAt ?? new Date().toISOString(),
          // OL-121: a grid read from another flow is not this one's; a
          // controller connect re-reads it.
          ...(doc.stromFlowId !== liveFlowId ? { multiviewGrid: undefined } : {}),
          updatedAt: new Date().toISOString(),
        } as ProductionDoc);
        log.info({ productionId: doc._id, stromFlowId: liveFlowId }, '[reconcile] Restored production to active');
        trackProductionFlow(doc._id, liveFlowId);
      } catch (err) {
        log.error({ err, productionId: doc._id }, '[reconcile] Failed to restore production to active');
      }
    } else if (liveFlowId && doc.status === 'active') {
      // Already active on its running flow: watch it for a stop on error (#697).
      trackProductionFlow(doc._id, liveFlowId);
    } else if (!liveFlowId && (doc.status === 'active' || doc.status === 'activating')) {
      // Transition rule (spec §1): a doc that was `active` whose Strom flow has
      // disappeared broadcast and then stopped abnormally — it becomes `ended`
      // (endedReason: 'flow-lost'). A doc still `activating` never reached a live
      // broadcast, so it resets to `inactive`.
      const nextStatus = stoppedStatus(doc.status);
      // Revoke guest invites and end live guest sessions (issue #414); best-effort.
      await sweepGuestsOnProductionEnd(doc._id, log);
      try {
        // Shared-GPU accrual (issue #500): the flow is gone, so stop accruing —
        // clear the recorded start. The exact death time is unobservable from
        // open-live (ADR-005 OQ-1), so we do NOT invent partial hours for the
        // downtime here; the settle sweep already persisted the closed hours it
        // observed while the process was up, and those immutable buckets remain.
        await db.insert({
          ...doc,
          status: nextStatus,
          ...(nextStatus === 'ended' ? { endedReason: 'flow-lost' as const } : {}),
          activatedAt: undefined,
          stromFlowId: undefined,
          recorderBlockId: undefined,
          recorderType: undefined,
          recording: undefined,
          inputRecordings: undefined,
          // The flow is gone: its TAMS capture is over and its PAT key is
          // retired, as on deactivate (OL-81 #648, spec tams-capture.md §4.6).
          tamsCaptureRun: undefined,
          tamsCredentialKeys: retireActiveTamsKeys(doc.tamsCredentialKeys),
          // Output error attribution (issue #701, spec output-failure-reporting.md §4): over with the flow.
          outputBlocks: undefined,
          outputErrors: undefined,
          // OL-121: the multiview grid belonged to the flow that is gone.
          multiviewGrid: undefined,
          updatedAt: new Date().toISOString(),
        } as ProductionDoc);
        log.info({ productionId: doc._id, status: nextStatus }, '[reconcile] Reset stale production');
      } catch (err) {
        log.error({ err, productionId: doc._id }, '[reconcile] Failed to reset stale production');
      }
    }
  }
}

/**
 * A production whose flow Strom still lists but no longer runs (#697): end it
 * through the regular deactivate path with `flow-error`. The doc first names
 * the listed flow when it lost the id (flow found by its description tag), so
 * the teardown deletes it. Never throws.
 */
async function endStoppedFlowProduction(doc: ProductionDoc, flowId: string, log: FastifyBaseLogger): Promise<void> {
  try {
    if (doc.stromFlowId !== flowId) {
      await getDb().insert({ ...doc, stromFlowId: flowId, updatedAt: new Date().toISOString() } as ProductionDoc);
    }
    const result = await runDeactivation(doc._id, log, { trigger: 'flow-error' });
    log.info({ productionId: doc._id, stromFlowId: flowId, status: result.status }, '[reconcile] Flow stopped on error — production ended');
  } catch (err) {
    log.error({ err, productionId: doc._id }, '[reconcile] Failed to end production whose flow stopped');
  }
}
