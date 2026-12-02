/**
 * Seed data for the config export tests (OL-78a, issue #637): at least one
 * stored document of every I/O type plus a production that uses them, with
 * secrets stored in the worst case — legacy plaintext — alongside `encv1:`
 * ciphertext, and runtime fields filled in, so the tests can prove that none
 * of it reaches the file.
 */

import type {
  GatewayDoc,
  GraphicDoc,
  IntercomConnectionDoc,
  OutputDoc,
  ProductionDoc,
  SourceDoc,
  S3StorageConnectionDoc,
  TamsStorageConnectionDoc,
} from '../../db/types.js';

export const SECRETS = {
  srtSourcePassphrase: 'SrtSourcePass-7f3a9c',
  srtOutputPassphrase: 'SrtOutputPass-41be20',
  rtmpStreamKey: 'live_StreamKey_9d8e7f6a',
  s3SecretKey: 'S3SecretKey/wJalrXUtnFEMI-K7MDENG',
  htmlHeaderValue: 'Bearer HtmlHeaderToken-55aa11',
  intercomToken: 'IntercomApiKey-0c0ffee',
  intercomWhipKey: 'IntercomWhipKey-badf00d',
  gatewayTokenHash: 'gwhash-3b1c2d4e5f',
  tamsToken: 'TamsStaticToken-77ee99',
} as const;

/** `encv1:` ciphertexts stored for the encrypted variants. */
export const CIPHERTEXTS = {
  efpPassphrase: 'encv1:Q2lwaGVyRWZwUGFzcw',
  htmlHeader: 'encv1:Q2lwaGVySHRtbEhlYWRlcg',
  rtmpStreamKey: 'encv1:Q2lwaGVyUnRtcEtleQ',
} as const;

/** Runtime values that must never appear in a file. */
export const RUNTIME_VALUES = {
  stromFlowId: 'flow-runtime-1234',
  mixerBlockId: 'block-mixer-5678',
  whepEndpoint: 'https://strom.example.com/whep/runtime-multiview',
  pgmWhepEndpoint: 'https://strom.example.com/whep/runtime-pgm',
  whipEndpoint: 'https://strom.example.com/whip/runtime-in0',
  srtOutputUri: 'srt://strom.example.com:9999?mode=listener&runtime=1',
  whepOutputUrl: 'https://strom.example.com/whep/runtime-output',
  intercomProductionId: 'intercom-prod-runtime-42',
  gatewayHost: 'gateway-host.runtime.local',
  hprofId: 'hprof-runtime-profile',
  tamsBlockId: 'b-tams-pgm-runtime',
  tamsFlowKey: 'flow-tams-pat-runtime',
} as const;

const T = '2026-11-01T10:00:00.000Z';

export function seedSources(): SourceDoc[] {
  return [
    {
      _id: 'src-srt', type: 'source', name: 'Camera 1 (SRT)', streamType: 'srt', status: 'active',
      address: `srt://203.0.113.5:9000?latency=200&passphrase=${SECRETS.srtSourcePassphrase}&pbkeylen=16`,
      latency: 200, audioStreamIndex: 1, liveCamera: true, createdAt: T, updatedAt: T,
    },
    {
      _id: 'src-efp', type: 'source', name: 'Camera 2 (EFP)', streamType: 'efp', status: 'inactive',
      address: `srt://:9001?passphrase=${CIPHERTEXTS.efpPassphrase}`, createdAt: T, updatedAt: T,
    },
    {
      _id: 'src-html', type: 'source', name: 'Scoreboard', streamType: 'html', status: 'inactive',
      address: 'https://graphics.example.com/scoreboard',
      auth: { mode: 'header', header: { name: 'Authorization', valueSet: true } },
      authHeaderValueEnc: SECRETS.htmlHeaderValue, createdAt: T, updatedAt: T,
    },
    {
      _id: 'src-html-enc', type: 'source', name: 'Lower third', streamType: 'html', status: 'inactive',
      address: 'https://graphics.example.com/l3',
      auth: { mode: 'header', header: { name: 'X-Api-Key', valueSet: true } },
      authHeaderValueEnc: CIPHERTEXTS.htmlHeader, createdAt: T, updatedAt: T,
    },
    {
      _id: 'src-html-profile', type: 'source', name: 'Dashboard', streamType: 'html', status: 'inactive',
      address: 'https://dash.example.com/',
      auth: { mode: 'profile', profile: { profileId: RUNTIME_VALUES.hprofId, status: 'provisioned', lastProvisionedAt: T } },
      createdAt: T, updatedAt: T,
    },
    {
      _id: 'src-clip', type: 'source', name: 'Opener clip', streamType: 'clip', status: 'inactive',
      address: JSON.stringify({ type: 's3', bucket: 'clips', key: 'opener.mp4', connectionId: 'stconn-clips' }),
      createdAt: T, updatedAt: T,
    },
    {
      _id: 'src-gw', type: 'source', name: 'Venue cam (gateway)', streamType: 'srt', status: 'active',
      address: 'srt://198.51.100.7:9100?mode=caller', gatewayId: 'gw-venue', createdAt: T, updatedAt: T,
    },
    {
      _id: 'src-whip', type: 'source', name: 'Remote guest', streamType: 'whip', status: 'inactive',
      address: '', createdAt: T, updatedAt: T,
    },
  ];
}

export function seedGateways(): GatewayDoc[] {
  return [
    {
      _id: 'gw-venue', type: 'gateway', name: 'Venue gateway', tokenHash: SECRETS.gatewayTokenHash,
      lastSeenAt: T, host: RUNTIME_VALUES.gatewayHost, stromVersion: '0.6.2', deviceCount: 2, streamingCount: 1,
      inputs: [{ inputId: 'in-cam-a', name: 'Cam A', flowState: 'playing', sourceId: 'src-gw', uplink: { bitrateKbps: 8000, rtt_ms: 20, dropped: 0 } }],
      createdAt: T, updatedAt: T,
    },
  ];
}

export function seedStorage(): S3StorageConnectionDoc[] {
  return [
    {
      _id: 'stconn-clips', type: 'storage-connection', name: 'Clip bucket', endpoint: 's3.example.com', useSsl: true,
      region: 'eu-north-1', accessKey: 'AKIAEXAMPLE', secretKeyEnc: SECRETS.s3SecretKey, defaultBucket: 'clips',
      role: 'clip', createdAt: T, updatedAt: T,
    },
    {
      _id: 'stconn-rec', type: 'storage-connection', name: 'Recording bucket', endpoint: 'minio.example.com:9000', useSsl: false,
      region: 'us-east-1', accessKey: 'recorder', secretKeyEnc: 'encv1:Q2lwaGVyUzM', defaultBucket: 'recordings',
      role: 'recording', createdAt: T, updatedAt: T,
    },
  ];
}

export function seedIntercom(): IntercomConnectionDoc {
  return {
    _id: 'intercom-connection', type: 'intercom-connection', url: 'https://intercom.example.com/api/v1', mode: 'direct',
    modeOverridden: true, tokenEnc: SECRETS.intercomToken, whipKeyEnc: SECRETS.intercomWhipKey, createdAt: T, updatedAt: T,
  };
}

/**
 * `tams` storage connections (OL-82): one OSC, one static with a token stored
 * in the worst case (plaintext).
 */
export function seedTamsStorage(): TamsStorageConnectionDoc[] {
  return [
    {
      _id: 'stconn-tams-osc', type: 'storage-connection', kind: 'tams', name: 'OSC replay store',
      gatewayUrl: 'https://acme-replay.eyevinn-tams-gateway.auto.prod.osaas.io', authMode: 'osc', modeOverridden: false,
      oscServiceId: 'eyevinn-tams-gateway', createdAt: T, updatedAt: T,
    },
    {
      _id: 'stconn-tams-static', type: 'storage-connection', kind: 'tams', name: 'Venue TAMS', gatewayUrl: 'https://tams.example.com',
      authMode: 'static', modeOverridden: true, tokenEnc: SECRETS.tamsToken, createdAt: T, updatedAt: T,
    },
  ];
}

/** A `tams` output writing to the static `tams` connection (OL-82). */
export function seedTamsOutput(): OutputDoc {
  return {
    _id: 'output-tams', type: 'output', name: 'Replay', outputType: 'tams', connectionId: 'stconn-tams-static',
    tams: { segmentMs: 500, container: 'mpegts' }, createdAt: T, updatedAt: T,
  };
}

export function seedGraphics(): GraphicDoc[] {
  return [
    { _id: 'gfx-score', type: 'graphic', name: 'Score bug', url: 'https://graphics.example.com/bug', createdAt: T, updatedAt: T },
    { _id: 'gfx-unused', type: 'graphic', name: 'Unused', url: 'https://graphics.example.com/unused', createdAt: T, updatedAt: T },
  ];
}

export function seedOutputs(): OutputDoc[] {
  return [
    {
      _id: 'output-srt', type: 'output', name: 'Program SRT', outputType: 'mpegtssrt',
      url: `srt://:9500?mode=listener&passphrase=${SECRETS.srtOutputPassphrase}`, status: 'healthy', createdAt: T, updatedAt: T,
    },
    { _id: 'output-whep', type: 'output', name: 'Program WHEP', outputType: 'whep', status: 'healthy', createdAt: T, updatedAt: T },
    {
      _id: 'output-rtmp', type: 'output', name: 'YouTube', outputType: 'rtmp',
      rtmp: { platform: 'youtube', ingestUrl: 'rtmp://a.rtmp.youtube.com/live2', streamKeyEnc: SECRETS.rtmpStreamKey },
      createdAt: T, updatedAt: T,
    },
    {
      _id: 'output-rtmp-enc', type: 'output', name: 'Twitch', outputType: 'rtmp',
      rtmp: { platform: 'twitch', ingestUrl: 'rtmp://live.twitch.tv/app', streamKeyEnc: CIPHERTEXTS.rtmpStreamKey },
      createdAt: T, updatedAt: T,
    },
    { _id: 'output-rec', type: 'output', name: 'Archive', outputType: 'recording', connectionId: 'stconn-rec', createdAt: T, updatedAt: T },
  ];
}

export function seedProduction(): ProductionDoc {
  return {
    _id: 'prod-show', type: 'production', name: 'Evening show', status: 'active',
    sources: [
      { sourceId: 'src-srt', mixerInput: 'video_in_0', record: 'transcode' },
      { sourceId: 'src-clip', mixerInput: 'video_in_1', commentatorPreview: true },
      { sourceId: 'src-gw', mixerInput: 'video_in_2', returnFeed: { synced: 'program-minus' } },
      { sourceId: 'Whip', mixerInput: 'video_in_3' },
      { sourceId: 'src-deleted', mixerInput: 'video_in_4' },
    ],
    graphicAssignments: [{ graphicId: 'gfx-score', dskInput: 'dsk_in_0' }, { graphicId: 'gfx-gone', dskInput: 'dsk_in_1' }],
    outputAssignments: [
      { outputId: 'output-srt' }, { outputId: 'output-rtmp' }, { outputId: 'output-rec' }, { outputId: 'output-gone' },
      // A `tams` output (in the data only with `seedTamsOutput()`); `src-deleted` has no source document.
      { outputId: 'output-tams', feeds: { program: true, sources: ['src-srt', 'Whip', 'src-deleted'] } },
    ],
    whepOutputUrls: [{ outputId: 'output-whep', url: RUNTIME_VALUES.whepOutputUrl }],
    pipConfigs: [{ bg: 0, zones: [{ rect: { x: 0.6, y: 0.6, w: 0.3, h: 0.3 }, capacity: 1, sources: [1] }], transforms: {} }],
    stromFlowId: RUNTIME_VALUES.stromFlowId,
    mixerBlockId: RUNTIME_VALUES.mixerBlockId,
    audioMixerBlockId: 'block-audio-runtime',
    recorderBlockId: 'block-recorder-runtime',
    recording: { outputId: 'output-rec', connectionId: 'stconn-rec', startedAt: T },
    whepEndpoint: RUNTIME_VALUES.whepEndpoint,
    pgmWhepEndpoint: RUNTIME_VALUES.pgmWhepEndpoint,
    whipEndpoints: [{ mixerInput: 'video_in_3', url: RUNTIME_VALUES.whipEndpoint }],
    srtOutputUri: RUNTIME_VALUES.srtOutputUri,
    values: { pgm_resolution: '1920x1080', pgm_framerate: '50', clock: 'ntp' },
    pipeline: { stromConfig: { flow: RUNTIME_VALUES.stromFlowId }, status: 'running' },
    graphics: [{ id: 'ovl-lower', name: 'Lower third', template: 'lower-third', params: { title: 'Host' }, active: true }],
    macros: [
      {
        id: 'macro-open', slot: 0, label: 'Open', color: '#3B82F6',
        actions: [
          { type: 'CUT', sourceId: 'src-srt' },
          { type: 'GRAPHIC_ON', overlayId: 'ovl-lower' },
          { type: 'TRANSITION', sourceId: 'src-efp', transitionType: 'mix', durationMs: 500 },
          { type: 'GRAPHIC_OFF', overlayId: 'ovl-deleted' },
          { type: 'CUT', sourceId: '__test1__' },
          { type: 'DSK_TOGGLE', layer: 0, visible: true },
        ],
      },
    ],
    tally: { pgm: 'video_in_0', pvw: 'video_in_1' },
    audioProcessing: { ch1: { gain: { gainDb: 3 } }, main: { limiter: { thresholdDb: -1 } } },
    mixerInputMap: { video_in_0: 0 },
    intercomProductionId: RUNTIME_VALUES.intercomProductionId,
    activationWarnings: [{ type: 'recording-no-audio', message: 'runtime warning' }],
    activatedAt: T,
    gpuHours: { '2026-11-01T10': 1 },
    tamsCaptureRun: {
      connectionId: 'stconn-tams-static', segmentMs: 500, credential: 'n/a',
      flows: [{ role: 'pgm', sourceId: null, mixerInput: null, tamsKey: 'prod-show/pgm', label: 'Evening show – PGM', blockId: RUNTIME_VALUES.tamsBlockId }],
    },
    tamsCredentialKeys: [{ stromFlowId: RUNTIME_VALUES.tamsFlowKey, retireAt: null }],
    createdAt: T, updatedAt: T,
  };
}

/** Keys that are runtime state or secret storage and must not appear anywhere in a file. */
export const FORBIDDEN_KEYS = [
  'status', 'tally', 'stromFlowId', 'mixerBlockId', 'audioMixerBlockId', 'recorderBlockId', 'loudnessMainBlockId',
  'sourceOffsetBlockIds', 'clipPlayerBlockIds', 'pipeline', 'whepEndpoint', 'pgmWhepEndpoint', 'whipEndpoints',
  'srtOutputUri', 'whepOutputUrls', 'returnWhepUrls', 'previewWhepUrls', 'recording', 'inputRecordings',
  'activationWarnings', 'intercomProductionId', 'mixerInputMap', 'gpuHours', 'activatedAt', 'health', 'lastSeenAt',
  'host', 'stromVersion', 'deviceCount', 'streamingCount', 'inputs', 'connect', 'active', 'tokenHash',
  'secretKeyEnc', 'streamKeyEnc', 'authHeaderValueEnc', 'tokenEnc', 'whipKeyEnc', 'streamKey', 'secretKey',
  'profile', 'profileId', 'valueSet', '_id', '_rev', 'createdAt', 'updatedAt',
  'tamsCaptureRun', 'tamsCredentialKeys', 'blockId', 'connectionId', 'token', 'api_token',
] as const;

/** Every object key anywhere in a JSON value. */
export function allKeys(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach((v) => allKeys(v, out));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      out.add(k);
      allKeys(v, out);
    }
  }
  return out;
}
