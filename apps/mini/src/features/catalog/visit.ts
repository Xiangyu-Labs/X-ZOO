/** One ephemeral key per page mount, never a persistent device id or credential.
 * Optional header, outside the cache key: returning to the same page and changing
 * sort order, revalidating or paging are still the same visit. */
export function visitHeaders() {
  const part = () => Math.random().toString(36).slice(2, 12).padEnd(10, '0');
  return { 'x-shop-visit': `mini-${Date.now().toString(36)}-${part()}${part()}` };
}
