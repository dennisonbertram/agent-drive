import { describe, expect, it } from 'vitest';
import { looksBinary, PreviewPlaintext, previewKind, previewMime, svgDataUrl } from './preview';

describe('preview', () => {
  it('classifies by extension', () => {
    for (const n of ['report.html', 'README.MD', 'a/b.json']) expect(previewKind(n)).toBe('text');
    for (const n of ['a.PNG', 'b.jpeg', 'c.webp', 'd.gif']) expect(previewKind(n)).toBe('image');
    for (const n of ['logo.svg', 'a/LOGO.SVG']) expect(previewKind(n)).toBe('svg');
    expect(previewKind('c.pdf')).toBe('pdf');
    for (const n of ['clip.mp4', 'CLIP.MP4', 'take.webm', 'a/b/final.mp4'])
      expect(previewKind(n)).toBe('video');
    for (const n of ['d.heic', 'e.bin', 'noext', 'x.constructor', 'dir.md/file'])
      expect(previewKind(n)).toBe('none');
    // Still not supported: other containers never get a preview or a MIME type.
    for (const n of ['c.mov', 'd.mkv', 'e.avi', 'f.m4v', 'g.mp3', 'h.wav'])
      expect(previewKind(n)).toBe('none');
  });
  it('renders SVG only as a data URL, never a same-origin blob URL', () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><text>é</text></svg>';
    const url = svgDataUrl(new TextEncoder().encode(svg));
    expect(url.startsWith('data:image/svg+xml;base64,')).toBe(true);
    const decoded = atob(url.slice(url.indexOf(',') + 1));
    expect(new TextDecoder().decode(Uint8Array.from(decoded, (c) => c.charCodeAt(0)))).toBe(svg);
  });
  it('only gives a MIME type for image, pdf and video', () => {
    expect(previewMime('logo.svg')).toBeNull();
    expect(previewMime('x.html')).toBeNull();
    expect(previewMime('x.txt')).toBeNull();
    expect(previewMime('a.JPG')).toBe('image/jpeg');
    expect(previewMime('a.pdf')).toBe('application/pdf');
    expect(previewMime('a.MP4')).toBe('video/mp4');
    expect(previewMime('a.webm')).toBe('video/webm');
    expect(previewMime('a.mov')).toBeNull();
    expect(previewMime('a.mp3')).toBeNull();
  });
  it('detects binary by NUL in the first 8192 bytes', () => {
    const b = new Uint8Array(200);
    b.fill(65);
    b[100] = 0;
    expect(looksBinary(b)).toBe(true);
    expect(looksBinary(new TextEncoder().encode('héllo 😀'))).toBe(false);
    const late = new Uint8Array(9000).fill(65);
    late[8500] = 0;
    expect(looksBinary(late)).toBe(false);
  });
});

describe('PreviewPlaintext', () => {
  it('zeroes replaced and released bytes, and only once each', () => {
    const owner = new PreviewPlaintext();
    const first = new Uint8Array([1, 2, 3]);
    const second = new Uint8Array([4, 5, 6]);
    owner.hold(first);
    // A non-ready view replaces the display: the old plaintext is erased, nothing held.
    owner.hold(null);
    expect([...first]).toEqual([0, 0, 0]);
    owner.hold(second);
    owner.release();
    expect([...second]).toEqual([0, 0, 0]);
    // Releasing twice or holding nothing is a no-op, never a second wipe of live bytes.
    owner.release();
    const third = new Uint8Array([7, 8, 9]);
    owner.hold(third);
    owner.release();
    expect([...third]).toEqual([0, 0, 0]);
  });
});
