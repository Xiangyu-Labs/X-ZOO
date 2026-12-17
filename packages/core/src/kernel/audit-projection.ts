/** Narrow projections apply to new writes AND existing rows. Never rewrite historical evidence. */
const scanPaths: ReadonlyMap<string, string> = new Map([
  ['storage.scanTokenStatus', '/admin-api/attachments/scan-tokens/:token'],
  ['storage.scanUpload', '/api/v1/attachments/scan-uploads/:token'],
]);

export function loggedPath(routeId: string, path: string): string {
  return scanPaths.get(routeId) ?? path;
}

export function restrictedAudit(routeId: string): boolean {
  return (
    routeId === 'catalog.adminVirtualCardImport' ||
    routeId === 'order.adminUpdateAddress' ||
    scanPaths.has(routeId)
  );
}

/** These routes already identify the target in their path. Only count the submitted rows. */
export function auditSummary(routeId: string, payload: unknown): unknown {
  if (!restrictedAudit(routeId)) return payload;
  if (routeId !== 'catalog.adminVirtualCardImport' || !payload || typeof payload !== 'object')
    return null;
  const { cards, skuId, count } = payload as Record<string, unknown>;
  const total = Array.isArray(cards) ? cards.length : count;
  if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0) return null;
  return {
    count: total,
    ...(typeof skuId === 'string' && /^[1-9][0-9]{0,15}$/.test(skuId) ? { skuId } : {}),
  };
}

export function visibleAuditPayload(routeId: string, stored: string | null): string | null {
  if (!stored || !restrictedAudit(routeId)) return stored;
  try {
    const summary = auditSummary(routeId, JSON.parse(stored));
    return summary ? JSON.stringify(summary) : null;
  } catch {
    // Truncated old JSON cannot safely be projected.
    return null;
  }
}
