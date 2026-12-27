import type { MethodDeclarations } from "./MethodDeclarations";
import {
  bindCount,
  parameter,
  textOutput,
  type ArgumentCount,
  type Construction,
  type ConstructorSignature,
  type Edge,
  type KeyLiteral,
  type MethodCall,
  type MethodResult,
} from "./model";

// These platform constructors consume plain text unless a declaration in
// the project shadows the type. Custom classes are resolved by their bodies.
export const directTextType =
  /^(?:java\.lang\.|kotlin\.)?(?:Throwable|Exception|RuntimeException|Error|IllegalArgumentException|IllegalStateException|String)$/;

export type ConstructorUse = { key: KeyLiteral; count?: number | "unknown" };

/**
 * Normalizes types shared by the Java and Kotlin syntax readers. Unavailable
 * types are left empty so that they cannot disambiguate overloads.
 *
 * @param type Declared or inferred argument type.
 */
export function argumentType(type: string) {
  if (/\[\s*\]|(?:^|\.)Array\s*</.test(type)) {
    return "Array";
  }
  return type.split("<")[0].replace(/\?$/, "").split(".").pop()!;
}

/**
 * Distinguishes constructor overloads with the same arity in the flow graph.
 *
 * @param signature Declaration owning the parameter.
 * @param index Position in declaration order.
 */
export function constructorSlot(
  signature: ConstructorSignature,
  index: number,
) {
  const { owner, params } = signature;
  const name = "<init>(" + params.map((p) => p.type).join(",") + ")";
  return parameter(owner, name, params.length, index);
}

/**
 * A factory receiver alone does not establish a lookup. Require a message
 * overload with an explicit locale at the end of the argument list.
 *
 * @param target Qualified invocation target.
 * @param arity Number of arguments.
 * @param last Last argument expression.
 */
export function factoryLookup(target: string, arity: number, last: string) {
  return (
    target.endsWith(").getMessage") &&
    (arity === 3 || arity === 4) &&
    /^(?:(?:java\.util\.)?Locale\s*\.|locale$)/.test(last)
  );
}

/**
 * Eliminates only definite conflicts. The index does not assume unrelated
 * class names rule out subtyping, or that an unknown type is a scalar.
 *
 * @param expected Formal parameter type.
 * @param actual Type established at the call site.
 */
function conflicts(expected: string, actual: string) {
  return (
    actual &&
    actual !== expected &&
    !["Object", "Any"].includes(expected) &&
    (actual === "Array" ||
      expected === "Array" ||
      actual === "String" ||
      expected === "String")
  );
}

/**
 * Matches source arguments to formal parameters, including named arguments
 * and omitted Kotlin defaults. Only definite type conflicts rule a match out.
 *
 * @param signature Candidate constructor.
 * @param args Values in call order.
 */
function match(signature: ConstructorSignature, args: Construction["args"]) {
  const { params } = signature;
  const rest = params.findIndex((p) => p.rest);
  const positions = args.map(({ label }, i) =>
    label
      ? params.findIndex((p) => p.name === label)
      : rest >= 0
        ? Math.min(rest, i)
        : i,
  );
  for (const [i, position] of positions.entries()) {
    const param = params[position];
    if (!param) {
      return;
    }
    if (!param.rest && conflicts(param.type, args[i].type)) {
      return;
    }
  }
  const bindings = params.map((param, i) => {
    if (!param.rest) {
      return args[positions.indexOf(i)]?.count ?? param.fallback;
    }
    const values = args.filter((_, j) => positions[j] === i);
    if (
      values.length === 1 &&
      (values[0].spread || values[0].type === "Array")
    ) {
      return values[0].count;
    }
    return values.some((a) => a.spread) ? "unknown" : values.length;
  });
  if (bindings.every((count): count is ArgumentCount => count !== undefined)) {
    return { signature, positions, bindings };
  }
}

/**
 * Resolves constructors after all declarations are available. Ambiguous
 * overloads never establish a diagnostic or a forwarding edge.
 */
export class ConstructorIndex {
  readonly counts = new Map<string, ArgumentCount>();
  readonly direct = new Set<string>();
  private readonly signatures = new Map<string, ConstructorSignature[]>();
  private methods: ReadonlyMap<string, MethodResult[]> = new Map();

  /**
   * Captures the overloads visible to this graph. A later source edit must
   * leave the previous graph intact until its callers have been compared.
   *
   * @param declarations Method signatures from workspace files.
   * @param library Methods of selected library classes.
   */
  indexMethods(declarations: MethodDeclarations, library?: MethodResult[]) {
    if (this.signatures.size) {
      this.methods = declarations.snapshot(library);
    }
  }

  /**
   * A result is safe to use only when all applicable overloads agree.
   * The declared array type says nothing about its runtime length.
   *
   * @param call Method supplying an argument to the constructor.
   */
  private resultType(call: MethodCall) {
    let result: string | undefined;
    const receiver = call.receiver && this.resultType(call.receiver);
    if (call.receiver && !receiver) {
      return "";
    }
    const target = receiver ? receiver + call.target : call.target;
    const candidates =
      this.methods.get(target) ??
      (call.fallback && this.methods.get(call.fallback));
    for (const method of candidates || []) {
      if (
        method.types.length !== call.types.length ||
        method.types.some((type, i) => conflicts(type, call.types[i]))
      ) {
        continue;
      }
      if (result !== undefined && result !== method.result) {
        return "";
      }
      result = method.result;
    }
    return result ?? "";
  }

  /**
   * Registers a source declaration without retaining its syntax tree.
   *
   * @param signature Constructor and the roles of its parameters.
   */
  add(signature: ConstructorSignature) {
    const list = this.signatures.get(signature.owner) ?? [];
    list.push(signature);
    this.signatures.set(signature.owner, list);
  }

  /**
   * Binds a call in declaration order. Class files with no parameter names
   * still support positional calls through their JVM initializer signatures.
   *
   * @param creation Construction or delegation in a source file.
   */
  private bind(creation: Construction) {
    const { owner, args } = creation;
    const declarations = this.signatures.get(owner);
    if (!declarations) {
      return directTextType.test(owner)
        ? { slots: args.map(() => textOutput), bindings: [] }
        : undefined;
    }
    const actuals = args.some((a) => a.method)
      ? args.map((a) =>
          a.method
            ? { ...a, type: argumentType(this.resultType(a.method)) }
            : a,
        )
      : args;
    let resolved: ReturnType<typeof match>;
    for (const signature of declarations) {
      const candidate = match(signature, actuals);
      if (candidate) {
        if (resolved) {
          return;
        }
        resolved = candidate;
      }
    }
    if (!resolved) {
      return;
    }
    const { bindings, positions, signature } = resolved;
    const slots = positions.map((position) =>
      constructorSlot(signature, position),
    );
    return { slots, bindings };
  }

  /**
   * Connects parameters passed through a factory or a delegating constructor.
   *
   * @param creation Source call with possible parameter origins.
   * @param edges Workspace graph being assembled.
   */
  connect(creation: Construction, edges: Edge[]) {
    if (!creation.args.some((a) => a.origin)) {
      return;
    }
    const bound = this.bind(creation);
    if (bound) {
      for (const [i, { origin }] of creation.args.entries()) {
        if (origin) {
          edges.push([bound.slots[i], origin, ...bound.bindings]);
        }
      }
    }
  }

  /**
   * Distinguishes confirmed key parameters, direct text and unresolved
   * arguments. Unresolved literals are for navigation and usage only.
   *
   * @param creations Calls in one source file.
   */
  uses(creations: Construction[]) {
    const uses: ConstructorUse[] = [];
    for (const creation of creations) {
      const bound = this.bind(creation);
      const known = bound?.slots.some((slot) => this.counts.has(slot));
      for (const [i, { key }] of creation.args.entries()) {
        if (!key) {
          continue;
        }
        const slot = bound?.slots[i];
        const count = slot ? this.counts.get(slot) : undefined;
        if (count !== undefined) {
          const actual = bindCount(count, bound!.bindings);
          uses.push({
            key,
            count: typeof actual === "number" ? actual : "unknown",
          });
        } else if (
          !known &&
          slot !== textOutput &&
          !(slot && this.direct.has(slot))
        ) {
          uses.push({ key });
        }
      }
    }
    return uses;
  }
}
