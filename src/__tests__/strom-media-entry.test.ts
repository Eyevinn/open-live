/**
 * OL-97 (#691): Strom's media listing (`MediaFileEntry`, types/src/api.rs in
 * Strom v0.8.4) flags folders with `is_directory`. `isMediaDir` is the one
 * place that reads it; `listParts` must skip folders by it.
 */
import { describe, it, expect } from 'vitest';
import type { ListMediaResponse } from '../lib/strom.js';
import { isMediaDir } from '../lib/strom-media.js';
import { listParts } from '../services/live-recording-upload.js';

const DIR = 'recordings/prod-1';
const FILE = 'prod-1_20261216_104000_00000.mp4';
// Verbatim shape of Strom v0.8.4's GET /api/media response.
const STROM_LISTING = JSON.parse(`{
  "current_path": "${DIR}",
  "parent_path": "recordings",
  "entries": [
    { "name": "video_in_0", "path": "${DIR}/video_in_0", "is_directory": true, "size": 0, "modified": 1765881600 },
    { "name": "${FILE}", "path": "${DIR}/${FILE}", "is_directory": false, "size": 4096, "modified": 1765881600, "mime_type": "video/mp4" }
  ]
}`) as ListMediaResponse;

describe('isMediaDir', () => {
  it("reads Strom's is_directory field", () => {
    expect(STROM_LISTING.entries.map(isMediaDir)).toEqual([true, false]);
  });

  it('still accepts the legacy is_dir flag', () => {
    expect(isMediaDir({ is_directory: undefined as unknown as boolean, is_dir: true })).toBe(true);
  });
});

describe('listParts with a real Strom listing', () => {
  it('skips folders and keeps recording files', () => {
    expect(listParts(STROM_LISTING.entries).map((p) => p.entry.name)).toEqual([FILE]);
  });

  it('skips a folder even when its name parses as a part name', () => {
    const dirName = 'prod-1_20261216_104000_00001.mp4';
    const entries = [...STROM_LISTING.entries, { name: dirName, path: `${DIR}/${dirName}`, is_directory: true, size: 0, modified: 1765881600 }];
    expect(listParts(entries).map((p) => p.entry.name)).toEqual([FILE]);
  });
});
