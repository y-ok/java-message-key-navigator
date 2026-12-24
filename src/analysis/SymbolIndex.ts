import { isDeepStrictEqual } from "node:util";
import type { ArgumentCount } from "./model";

type Param = { name: string; rest: boolean; fallback: ArgumentCount };
export type Signature = { owner: string; name: string; params: Param[] };
type AnnotationType = { fields: string[]; constraint: boolean };
export type SymbolValue =
  | Signature
  | bigint
  | string
  | AnnotationType
  | { parents: string[] }
  | null;

export type SourceSymbols = {
  exports: Map<string, SymbolValue>;
  reads: Set<string>;
  unresolved?: Set<string>;
};

/**
 * Shares constants and annotation declarations across Java and Kotlin.
 * An unresolved read remains indexed so declaration order does not matter.
 */
export class SymbolIndex {
  version = 0;
  readonly affected = new Set<string>();
  private files = new Map<string, SourceSymbols>();
  private symbols = new Map<string, Map<string, SymbolValue>>();
  private readers = new Map<string, Set<string>>();

  /**
   * Resolves an unambiguous symbol declared outside the current source.
   *
   * @param path Document containing the reference.
   * @param name Qualified symbol name.
   */
  lookup(path: string, name: string) {
    const definitions = this.symbols.get(name);
    if (!definitions || definitions.has(path)) {
      return;
    }
    if (definitions.size === 1) {
      return definitions.values().next().value;
    }
    // A multi-module workspace may contain the same qualified name twice.
    // Only select a winner when the caller's source root identifies one.
    const root = path.match(/^.*[\\/]src[\\/](?:main|test)[\\/]/)?.[0];
    if (root) {
      const local = [...definitions].filter(([file]) => file.startsWith(root));
      if (local.length === 1) {
        return local[0][1];
      }
    }
  }

  /**
   * Checks whether a new declaration can affect this file.
   *
   * @param path Document being validated.
   */
  hasReads(path: string) {
    return !!this.files.get(path)?.reads.size;
  }

  /**
   * Updates dependencies independently of file enumeration order. Only compact
   * values and names survive a workspace scan.
   *
   * @param path Source path.
   * @param next Symbols contributed by this source, omitted after deletion.
   */
  update(path: string, next?: SourceSymbols) {
    const previous = this.files.get(path);
    if (!previous && !next?.exports.size && !next?.reads.size) {
      return;
    }
    this.affected.delete(path);
    if (previous) {
      for (const symbol of previous.reads) {
        const readers = this.readers.get(symbol)!;
        readers.delete(path);
        if (!readers.size) {
          this.readers.delete(symbol);
        }
      }
      this.files.delete(path);
    }
    // The first visit can iterate exports directly. Only edits need the
    // union of previous and current names to discover removals.
    const names = previous && new Set(previous.exports.keys());
    if (next) {
      this.files.set(path, { exports: next.exports, reads: next.reads });
      if (names) {
        for (const name of next.exports.keys()) {
          names.add(name);
        }
      }
      for (const symbol of next.reads) {
        const readers = this.readers.get(symbol) ?? new Set();
        readers.add(path);
        this.readers.set(symbol, readers);
      }
    }
    for (const name of names ?? next!.exports.keys()) {
      const value = next?.exports.get(name);
      if (previous && isDeepStrictEqual(previous.exports.get(name), value)) {
        continue;
      }
      this.version++;
      const definitions = this.symbols.get(name) ?? new Map();
      if (value === undefined) {
        definitions.delete(path);
        if (!definitions.size) {
          this.symbols.delete(name);
        }
      } else {
        definitions.set(path, value);
        this.symbols.set(name, definitions);
      }
      for (const reader of this.readers.get(name) ?? []) {
        this.affected.add(reader);
      }
    }
  }
}
