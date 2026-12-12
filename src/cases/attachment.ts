import { readFile } from 'node:fs/promises';
import sharp from 'sharp';
import { prepareZXingModule, readBarcodes } from 'zxing-wasm/reader';
import { parseQris } from '../../contracts/qris-v1';
import { ReportError } from '../reports/service';
import { scanFile } from './clamav';

export const attachmentTypes = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
export const attachmentLimit = 8 * 1024 * 1024;
let decoder: Promise<unknown> | undefined;

async function qrisDetail(image: Buffer) {
  decoder ??= readFile(require.resolve('zxing-wasm/reader/zxing_reader.wasm')).then(wasmBinary => {
    prepareZXingModule({ overrides: { wasmBinary: Uint8Array.from(wasmBinary).buffer } });
  }).catch(error => { decoder = undefined; throw error; });
  await decoder;
  const codes = await readBarcodes(new Uint8Array(image), { formats: ['QRCode'], maxNumberOfSymbols: 2, tryHarder: true });
  const unique = [...new Set(codes.map(code => code.text))];
  const result = unique.length === 1 ? parseQris(unique[0]) : undefined;
  if (result?.status !== 'VALID') throw new ReportError(422, 'CASE_QRIS_INVALID');
  return { text: result.nmid };
}

export async function prepareAttachment(kind: 'QRIS' | 'EVIDENCE', mime: string, bytes: Buffer) {
  if (!bytes.length || bytes.length > attachmentLimit || !attachmentTypes.includes(mime)) {
    throw new ReportError(422, 'CASE_ATTACHMENT_INVALID');
  }
  if (mime === 'application/pdf') {
    if (kind !== 'EVIDENCE' || bytes.subarray(0, 5).toString('ascii') !== '%PDF-') {
      throw new ReportError(422, 'CASE_ATTACHMENT_INVALID');
    }
    const host = process.env.CLAMAV_HOST ?? (process.env.NODE_ENV === 'production' ? 'clamav' : '127.0.0.1');
    const port = Number(process.env.CLAMAV_PORT ?? (host === '127.0.0.1' ? 13310 : 3310));
    const clean = await scanFile(host, port, bytes).catch(() => { throw new ReportError(503, 'CASE_ATTACHMENT_SCAN_UNAVAILABLE'); });
    if (!clean) throw new ReportError(422, 'CASE_ATTACHMENT_INVALID');
    return { bytes, mime };
  }
  const imageMime = kind === 'QRIS' ? 'image/png' : 'image/webp';
  let image: Buffer;
  try {
    const input = sharp(bytes, { limitInputPixels: 16_000_000, failOn: 'warning' });
    const info = await input.metadata();
    if (mime !== 'image/' + info.format || (info.pages ?? 1) > 1) throw new Error('Unsupported image');
    image = await input.rotate().resize({ width: 2200, height: 2200, fit: 'inside', withoutEnlargement: true }).toFormat(kind === 'QRIS' ? 'png' : 'webp', { quality: 92 }).toBuffer();
  } catch { throw new ReportError(422, 'CASE_ATTACHMENT_INVALID'); }
  const detail = kind === 'QRIS' ? await qrisDetail(image) : undefined;
  return { bytes: image, mime: imageMime, detail };
}
