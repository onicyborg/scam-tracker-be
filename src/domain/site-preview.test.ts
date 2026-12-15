import assert from 'node:assert/strict';
import { test } from 'node:test';
import { publicAddress, readMeta } from './site-preview';

test('site previews never reach private or reserved addresses', () => {
  for (const address of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1'])
    assert.equal(publicAddress(address), false, address);
  for (const address of ['8.8.8.8', '104.16.0.1', '2606:4700::1111']) assert.equal(publicAddress(address), true, address);
  assert.equal(publicAddress('not-an-ip'), false);
});

test('site previews read title and description from the head', () => {
  const meta = readMeta(`<html><head><title> Toko &amp; Murah </title><meta content="Promo &#39;gila&#39;" name="description">
    <meta property="og:site_name" content='Toko Murah'></head></html>`);
  assert.deepEqual(meta, { title: 'Toko & Murah', description: "Promo 'gila'", siteName: 'Toko Murah' });
  assert.equal(readMeta('<meta property="og:title" content="Utama"><title>Cadangan</title>').title, 'Utama');
});
