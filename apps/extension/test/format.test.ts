import type { FileRecord } from '@quickdrop/shared';
import { describe, expect, it } from 'vitest';
import { applyView, fileKind, formatAgo, formatBytes, formatCountdown, totalBytes } from '../src/lib/format';

const NOW = Date.parse('2026-12-12T12:00:00Z');
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

describe('formatBytes', () => {
  it.each([
    [0, '0 B'],
    [1023, '1023 B'],
    [1024, '1.0 KB'],
    [1536, '1.5 KB'],
    [10 * 1024, '10 KB'],
    [100 * 1024 * 1024, '100 MB'],
    [1024 ** 3, '1.0 GB'],
  ])('%d → %s', (n, s) => expect(formatBytes(n)).toBe(s));
  it('handles invalid input', () => {
    expect(formatBytes(-1)).toBe('—');
    expect(formatBytes(Number.NaN)).toBe('—');
  });
});

describe('formatCountdown', () => {
  it('formats each range', () => {
    expect(formatCountdown(null, NOW)).toBe('Never expires');
    expect(formatCountdown(iso(-1), NOW)).toBe('Expired');
    expect(formatCountdown(iso(0), NOW)).toBe('Expired');
    expect(formatCountdown(iso(45_000), NOW)).toBe('Expires in 45s');
    expect(formatCountdown(iso(4 * 60_000 + 5_000), NOW)).toBe('Expires in 4m 05s');
    expect(formatCountdown(iso(3 * 3600_000 + 7 * 60_000), NOW)).toBe('Expires in 3h 7m');
    expect(formatCountdown(iso(2 * 86400_000 + 5 * 3600_000), NOW)).toBe('Expires in 2d 5h');
  });
  it('keeps Postgres microsecond timestamps working', () => {
    expect(formatCountdown('2026-12-12T12:10:00.123456+00:00', NOW)).toBe('Expires in 10m 00s');
  });
});

describe('formatAgo', () => {
  it('formats each range', () => {
    expect(formatAgo(null, NOW)).toBe('');
    expect(formatAgo(iso(-30_000), NOW)).toBe('just now');
    expect(formatAgo(iso(5_000), NOW)).toBe('just now'); // small clock skew
    expect(formatAgo(iso(-5 * 60_000), NOW)).toBe('5m ago');
    expect(formatAgo(iso(-3 * 3600_000), NOW)).toBe('3h ago');
    expect(formatAgo(iso(-2 * 86400_000), NOW)).toBe('2d ago');
  });
});

describe('fileKind', () => {
  it.each([
    ['image/png', 'image'],
    ['IMAGE/JPEG', 'image'],
    ['video/mp4', 'video'],
    ['audio/mpeg', 'audio'],
    ['application/pdf', 'pdf'],
    ['text/plain', 'text'],
    ['application/json', 'text'],
    ['application/zip', 'archive'],
    ['application/octet-stream', 'other'],
  ])('%s → %s', (mime, kind) => expect(fileKind(mime)).toBe(kind));
});

const file = (id: string, over: Partial<FileRecord>): FileRecord => ({
  id,
  name: `${id}.bin`,
  mimeType: 'application/octet-stream',
  sizeBytes: 10,
  status: 'ready',
  createdAt: iso(0),
  expiresAt: null,
  uploadedAt: iso(0),
  ...over,
});

describe('applyView', () => {
  const files = [
    file('old-photo', { name: 'Beach.JPG', mimeType: 'image/jpeg', createdAt: iso(-3000), expiresAt: iso(60_000) }),
    file('report', { name: 'report.pdf', mimeType: 'application/pdf', createdAt: iso(-1000), expiresAt: null }),
    file('notes', { name: 'notes.txt', mimeType: 'text/plain', createdAt: iso(-2000), expiresAt: iso(10_000) }),
    file('gone', { name: 'expired.txt', mimeType: 'text/plain', createdAt: iso(-500), expiresAt: iso(-1) }),
  ];

  it('sorts newest first and hides files that already expired', () => {
    expect(applyView(files, { query: '', kind: 'all', sort: 'newest' }, NOW).map((f) => f.id)).toEqual(['report', 'notes', 'old-photo']);
  });

  it('sorts by soonest expiry with never-expiring files last', () => {
    expect(applyView(files, { query: '', kind: 'all', sort: 'expiring' }, NOW).map((f) => f.id)).toEqual(['notes', 'old-photo', 'report']);
  });

  it('searches names case-insensitively and filters by kind', () => {
    expect(applyView(files, { query: 'beach', kind: 'all', sort: 'newest' }, NOW).map((f) => f.id)).toEqual(['old-photo']);
    expect(applyView(files, { query: '  ', kind: 'pdf', sort: 'newest' }, NOW).map((f) => f.id)).toEqual(['report']);
    expect(applyView(files, { query: 'zzz', kind: 'all', sort: 'newest' }, NOW)).toEqual([]);
  });

  it('does not mutate the input', () => {
    const copy = [...files];
    applyView(files, { query: '', kind: 'all', sort: 'expiring' }, NOW);
    expect(files).toEqual(copy);
  });

  it('sums sizes', () => {
    expect(totalBytes(files)).toBe(40);
  });
});
