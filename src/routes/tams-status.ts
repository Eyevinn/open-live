/**
 * Replay capture status of a production (OL-82 ticket 3, issue #661,
 * `docs/specs/tams-storage-output.md` §3.4; replaces the GET of
 * `/productions/:id/tams-capture`, removed in ticket 4).
 *
 *   GET /api/v1/productions/:id/tams-status
 *
 * Read-only, behind the shared `API_KEY` gate. Studio polls it every 5 s while
 * a production with a `tams` assignment is open. `outputId`, `feeds` and
 * `settings` are null when no `tams` output is assigned; `status` keeps the
 * shape and state rules of `tams-capture.md` §3.2 plus `status.outputId`.
 * Nothing here holds a secret: the connection is referenced by id only.
 */

import type { FastifyPluginAsync } from 'fastify';
import { getDb, getOutputsDb } from '../db/index.js';
import type { OutputDoc, OutputFeeds, ProductionDoc } from '../db/types.js';
import { isDocNotFoundError } from '../lib/db-errors.js';
import { mergeFeeds } from '../lib/output-feeds.js';
import {
  effectiveTamsOutputSettings,
  expectedDelayMs,
  tamsCaptureDefaults,
  tamsCaptureStatus,
} from '../lib/tams-capture.js';
import { getTamsCapability } from '../services/strom-tams-capability.js';
import { tamsRuntimeLookup } from '../services/tams-capture-state.js';

/**
 * The production's `tams` assignment: the first, in `outputAssignments`
 * order, whose output is of type `tams` (the activation's rule, spec §5.1).
 * An output that no longer exists is skipped; other read errors are thrown.
 */
async function assignedTamsOutput(doc: ProductionDoc): Promise<{ output: OutputDoc; feeds: OutputFeeds } | null> {
  for (const a of doc.outputAssignments ?? []) {
    if (a.outputId === '__whep__') continue;
    let output: OutputDoc;
    try {
      output = await getOutputsDb().get(a.outputId);
    } catch (err) {
      if (isDocNotFoundError(err)) continue;
      throw err;
    }
    if (output.outputType === 'tams') return { output, feeds: mergeFeeds(a.feeds, undefined) };
  }
  return null;
}

const tamsStatusRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get<{ Params: { id: string } }>('/api/v1/productions/:id/tams-status', async (req, reply) => {
    let doc: ProductionDoc;
    let tams: { output: OutputDoc; feeds: OutputFeeds } | null;
    try {
      doc = await getDb().get(req.params.id);
    } catch (err) {
      if (isDocNotFoundError(err)) return reply.status(404).send({ error: 'Production not found', statusCode: 404 });
      req.log.warn({ err }, 'GET /productions/:id/tams-status — DB read failed');
      return reply.status(503).send({ error: 'Database unavailable', statusCode: 503 });
    }
    try {
      tams = await assignedTamsOutput(doc);
    } catch (err) {
      req.log.warn({ err }, 'GET /productions/:id/tams-status — output read failed');
      return reply.status(503).send({ error: 'Database unavailable', statusCode: 503 });
    }

    const defaults = tamsCaptureDefaults();
    const effective = tams ? effectiveTamsOutputSettings(tams.output.tams, defaults) : null;
    const connectionId = tams?.output.connectionId ?? null;
    const capability = await getTamsCapability();
    const status = tamsCaptureStatus(
      doc,
      tamsRuntimeLookup,
      Date.now(),
      tams ? { outputId: tams.output._id, connectionId, feeds: tams.feeds } : null,
    );
    return reply.send({
      outputId: tams?.output._id ?? null,
      feeds: tams?.feeds ?? null,
      settings: effective ? { ...effective, connectionId } : null,
      defaults,
      expectedDelayMs: expectedDelayMs(effective?.segmentMs ?? defaults.segmentMs),
      capability: { state: capability.state, reason: capability.reason ?? null },
      status,
    });
  });
};

export default tamsStatusRoutes;
