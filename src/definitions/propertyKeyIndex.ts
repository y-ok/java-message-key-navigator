/**
 * Shared lookup set for the currently loaded property definitions.
 */
let index: Set<string> | undefined;

/**
 * Returns the key set shared across documents and providers. The set is built
 * on the first lookup after invalidation and must be treated as read-only.
 *
 * @param readKeys Callback that reads the current property keys.
 */
export function propertyKeyIndex(readKeys: () => string[]): Set<string> {
  return (index ??= new Set(readKeys()));
}

/**
 * Discards the shared key set after reloading properties or adding a key. The
 * next lookup rebuilds it from the updated cache.
 */
export function invalidatePropertyKeyIndex(): void {
  index = undefined;
}
