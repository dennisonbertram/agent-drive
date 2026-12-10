// Preview rules. Files are agent-written and untrusted, so the console decides what each
// extension may become. HTML is text on purpose: it is shown as source, never rendered. SVG is
// rendered only through <img> from a data: URL (see svgDataUrl), where scripts never run.
export const PREVIEW_MAX_BYTES = 10 * 1024 * 1024;
export type PreviewKind = 'text' | 'image' | 'svg' | 'pdf' | 'video' | 'none';
type PreviewMime =
  | 'image/png'
  | 'image/jpeg'
  | 'image/gif'
  | 'image/webp'
  | 'application/pdf'
  | 'video/mp4'
  | 'video/webm';

const TEXT = new Set(
  'md markdown txt log csv tsv json jsonl ndjson yaml yml toml ini env xml html htm css js mjs cjs ts tsx jsx py rb go rs java sh bash zsh sql diff patch'.split(
    ' ',
  ),
);
// Fixed allowlist. The MIME type comes only from here, never from file content or metadata.
const MIME: Record<string, PreviewMime> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  pdf: 'application/pdf',
  mp4: 'video/mp4',
  webm: 'video/webm',
};

function extension(name: string) {
  const last = name.split('/').at(-1) ?? '';
  const dot = last.lastIndexOf('.');
  return dot > 0 || (dot === 0 && last.length > 1) ? last.slice(dot + 1).toLowerCase() : '';
}

export function previewMime(name: string): PreviewMime | null {
  const ext = extension(name);
  return Object.hasOwn(MIME, ext) ? (MIME[ext] ?? null) : null;
}

export function previewKind(name: string): PreviewKind {
  const ext = extension(name);
  if (TEXT.has(ext)) return 'text';
  if (ext === 'svg') return 'svg';
  const mime = previewMime(name);
  if (!mime) return 'none';
  if (mime === 'application/pdf') return 'pdf';
  return mime.startsWith('video/') ? 'video' : 'image';
}

export function looksBinary(bytes: Uint8Array): boolean {
  return bytes.subarray(0, 8192).includes(0);
}

/**
 * An SVG is never given a blob: URL. A blob URL shares the console's origin, so opening it in its
 * own tab would run the file's scripts next to the drive keys. A data: URL has an opaque origin,
 * browsers refuse to open it as a top-level page, and <img> never runs SVG scripts.
 */
export function svgDataUrl(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:image/svg+xml;base64,${btoa(binary)}`;
}

/**
 * Owns the plaintext bytes of the one displayed preview so they are erased the moment the
 * preview is replaced or dismissed — React state dropping the reference is not erasure.
 * Displayed blobs and decoded text are already copies, so zeroing the held buffer never
 * corrupts what is on screen.
 */
export class PreviewPlaintext {
  private held: Uint8Array | null = null;
  /** Erases the previously held bytes, then holds `next` (or nothing). */
  hold(next: Uint8Array | null) {
    this.held?.fill(0);
    this.held = next;
  }
  /** Erases and releases the held bytes; safe to call repeatedly. */
  release() {
    this.held?.fill(0);
    this.held = null;
  }
}
