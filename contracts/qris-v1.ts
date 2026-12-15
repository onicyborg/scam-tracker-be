export const MAX_QRIS_BYTES = 1024;

type Qris =
  | { status: 'VALID'; nmid: string; initiation: '11' | '12' }
  | { status: 'INVALID_INPUT' | 'UNSUPPORTED_QR' | 'INSUFFICIENT_IDENTIFIER' | 'AMBIGUOUS_MATCH' };

const encoder = new TextEncoder();

export function qrisCrc(value: string) {
  let crc = 0xffff;
  for (const byte of encoder.encode(value)) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) {
      crc = ((crc << 1) ^ ((crc & 0x8000) ? 0x1021 : 0)) & 0xffff;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

function readTlv(input: string) {
  const chars = Array.from(input);
  const fields = new Map<string, string>();
  let offset = 0;
  while (offset < chars.length) {
    const tag = chars.slice(offset, offset + 2).join('');
    const size = chars.slice(offset + 2, offset + 4).join('');
    if (!/^[0-9]{2}$/.test(tag) || !/^[0-9]{2}$/.test(size) || fields.has(tag)) return;
    const length = Number(size);
    const start = offset + 4;
    if (length === 0 || start + length > chars.length) return;
    fields.set(tag, chars.slice(start, start + length).join(''));
    offset = start + length;
  }
  return fields;
}

export function parseQris(payload: string): Qris {
  if (!payload || encoder.encode(payload).length > MAX_QRIS_BYTES || /[\u0000-\u001f\u007f]/u.test(payload)) {
    return { status: 'INVALID_INPUT' };
  }
  if (!payload.startsWith('00')) return { status: 'UNSUPPORTED_QR' };

  const fields = readTlv(payload);
  const crc = fields?.get('63');
  if (!fields || !crc || !/^[0-9A-Fa-f]{4}$/.test(crc) || !/6304[0-9A-Fa-f]{4}$/.test(payload)
    || qrisCrc(payload.slice(0, -4)) !== crc.toUpperCase()) return { status: 'INVALID_INPUT' };

  if (fields.get('00') !== '01') return { status: 'UNSUPPORTED_QR' };
  const initiation = fields.get('01') ?? '11';
  if (initiation !== '11' && initiation !== '12') return { status: 'UNSUPPORTED_QR' };

  const national = [];
  for (const [tag, value] of fields) {
    const id = Number(tag);
    if ((id >= 26 && id <= 51) || tag === '62' || tag === '64' || (id >= 80 && id <= 99)) {
      const template = readTlv(value);
      if (!template) return { status: 'INVALID_INPUT' };
      if (id >= 26 && id <= 51 && template.get('00') === 'ID.CO.QRIS.WWW') {
        national.push({ tag, nmid: template.get('02') });
      }
    }
  }
  if (!national.length || fields.get('53') !== '360' || fields.get('58') !== 'ID') return { status: 'UNSUPPORTED_QR' };
  const amount = fields.get('54');
  if (!/^[0-9]{4}$/.test(fields.get('52') ?? '') || !fields.get('59') || !fields.get('60')
    || (amount !== undefined && !/^[0-9]+(?:\.[0-9]{1,2})?$/.test(amount))) return { status: 'INVALID_INPUT' };
  if (new Set(national.map(entry => entry.nmid).filter(Boolean)).size > 1) return { status: 'AMBIGUOUS_MATCH' };
  const nmid = national.find(entry => entry.tag === '51')?.nmid;
  if (!nmid || !/^ID[0-9]{13}$/.test(nmid)) return { status: 'INSUFFICIENT_IDENTIFIER' };
  return { status: 'VALID', nmid, initiation };
}

/** Merchant name (tag 59) and city (tag 60) printed inside a QRIS, for display next to the NMID. */
export function qrisMerchant(payload: string) {
  const fields = parseQris(payload).status === 'VALID' ? readTlv(payload) : undefined;
  if (!fields) return null;
  return { name: fields.get('59')!.trim(), city: fields.get('60')!.trim() };
}
