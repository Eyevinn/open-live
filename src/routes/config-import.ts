/**
 * Config file import (OL-78b/c, issues #638/#639; format and rules in #636).
 *
 *   POST /api/v1/config/import/plan    dry run: what an import would do
 *   POST /api/v1/config/import/apply   do it, all or nothing
 *
 * Behind the shared `API_KEY` gate like the rest of `/api/v1`. The plan only
 * reads: it loads the stored documents and hands them, with the file, to the
 * pure `planConfigImport()` in `src/lib/config-import-plan.ts`. Apply loads the
 * same documents, re-runs the plan and decides every write up front
 * (`buildConfigImport()`), then writes, rolling back on the first failure
 * (`executeConfigImport()`, both in `src/lib/config-import-apply.ts`).
 */

import type { FastifyPluginAsync } from 'fastify';
import { getDb } from '../db/index.js';
import type { ProductionDoc } from '../db/types.js';
import { planConfigImport, type PlanData } from '../lib/config-import-plan.js';
import { buildConfigImport, executeConfigImport } from '../lib/config-import-apply.js';
import { findAll, loadConfigData } from './config-export.js';
import { isClipPlaying } from '../services/clip-state.service.js';

async function loadPlanData(): Promise<PlanData> {
  const [config, productions] = await Promise.all([loadConfigData(), findAll<ProductionDoc>(getDb(), 'production')]);
  return { ...config, productions };
}

const configImportRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.post<{ Body: unknown }>('/api/v1/config/import/plan', async (req, reply) => {
    let data: PlanData;
    try {
      data = await loadPlanData();
    } catch (err) {
      fastify.log.warn({ err }, 'POST /api/v1/config/import/plan — DB read failed');
      return reply.status(503).send({ error: 'Database unavailable', statusCode: 503 });
    }
    const result = planConfigImport(req.body, data);
    if (!result.ok) return reply.status(400).send({ error: result.error, statusCode: 400 });
    return reply.send(result.plan);
  });

  fastify.post<{ Body: unknown }>('/api/v1/config/import/apply', async (req, reply) => {
    let data: PlanData;
    try {
      data = await loadPlanData();
    } catch (err) {
      fastify.log.warn({ err }, 'POST /api/v1/config/import/apply — DB read failed');
      return reply.status(503).send({ error: 'Database unavailable', statusCode: 503 });
    }
    const built = buildConfigImport(req.body, data, { isClipPlaying });
    if (!built.ok) return reply.status(built.statusCode).send({ error: built.error, statusCode: built.statusCode });
    const done = await executeConfigImport(built.writes, req.log);
    if (!done.ok) return reply.status(done.statusCode).send({ error: done.error, statusCode: done.statusCode });
    req.log.info(
      {
        created: built.result.created.length,
        reused: built.result.reused.length,
        replaced: built.result.replaced.length,
        skipped: built.result.skipped.length,
      },
      'config import applied',
    );
    return reply.send(built.result);
  });
};

export default configImportRoutes;
