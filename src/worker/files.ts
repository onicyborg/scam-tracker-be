import sharp from 'sharp';

export function magicType(bytes: Buffer) {
  if (bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return 'image/jpeg';
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (/^%PDF-1\.[0-9]|^%PDF-2\.0/.test(bytes.toString('ascii', 0, 8)) && /%%EOF\s*$/.test(bytes.subarray(-1024).toString('latin1'))) return 'application/pdf';
}

/** Re-encodes an image so only pixels survive: metadata (EXIF/GPS) and any trailing payload are dropped. */
export async function safeImage(bytes: Buffer) {
  const image = sharp(bytes, { limitInputPixels: 24_000_000, failOn: 'warning', animated: false });
  const meta = await image.metadata();
  if ((meta.pages ?? 1) !== 1) throw new Error('Animated image');
  return image.rotate().resize({ width: 2000, height: 2000, fit: 'inside', withoutEnlargement: true }).webp({ quality: 86 }).toBuffer();
}
