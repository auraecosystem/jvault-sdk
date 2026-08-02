/**
 * A dependency list, as one comparable string.
 *
 * React compares hook dependencies by `Object.is`, which is why every
 * React data layer eventually grows the same wart: a caller has to write
 * `periods.join(',')` or `JSON.stringify(query)` by hand, or accept a
 * refetch on every render because `{ limit: 10 }` is a fresh object each
 * time. The hooks in this entry point take queries as plain objects and
 * addresses as arrays, so they compare BY VALUE instead — one key per
 * dependency list, recomputed each render, cheap for the handful of
 * scalars a read hook actually depends on.
 *
 * Two rules make that safe:
 *
 *  - **Plain data is compared structurally.** Primitives, arrays and
 *    plain objects (`{}` / `Object.create(null)`) are serialized, with
 *    object keys sorted so `{a, b}` and `{b, a}` are one key. `bigint`
 *    is included — it is the SDK's amount type and `JSON.stringify`
 *    throws on it.
 *  - **Everything else is compared by IDENTITY.** A `JVault` client, a
 *    TON Connect UI, an `AbortSignal`, a function: serializing those
 *    would be meaningless at best and cyclic at worst, so each gets a
 *    stable id from a `WeakMap` and is otherwise untouched. That is
 *    exactly React's own semantics for those values, and it is why
 *    building the client inside render refetches everything.
 */

let nextIdentity = 1;
const identities = new WeakMap<object, string>();

function identityOf(value: object): string {
  let id = identities.get(value);
  if (id === undefined) {
    id = `@${nextIdentity++}`;
    identities.set(value, id);
  }
  return id;
}

export function stableKey(value: unknown): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'undefined':
      return 'undefined';
    case 'string':
      return JSON.stringify(value);
    case 'number':
    case 'boolean':
      return String(value);
    case 'bigint':
      return `${value}n`;
    case 'symbol':
      return `sym(${String(value.description ?? '')})`;
    case 'function':
      return identityOf(value);
    default:
      break;
  }

  const object = value as object;
  if (Array.isArray(object)) {
    return `[${(object as readonly unknown[]).map(stableKey).join(',')}]`;
  }

  // Anything with a prototype of its own is a class instance, a Map, a
  // Date, an AbortSignal — not a bag of options. Identity, not contents.
  const prototype: unknown = Object.getPrototypeOf(object);
  if (prototype !== null && prototype !== Object.prototype) return identityOf(object);

  const entries = Object.keys(object)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableKey((object as Record<string, unknown>)[key])}`);
  return `{${entries.join(',')}}`;
}
