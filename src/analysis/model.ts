import type { SyntaxNode } from "@lezer/common";

/**
 * Represents a decoded property key and its UTF-16 range in the source.
 * The range excludes the surrounding quotes.
 */
export interface KeyLiteral {
  /**
   * Decoded property key used for lookup.
   */
  value: string;
  /**
   * UTF-16 offset immediately after the opening quote.
   */
  start: number;
  /**
   * UTF-16 offset of the closing quote.
   */
  end: number;
}

/**
 * Identifies a literal attribute by its annotation type and simple target
 * (e.g. NotBlank#message). The owner offset distinguishes sibling attributes.
 */
export type AnnotationAttribute = {
  /**
   * Whether a resolved annotation declaration has the Constraint marker.
   */
  constraint?: boolean;
  target: string;
  name: string;
  owner: number;
  key: KeyLiteral;
};

/**
 * Represents a Java invocation before message key inference.
 */
export interface JavaCall {
  /**
   * Invocation node used to resolve the receiver in its lexical scope.
   */
  node: SyntaxNode;
  /**
   * Case-sensitive method path, such as `this.messages.getMessage`.
   */
  target: string;
  /**
   * Direct argument expressions in source order, including the key if present.
   */
  args: SyntaxNode[];
  /**
   * Candidate key when the entire first argument is a quoted literal.
   */
  key?: KeyLiteral;
  /**
   * Whether the invocation was recognized as a Spring message lookup.
   */
  spring: boolean;
}

/**
 * A lookup that can be validated without retaining syntax nodes.
 * An unknown count must not be treated as an empty argument list.
 */
export type ResolvedCall = {
  target: string;
  spring: boolean;
  key?: KeyLiteral;
  supplied: number | "unknown";
};

export type KotlinCall = ResolvedCall & {
  bindings: ArgumentCount[];
};
export type SourceCall = JavaCall | KotlinCall;

/**
 * A lookup may use a fixed number of values, a forwarded array parameter or
 * a varargs tail. Dynamic arrays have no reliable count.
 */
export type ArgumentCount = number | `param:${number}` | "varargs" | "unknown";

/**
 * A lookup records its formatting count (omitted for zero). Other calls
 * record argument bindings in source order for resolving forwarded arrays.
 * Only these compact facts survive a workspace scan.
 */
export type Edge = [
  destination: string,
  origin: string,
  ...args: ArgumentCount[],
];
export const lookup = "MessageSource.getMessage";
export const textOutput = "textOutput";
export type Reference = {
  slot: string;
  key: KeyLiteral;
  call?: SourceCall;
  /**
   * Argument count known at a standard lookup without resolving a wrapper.
   */
  localCount?: number | "unknown";
  /**
   * Arguments used by MessageFormat on the result of a potential wrapper.
   */
  formatCount?: ArgumentCount;
};
export type ConstantReferences = {
  /**
   * Qualified fields read through a message attribute. Their values may
   * use Bean Validation delimiters that ordinary field references retain.
   */
  messageReads?: Set<string>;
  definitions: Map<string, string>;
  reads: Set<string>;
};
export type SourceFacts = {
  /**
   * Possible values for unused-key checks only. They have no literal range
   * at the call site and must not produce replacement edits there.
   */
  possibleKeys?: Set<string>;
  constantReads?: Set<string>;
  edges: Edge[];
  references: Reference[];
  imports: Set<string>;
  argumentsOf?: (call: JavaCall) => ArgumentCount[];
};

/**
 * Identifies one parameter of a particular method, including its arity.
 *
 * @param owner Qualified class name.
 * @param name Method name.
 * @param count Number of arguments.
 * @param index Zero-based parameter position.
 */
export function parameter(
  owner: string,
  name: string,
  count: number | "*",
  index: number,
) {
  return owner + "#" + name + "/" + count + ":" + index;
}

// Local lookups contribute no edges or references to the workspace graph.
export const localFacts: SourceFacts = {
  edges: [],
  references: [],
  imports: new Set(),
};
