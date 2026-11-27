import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { assertSealed } from '../src/client.js';
import { imageType, loadAudio, loadImage } from '../src/media.js';

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

describe('images', () => {
  it('knows PNG, JPEG, WebP and GIF by their bytes, and nothing else', () => {
    expect(imageType(PNG)).toBe('image/png');
    expect(imageType(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(imageType(Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]))).toBe('image/webp');
    expect(imageType(Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]))).toBe('image/gif');
    expect(imageType(new TextEncoder().encode('<svg></svg>'))).toBeNull();
  });

  it('reads a local file into a data URL by what it is, not what it is called', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'offrouter-media-'));
    await writeFile(join(dir, 'shot.jpg'), PNG);
    expect(await loadImage(join(dir, 'shot.jpg'))).toBe(`data:image/png;base64,${Buffer.from(PNG).toString('base64')}`);
    await writeFile(join(dir, 'notes.png'), 'not an image');
    await expect(loadImage(join(dir, 'notes.png'))).rejects.toThrow(/not a PNG, JPEG, WebP or GIF/);
    await expect(loadImage(join(dir, 'missing.png'))).rejects.toThrow(/no image file/);
  });

  it('takes a base64 data URL as it is', async () => {
    const url = `data:image/png;base64,${Buffer.from(PNG).toString('base64')}`;
    expect(await loadImage(url)).toBe(url);
    await expect(loadImage('data:image/png,raw')).rejects.toThrow(/must be base64/);
  });

  it('refuses to send a request that still has an image in the clear', () => {
    const image = `data:image/png;base64,${'A'.repeat(200)}`;
    const plain = { messages: [{ role: 'user', content: [{ type: 'text', text: 'what is in this screenshot?' }, { type: 'image_url', image_url: { url: image } }] }] };
    expect(() => assertSealed(plain, { messages: [{ role: 'user', content: 'deadbeef' }] })).not.toThrow();
    expect(() => assertSealed(plain, { messages: [{ role: 'user', content: `deadbeef ${image}` }] })).toThrow(/Encryption did not apply/);
  });
});

describe('audio', () => {
  it('reads a local file with its name', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'offrouter-media-'));
    await writeFile(join(dir, 'note.m4a'), Uint8Array.from([1, 2, 3]));
    const a = await loadAudio(join(dir, 'note.m4a'));
    expect(a.name).toBe('note.m4a');
    expect(a.blob.size).toBe(3);
  });
});
