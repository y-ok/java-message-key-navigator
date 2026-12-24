import { isDeepStrictEqual } from "node:util";
import type { ConstantReferences } from "../analysis/model";
import { descriptorKey } from "../analysis/validationMessages";

type DynamicKey = { prefix: string; suffix: string };

/**
 * Counts each referring source once. Constants and dynamic keys can affect
 * files outside the edited source, so their changes trigger a global refresh.
 */
export class UsageIndex {
  private readonly validation = new Map<string, Set<string>>();
  private readonly ambiguous = new Map<string, Set<string>>();
  private selection = new Set<string>();
  private readonly dynamic = new Map<string, DynamicKey[]>();
  private readonly sources = new Map<string, Set<string>>();
  private readonly constants = new Map<string, ConstantReferences>();
  private readonly counts = new Map<string, number>();

  get empty() {
    return this.sources.size === 0;
  }

  /**
   * Checks whether this source has already contributed to the scan.
   *
   * @param path Local source path.
   */
  tracks(path: string) {
    return this.sources.has(path);
  }

  /**
   * Drops references and indirect evidence at the start of a new scan.
   */
  clear() {
    this.sources.clear();
    this.ambiguous.clear();
    this.validation.clear();
    this.selection.clear();
    this.dynamic.clear();
    this.constants.clear();
    this.counts.clear();
  }

  /**
   * Replaces a file's contribution, returning the keys whose use changed.
   *
   * @param path Absolute source path.
   * @param keys Unique references, omitted when the file was removed.
   * @param constants Definitions and reads collected by language analysis.
   * @param patterns Dynamic Kotlin keys with known literal boundaries.
   * @param ambiguous Keys that may also refer to a literal with braces.
   * @param validation Entry points for recursive Bean Validation interpolation.
   */
  update(
    path: string,
    keys?: Set<string>,
    constants?: ConstantReferences,
    patterns?: DynamicKey[],
    ambiguous?: Set<string>,
    validation?: Set<string>,
  ) {
    const wasEmpty = this.sources.size === 0;
    const previous = this.sources.get(path);
    const next = keys ?? new Set<string>();
    let constantsChanged = false;
    if (constants) {
      constantsChanged = !isDeepStrictEqual(
        this.constants.get(path),
        constants,
      );
      this.constants.set(path, constants);
    } else if (this.constants.size) {
      constantsChanged = this.constants.delete(path);
    }
    let patternsChanged = false;
    if (patterns) {
      if (patterns.length) {
        patternsChanged = !isDeepStrictEqual(this.dynamic.get(path), patterns);
        this.dynamic.set(path, patterns);
      } else {
        patternsChanged = this.dynamic.delete(path);
      }
    }
    let candidatesChanged = false;
    if (ambiguous) {
      candidatesChanged = !isDeepStrictEqual(
        this.ambiguous.get(path),
        ambiguous,
      );
      this.ambiguous.set(path, ambiguous);
    } else if (this.ambiguous.size) {
      candidatesChanged = this.ambiguous.delete(path);
    }
    if (validation) {
      candidatesChanged ||= !isDeepStrictEqual(
        this.validation.get(path),
        validation,
      );
      this.validation.set(path, validation);
    } else if (this.validation.delete(path)) {
      candidatesChanged = true;
    }
    if (keys) {
      this.sources.set(path, next);
    } else {
      this.sources.delete(path);
    }
    const refreshAll =
      wasEmpty !== (this.sources.size === 0) ||
      constantsChanged ||
      patternsChanged ||
      candidatesChanged;
    const changed: string[] = [];
    for (const key of previous ?? []) {
      if (!next.has(key)) {
        const remaining = this.counts.get(key)! - 1;
        if (remaining) {
          this.counts.set(key, remaining);
        } else {
          this.counts.delete(key);
          changed.push(key);
        }
      }
    }
    for (const key of next) {
      if (!previous?.has(key)) {
        const count = this.counts.get(key) ?? 0;
        this.counts.set(key, count + 1);
        if (!count) {
          changed.push(key);
        }
      }
    }
    return { refreshAll, changed };
  }

  /**
   * Resolves indirect references once for the entire diagnostic update.
   *
   * @param defined Checks a literal against the current file and editor ranges.
   * @param links Interpolation tokens from each active definition file.
   */
  usageCheck(
    defined: (key: string) => boolean,
    links: Map<string, string[]>[],
  ) {
    const selected = new Set<string>();
    const pending = new Set<string>();
    for (const candidates of this.ambiguous.values()) {
      for (const key of candidates) {
        const literal = "{" + key + "}";
        if (defined(literal)) {
          selected.add(literal);
        } else {
          selected.add(key);
          pending.add(key);
        }
      }
    }
    // Resolve after indexing so the order of callers and fields is immaterial.
    const reads = new Set<string>();
    const messageReads = new Set<string>();
    const referenced = new Set<string>();
    for (const file of this.constants.values()) {
      for (const name of file.messageReads ?? []) {
        messageReads.add(name);
      }
      for (const name of file.reads) {
        reads.add(name);
      }
    }
    for (const file of this.constants.values()) {
      for (const [name, key] of file.definitions) {
        if (messageReads.has(name)) {
          const descriptor = descriptorKey(key);
          if (descriptor) {
            pending.add(descriptor);
            selected.add(descriptor);
          } else {
            referenced.add(key);
          }
        }
        if (reads.has(name)) {
          referenced.add(key);
        }
      }
    }
    // Follow only reachable messages. A cycle with no source reference
    // must not keep its own definitions alive. A Set bounds the traversal.
    if (links.length) {
      for (const roots of this.validation.values()) {
        for (const key of roots) {
          pending.add(key);
        }
      }
      for (const key of pending) {
        for (const file of links) {
          for (const token of file.get(key) ?? []) {
            selected.add(token);
            pending.add(token);
          }
        }
      }
    }
    const selectionChanged = !isDeepStrictEqual(this.selection, selected);
    this.selection = selected;
    const patterns = [...this.dynamic.values()].flat();
    const used = (key: string) =>
      this.counts.has(key) ||
      this.selection.has(key) ||
      referenced.has(key) ||
      patterns.some(
        ({ prefix, suffix }) => key.startsWith(prefix) && key.endsWith(suffix),
      );
    return { used, selectionChanged };
  }
}
