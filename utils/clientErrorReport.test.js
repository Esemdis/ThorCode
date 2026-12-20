import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  CLIENT_ERROR_LIMITS,
  redactClientErrorText,
  cleanClientErrorView,
  clientErrorReportFrom,
  clientErrorLogLine,
} = require('./clientErrorReport.js');

// What a browser error report may put in the log (THO-922).

describe('redactClientErrorText', () => {
  it('replaces a JWT, a bearer value and an email address', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJpZCI6InUxIn0.abcDEF123_-';
    expect(redactClientErrorText(`token ${jwt} here`)).toBe('token [token] here');
    expect(redactClientErrorText('Authorization: Bearer abc.def-123')).toBe('Authorization: Bearer [token]');
    expect(redactClientErrorText('no account for zoë.x+1@mail.example.co')).toBe('no account for [email]');
    expect(redactClientErrorText('to Åsa.Öberg@exämple.se now')).toBe('to [email] now');
  });

  it("drops a URL's query and fragment and keeps the address", () => {
    expect(redactClientErrorText('GET https://api.thorcode.dev/users/reset?token=s3cret#frag failed'))
      .toBe('GET https://api.thorcode.dev/users/reset?[redacted] failed');
  });

  it('redacts secret-looking query values on a relative path', () => {
    expect(redactClientErrorText('/user/reset?token=s3cret&x=1')).toBe('/user/reset?token=[redacted]&x=1');
    expect(redactClientErrorText('/cb?code=abc&state=def')).toBe('/cb?code=[redacted]&state=[redacted]');
  });

  it('redacts long opaque runs but leaves a minified stack readable', () => {
    expect(redactClientErrorText('share 9f8e7d6c5b4a39281706f5e4d3c2b1a0ff')).toBe('share [token]');
    const frame = 'at Ab (https://concerts.example/assets/index-Cx1aB2.js:1:23456)';
    expect(redactClientErrorText(frame)).toBe(frame);
  });
});

describe('cleanClientErrorView', () => {
  it('keeps the path alone', () => {
    expect(cleanClientErrorView('https://concerts.example/history?band=x#top')).toBe('/history');
    expect(cleanClientErrorView('/user/reset?token=abc')).toBe('/user/reset');
  });

  it('replaces a segment that could be a token or holds an address', () => {
    expect(cleanClientErrorView('/album/AbCdEfGhIjKlMnOpQr')).toBe('/album/:redacted');
    expect(cleanClientErrorView('/u/zoe@example.com')).toBe('/u/:redacted');
  });

  it('is absent when nothing was sent', () => {
    expect(cleanClientErrorView(undefined)).toBeUndefined();
    expect(cleanClientErrorView(42)).toBeUndefined();
  });
});

describe('clientErrorReportFrom', () => {
  it('cuts a field to twice its limit before redacting, so a huge field costs bounded work', () => {
    // A token past twice the limit is never looked at, and cannot reach the
    // log either: it is beyond the final cut.
    const pad = 'a '.repeat(CLIENT_ERROR_LIMITS.message);
    const report = clientErrorReportFrom({ message: `${pad}zoe@example.com` });
    expect(report.message).not.toContain('zoe@example.com');
    expect(report.message.length).toBe(CLIENT_ERROR_LIMITS.message + 1);
    // A token straddling the final cut is still whole when it is redacted.
    const straddle = clientErrorReportFrom({ message: `${'b '.repeat(CLIENT_ERROR_LIMITS.message / 2 - 3)}zoe@example.com` });
    expect(straddle.message).toContain('[em');
    expect(straddle.message).not.toContain('zoe');
  });

  it('keeps only the whitelisted fields', () => {
    const report = clientErrorReportFrom({
      kind: 'error', message: 'boom', commit: 'ABCDEF1', password: 'x', email: 'a@b.cd', headers: { a: 1 },
    });
    expect(report).toEqual({ kind: 'error', message: 'boom', commit: 'abcdef1' });
    expect(JSON.parse(JSON.stringify(report))).toEqual({ kind: 'error', message: 'boom', commit: 'abcdef1' });
  });

  it('cuts each string to its limit', () => {
    const report = clientErrorReportFrom({ message: 'm '.repeat(1000), stack: 's '.repeat(5000) });
    expect(report.message.length).toBe(CLIENT_ERROR_LIMITS.message + 1);
    expect(report.stack.length).toBe(CLIENT_ERROR_LIMITS.stack + 1);
  });

  it('reads an unknown kind or a commit that is not a sha as unknown', () => {
    const report = clientErrorReportFrom({ kind: '<script>', message: 'x', commit: 'main; rm -rf' });
    expect(report.kind).toBe('unknown');
    expect(report.commit).toBe('unknown');
  });

  it('is null for a body that is not a report', () => {
    expect(clientErrorReportFrom(null)).toBeNull();
    expect(clientErrorReportFrom('boom')).toBeNull();
    expect(clientErrorReportFrom(['boom'])).toBeNull();
    expect(clientErrorReportFrom({ view: '/x' })).toBeNull();
    expect(clientErrorReportFrom({ message: 42 })).toBeNull();
  });
});

describe('clientErrorLogLine', () => {
  it('is one line even when the message has newlines in it', () => {
    const line = clientErrorLogLine({ kind: 'error', message: 'a\n[client-error] forged' }, new Date('2026-12-20T10:00:00Z'));
    expect(line.split('\n')).toHaveLength(1);
    expect(line).toBe('[client-error] {"at":"2026-12-20T10:00:00.000Z","kind":"error","message":"a\\n[client-error] forged"}');
  });
});
