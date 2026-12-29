/**
 * Audio-follow restore on connect racing a cut or before the first one, and
 * follow saves beside a cut on a slow database. The fake database has
 * revisions, so concurrent writes conflict.
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { WebSocket } from 'ws';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';

const db = vi.hoisted(() => ({ docs: new Map<string, any>(), lat: 0 }));
vi.mock('../db/index.js', () => {
  const wait = () => new Promise((r) => setTimeout(r, db.lat));
  const s = () => ({
    get: async (id: string) => { if (db.lat) await wait(); const d = db.docs.get(id); if (!d) throw new Error('not_found'); return structuredClone(d); },
    insert: async (d: any) => { if (db.lat) await wait();
      if (db.docs.get(d._id)?._rev !== d._rev) throw Object.assign(new Error('conflict'), { statusCode: 409 });
      const rev = `${parseInt(d._rev, 10) + 1}-x`; db.docs.set(d._id, structuredClone({ ...d, _rev: rev })); return { ok: true, rev }; },
    find: async () => ({ docs: [] }),
  });
  return { getDb: s, getSourcesDb: s, getOutputsDb: s, getGuestSessionsDb: s, getGuestInvitesDb: s, connectDb: vi.fn(), isDbReady: vi.fn().mockResolvedValue(true), isDbConnected: vi.fn().mockReturnValue(true) };
});
vi.mock('../lib/flow-generator.js', () => ({ activateStromFlow: vi.fn(), deactivateStromFlow: vi.fn() }));
vi.mock('../lib/strom-token.js', () => ({ getStromToken: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../services/meter-relay.js', () => ({ startMeterRelay: vi.fn(), stopMeterRelay: vi.fn(), forceStopMeterRelay: vi.fn(), reconcileMeterRelay: vi.fn() }));

let mixer: Record<string, unknown> = {}; let CH = 2; let holdTake = false; let releaseTake: (() => void) | null = null; let holdRead = false; let releaseRead: (() => void) | null = null;
const strom = createServer((req, res) => {
  let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
    const url = req.url ?? ''; const json = (j: unknown) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(j)); };
    if (url.endsWith('/transition') && holdTake) { holdTake = false; releaseTake = () => { releaseTake = null; json({}); }; return; }
    if (url.endsWith('/properties')) {
      if (req.method !== 'GET') Object.assign(mixer, JSON.parse(b).properties);
      const reply = () => json({ block_id: 'm', properties: { ...mixer }, rejected: {} });
      if (req.method === 'GET' && holdRead) { holdRead = false; releaseRead = () => { releaseRead = null; reply(); }; return; }
      return reply();
    }
    if (/^\/api\/flows\/[^/]+$/.test(url)) return json({ flow: { id: 'f1', blocks: [{ id: 'm', block_definition_id: 'builtin.mixer', properties: { num_channels: CH } }] } });
    json({});
  });
});
await new Promise<void>((r) => strom.listen(0, '127.0.0.1', () => r()));
process.env['STROM_URL'] = `http://127.0.0.1:${(strom.address() as AddressInfo).port}`;
afterAll(() => { strom.close(); });
const { buildServer } = await import('../server.js');
let app: FastifyInstance; let n = 0; const socks: WebSocket[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (c: () => boolean) => { for (let i = 0; i < 600; i++) { if (c()) return; await sleep(5); } throw new Error('until timed out'); };
const production = (count: number, o: object) => { const id = `follow-edge-${++n}`; CH = count;
  db.docs.set(id, { _id: id, _rev: '1-x', type: 'production', name: 'p', status: 'active', stromFlowId: 'f1', audioMixerBlockId: 'm', mixerBlockId: 'v', graphics: [], macros: [], pipeline: { status: 'running' }, tally: { pgm: null, pvw: null },
    sources: Array.from({ length: count }, (_, i) => ({ sourceId: `__test${(i % 2) + 1}__`, mixerInput: `video_in_${i + 1}` })), ...o }); return id; };
async function connect(id: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/ws/productions/${id}/controller`); socks.push(ws);
  const frames: any[] = []; ws.on('message', (d) => frames.push(JSON.parse(String(d)))); await new Promise((r, j) => { ws.on('open', r); ws.on('error', j); });
  return { ws, say: (m: object) => ws.send(JSON.stringify(m)), done: () => until(() => frames.some((f) => f.type === 'SNAPSHOT_END')), frames,
    mute: (c: number) => frames.filter((f) => f.type === 'AUDIO_STATE' && f.elementId === `ch${c}` && f.property === 'mute').at(-1)?.value };
}
beforeEach(async () => { mixer = { main_fader: 1, main_mute: false, ch1_fader: 1, ch2_fader: 1, ch1_to_main: true, ch2_to_main: false }; db.lat = 0; holdTake = holdRead = false; releaseTake = releaseRead = null;
  vi.spyOn(console, 'warn').mockImplementation(() => {}); app = await buildServer(); await app.listen({ port: 0, host: '127.0.0.1' }); });
afterEach(async () => { releaseTake?.(); releaseRead?.(); for (const s of socks.splice(0)) s.close(); await app.close(); vi.restoreAllMocks(); });
const both = { flowId: 'f1', inputs: ['video_in_1', 'video_in_2'] };

it('cut while the first read is out: the camera cut to is not left shown as muted', async () => {
  const id = production(2, { audioFollow: both, tally: { pgm: 'video_in_1', pvw: 'video_in_2' } });
  holdRead = true; holdTake = true;
  const one = await connect(id); await until(() => releaseRead !== null);
  const two = await connect(id);
  two.say({ type: 'CUT', mixerInput: 'video_in_2' });
  await until(() => releaseTake !== null); // program is video_in_2 in memory, sound not moved yet
  releaseRead!(); await one.done(); await two.done();
  releaseTake!(); await until(() => mixer['ch2_to_main'] === true); await sleep(100);
  const three = await connect(id); await three.done();
  expect(three.mute(2)).toBe(false);
});

it.each([[false], [true]])('preview only, ch2 open %s: the first cut opens the channel and it is not shown as muted', async (open2) => {
  mixer = { ...mixer, ch1_to_main: false, ch2_to_main: open2 };
  const id = production(2, { audioFollow: both, tally: { pgm: null, pvw: 'video_in_1' } });
  const one = await connect(id); await one.done();
  one.say({ type: 'CUT', mixerInput: 'video_in_1' });
  await until(() => mixer['ch1_to_main'] === true); await sleep(100);
  const two = await connect(id); await two.done();
  expect(two.mute(1)).toBe(false);
});

it.each([[2, 10], [5, 10], [10, 10], [5, 4], [5, 6]])('%i ms database: follow turned on for %i inputs beside a cut keeps both', async (lat, count) => {
  const id = production(count, { tally: { pgm: 'video_in_1', pvw: null } }); const c = await connect(id); await c.done();
  db.lat = lat;
  for (let i = 1; i <= count; i++) c.say({ type: 'AFV_SET', mixerInput: `video_in_${i}`, enabled: true });
  c.say({ type: 'CUT', mixerInput: 'video_in_2' });
  await until(() => db.docs.get(id).tally.pgm === 'video_in_2' && db.docs.get(id).audioFollow?.inputs.length === count);
});

it.each([[0, true], [100, true], [100, false]])('one operator cuts %i ms after connecting, program hand-muted %s: the sound follows', async (at, handMuted) => {
  const id = production(2, { audioFollow: both, tally: { pgm: 'video_in_1', pvw: 'video_in_2' } });
  mixer = { ...mixer, ch1_to_main: !handMuted };
  const one = await connect(id); await sleep(at); one.say({ type: 'CUT', mixerInput: 'video_in_2' });
  await until(() => db.docs.get(id).tally.pgm === 'video_in_2'); await sleep(1500);
  expect({ ch1: mixer['ch1_to_main'], ch2: mixer['ch2_to_main'] }).toEqual({ ch1: false, ch2: true });
});
it.each([[10, 15], [20, 30], [30, 55]])('%i ms database, a toggle every %i ms: no cut in the middle is lost', async (lat, gap) => {
  const run = async (k: number) => {
    const id = production(10, { tally: { pgm: 'video_in_1', pvw: null } }); const c = await connect(id); await c.done();
    return async () => { for (let i = 1; i <= 10; i++) { c.say({ type: 'AFV_SET', mixerInput: `video_in_${i}`, enabled: true }); if (i === 4) { await sleep(k * 3); c.say({ type: 'CUT', mixerInput: 'video_in_2' }); } await sleep(gap); } return id; };
  };
  const runs = []; for (let k = 0; k < 10; k++) runs.push(await run(k));
  db.lat = lat; const ids = await Promise.all(runs.map((r) => r())); await sleep(lat * 14 + 400); db.lat = 0;
  expect(ids.filter((id) => db.docs.get(id).tally.pgm !== 'video_in_2').length).toBe(0);
});

it('a cut that has named its program but not yet moved the sound does not leave that camera shown as muted', async () => {
  const id = production(2, { audioFollow: both, tally: { pgm: 'video_in_2', pvw: 'video_in_1' } });
  setTimeout(() => { mixer['ch2_to_main'] = true; }, 150);
  const c = await connect(id); await c.done();
  expect(c.mute(2)).toBe(false);
});
