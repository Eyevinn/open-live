/**
 * Config file export (OL-78a, issue #637; format in #636).
 *
 *   GET /api/v1/config/export?sections=sources,outputs,...   I/O file
 *   GET /api/v1/productions/:id/config/export                production file
 *
 * Both sit behind the shared `API_KEY` gate like the rest of `/api/v1`. The
 * file is built by `src/lib/config-file.ts`, which never writes a secret or a
 * runtime field. Import (plan and apply) is in `config-import.ts` (OL-78b/c).
 */

import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import {
  getDb,
  getGatewaysDb,
  getGraphicsDb,
  getOutputsDb,
  getSourcesDb,
  getStorageConnectionsDb,
  getTamsConnectionsDb,
} from '../db/index.js';
import { type OutputDoc, type ProductionDoc, type TamsConnectionDoc, type StorageConnectionDoc, type S3StorageConnectionDoc, storageKind } from '../db/types.js';
import { isDocNotFoundError } from '../lib/db-errors.js';
import { readStoredIntercomConnection } from '../lib/intercom-connection.js';
import {
  IO_SECTIONS,
  buildIoConfigFile,
  buildProductionConfigFile,
  isIoSection,
  type ConfigData,
  type FileOutputDoc,
  type IoSection,
} from '../lib/config-file.js';

/** Upper bound per document type; far above any real instance. */
export const EXPORT_FIND_LIMIT = 10_000;

export async function findAll<T>(scope: { find: (q: { selector: { type: string }; limit: number }) => Promise<{ docs: unknown }> }, type: string): Promise<T[]> {
  const result = await scope.find({ selector: { type }, limit: EXPORT_FIND_LIMIT });
  return Array.isArray(result?.docs) ? (result.docs as T[]) : [];
}

/** Every stored document a config file is built from or compared against. Reads only. */
export async function loadConfigData(): Promise<ConfigData> {
  const [sources, gateways, storage, intercom, tams, graphics, outputs] = await Promise.all([
    findAll<ConfigData['sources'][number]>(getSourcesDb(), 'source'),
    findAll<ConfigData['gateways'][number]>(getGatewaysDb(), 'gateway'),
    findAll<StorageConnectionDoc>(getStorageConnectionsDb(), 'storage-connection'),
    readStoredIntercomConnection(),
    findAll<TamsConnectionDoc>(getTamsConnectionsDb(), 'tams-connection'),
    findAll<ConfigData['graphics'][number]>(getGraphicsDb(), 'graphic'),
    findAll<OutputDoc>(getOutputsDb(), 'output'),
  ]);
  // `tams` storage connections stay out of export and import until OL-82
  // ticket 5 (the file format assumes S3): leaving them out here means an
  // export never writes one and an import plan can never match, replace or
  // reuse one.
  const s3Storage = storage.filter((d): d is S3StorageConnectionDoc => storageKind(d) === 's3');
  // `tams` outputs likewise wait for ticket 5; a production's assignment of one
  // is then left out of its file like an assignment of a deleted output.
  const fileOutputs = outputs.filter((d): d is FileOutputDoc => d.outputType !== 'tams');
  return { sources, gateways, storage: s3Storage, intercom, tams, graphics, outputs: fileOutputs };
}

/**
 * Parse `?sections=` (comma-separated; may be repeated). Missing → every
 * section. Returns an error message for an empty list or an unknown name.
 */
export function parseSections(raw: unknown): { sections: IoSection[] } | { error: string } {
  if (raw === undefined) return { sections: [...IO_SECTIONS] };
  const values = (Array.isArray(raw) ? raw : [raw]).flatMap((v) => String(v).split(','));
  const names = values.map((v) => v.trim()).filter((v) => v.length > 0);
  if (names.length === 0) {
    return { error: `sections must name at least one of: ${IO_SECTIONS.join(', ')}` };
  }
  const unknown = names.filter((n) => !isIoSection(n));
  if (unknown.length > 0) {
    return { error: `Unknown section(s): ${unknown.join(', ')}. Valid sections: ${IO_SECTIONS.join(', ')}` };
  }
  return { sections: IO_SECTIONS.filter((s) => names.includes(s)) };
}

function dbUnavailable(reply: FastifyReply) {
  return reply.status(503).send({ error: 'Database unavailable', statusCode: 503 });
}

const configExportRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get<{ Querystring: { sections?: string | string[] } }>('/api/v1/config/export', async (req, reply) => {
    const parsed = parseSections(req.query?.sections);
    if ('error' in parsed) return reply.status(400).send({ error: parsed.error, statusCode: 400 });
    let data: ConfigData;
    try {
      data = await loadConfigData();
    } catch (err) {
      fastify.log.warn({ err }, 'GET /api/v1/config/export — DB read failed');
      return dbUnavailable(reply);
    }
    return reply.send(buildIoConfigFile(data, parsed.sections));
  });

  fastify.get<{ Params: { id: string } }>('/api/v1/productions/:id/config/export', async (req, reply) => {
    let prod: ProductionDoc;
    try {
      prod = await getDb().get(req.params.id);
    } catch (err) {
      if (isDocNotFoundError(err)) return reply.status(404).send({ error: 'Production not found', statusCode: 404 });
      fastify.log.warn({ err }, 'GET /api/v1/productions/:id/config/export — DB read failed');
      return dbUnavailable(reply);
    }
    let data: ConfigData;
    try {
      data = await loadConfigData();
    } catch (err) {
      fastify.log.warn({ err }, 'GET /api/v1/productions/:id/config/export — DB read failed');
      return dbUnavailable(reply);
    }
    return reply.send(buildProductionConfigFile(prod, data));
  });
};

export default configExportRoutes;
