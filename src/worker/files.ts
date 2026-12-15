import sharp from 'sharp';

const imageBrands = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1', 'msf1', 'avif', 'avis']);
const xmpUuid = Buffer.from('be7acfcb97a942e89c71999491e3afac', 'hex');

/** Detects the real file type from its bytes; the declared MIME type must match it. */
export function magicType(bytes: Buffer) {
  if (bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return 'image/jpeg';
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (/^%PDF-1\.[0-9]|^%PDF-2\.0/.test(bytes.toString('ascii', 0, 8)) && /%%EOF\s*$/.test(bytes.subarray(-1024).toString('latin1'))) return 'application/pdf';
  if (bytes.toString('ascii', 4, 8) === 'ftyp') {
    const brand = bytes.toString('ascii', 8, 12);
    if (imageBrands.has(brand)) return undefined;
    return brand === 'qt  ' ? 'video/quicktime' : 'video/mp4';
  }
  if (bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) && bytes.subarray(0, 64).includes('webm')) return 'video/webm';
  if (bytes.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) {
    const text = bytes.toString('latin1');
    if (text.includes('vbaProject.bin')) return undefined; // macro-enabled Office files are refused
    if (text.includes('word/document.xml')) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    if (text.includes('xl/workbook.xml')) return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    if (text.includes('ppt/presentation.xml')) return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
  }
}

/** Re-encodes an image so only pixels survive: metadata (EXIF/GPS) and any trailing payload are dropped. */
export async function safeImage(bytes: Buffer) {
  const image = sharp(bytes, { limitInputPixels: 24_000_000, failOn: 'warning', animated: false });
  const meta = await image.metadata();
  if ((meta.pages ?? 1) !== 1) throw new Error('Animated image');
  return image.rotate().resize({ width: 2000, height: 2000, fit: 'inside', withoutEnlargement: true }).webp({ quality: 86 }).toBuffer();
}

/** Small preview for grids and chat bubbles. */
export function thumbnail(webp: Buffer) {
  return sharp(webp).resize({ width: 480, height: 480, fit: 'inside', withoutEnlargement: true }).webp({ quality: 74 }).toBuffer();
}

/**
 * Blanks metadata boxes (udta, meta, XMP uuid) in an MP4/QuickTime file by turning them into `free` boxes of the same size,
 * so location tags disappear while every sample offset stays valid. Throws on a malformed box tree.
 */
export function stripVideoMetadata(input: Buffer) {
  const bytes = Buffer.from(input);
  let found = false;
  const walk = (start: number, end: number, depth: number) => {
    let at = start;
    while (at + 8 <= end) {
      let size = bytes.readUInt32BE(at);
      const type = bytes.toString('latin1', at + 4, at + 8);
      let header = 8;
      if (size === 1) { size = Number(bytes.readBigUInt64BE(at + 8)); header = 16; }
      else if (size === 0) size = end - at;
      if (size < header || at + size > end) throw new Error('Malformed video');
      if (type === 'moov') found = true;
      const xmp = type === 'uuid' && bytes.subarray(at + header, at + header + 16).equals(xmpUuid);
      if (type === 'udta' || type === 'meta' || xmp) {
        bytes.write('free', at + 4, 'latin1');
        bytes.fill(0, at + header, at + size);
      } else if (depth < 6 && ['moov', 'trak', 'mdia', 'minf'].includes(type)) walk(at + header, at + size, depth + 1);
      at += size;
    }
    if (at !== end) throw new Error('Malformed video');
  };
  walk(0, bytes.length, 0);
  if (!found) throw new Error('Malformed video');
  return bytes;
}
