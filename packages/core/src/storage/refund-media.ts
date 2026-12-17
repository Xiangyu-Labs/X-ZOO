import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import type { Ctx } from '../kernel/context';
import { DomainError } from '../kernel/errors';
import * as repo from './storage.repo';

/**
 * Client images cannot send Authorization headers. Use a short-lived capability
 * for delivery, renewed only on an authorized upload or refund detail read.
 * The refund itself stores the stable reference, not the bearer grant. A blob
 * store or edge cache only ever handles ciphertext and no thumbnails exist.
 */
const PREFIX = '/downloads/refunds/';
const TTL_MS = 10 * 60 * 1000;
const REFERENCE = /^\/downloads\/refunds\/[0-9a-f]{32}$/;

function keyFor(secret: string, purpose: 'encryption' | 'delivery'): Buffer {
  return Buffer.from(
    hkdfSync(
      'sha256',
      Buffer.from(secret, 'hex'),
      Buffer.alloc(0),
      'shop:refund:v1:' + purpose,
      32,
    ),
  );
}

export function sealEvidence(bytes: Uint8Array) {
  const secret = randomBytes(32).toString('hex');
  const url = PREFIX + randomBytes(16).toString('hex');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyFor(secret, 'encryption'), iv);
  cipher.setAAD(Buffer.from(url));
  const body = Buffer.concat([cipher.update(bytes), cipher.final()]);
  return { url, secret, bytes: Buffer.concat([iv, cipher.getAuthTag(), body]) };
}

function signature(secret: string, url: string, expires: number): Buffer {
  return createHmac('sha256', keyFor(secret, 'delivery'))
    .update(url + ':' + expires)
    .digest();
}

export async function grantEvidence(
  ctx: Ctx,
  userId: number,
  references: readonly string[],
): Promise<string[]> {
  if (!references.length) return [];
  if (ctx.actor.kind !== 'admin' && (ctx.actor.kind !== 'user' || ctx.actor.id !== userId)) {
    throw new DomainError('REFUND_NOT_FOUND');
  }
  const privateUrls = references.filter((url) => REFERENCE.test(url));
  if (!privateUrls.length) return [...references];
  const keys = new Map(
    (await repo.evidenceRows(ctx.db, privateUrls, userId)).map((row) => [
      row.url,
      row.encryptionKey,
    ]),
  );
  const expires = ctx.clock.now().getTime() + TTL_MS;
  return references.map((url) => {
    const secret = keys.get(url);
    if (!secret) return url; // Unresolved legacy references are not re-signed.
    const grant = signature(secret, url, expires).toString('base64url');
    return `${url}?expires=${expires}&grant=${grant}`;
  });
}

/** No authority from a submitted URL: only an owner's upload can be attached. */
export async function evidenceReferences(
  ctx: Ctx,
  userId: number,
  images: readonly string[],
): Promise<string[]> {
  const result: string[] = [];
  for (const image of images) {
    const bare = image.split('?', 1)[0] ?? '';
    const reference = REFERENCE.test(bare) ? bare : image;
    const row = await repo.storedImage(ctx.db, reference, { userId, purpose: 'refund' });
    if (!row) throw new DomainError('REFUND_IMAGE_NOT_ALLOWED');
    result.push(row.url);
  }
  return result;
}

export async function openEvidence(
  ctx: Pick<Ctx, 'db' | 'clock'>,
  handle: string,
  query: URLSearchParams,
  read: (row: repo.AttachmentRow) => Promise<Buffer>,
) {
  const url = PREFIX + handle;
  const expires = Number(query.get('expires'));
  const now = ctx.clock.now().getTime();
  const grant = query.get('grant') ?? '';
  if (
    !REFERENCE.test(url) ||
    !Number.isSafeInteger(expires) ||
    expires <= now ||
    expires > now + TTL_MS ||
    !/^[A-Za-z0-9_-]{43}$/.test(grant)
  )
    return null;
  const [row] = await repo.evidenceRows(ctx.db, [url]);
  if (
    !row ||
    !timingSafeEqual(signature(row.encryptionKey, url, expires), Buffer.from(grant, 'base64url'))
  )
    return null;
  const bytes = await read(row);
  const decipher = createDecipheriv(
    'aes-256-gcm',
    keyFor(row.encryptionKey, 'encryption'),
    bytes.subarray(0, 12),
  );
  decipher.setAAD(Buffer.from(url));
  decipher.setAuthTag(bytes.subarray(12, 28));
  const plain = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]);
  return { mime: row.mime, bytes: plain };
}
