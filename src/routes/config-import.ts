/**
 * Config file import (OL-78b, issue #638; format and rules in #636).
 *
 *   POST /api/v1/config/import/plan   dry run: what an import would do
 *
 * Behind the shared `API_KEY` gate like the rest of `/api/v1`. The plan only
 * reads: it loads the stored documents and hands them, with the file, to the
 * pure `planConfigImport()` in `src/lib/config-import-plan.ts`. Nothing is
 * written. Apply (`/import/apply`) is OL-78c (#639).
 */

import type { FastifyPluginAsync } from 'fastify';
import { getDb } from '../db/index.js';
import type { ProductionDoc } from '../db/types.js';
import { planConfigImport, type PlanData } from '../lib/config-import-plan.js';
import { findAll, loadConfigData } from './config-export.js';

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
};

export default configImportRoutes;
