import { downloadEvidence } from '@shop/core/storage';
import { getContainer } from './container';

/** A binary download, never a public static file or cacheable thumbnail. */
export async function refundEvidence(
  request: Request,
  context: { params: Promise<{ handle: string }> },
) {
  const { handle } = await context.params;
  const headers = new Headers({
    'Cache-Control': 'private, no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
  });
  const container = getContainer();
  try {
    const photo = await downloadEvidence(container, handle, new URL(request.url).searchParams);
    if (!photo) return new Response(null, { status: 404, headers });
    headers.set('Content-Type', photo.mime);
    return new Response(new Uint8Array(photo.bytes), { headers });
  } catch {
    container.logger.warn({ routeId: 'storage.refundEvidence' }, '售后凭证暂时不可用');
    return new Response(null, { status: 503, headers });
  }
}
