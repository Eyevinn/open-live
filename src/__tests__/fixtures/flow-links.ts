/**
 * Shared flow assertion for the flow generator tests: every link starts and
 * ends at a block or element that is in the flow, so nothing dropped from the
 * template (e.g. `Enc PGM`, #684) leaves a dangling link behind.
 */

import { expect } from 'vitest';

interface FlowLike {
  blocks: ReadonlyArray<Record<string, unknown>>;
  elements?: ReadonlyArray<Record<string, unknown>>;
  links: ReadonlyArray<Record<string, unknown>>;
}

export function expectEveryLinkEndpointInFlow(flow: FlowLike): void {
  const ids = new Set([...flow.blocks, ...(flow.elements ?? [])].map((b) => String(b['id'])));
  for (const l of flow.links) {
    for (const pad of [l['from'], l['to']]) {
      expect(ids, `link endpoint ${String(pad)}`).toContain(String(pad).split(':')[0]);
    }
  }
}
