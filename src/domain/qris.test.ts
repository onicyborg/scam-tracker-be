import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseQris, qrisCrc, qrisMerchant } from '../../contracts/qris-v1';

function tlv(tag: string, value: string) {
  return tag + Array.from(value).length.toString().padStart(2, '0') + value;
}

function qris(templates: string, method = '11', name = 'KEDAI UJI', extra = '') {
  const content = '000201' + '0102' + method + templates + '5204581253033605802ID' + tlv('59', name)
    + tlv('60', 'KOTA UJI') + extra + '6304';
  return content + qrisCrc(content);
}

const gui = tlv('00', 'ID.CO.QRIS.WWW');
const id = 'ID0000000000001';
const national = tlv('51', gui + tlv('02', id));

test('QRIS CRC, static and dynamic, UTF-8 fields and strict templates', () => {
  assert.equal(qrisCrc('123456789'), '29B1');
  assert.deepEqual(parseQris(qris(national)), { status: 'VALID', nmid: id, initiation: '11' });
  assert.deepEqual(parseQris(qris(national, '12', 'KEDAI É', tlv('54', '12.00') + tlv('62', tlv('07', 'POS')))),
    { status: 'VALID', nmid: id, initiation: '12' });
  assert.equal(parseQris(qris(tlv('51', gui))).status, 'INSUFFICIENT_IDENTIFIER');
  assert.equal(parseQris(qris(national + tlv('26', gui + tlv('02', 'ID0000000000002')))).status, 'AMBIGUOUS_MATCH');
  assert.equal(parseQris('https://example.invalid/pay').status, 'UNSUPPORTED_QR');
  assert.equal(parseQris('hQVDUFYwMQ==').status, 'UNSUPPORTED_QR');
  assert.equal(parseQris(qris(tlv('51', tlv('00', 'OTHER.PAYMENT')))).status, 'UNSUPPORTED_QR');
  assert.equal(parseQris(qris(national).slice(0, -4) + 'FFFF').status, 'INVALID_INPUT');
  assert.equal(parseQris(qris(national + national)).status, 'INVALID_INPUT');
  assert.equal(parseQris(qris(tlv('51', gui + '0299ID0'))).status, 'INVALID_INPUT');
  assert.equal(parseQris(qris(national, '11', 'KEDAI UJI', tlv('54', '2.123'))).status, 'INVALID_INPUT');
  assert.equal(parseQris('É'.repeat(513)).status, 'INVALID_INPUT');
});

test('QRIS merchant name and city', () => {
  assert.deepEqual(qrisMerchant(qris(national)), { name: 'KEDAI UJI', city: 'KOTA UJI' });
  assert.equal(qrisMerchant('bukan qris'), null);
});
