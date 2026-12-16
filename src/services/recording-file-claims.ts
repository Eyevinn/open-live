/**
 * Recording files on Strom that a background upload job owns (OL-96 #690).
 *
 * Deactivate snapshots the files of the activation it ends and hands them to a
 * job that uploads them after the production has ended. While that job runs,
 * the same production may be activated again: the new activation's live part
 * upload and the next deactivate's snapshot list the same directories, and must
 * leave the job's files alone so that no file is uploaded twice at once or
 * deleted from Strom by one pass while the other still reads it.
 *
 * In memory, keyed by production id. Seeded from the pending job docs at
 * startup (before the live part upload resumes) and released when a job ends.
 */

const claims = new Map<string, Map<string, number>>();

/** Claims `paths` (Strom media paths) of a production for a job. */
export function claimRecordingFiles(productionId: string, paths: Iterable<string>): void {
  let set = claims.get(productionId);
  if (!set) {
    set = new Map();
    claims.set(productionId, set);
  }
  for (const path of paths) set.set(path, (set.get(path) ?? 0) + 1);
}

/** Releases claims taken with {@link claimRecordingFiles}. */
export function releaseRecordingFiles(productionId: string, paths: Iterable<string>): void {
  const set = claims.get(productionId);
  if (!set) return;
  for (const path of paths) {
    const n = (set.get(path) ?? 0) - 1;
    if (n > 0) set.set(path, n);
    else set.delete(path);
  }
  if (set.size === 0) claims.delete(productionId);
}

/** True while a background upload job owns the file. */
export function isRecordingFileClaimed(productionId: string, path: string): boolean {
  return claims.get(productionId)?.has(path) ?? false;
}

/** Drops every claim. Tests only. */
export function resetRecordingFileClaimsForTests(): void {
  claims.clear();
}
