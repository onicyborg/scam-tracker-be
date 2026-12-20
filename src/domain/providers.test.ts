import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeAccount } from './providers';

test('accepts accounts at the added banks and keeps leading zeros', () => {
  assert.equal(normalizeAccount('BANK', 'bca-syariah', '888 229 5937'), '8882295937');
  assert.equal(normalizeAccount('BANK', 'sampoerna', '1025534073'), '1025534073');
  assert.equal(normalizeAccount('BANK', 'superbank', '0001-0092-0636'), '000100920636');
  assert.equal(normalizeAccount('BANK', 'mnc', '206010007398440'), '206010007398440');
  assert.equal(normalizeAccount('BANK', 'ocbc', '940810232824'), '940810232824');
  assert.equal(normalizeAccount('BANK', 'unknown-bank', '940810232824'), undefined);
});
