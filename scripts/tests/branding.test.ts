import { AVATAR_IDS, avatarUrl } from '../../src/lib/avatars';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import sharp from 'sharp';

it('uses the application icon on the splash screen and in the header', async () => {
  const png = readFileSync('src-tauri/icons/icon.png');
  expect(readFileSync('public/logo-circle-p.png').equals(png)).toBe(true);
  const ico = readFileSync('src-tauri/icons/icon.ico');
  const count = ico.readUInt16LE(4);
  const sizes = [];
  for (let i = 0; i < count; i++) {
    const offset = 6 + i * 16;
    const start = ico.readUInt32LE(offset + 12);
    const image = await sharp(ico.subarray(start, start + ico.readUInt32LE(offset + 8))).metadata();
    expect(image.width).toBe(image.height);
    sizes.push(image.width);
  }
  expect(sizes).toEqual([16, 32, 48, 64, 128, 256]);
  const mac = readFileSync('src-tauri/icons/icon.icns');
  expect(mac.toString('ascii', 0, 4)).toBe('icns');
  expect(mac.readUInt32BE(4)).toBe(mac.length);
});

it('renders every saved panda choice as a distinct small icon', async () => {
  const avatars = await Promise.all(
    AVATAR_IDS.map(async (id) => {
      const png = await sharp('public' + avatarUrl(id))
        .resize(36, 36)
        .png()
        .toBuffer();
      return png.toString('base64');
    })
  );
  expect(new Set(avatars).size).toBe(AVATAR_IDS.length);
});

it('keeps the mint avatar and both mascot images in sync with the source', async () => {
  const face = readFileSync('src-tauri/icons/logo-pandawan-panda.svg');
  expect(readFileSync('public/avatars/panda-mint.svg').equals(face)).toBe(true);
  const pixels = async (input: string | Buffer) => sharp(input).raw().toBuffer();
  const expected = await pixels(face);
  for (const path of ['public/avatars/panda-mascot.png', 'public/logo-panda.png']) {
    expect((await pixels(path)).equals(expected)).toBe(true);
  }
});

it('leaves the neutral panda background transparent', async () => {
  const pixels = await sharp('public/avatars/panda.svg').resize(100).ensureAlpha().raw().toBuffer();
  expect(pixels[(5 * 100 + 50) * 4 + 3]).toBe(0);
  expect(pixels[(50 * 100 + 50) * 4 + 3]).toBe(255);
});
