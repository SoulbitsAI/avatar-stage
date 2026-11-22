/**
 * Shared expression/stance key resolution (open question #13).
 *
 * The engine's capability registry merges a plugin's registered vocabulary into
 * a presence's effective set under **namespaced keys**:
 *
 * ```
 * plugin:<pluginID>:<key>      // avatar/capabilities.go PluginNamespacedKey
 * e.g. plugin:soulbits.desktop.ui:wink
 * ```
 *
 * An `AI_EXPRESSION_UPDATE` may therefore carry a key with that prefix, while an
 * appearance manifest (sheet entries, Rive input mappings) is authored against
 * the **bare** keys (`wink`). Matching exactly would degrade every
 * plugin-registered expression to `neutral`.
 *
 * `matchAvailableKey()` is the one shared answer both adapters use: exact match
 * first, then a namespace-aware match (strip the `plugin:<id>:` prefix from the
 * requested key, or find the namespaced spelling of a bare requested key), and
 * only then the adapter's own fallback chain (compound components, `neutral`,
 * first entry).
 *
 * The engine's exact-key overlap rule (a plugin entry that exactly matches a
 * profile key replaces it *inside that presence*, un-namespaced) keeps working:
 * that case is an ordinary exact match.
 */

/** Prefix the engine puts in front of plugin-only capability keys. */
export const PLUGIN_KEY_PREFIX = "plugin:";

/** A key split into its plugin namespace and the authoring key. */
export interface PluginKeyParts {
  /** Plugin ID the engine namespaced the key with (`soulbits.desktop.ui`). */
  pluginId: string;
  /** The key as the plugin authored it (`wink`). */
  key: string;
}

/**
 * Split `plugin:<pluginID>:<key>` into its parts. Returns `null` when the string
 * is not namespaced (or has an empty plugin ID / key). Only the first two colons
 * are structural: a key may itself contain colons.
 */
export function parsePluginKey(key: string): PluginKeyParts | null {
  if (typeof key !== "string") return null;
  const trimmed = key.trim();
  if (!trimmed.startsWith(PLUGIN_KEY_PREFIX)) return null;
  const rest = trimmed.slice(PLUGIN_KEY_PREFIX.length);
  const separator = rest.indexOf(":");
  if (separator <= 0) return null;
  const pluginId = rest.slice(0, separator).trim();
  const bare = rest.slice(separator + 1).trim();
  if (pluginId === "" || bare === "") return null;
  return { pluginId, key: bare };
}

/** Namespace a plugin key the way the engine does (`plugin:<id>:<key>`). */
export function pluginNamespacedKey(pluginId: string, key: string): string {
  return `${PLUGIN_KEY_PREFIX}${pluginId.trim()}:${key.trim()}`;
}

/** The bare authoring key of a possibly namespaced key (`wink` for `plugin:x:wink`). */
export function bareKeyOf(key: string): string | null {
  if (typeof key !== "string") return null;
  const parts = parsePluginKey(key);
  if (parts) return parts.key;
  const trimmed = key.trim();
  return trimmed === "" ? null : trimmed;
}

/** Why a key matched the available set. */
export type AvailableKeyMatchReason = "exact" | "namespace";

/** One successful match of a requested key against the available keys. */
export interface AvailableKeyMatch {
  /** The key to use — always one of the available keys. */
  key: string;
  /** `exact` for a literal match, `namespace` when the plugin prefix was bridged. */
  reason: AvailableKeyMatchReason;
}

/**
 * Match a requested expression/stance key against the keys an appearance
 * actually implements.
 *
 *   1. exact match;
 *   2. the requested key is namespaced (`plugin:<id>:<key>`) and its bare key is
 *      available;
 *   3. the requested key is bare and an available key is its namespaced spelling
 *      (first in authored order — deterministic).
 *
 * Returns `null` when nothing matches; the caller then runs its fallback chain.
 */
export function matchAvailableKey(
  requested: string,
  available: Iterable<string>,
): AvailableKeyMatch | null {
  const wanted = typeof requested === "string" ? requested.trim() : "";
  if (wanted === "") return null;

  const keys = Array.from(available, (key) => key);
  const set = new Set(keys);
  if (set.has(wanted)) return { key: wanted, reason: "exact" };

  const namespaced = parsePluginKey(wanted);
  if (namespaced && set.has(namespaced.key)) {
    return { key: namespaced.key, reason: "namespace" };
  }

  for (const candidate of keys) {
    const parts = parsePluginKey(candidate);
    if (parts && parts.key === wanted) return { key: candidate, reason: "namespace" };
  }
  return null;
}

/**
 * Separator set the adapters treat as a compound key (`joy+trust`,
 * `joy & trust`, `joy / trust`). Shared so sheet and Rive step the same way.
 */
export const COMPOUND_KEY_SPLIT = /[\s+&,|/]+/;

/** Split a compound expression key into its components (empty parts dropped). */
export function splitCompoundKey(key: string): string[] {
  if (typeof key !== "string") return [];
  return key.split(COMPOUND_KEY_SPLIT).filter((part) => part !== "");
}
