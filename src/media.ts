// Images and audio for the models that read them. A local file is read here and
// goes out inside the request (an image inside the encrypted message), so its
// bytes never sit at a URL anyone else can fetch. A web URL is fetched here
// first, the same way, so the model's host never fetches it itself.
import { readFile, stat } from 'node:fs/promises';
import { basename, resolve } from 'node:path';

export const MAX_IMAGES = 4;
/** Per image, before base64. Large photos are better resized first: every byte is paid as input. */
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
/** The gateway takes audio files up to 25 MB. */
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;

export class MediaError extends Error {}

/** PNG, JPEG, WebP or GIF, from the first bytes. Null for anything else. */
export function imageType(bytes: Uint8Array): string | null {
  const at = (i: number, ...v: number[]) => v.every((b, j) => bytes[i + j] === b);
  if (at(0, 0x89, 0x50, 0x4e, 0x47)) return 'image/png';
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp';
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return 'image/gif';
  return null;
}

async function fetchBytes(url: string, max: number, what: string): Promise<Uint8Array> {
  let res: Response;
  try {
    res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(30_000) });
  } catch (e) {
    throw new MediaError(`Could not download the ${what} at ${url}: ${(e as Error).message}`);
  }
  if (!res.ok) throw new MediaError(`Could not download the ${what} at ${url}: it answered ${res.status}.`);
  const length = Number(res.headers.get('content-length') ?? 0);
  if (length > max) throw new MediaError(`The ${what} at ${url} is larger than ${max / 1024 / 1024} MB.`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length > max) throw new MediaError(`The ${what} at ${url} is larger than ${max / 1024 / 1024} MB.`);
  return bytes;
}

async function readLocal(path: string, max: number, what: string): Promise<Uint8Array> {
  const full = resolve(path);
  const info = await stat(full).catch(() => null);
  if (!info?.isFile()) throw new MediaError(`There is no ${what} file at ${full}.`);
  if (info.size > max) throw new MediaError(`${full} is larger than ${max / 1024 / 1024} MB.`);
  return new Uint8Array(await readFile(full));
}

/**
 * An image as a data URL, from a local path, an http(s) URL or a data URL.
 * Only real PNG, JPEG, WebP and GIF files are taken, whatever their name says.
 */
export async function loadImage(ref: string): Promise<string> {
  const r = ref.trim();
  let bytes: Uint8Array;
  if (r.startsWith('data:')) {
    const m = /^data:[^;,]*;base64,([A-Za-z0-9+/=]+)$/.exec(r);
    if (!m) throw new MediaError('A data URL image must be base64, like data:image/png;base64,....');
    bytes = new Uint8Array(Buffer.from(m[1], 'base64'));
    if (bytes.length > MAX_IMAGE_BYTES) throw new MediaError(`An image is larger than ${MAX_IMAGE_BYTES / 1024 / 1024} MB.`);
  } else if (/^https?:\/\//i.test(r)) {
    bytes = await fetchBytes(r, MAX_IMAGE_BYTES, 'image');
  } else {
    bytes = await readLocal(r, MAX_IMAGE_BYTES, 'image');
  }
  const type = imageType(bytes);
  if (!type) throw new MediaError(`${r.startsWith('data:') ? 'The data URL' : r} is not a PNG, JPEG, WebP or GIF image.`);
  return `data:${type};base64,${Buffer.from(bytes).toString('base64')}`;
}

/** An audio file from a local path or an http(s) URL, as a named blob for a multipart upload. */
export async function loadAudio(ref: string): Promise<{ blob: Blob; name: string }> {
  const r = ref.trim();
  const remote = /^https?:\/\//i.test(r);
  const bytes = remote ? await fetchBytes(r, MAX_AUDIO_BYTES, 'audio file') : await readLocal(r, MAX_AUDIO_BYTES, 'audio');
  const name = (remote ? new URL(r).pathname.split('/').pop() : basename(r)) || 'audio';
  return { blob: new Blob([Uint8Array.from(bytes)]), name };
}
