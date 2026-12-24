import type { MessageSnapshot } from "./entry";
import { invalidatePropertyKeyIndex } from "./propertyKeyIndex";

type DefinitionFile = {
  readonly filePath: string;
  readonly snapshot: MessageSnapshot;
};

/**
 * Keys share one snapshot per winning file. A value-only edit is immediately
 * visible without rebuilding the key set or copying the source positions.
 */
export class DefinitionIndex {
  private files = new Map<string, MessageSnapshot>();
  private winners: Record<string, DefinitionFile | undefined> =
    Object.create(null);

  /**
   * Returns the selected file revision by absolute path.
   *
   * @param path Local message file.
   */
  file(path: string) {
    return this.files.get(path);
  }

  /**
   * Resolves a key in configured file order.
   *
   * @param key Decoded message key.
   */
  find(key: string) {
    const file = this.winners[key];
    return (
      file && {
        filePath: file.filePath,
        lines: file.snapshot.lines,
        entry: file.snapshot.entries.get(key)!,
      }
    );
  }

  /**
   * Tests membership without allocating a location for every diagnostic.
   *
   * @param key Decoded message key.
   */
  has(key: string) {
    return this.winners[key] !== undefined;
  }

  /**
   * Reads the decoded value, preserving the difference between empty and absent.
   *
   * @param key Decoded message key.
   */
  value(key: string) {
    return this.winners[key]?.snapshot.entries.get(key)!.value;
  }

  /**
   * Returns the keys in the same order as completion and inference.
   */
  keys() {
    return Object.keys(this.winners);
  }

  /**
   * Replaces the complete selection after the latest search has finished.
   *
   * @param files Parsed files in priority order.
   */
  replace(files: Map<string, MessageSnapshot>) {
    this.files = files;
    this.winners = Object.create(null);
    for (const [filePath, snapshot] of files) {
      const file = { filePath, snapshot };
      for (const key of snapshot.entries.keys()) {
        this.winners[key] ??= file;
      }
    }
    invalidatePropertyKeyIndex();
  }

  /**
   * Updates positions even when only comments moved. Re-evaluate priority
   * for affected keys without opening the other files again.
   *
   * @param path Selected file being edited.
   * @param snapshot New contents and physical positions.
   */
  update(path: string, snapshot: MessageSnapshot) {
    const previous = this.files.get(path)!;
    this.files.set(path, snapshot);
    const affected = new Set<string>();
    const file = { filePath: path, snapshot };
    for (const [key, entry] of previous.entries) {
      const next = snapshot.entries.get(key);
      if (!next || next.value !== entry.value) {
        affected.add(key);
        delete this.winners[key];
      } else if (this.winners[key]!.filePath === path) {
        // A comment or a preceding insertion may have shifted the key.
        this.winners[key] = file;
      }
    }
    for (const key of snapshot.entries.keys()) {
      if (!previous.entries.has(key)) {
        affected.add(key);
      }
    }
    for (const [filePath, candidate] of this.files) {
      const owner = { filePath, snapshot: candidate };
      for (const key of affected) {
        if (candidate.entries.has(key)) {
          this.winners[key] = owner;
          affected.delete(key);
        }
      }
    }
    invalidatePropertyKeyIndex();
  }

  /**
   * Makes a successful insertion visible before its save event is processed.
   * A direct command can also run before the first workspace load.
   *
   * @param filePath File that was actually written.
   * @param snapshot Verified text after insertion.
   * @param key Newly added key.
   */
  added(filePath: string, snapshot: MessageSnapshot, key: string) {
    if (this.files.has(filePath)) {
      this.update(filePath, snapshot);
      return;
    }
    this.winners[key] ??= { filePath, snapshot };
    invalidatePropertyKeyIndex();
  }

  get invalid() {
    for (const file of this.files.values()) {
      if (file.problem) {
        return true;
      }
    }
    return false;
  }
}

export const definitions = new DefinitionIndex();
