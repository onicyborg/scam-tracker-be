import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderEmail } from './templates';

const kinds = ['verify', 'reset', 'change', 'changed'] as const;

test('every account email has a subject, HTML and plain-text body with the link', () => {
  for (const kind of kinds) {
    const url = 'https://scamtracker.example/api/auth/verify-email?token=abc&callbackURL=%2F';
    const email = renderEmail({ to: 'user@example.test', kind, url }, { supportEmail: 'bantuan@scamtracker.example' });
    assert.ok(email.subject.length > 10 && email.subject.length < 70, kind + ' subject length');
    assert.match(email.html, /^<!DOCTYPE html>/);
    assert.match(email.html, /lang="id"/);
    assert.ok(email.html.includes(email.preheader), kind + ' preheader');
    assert.match(email.text, /bantuan@scamtracker\.example/);
    assert.doesNotMatch(email.text, /<[a-z]/i, kind + ' text has no markup');
    if (kind !== 'changed') {
      assert.ok(email.html.includes('token=abc&amp;callbackURL=%2F'), kind + ' escaped link in HTML');
      assert.ok(email.text.includes(url), kind + ' link in text');
    } else {
      assert.ok(email.text.includes('https://scamtracker.example/lupa-password'));
    }
  }
});

test('links are escaped and non-http links are refused', () => {
  const email = renderEmail({ to: 'a@example.test', kind: 'verify', url: 'https://x.example/?a="><script>' });
  assert.doesNotMatch(email.html, /<script>/);
  assert.throws(() => renderEmail({ to: 'a@example.test', kind: 'verify', url: 'javascript:alert(1)' }));
});
