import {
  bindCount,
  parameter,
  textOutput,
  type ArgumentCount,
  type Construction,
  type ConstructorSignature,
  type Edge,
  type KeyLiteral,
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
    const actual = args[i].type;
    if (
      !param.rest &&
      actual &&
      actual !== param.type &&
      !["Object", "Any"].includes(param.type) &&
      (actual === "Array" ||
        param.type === "Array" ||
        actual === "String" ||
        param.type === "String")
    ) {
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
    let resolved: ReturnType<typeof match>;
    for (const signature of declarations) {
      const candidate = match(signature, args);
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
