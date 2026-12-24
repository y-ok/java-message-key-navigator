import { readFile } from "node:fs/promises";
import type { Parser } from "web-tree-sitter";
import type { SymbolIndex } from "../SymbolIndex";
import { analyze } from "./analyze";
import type { KotlinSyntax } from "./declarations";

let parser: Parser;

/**
 * Instantiates the bundled Tree-sitter runtime. Explicitly loading bytes
 * also works in extension hosts without a browser or network connection.
 */
export async function initialize() {
  const ts: typeof import("web-tree-sitter") = require("web-tree-sitter");
  await ts.Parser.init();
  const grammar = await readFile(
    require.resolve("@lumis-sh/wasm-kotlin/tree-sitter-kotlin.wasm"),
  );
  const language = await ts.Language.load(grammar);
  parser = new ts.Parser();
  parser.setLanguage(language);
}

/**
 * Shares a Kotlin parse across providers and publishes its declarations.
 * Tree-sitter nodes never escape the lifetime of a single parse.
 */
export class KotlinIndex {
  constructor(private readonly symbols: SymbolIndex) {}

  private last?: {
    path: string;
    source: string;
    result: KotlinSyntax;
    version: number;
  };

  /**
   * Primes the scan with facts from the same immutable source. An external
   * lookup, even an unsuccessful one, must be resolved against the new index.
   *
   * @param path Source path for the current validation.
   * @param source Text of the snapshot being validated.
   * @param local Previous self-contained result for this snapshot.
   */
  localSyntax(path: string, source: string, local?: KotlinSyntax) {
    if (local) {
      this.last = {
        path,
        source,
        result: local,
        version: this.symbols.version,
      };
      return local;
    }
    const result = this.read(path, source);
    return result.reads.size ? undefined : result;
  }

  /**
   * Publishes a validated snapshot. Its own declarations were already visible
   * during parsing, so publishing them cannot invalidate that same snapshot.
   *
   * @param path Kotlin document path.
   * @param source Current text, omitted for a deleted file.
   */
  update(path: string, source?: string) {
    const syntax = source ? this.read(path, source) : undefined;
    this.symbols.update(path, syntax);
    if (syntax) {
      this.last!.version = this.symbols.version;
    }
    return syntax?.facts;
  }

  /**
   * Parses an editor snapshot without publishing incomplete completion text.
   *
   * @param path Absolute document path.
   * @param source Current UTF-16 document text.
   */
  read(path: string, source: string) {
    if (
      this.last?.path === path &&
      this.last.source === source &&
      this.last.version === this.symbols.version
    ) {
      return this.last.result;
    }
    const tree = parser.parse(source)!;
    try {
      const result = analyze(tree.rootNode, source, (name) =>
        this.symbols.lookup(path, name),
      );
      this.last = { path, source, result, version: this.symbols.version };
      return result;
    } finally {
      tree.delete();
    }
  }
}
