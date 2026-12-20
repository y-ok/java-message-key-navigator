import { isDeepStrictEqual } from "node:util";
import { javaFacts, lookup, type Edge, type Reference } from "./javaFlow";
import type { JavaCall } from "./javaAst";

type Summary = {
  edges: Edge[];
  uses: [slot: string, value: string][];
  imports: Set<string>;
};

type Matches = { calls: Map<JavaCall, Reference[]>; starts: Set<number> };

/**
 * Groups numbered codes by prefix and width, and dotted names by parent.
 *
 * @param key Key from a quoted literal.
 */
function family(key: string) {
  const match = /^([A-Za-z][\w.-]*?)(\d+)$/.exec(key);
  if (match) {
    return match[1] + "#".repeat(match[2].length);
  }
  return /^([\w.-]+[._-])[a-zA-Z0-9]+$/.exec(key)?.[1];
}

/**
 * Maps a call to its variable-arity wrapper with a single fixed key parameter.
 *
 * @param slot Concrete argument position at a call site.
 */
function varargs(slot: string) {
  return slot.replace(/\/\d+:0$/, "/*:0");
}

/**
 * Resolves forwarding transitively, including cycles. Only a path to a real
 * lookup can establish a previously unseen argument or annotation attribute.
 *
 * @param edges Connections between formal parameters and message lookups.
 */
function trace(edges: Edge[]) {
  const sources = new Map<string, string[]>();
  for (const [to, from] of edges) {
    const inputs = sources.get(to) ?? [];
    inputs.push(from);
    sources.set(to, inputs);
    const rest = varargs(to);
    if (rest !== to) {
      const forwarded = sources.get(rest) ?? [];
      forwarded.push(from);
      sources.set(rest, forwarded);
    }
  }
  const reached = new Set([lookup]);
  for (const slot of reached) {
    for (const input of sources.get(slot) ?? []) {
      reached.add(input);
    }
  }
  reached.delete(lookup);
  return reached;
}

/**
 * Keeps compact facts per Java file. Syntax trees are retained only weakly.
 * A strong mapping takes precedence over examples, which require consistent
 * key formats across all callers of the same typed method or attribute.
 */
export class ProjectFlow {
  private files = new Map<string, Summary>();
  private rules = new Map<string, string>();
  private definitions = new Set<string>();
  private matches = new WeakMap<object, Matches>();
  private dirty = false;
  private libraryTypes = new Set<string>();
  private libraryEdges: Edge[] = [];
  get pending() {
    return this.dirty;
  }

  /**
   * Clears evidence when starting a new workspace scan.
   */
  reset() {
    this.files.clear();
    this.libraryTypes.clear();
    this.libraryEdges = [];
    this.rules.clear();
    this.matches = new WeakMap();
    this.dirty = false;
  }

  /**
   * Replaces the set of keys eligible to provide examples.
   *
   * @param files Definition ranges grouped by properties file.
   */
  setDefinitions(files: Map<unknown, Map<string, unknown>>) {
    this.definitions = new Set();
    for (const file of files.values()) {
      for (const key of file.keys()) {
        this.definitions.add(key);
      }
    }
    this.dirty = this.files.size > 0;
  }

  /**
   * Replaces a single file's contributions, dropping removed files and files
   * which no longer contain a relevant reference.
   *
   * @param path Absolute Java file path.
   * @param source Updated source, omitted when the file has been deleted.
   */
  update(path: string, source?: string) {
    if (source) {
      const { references, edges, imports } = javaFacts(source);
      if (references.length || edges.length) {
        const uses = references.map(({ slot, key }): [string, string] => [
          slot,
          key.value,
        ]);
        const summary = { edges, uses, imports };
        if (isDeepStrictEqual(this.files.get(path), summary)) {
          return;
        }
        this.files.set(path, summary);
        this.dirty = true;
        return;
      }
    }
    if (this.files.delete(path)) {
      this.dirty = true;
    }
  }

  /**
   * Checks whether a file could need a second diagnostic pass after indexing.
   *
   * @param path File already opened by the workspace scan.
   */
  hasReferences(path: string) {
    return !!this.files.get(path)?.uses.length;
  }

  /**
   * Resolves the current graph once at the end of a batch. Returns only
   * consumers whose recognition changed, independent of file scan order.
   *
   * @param libraries Reads edges for types referenced by workspace sources.
   */
  async resolve(libraries: (types: Set<string>) => Promise<Edge[]>) {
    if (!this.dirty) {
      return [];
    }
    this.dirty = false;
    const edges: Edge[] = [];
    const types = new Set<string>();
    const examples = new Map<string, Set<string>>();
    for (const file of this.files.values()) {
      edges.push(...file.edges);
      for (const name of file.imports) {
        types.add(name);
      }
      for (const [slot, key] of file.uses) {
        if (key && !/:[1-9]\d*$/.test(slot)) {
          const values = examples.get(slot) ?? new Set();
          values.add(key);
          examples.set(slot, values);
        }
      }
    }
    if (!isDeepStrictEqual(types, this.libraryTypes)) {
      this.libraryEdges = types.size ? await libraries(types) : [];
      this.libraryTypes = types;
    }
    edges.push(...this.libraryEdges);
    const next = new Map<string, string>();
    for (const slot of trace(edges)) {
      next.set(slot, "*");
    }
    for (const [slot, values] of examples) {
      if (next.has(slot)) {
        continue;
      }
      const known = [...values].filter((key) => this.definitions.has(key));
      if (!known.length) {
        continue;
      }
      const pattern = family(known[0]);
      if (
        pattern &&
        (pattern.endsWith("#") || known.length > 1) &&
        [...values].every((value) => family(value) === pattern)
      ) {
        next.set(slot, pattern);
      }
    }
    const changed: string[] = [];
    for (const [path, file] of this.files) {
      if (
        file.uses.some(([slot, key]) => {
          const before = this.rules.get(varargs(slot)) ?? this.rules.get(slot);
          const after = next.get(varargs(slot)) ?? next.get(slot);
          return (
            before !== after &&
            (before === "*" || after === "*" || !this.definitions.has(key))
          );
        })
      ) {
        changed.push(path);
      }
    }
    this.rules = next;
    this.matches = new WeakMap();
    return changed;
  }

  /**
   * Identifies exact literal positions, without turning every method sharing
   * a receiver spelling into a message call.
   *
   * @param source Java text currently displayed or validated.
   */
  forSource(source: string): Matches | undefined {
    if (!this.rules.size) {
      return;
    }
    const facts = javaFacts(source);
    const cached = this.matches.get(facts);
    if (cached) {
      return cached;
    }
    const result: Matches = { calls: new Map(), starts: new Set() };
    for (const ref of facts.references) {
      const rule =
        this.rules.get(varargs(ref.slot)) ?? this.rules.get(ref.slot);
      if (
        rule &&
        (rule === "*" || !ref.key.value || family(ref.key.value) === rule)
      ) {
        if (ref.call) {
          const found = result.calls.get(ref.call) ?? [];
          found.push(ref);
          result.calls.set(ref.call, found);
        }
        result.starts.add(ref.key.start);
      }
    }
    this.matches.set(facts, result);
    return result;
  }
}

export const projectFlow = new ProjectFlow();
