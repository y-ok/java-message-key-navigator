import { isDeepStrictEqual } from "node:util";
import type { MethodResult } from "./model";

/**
 * Retains compact signatures by file and shares the lookup table until a
 * declaration changes. Edits to callers do not rebuild the method index.
 */
export class MethodDeclarations {
  private files = new Map<string, MethodResult[]>();
  private grouped?: Map<string, MethodResult[]>;
  private library?: MethodResult[];

  /**
   * Replaces one file's declarations and reports whether the set changed.
   *
   * @param path Workspace source path.
   * @param methods Signatures from the current parse, absent on deletion.
   */
  update(path: string, methods?: MethodResult[]) {
    if (methods) {
      const previous = this.files.get(path);
      if (previous && isDeepStrictEqual(previous, methods)) {
        return false;
      }
      this.files.set(path, methods);
    } else if (!this.files.delete(path)) {
      return false;
    }
    this.grouped = undefined;
    return true;
  }

  /**
   * Groups overloads only when constructor resolution needs them.
   *
   * @param library Current selection of external method declarations.
   */
  snapshot(library?: MethodResult[]): ReadonlyMap<string, MethodResult[]> {
    if (this.grouped && library === this.library) {
      return this.grouped;
    }
    const grouped = new Map<string, MethodResult[]>();
    const add = (method: MethodResult) => {
      const list = grouped.get(method.target) ?? [];
      list.push(method);
      grouped.set(method.target, list);
    };
    for (const methods of this.files.values()) {
      methods.forEach(add);
    }
    library?.forEach(add);
    this.library = library;
    this.grouped = grouped;
    return grouped;
  }
}
