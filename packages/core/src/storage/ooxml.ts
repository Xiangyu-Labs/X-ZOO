import { crc32, inflateRawSync } from 'node:zlib';

/**
 * A bounded package-shape check, not a document viewer. Read only central
 * directory metadata and the small content-type manifest. No paths are
 * extracted, and macro-enabled, encrypted and ZIP64 packages are unsupported.
 */
export function matchesOfficePackage(input: Uint8Array, extension: string): boolean {
  const data = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const eocd = data.length - 22;
  if (eocd < 0 || data.readUInt32LE(eocd) !== 0x06054b50 || data.readUInt32LE(eocd + 4) !== 0)
    return false;
  const entries = data.readUInt16LE(eocd + 10);
  let cursor = data.readUInt32LE(eocd + 16);
  if (entries < 3 || entries > 4096 || cursor + data.readUInt32LE(eocd + 12) !== eocd) return false;
  const end = cursor;
  let manifest = '';
  let total = 0;
  const paths = new Set<string>();
  for (let i = 0; i < entries; i++) {
    if (cursor + 46 > eocd || data.readUInt32LE(cursor) !== 0x02014b50) return false;
    const flags = data.readUInt16LE(cursor + 8);
    const method = data.readUInt16LE(cursor + 10);
    const compressed = data.readUInt32LE(cursor + 20);
    const size = data.readUInt32LE(cursor + 24);
    const nameLength = data.readUInt16LE(cursor + 28);
    const local = data.readUInt32LE(cursor + 42);
    const next =
      cursor + 46 + nameLength + data.readUInt16LE(cursor + 30) + data.readUInt16LE(cursor + 32);
    total += size;
    if (
      next > eocd ||
      total > 256 * 1024 * 1024 ||
      (flags & 1) !== 0 ||
      (method !== 0 && method !== 8) ||
      local + 30 > end ||
      data.readUInt32LE(local) !== 0x04034b50
    )
      return false;
    const path = data.toString('utf8', cursor + 46, cursor + 46 + nameLength);
    if (paths.has(path) || path.includes('..') || /vbaProject\.bin$/i.test(path)) return false;
    paths.add(path);
    const offset = local + 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28);
    if (
      offset + compressed > end ||
      data.readUInt16LE(local + 8) !== method ||
      data.toString('utf8', local + 30, local + 30 + data.readUInt16LE(local + 26)) !== path
    )
      return false;
    if (path === '[Content_Types].xml') {
      if (size > 524288 || compressed > 524288) return false;
      const raw = data.subarray(offset, offset + compressed);
      try {
        const xml = method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: 524288 });
        if (xml.byteLength !== size || crc32(xml) !== data.readUInt32LE(cursor + 16)) return false;
        manifest = xml.toString('utf8');
      } catch {
        return false;
      }
    }
    cursor = next;
  }
  const word = extension === 'docx';
  const part = word ? 'word/document.xml' : 'xl/workbook.xml';
  const main = word ? 'wordprocessingml.document.main+xml' : 'spreadsheetml.sheet.main+xml';
  return (
    cursor === eocd &&
    paths.has('_rels/.rels') &&
    paths.has(part) &&
    manifest.includes('/' + part) &&
    manifest.includes('application/vnd.openxmlformats-officedocument.' + main) &&
    !manifest.includes('macroEnabled')
  );
}
