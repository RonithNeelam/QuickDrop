import { describe, expect, it } from 'vitest';
import {
  LIMITS,
  computeExpiresAt,
  isInlinePreviewable,
  normalizeMimeType,
  sanitizeFileName,
  validateCreateUpload,
  validateRegisterDevice,
} from '../src/index.ts';

const valid = { name: 'shot.png', mimeType: 'image/png', sizeBytes: 1234, expiry: '1h' };

describe('validateCreateUpload', () => {
  it('accepts a well-formed request and normalizes it', () => {
    const r = validateCreateUpload({ ...valid, name: '  shot.png ', mimeType: 'Image/PNG; foo=bar' });
    expect(r).toEqual({ ok: true, value: { name: 'shot.png', mimeType: 'image/png', sizeBytes: 1234, expiry: '1h' } });
  });

  it('defaults a missing mime type to octet-stream', () => {
    const r = validateCreateUpload({ ...valid, mimeType: undefined });
    expect(r.ok && r.value.mimeType).toBe('application/octet-stream');
  });

  it.each([
    [null, 'INVALID_REQUEST'],
    [[], 'INVALID_REQUEST'],
    [{ ...valid, name: 42 }, 'INVALID_REQUEST'],
    [{ ...valid, name: '   ' }, 'INVALID_REQUEST'],
    [{ ...valid, mimeType: 5 }, 'INVALID_REQUEST'],
    [{ ...valid, sizeBytes: 0 }, 'INVALID_REQUEST'],
    [{ ...valid, sizeBytes: -1 }, 'INVALID_REQUEST'],
    [{ ...valid, sizeBytes: 1.5 }, 'INVALID_REQUEST'],
    [{ ...valid, sizeBytes: '10' }, 'INVALID_REQUEST'],
    [{ ...valid, sizeBytes: LIMITS.maxFileSizeBytes + 1 }, 'FILE_TOO_LARGE'],
    [{ ...valid, expiry: '2h' }, 'INVALID_REQUEST'],
    [{ ...valid, expiry: undefined }, 'INVALID_REQUEST'],
    [{ ...valid, name: 'x'.repeat(LIMITS.maxFileNameLength * 4 + 1) }, 'INVALID_REQUEST'],
  ])('rejects %j with %s', (input, code) => {
    const r = validateCreateUpload(input);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe(code);
  });

  it('accepts exactly the max file size', () => {
    expect(validateCreateUpload({ ...valid, sizeBytes: LIMITS.maxFileSizeBytes }).ok).toBe(true);
  });
});

describe('sanitizeFileName', () => {
  it('replaces path separators and control characters', () => {
    expect(sanitizeFileName('../etc/pass\u0000wd')).toBe('_etc_pass_wd');
    expect(sanitizeFileName('a\\b.txt')).toBe('a_b.txt');
  });

  it('strips leading dots and rejects names that become empty', () => {
    expect(sanitizeFileName('.env')).toBe('env');
    expect(sanitizeFileName('...')).toBeNull();
    expect(sanitizeFileName('')).toBeNull();
  });

  it('truncates long names but keeps the extension', () => {
    const out = sanitizeFileName('a'.repeat(400) + '.jpeg')!;
    expect(Array.from(out)).toHaveLength(LIMITS.maxFileNameLength);
    expect(out.endsWith('.jpeg')).toBe(true);
  });

  it('drops invisible and bidi-override characters', () => {
    expect(sanitizeFileName('invoice\u202Efdp.exe')).toBe('invoicefdp.exe');
    expect(sanitizeFileName('a\u200Bb\uFEFF.txt')).toBe('ab.txt');
  });

  it('counts code points, not UTF-16 units, so emoji are not split', () => {
    const out = sanitizeFileName('😀'.repeat(300))!;
    expect(Array.from(out)).toHaveLength(LIMITS.maxFileNameLength);
    expect(out).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
  });
});

describe('normalizeMimeType', () => {
  it.each([
    ['text/plain; charset=utf-8', 'text/plain'],
    ['', 'application/octet-stream'],
    ['not a mime', 'application/octet-stream'],
    ['text/html\r\nX-Evil: 1', 'application/octet-stream'],
  ])('%j → %s', (input, out) => expect(normalizeMimeType(input)).toBe(out));
});

describe('isInlinePreviewable', () => {
  it.each([
    ['image/png', true],
    ['video/mp4', true],
    ['application/pdf', true],
    ['text/plain', true],
    ['image/svg+xml', false],
    ['text/html', false],
    ['application/javascript', false],
    ['application/octet-stream', false],
  ])('%s → %s', (mime, out) => expect(isInlinePreviewable(mime)).toBe(out));
});

describe('computeExpiresAt', () => {
  const now = new Date('2026-01-01T00:00:00Z');
  it('adds the option duration', () => {
    expect(computeExpiresAt('15m', now)?.toISOString()).toBe('2026-01-01T00:15:00.000Z');
    expect(computeExpiresAt('7d', now)?.toISOString()).toBe('2026-01-08T00:00:00.000Z');
  });
  it('returns null for never', () => expect(computeExpiresAt('never', now)).toBeNull());
});

describe('validateRegisterDevice', () => {
  const dev = { id: '3F2504E0-4F89-11D3-9A0C-0305E82C3301', name: 'My Mac', platform: 'chrome' };
  it('accepts and lowercases the id', () => {
    const r = validateRegisterDevice(dev);
    expect(r.ok && r.value.id).toBe('3f2504e0-4f89-11d3-9a0c-0305e82c3301');
  });
  it.each([
    { ...dev, id: 'nope' },
    { ...dev, name: '' },
    { ...dev, name: 'x'.repeat(65) },
    { ...dev, platform: 'windows' },
  ])('rejects %j', (input) => expect(validateRegisterDevice(input).ok).toBe(false));
});
