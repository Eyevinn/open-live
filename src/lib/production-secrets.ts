/**
 * The per-production secret values a Strom PipelineError text may quote
 * (issue #701, spec output-failure-reporting.md §5, layer 1).
 *
 * The flow's block properties carry secrets that the instance-wide scrubber
 * (`config.ts` → `scrubSecrets`) does not know: decrypted SRT passphrases
 * (`srt_uri` of SRT outputs and inputs), RTMP stream keys (in `location`),
 * and a static TAMS connection token (`api_token`).
 * GStreamer error texts often quote a sink's `location`/URI. This collects
 * them from the production's assigned OutputDocs and SourceDocs so
 * flow-health can pass them as `extra` to `scrubSecrets`.
 *
 * The result lives only in memory (flow-health's tracked entry): never
 * persisted, never logged. Best effort and never throws: an unreadable doc or
 * a value that does not decrypt is skipped (the pattern layer,
 * `scrubUrlSecrets`, still applies).
 */
import { getOutputsDb, getSourcesDb, getStorageConnectionsDb } from '../db/index.js';
import { isTamsStorageConnection, type OutputDoc, type ProductionDoc, type SourceDoc } from '../db/types.js';
import { VIRTUAL_SOURCES } from './audio-channels.js';
import { decryptAddressPassphrase } from './srt-passphrase-crypto.js';
import { decryptStreamKey } from './rtmp-credentials-crypto.js';
import { decryptTamsToken } from './tams-connection.js';

const PASSPHRASE_VALUE_RE = /[?&]passphrase=([^&]*)/gi;

/** Every passphrase value in a decrypted SRT address, as written and URL-decoded. */
function passphrasesOf(address: string | undefined): string[] {
  if (!address) return [];
  const out: string[] = [];
  for (const m of decryptAddressPassphrase(address).matchAll(PASSPHRASE_VALUE_RE)) {
    const value = m[1] ?? '';
    if (!value) continue;
    out.push(value);
    try {
      const decoded = decodeURIComponent(value);
      if (decoded !== value) out.push(decoded);
    } catch {
      // Not valid percent-encoding: the raw value is enough.
    }
  }
  return out;
}

async function outputSecrets(outputId: string): Promise<string[]> {
  if (outputId === '__whep__') return [];
  const out: string[] = [];
  try {
    const doc = await getOutputsDb().get(outputId) as unknown as OutputDoc;
    try { out.push(...passphrasesOf(doc.url)); } catch { /* undecryptable: skipped */ }
    if (doc.rtmp?.streamKeyEnc) {
      try {
        const key = decryptStreamKey(doc.rtmp.streamKeyEnc);
        // The bare key only, not the composed URL: removing the whole URL by
        // value would also drop its host, which the error should keep
        // (`rtmp://host/[REDACTED]`, spec §3.4). The key value plus the RTMP
        // path pattern cover the URL.
        out.push(key);
      } catch { /* undecryptable: skipped */ }
    }
    if (doc.outputType === 'tams' && doc.connectionId) {
      try {
        const conn = await getStorageConnectionsDb().get(doc.connectionId);
        if (isTamsStorageConnection(conn) && conn.authMode === 'static' && conn.tokenEnc) out.push(decryptTamsToken(conn.tokenEnc));
      } catch { /* missing or undecryptable: skipped */ }
    }
  } catch {
    // The output doc is gone: nothing to add.
  }
  return out;
}

async function sourceSecrets(sourceId: string): Promise<string[]> {
  if (sourceId in VIRTUAL_SOURCES) return [];
  try {
    const doc = await getSourcesDb().get(sourceId) as unknown as SourceDoc;
    return passphrasesOf(doc.address);
  } catch {
    return [];
  }
}

/**
 * The secret values of `production`'s assigned outputs and sources (decrypted
 * SRT passphrases, RTMP stream keys, a static TAMS token),
 * de-duplicated. Never throws.
 */
export async function collectProductionSecrets(
  production: Pick<ProductionDoc, 'outputAssignments' | 'sources'>,
): Promise<string[]> {
  const outputIds = [...new Set((production.outputAssignments ?? []).map((a) => a.outputId))];
  const sourceIds = [...new Set((production.sources ?? []).map((s) => s.sourceId))];
  const lists = await Promise.all([
    ...outputIds.map((id) => outputSecrets(id)),
    ...sourceIds.map((id) => sourceSecrets(id)),
  ]);
  return [...new Set(lists.flat().filter((s) => s.length > 0))];
}
