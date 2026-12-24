import * as fs from "fs";
export type DiskRevision = Pick<
  fs.BigIntStats,
  "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs"
>;

/**
 * Identifies a local revision across in-place writes and atomic replacement.
 *
 * Reuses the previous identity on a match without formatting big integers
 * or retaining the full Stats object for each source file.
 *
 * @param file Absolute path of a local file.
 * @param previous Last revision read from this path, if available.
 */
export function diskRevision(file: string, previous?: DiskRevision) {
  const info = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  if (!info) {
    return;
  }
  const { dev, ino, size, mtimeNs, ctimeNs } = info;
  if (
    previous &&
    previous.mtimeNs === mtimeNs &&
    previous.ctimeNs === ctimeNs &&
    previous.size === size &&
    previous.ino === ino &&
    previous.dev === dev
  ) {
    return previous;
  }
  return { dev, ino, size, mtimeNs, ctimeNs };
}
