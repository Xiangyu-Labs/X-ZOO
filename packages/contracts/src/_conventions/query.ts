/** One wire parser for the web handler, contract mock and client round trips.
 * A singleton stays a string. Repeated keys form an array in arrival order;
 * each route schema then applies its own validation and length bounds.
 */
export function searchParamsToObject(
  params: Iterable<readonly [string, string]>,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = Object.create(null) as Record<
    string,
    string | string[]
  >;
  for (const [key, item] of params) {
    const previous = out[key];
    if (previous === undefined) out[key] = item;
    else if (Array.isArray(previous)) previous.push(item);
    else out[key] = [previous, item];
  }
  return out;
}
