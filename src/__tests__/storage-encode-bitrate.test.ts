import { describe, it, expect, vi } from 'vitest';
import {
  REMOVED_STORAGE_BITRATE_ENV_VARS,
  programHeight,
  storageEncodeBitrateKbps,
  warnIfRemovedStorageBitrateEnvSet,
} from '../lib/storage-encode-bitrate.js';

describe('storageEncodeBitrateKbps (OL-93, issue #683)', () => {
  it.each([
    // The base table at 30 fps (or unset): H ≤ 720 → 4000, ≤ 1080 → 8000, ≤ 1440 → 12 000, above → 20 000.
    ['640x360', undefined, 4000],
    ['1280x720', undefined, 4000],
    ['1280x720', '30', 4000],
    ['1920x1080', undefined, 8000],
    ['1920x1081', undefined, 12_000],
    ['2560x1440', undefined, 12_000],
    ['3840x2160', '30', 20_000],
    ['7680x4320', undefined, 20_000],
    // Frame rate scales above 30 only: base × fps / 30, rounded to 100.
    ['1280x720', '25', 4000],
    ['1280x720', '24000/1001', 4000],
    ['1280x720', '30000/1001', 4000],
    ['1920x1080', '30000/1001', 8000],
    ['1280x720', '60', 8000],
    ['1920x1080', '50', 13_300],
    ['1920x1080', '60000/1001', 16_000],
    ['3840x2160', '60', 40_000],
    // Clamped to 50 000.
    ['3840x2160', '120', 50_000],
  ])('%s @ %s fps → %i kbit/s', (res, fps, kbps) => {
    expect(storageEncodeBitrateKbps(res, fps)).toBe(kbps);
  });

  it('treats an absent or unparsable resolution as 720 and an unparsable frame rate as 30', () => {
    expect(storageEncodeBitrateKbps(undefined)).toBe(4000);
    expect(storageEncodeBitrateKbps('garbage', 'fast')).toBe(4000);
    expect(storageEncodeBitrateKbps('1920x0', '0')).toBe(4000);
  });

  it('reads the height from WxH', () => {
    expect(programHeight('1920x1080')).toBe(1080);
    expect(programHeight(' 3840X2160 ')).toBe(2160);
    expect(programHeight('1080p')).toBe(720);
    expect(programHeight(undefined)).toBe(720);
  });
});

describe('warnIfRemovedStorageBitrateEnvSet (OL-93)', () => {
  it('warns once per removed variable that is set, naming it and never its value', () => {
    const warn = vi.fn();
    const named = warnIfRemovedStorageBitrateEnvSet(warn, {
      RECORDING_INPUT_VIDEO_BITRATE_KBPS: '2500',
      TAMS_VIDEO_BITRATE_KBPS: '6000',
    });
    expect(named).toEqual([...REMOVED_STORAGE_BITRATE_ENV_VARS]);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0]![0]).toContain('RECORDING_INPUT_VIDEO_BITRATE_KBPS is no longer used');
    expect(warn.mock.calls[1]![0]).toContain('TAMS_VIDEO_BITRATE_KBPS is no longer used');
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/2500|6000/);
  });

  it('is silent when neither is set (or set empty)', () => {
    const warn = vi.fn();
    expect(warnIfRemovedStorageBitrateEnvSet(warn, { TAMS_VIDEO_BITRATE_KBPS: '' })).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });
});
