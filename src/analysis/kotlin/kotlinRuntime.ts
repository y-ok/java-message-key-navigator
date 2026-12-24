import type { SymbolIndex } from "../SymbolIndex";
type KotlinModule = typeof import("./KotlinIndex");
let kotlin: KotlinModule | undefined;
let kotlinReady: Promise<void> | undefined;

/**
 * Loads the analyzer lazily and reuses its exports. In the bundled extension,
 * each require would otherwise wrap the same exports in a new object.
 */
function loadKotlin(): KotlinModule {
  return (kotlin ??= require("./KotlinIndex"));
}

/**
 * Shares the initial grammar load across concurrent providers and scans.
 */
export function prepareKotlin(): Promise<void> {
  return (kotlinReady ??= loadKotlin().initialize());
}

/**
 * Keeps declarations and references local to the current workspace scan.
 *
 * @param symbols Shared workspace declarations.
 */
export function createKotlinIndex(symbols: SymbolIndex) {
  const { KotlinIndex } = loadKotlin();
  return new KotlinIndex(symbols);
}
