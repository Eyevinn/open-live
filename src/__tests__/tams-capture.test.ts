/**
 * Pure helpers of per-production TAMS capture (OL-81 ticket 2, issue #646,
 * `docs/specs/tams-capture.md` §3.2-§3.4, §4.1, §4.3) and the §9.1 env vars.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { ProductionDoc, TamsCaptureRun } from '../db/types.js';
import {
  capturedVia,
  effectiveTamsCaptureSettings,
  expectedDelayMs,
  publicTamsCaptureRun,
  stromHasTamsCapture,
  tamsCaptureStatus,
} from '../lib/tams-capture.js';
import { mergeTamsCaptureSettings } from '../routes/tams-capture.js';
import { isFatalStartupError } from '../lib/fatal-startup-error.js';

const DEFAULTS = { segmentMs: 1000, retentionS: 0, videoBitrateKbps: 4000, maxInputs: 4 };

describe('effectiveTamsCaptureSettings', () => {
  it('fills every absent field with the instance default', () => {
    expect(effectiveTamsCaptureSettings(undefined, DEFAULTS)).toEqual({
      enabled: false, connectionId: null, program: true, segmentMs: 1000, retentionS: 0, container: 'mpegts', videoBitrateKbps: 4000,
    });
  });

  it('keeps stored values', () => {
    expect(
      effectiveTamsCaptureSettings(
        { enabled: true, connectionId: 'tamsconn-1', program: false, segmentMs: 500, retentionS: 14_400, container: 'mp4', videoBitrateKbps: 6000 },
        DEFAULTS,
      ),
    ).toEqual({ enabled: true, connectionId: 'tamsconn-1', program: false, segmentMs: 500, retentionS: 14_400, container: 'mp4', videoBitrateKbps: 6000 });
  });
});

describe('expectedDelayMs (ADR-015 latency budget)', () => {
  it.each([
    [1000, 2500, 3700], // spec §3.2 example
    [500, 1500, 2200], // M = 900
    [200, 1100, 1500], // M clamps up to 800
    [10_000, 13_100, 23_300], // M clamps down to 3000
  ])('S = %i ms → %i..%i ms', (s, low, high) => {
    expect(expectedDelayMs(s)).toEqual({ low, high });
  });
});

describe('stromHasTamsCapture', () => {
  const block = (names: string[]) => ({
    id: 'builtin.tams_output', name: 'TAMS Output', elements: [], links: [],
    exposed_properties: names.map((name) => ({ name })),
  });
  it('needs both segment_duration_ms and tams_key', () => {
    expect(stromHasTamsCapture([block(['segment_duration_ms', 'tams_key', 'gateway_url'])])).toBe(true);
    expect(stromHasTamsCapture([block(['segment_duration_secs', 'tams_key'])])).toBe(false);
    expect(stromHasTamsCapture([block(['segment_duration_ms'])])).toBe(false);
    expect(stromHasTamsCapture([])).toBe(false);
    expect(stromHasTamsCapture(null)).toBe(false);
  });
});

describe('capturedVia', () => {
  it('is the lowest stored pad of the source flagged for capture', () => {
    const sources = [
      { sourceId: 'src-a', mixerInput: 'video_in_10', capture: true as const },
      { sourceId: 'src-a', mixerInput: 'video_in_2', capture: true as const },
      { sourceId: 'src-a', mixerInput: 'video_in_1' },
      { sourceId: 'src-b', mixerInput: 'video_in_0', capture: true as const },
    ];
    expect(capturedVia(sources, 'src-a')).toBe('video_in_2');
    expect(capturedVia(sources, 'src-b')).toBe('video_in_0');
    expect(capturedVia(sources, 'src-c')).toBeNull();
  });
});

describe('tamsCaptureStatus (OL-82 spec §3.4: asked for through the tams assignment feeds)', () => {
  const doc = (o: Partial<ProductionDoc>) => ({ status: 'inactive' as const, sources: [], ...o }) as ProductionDoc;
  const tams = (program: boolean, sources: string[] = []) => ({
    outputAssignments: [{ outputId: 'out-srt' }, { outputId: 'out-tams', feeds: { program, sources } }],
  });
  it('is off when not active, or active without capture asked for', () => {
    expect(tamsCaptureStatus(doc(tams(true))).state).toBe('off');
    expect(tamsCaptureStatus(doc({ status: 'active' })).state).toBe('off');
    expect(tamsCaptureStatus(doc({ status: 'active', ...tams(false) })).state).toBe('off');
    // A chosen source that is on no pad asks for nothing.
    expect(tamsCaptureStatus(doc({ status: 'active', ...tams(false, ['src-gone']) })).state).toBe('off');
  });

  it('is unavailable when active with capture asked for and nothing built, with the warning reason', () => {
    expect(tamsCaptureStatus(doc({ status: 'active', ...tams(true) }), undefined, undefined, { outputId: 'out-tams', connectionId: 'c' })).toEqual({
      state: 'unavailable', reason: null, segmentMs: null, connectionId: 'c', outputId: 'out-tams', flows: [],
    });
    expect(
      tamsCaptureStatus(doc({ status: 'active', ...tams(false, ['src-a']), sources: [{ sourceId: 'src-a', mixerInput: 'video_in_0' }] })),
    ).toMatchObject({ state: 'unavailable', reason: null, connectionId: null, outputId: 'out-tams' });
    expect(
      tamsCaptureStatus(
        doc({
          status: 'active',
          ...tams(true),
          activationWarnings: [{ type: 'tams-capture-unavailable', reason: 'strom-capability-missing', message: 'x' }],
        }),
      ),
    ).toMatchObject({ state: 'unavailable', reason: 'strom-capability-missing' });
  });

  it('feeds passed by the caller win over the stored assignment (an assignment stored without feeds)', () => {
    const d = doc({ status: 'active', outputAssignments: [{ outputId: 'out-tams' }] });
    expect(tamsCaptureStatus(d).state).toBe('off');
    expect(tamsCaptureStatus(d, undefined, undefined, { outputId: 'out-tams', connectionId: 'c', feeds: { program: true, sources: [] } }).state)
      .toBe('unavailable');
  });
});

describe('publicTamsCaptureRun', () => {
  it('strips each flow block id', () => {
    const run: TamsCaptureRun = {
      outputId: 'out-tams', connectionId: 'c', segmentMs: 1000, credential: 'pushed',
      flows: [{ role: 'pgm', sourceId: null, mixerInput: null, tamsKey: 'p/pgm', label: 'P – PGM', blockId: 'b-tams-pgm-1' }],
    };
    const view = publicTamsCaptureRun(run);
    expect(view.flows[0]).not.toHaveProperty('blockId');
    expect(view).toMatchObject({ outputId: 'out-tams', connectionId: 'c', segmentMs: 1000, credential: 'pushed', flows: [{ tamsKey: 'p/pgm' }] });
  });
});

describe('mergeTamsCaptureSettings', () => {
  const stored = { enabled: true, connectionId: 'c', segmentMs: 500, container: 'mp4' as const };
  it('keeps omitted fields, clears null ones, sets given ones', () => {
    expect(mergeTamsCaptureSettings(stored, { enabled: false, segmentMs: null, videoBitrateKbps: 6000 })).toEqual({
      enabled: false, connectionId: 'c', container: 'mp4', videoBitrateKbps: 6000,
    });
    expect(mergeTamsCaptureSettings(undefined, { enabled: true, connectionId: 'c2' })).toEqual({ enabled: true, connectionId: 'c2' });
  });
});

describe('TAMS_* env vars (spec §9.1)', () => {
  const NAMES = ['TAMS_SEGMENT_MS', 'TAMS_RETENTION_S', 'TAMS_VIDEO_BITRATE_KBPS', 'TAMS_MAX_INPUTS', 'TAMS_PAT_RETAIN_S', 'TAMS_PAT_SWEEP_S'];
  async function loadConfig() {
    vi.resetModules();
    return (await import('../config.js')).config;
  }
  beforeEach(() => {
    process.env['COUCHDB_URL'] = 'http://localhost:5984/db';
    for (const n of NAMES) delete process.env[n];
  });
  afterEach(() => {
    for (const n of NAMES) delete process.env[n];
  });

  it('defaults', async () => {
    const c = await loadConfig();
    expect([c.tamsSegmentMs, c.tamsRetentionS, c.tamsVideoBitrateKbps, c.tamsMaxInputs, c.tamsPatRetainS, c.tamsPatSweepS])
      .toEqual([1000, 0, 4000, 4, 86_400, 300]);
  });

  it('reads values in range', async () => {
    process.env['TAMS_SEGMENT_MS'] = '200';
    process.env['TAMS_RETENTION_S'] = '1800';
    process.env['TAMS_MAX_INPUTS'] = '0';
    const c = await loadConfig();
    expect([c.tamsSegmentMs, c.tamsRetentionS, c.tamsMaxInputs]).toEqual([200, 1800, 0]);
  });

  it.each([
    ['TAMS_SEGMENT_MS', '199'],
    ['TAMS_SEGMENT_MS', '10001'],
    ['TAMS_RETENTION_S', '29'],
    ['TAMS_RETENTION_S', '2592001'],
    ['TAMS_RETENTION_S', '-1'],
    ['TAMS_VIDEO_BITRATE_KBPS', '499'],
    ['TAMS_MAX_INPUTS', '17'],
    ['TAMS_PAT_RETAIN_S', '604801'],
    ['TAMS_PAT_SWEEP_S', '29'],
    ['TAMS_SEGMENT_MS', '1000.5'],
  ])('refuses %s=%s with a FatalStartupError', async (name, value) => {
    process.env[name] = value;
    const err = await loadConfig().then(() => undefined, (e: unknown) => e);
    expect(isFatalStartupError(err) || (err as Error | undefined)?.name === 'FatalStartupError').toBe(true);
    expect((err as Error).message).toContain(name);
  });
});
