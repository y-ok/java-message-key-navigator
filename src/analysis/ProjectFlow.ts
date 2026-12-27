import { isDeepStrictEqual } from "node:util";
import { ConstructorIndex, type ConstructorUse } from "./constructors";
import { parseJava } from "./java/javaAst";
import { javaFacts } from "./java/javaFlow";
import { linkJava } from "./java/javaSymbols";
import type { KotlinIndex } from "./kotlin/KotlinIndex";
import { createKotlinIndex } from "./kotlin/kotlinRuntime";
import { MethodDeclarations } from "./MethodDeclarations";
import {
  bindCount,
  lookup,
  textOutput,
  type ArgumentCount,
  type ConstructorFacts,
  type Edge,
  type Reference,
  type ResolvedCall,
  type SourceCall,
  type SourceFacts,
} from "./model";
import { SymbolIndex } from "./SymbolIndex";

type Summary = ConstructorFacts & {
  edges: Edge[];
  uses: [slot: string, value: string][];
  imports: Set<string>;
};

type Rule =
  | { count: ArgumentCount; pattern?: never }
  | { pattern: string; count?: never };

export type PlaceholderUse = number | "unknown" | "unexpanded";

type Matches = {
  creations?: ConstructorUse[];
  calls: Map<SourceCall | ResolvedCall, Reference[]>;
  starts: Set<number>;
  counts: Map<number, PlaceholderUse>;
};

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
 * Propagates formatting counts backwards from actual message lookups. A slot
 * can change from a single binding to unknown only once, even in a cycle.
 *
 * @param edges Connections between formal parameters and message lookups.
 */
function trace(edges: Edge[]) {
  const sources = new Map<string, Edge[]>();
  for (const edge of edges) {
    const to = edge[0];
    const inputs = sources.get(to) ?? [];
    inputs.push(edge);
    sources.set(to, inputs);
    const rest = varargs(to);
    if (rest !== to) {
      const forwarded = sources.get(rest) ?? [];
      forwarded.push(edge);
      sources.set(rest, forwarded);
    }
  }
  const reached = new Map<string, ArgumentCount>();
  const pending = [lookup];
  for (const slot of pending) {
    for (const [, input, ...args] of sources.get(slot) ?? []) {
      const count =
        slot === lookup ? (args[0] ?? 0) : bindCount(reached.get(slot)!, args);
      const previous = reached.get(input);
      if (previous !== count && previous !== "unknown") {
        reached.set(input, previous === undefined ? count : "unknown");
        pending.push(input);
      }
    }
  }
  // Printing an identifier is weaker evidence than a real message lookup.
  // Keep it out of key recognition and stop at any known lookup path.
  const outputs = new Set([textOutput]);
  for (const slot of outputs) {
    for (const [, input] of sources.get(slot) ?? []) {
      if (!reached.has(input)) {
        outputs.add(input);
      }
    }
  }
  outputs.delete(textOutput);
  // Keep annotation attributes for unexpanded-key warnings and constructor
  // parameters for excluding direct text from navigation.
  for (const slot of outputs) {
    if (slot.includes("/") && !slot.includes("#<init>")) {
      outputs.delete(slot);
    }
  }
  return { reached, outputs };
}

/**
 * Keeps compact facts per source file. Syntax trees are retained only weakly.
 * A strong mapping takes precedence over examples, which require consistent
 * key formats across all callers of the same typed method or attribute.
 */
export class ProjectFlow {
  private kotlin?: KotlinIndex;
  private symbols = new SymbolIndex();
  private linked?: {
    path: string;
    source: string;
    result: ReturnType<typeof linkJava>;
    version: number;
  };

  /**
   * Shares one parsed document across validation, navigation and completion.
   *
   * @param source Current editor text.
   * @param path Source path, defaulting to Java for source fragments.
   */
  syntax(source: string, path = "") {
    if (path.endsWith(".kt")) {
      return this.kotlinIndex.read(path, source);
    }
    const ast = parseJava(source);
    if (
      !("root" in ast) ||
      !(ast.bases || ast.fields || ast.pending || ast.externalType || ast.types)
    ) {
      return ast;
    }
    const { version } = this.symbols;
    if (
      this.linked?.path === path &&
      this.linked.source === source &&
      this.linked.version === version
    ) {
      return this.linked.result;
    }
    const result = linkJava(ast, source, path, this.symbols);
    this.linked = { path, source, result, version };
    return result;
  }

  /**
   * Creates an index only when a scan encounters Kotlin for the first time.
   */
  get kotlinIndex(): KotlinIndex {
    return (this.kotlin ??= createKotlinIndex(this.symbols));
  }

  private constructors = new ConstructorIndex();
  private files = new Map<string, Summary>();
  private methods = new MethodDeclarations();
  private rules = new Map<string, Rule>();
  private outputs = new Set<string>();
  private definitions = new Set<string>();
  private matches = new WeakMap<object, Matches>();
  private dirty = false;
  private libraryTypes = new Set<string>();
  private libraryEdges: Edge[] = [];
  private libraryConstructors: ConstructorFacts = {};
  get pending() {
    return this.dirty;
  }

  /**
   * Clears evidence when starting a new workspace scan.
   */
  reset() {
    this.kotlin = undefined;
    this.symbols = new SymbolIndex();
    this.linked = undefined;
    this.files.clear();
    this.methods = new MethodDeclarations();
    this.constructors = new ConstructorIndex();
    this.libraryTypes.clear();
    this.libraryEdges = [];
    this.libraryConstructors = {};
    this.rules.clear();
    this.outputs.clear();
    this.matches = new WeakMap();
    this.dirty = false;
  }

  /**
   * Replaces the set of keys eligible to provide examples.
   *
   * @param files Definition ranges grouped by properties file.
   */
  setDefinitions(files: Map<unknown, Map<string, unknown>>) {
    const next = new Set<string>();
    for (const file of files.values()) {
      for (const key of file.keys()) {
        next.add(key);
      }
    }
    // Inference depends on the available keys, not their values or ranges.
    if (!isDeepStrictEqual(this.definitions, next)) {
      this.definitions = next;
      this.dirty ||= this.files.size > 0;
    }
  }

  /**
   * Publishes only declarations required by other files. Keep the linked
   * snapshot ready for the following reference and diagnostic passes.
   *
   * @param path Java document path.
   * @param source Current text, omitted for a deleted file.
   */
  private updateJava(path: string, source?: string) {
    const syntax = source ? this.syntax(source, path) : undefined;
    if (syntax && "exports" in syntax) {
      this.symbols.update(path, syntax);
      this.linked!.version = this.symbols.version;
    } else {
      this.symbols.update(path);
    }
    return source ? javaFacts(source) : undefined;
  }

  /**
   * Replaces a single file's contributions, dropping removed files and files
   * which no longer contain a relevant reference.
   *
   * @param path Absolute source file path.
   * @param source Updated source, omitted when the file has been deleted.
   */
  update(path: string, source?: string) {
    const facts = path.endsWith(".kt")
      ? this.kotlinIndex.update(path, source)
      : this.updateJava(path, source);
    this.dirty ||= this.symbols.affected.size > 0;
    // Declarations alone should not trigger graph resolution, library reads
    // or a second validation pass in projects without constructor lookups.
    if (this.methods.update(path, facts?.methods)) {
      this.dirty ||= this.files.size > 0;
    }
    if (facts) {
      const { references, edges, imports, constructors, creations } = facts;
      if (references.length || edges.length || constructors || creations) {
        const uses = references.map(({ slot, key }): [string, string] => [
          slot,
          key.value,
        ]);
        const summary = { edges, uses, imports, constructors, creations };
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
    const file = this.files.get(path);
    return (
      !!(file?.uses.length || file?.creations) || this.symbols.hasReads(path)
    );
  }

  /**
   * Resolves the current graph once at the end of a batch. Returns only
   * consumers whose recognition changed, independent of file scan order.
   *
   * @param libraries Reads edges for types referenced by workspace sources.
   */
  async resolve(
    libraries: (
      types: Set<string>,
      constructors: ConstructorFacts,
    ) => Promise<Edge[]>,
  ) {
    if (!this.dirty) {
      return [];
    }
    this.dirty = false;
    const edges: Edge[] = [];
    const constructors = new ConstructorIndex();
    const types = new Set<string>();
    const examples = new Map<string, Set<string>>();
    for (const file of this.files.values()) {
      edges.push(...file.edges);
      file.constructors?.forEach((signature) => constructors.add(signature));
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
      this.libraryConstructors = {};
      this.libraryEdges = types.size
        ? await libraries(types, this.libraryConstructors)
        : [];
      this.libraryTypes = types;
    }
    edges.push(...this.libraryEdges);
    this.libraryConstructors.constructors?.forEach((signature) =>
      constructors.add(signature),
    );
    constructors.indexMethods(this.methods, this.libraryConstructors.methods);
    this.libraryConstructors.creations?.forEach((call) =>
      constructors.connect(call, edges),
    );
    for (const file of this.files.values()) {
      file.creations?.forEach((call) => constructors.connect(call, edges));
    }
    const next = new Map<string, Rule>();
    const { reached, outputs } = trace(edges);
    for (const [slot, count] of reached) {
      if (slot.includes("#<init>")) {
        constructors.counts.set(slot, count);
      } else {
        next.set(slot, { count });
      }
    }
    for (const slot of outputs) {
      if (slot.includes("#<init>")) {
        constructors.direct.add(slot);
        outputs.delete(slot);
      }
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
        next.set(slot, { pattern });
      }
    }
    const changed = new Set(this.symbols.affected);
    this.symbols.affected.clear();
    for (const [path, file] of this.files) {
      if (
        (file.creations &&
          !isDeepStrictEqual(
            this.constructors.uses(file.creations),
            constructors.uses(file.creations),
          )) ||
        file.uses.some(([slot, key]) => {
          const before = this.rules.get(varargs(slot)) ?? this.rules.get(slot);
          const after = next.get(varargs(slot)) ?? next.get(slot);
          return (
            before?.count !== after?.count ||
            this.outputs.has(slot) !== outputs.has(slot) ||
            (before?.pattern !== after?.pattern && !this.definitions.has(key))
          );
        })
      ) {
        changed.add(path);
      }
    }
    this.constructors = constructors;
    this.rules = next;
    this.outputs = outputs;
    this.matches = new WeakMap();
    return [...changed];
  }

  /**
   * Identifies exact literal positions, without turning every method sharing
   * a receiver spelling into a message call.
   *
   * @param source Text currently displayed or validated.
   * @param path Source path determining the language.
   * @param syntax Snapshot already prepared for the current validation pass.
   */
  forSource(
    source: string,
    path = "",
    syntax = this.syntax(source, path),
  ): Matches | undefined {
    if (
      !this.rules.size &&
      !this.outputs.size &&
      !source.includes("getString") &&
      !source.includes("MessageFormat") &&
      !("facts" in syntax
        ? syntax.facts.creations
        : "creations" in syntax || "constructors" in syntax)
    ) {
      return;
    }
    const facts: SourceFacts =
      "facts" in syntax ? syntax.facts : javaFacts(source);
    const cached = this.matches.get(facts);
    if (cached) {
      return cached;
    }
    const result: Matches = {
      calls: new Map(),
      starts: new Set(),
      counts: new Map(),
    };
    if (facts.creations) {
      result.creations = this.constructors.uses(facts.creations);
      for (const { key, count } of result.creations) {
        if (count !== undefined) {
          result.starts.add(key.start);
        }
      }
    }
    for (const ref of facts.references) {
      if (!ref.call && this.outputs.has(ref.slot)) {
        result.counts.set(ref.key.start, "unexpanded");
      }
      const rule =
        ref.localCount !== undefined
          ? { count: ref.localCount }
          : (this.rules.get(varargs(ref.slot)) ?? this.rules.get(ref.slot));
      if (
        rule &&
        (rule.count !== undefined ||
          !ref.key.value ||
          family(ref.key.value) === rule.pattern)
      ) {
        if (rule.count !== undefined) {
          let count = rule.count;
          if (ref.call && typeof count !== "number" && count !== "unknown") {
            count = bindCount(
              count,
              "bindings" in ref.call
                ? ref.call.bindings
                : facts.argumentsOf!(ref.call),
            );
          }
          // A wrapper can return a template. Only defer to MessageFormat
          // when the lookup itself is known to supply no arguments.
          if (count === 0 && ref.formatCount !== undefined) {
            count = ref.formatCount;
          }
          result.counts.set(
            ref.key.start,
            typeof count === "number" ? count : "unknown",
          );
        }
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
