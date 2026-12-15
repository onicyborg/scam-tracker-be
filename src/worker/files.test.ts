import assert from 'node:assert/strict';
import { test } from 'node:test';
import { magicType, stripVideoMetadata } from './files';

function box(type: string, ...children: Buffer[]) {
  const body = Buffer.concat(children);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + body.length);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, body]);
}
const raw = (text: string) => Buffer.from(text, 'latin1');

test('video and office files are recognised by their bytes', () => {
  const mp4 = box('ftyp', raw('isom'), Buffer.alloc(4), raw('isom'));
  assert.equal(magicType(mp4), 'video/mp4');
  assert.equal(magicType(box('ftyp', raw('qt  '), Buffer.alloc(4))), 'video/quicktime');
  assert.equal(magicType(box('ftyp', raw('heic'), Buffer.alloc(4))), undefined);
  assert.equal(magicType(Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), raw('....webm....')])), 'video/webm');
  const zip = (name: string) => Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), raw('[Content_Types].xml ' + name)]);
  assert.match(magicType(zip('word/document.xml')) ?? '', /wordprocessingml/);
  assert.match(magicType(zip('xl/workbook.xml')) ?? '', /spreadsheetml/);
  assert.equal(magicType(zip('word/document.xml word/vbaProject.bin')), undefined);
  assert.equal(magicType(zip('random.txt')), undefined);
});

test('video metadata boxes are blanked without moving sample data', () => {
  const location = raw('+37.7749-122.4194/');
  const file = Buffer.concat([
    box('ftyp', raw('isom'), Buffer.alloc(4)),
    box('moov', box('mvhd', Buffer.alloc(12)), box('udta', box('©xyz', location)), box('trak', box('meta', raw('secret')))),
    box('mdat', raw('frames')),
  ]);
  const clean = stripVideoMetadata(file);
  assert.equal(clean.length, file.length);
  assert.equal(clean.includes(location), false);
  assert.equal(clean.includes(raw('secret')), false);
  assert.equal(clean.includes(raw('frames')), true);
  assert.equal(clean.indexOf(raw('frames')), file.indexOf(raw('frames')));
  assert.throws(() => stripVideoMetadata(file.subarray(0, file.length - 3)));
  assert.throws(() => stripVideoMetadata(box('mdat', raw('no moov'))));
});
