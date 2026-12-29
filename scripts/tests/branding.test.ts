import { AVATAR_IDS, avatarUrl } from '../../src/lib/avatars';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import sharp from 'sharp';

const source = 'public/orbit.svg';
const ico = readFileSync('src-tauri/icons/icon.ico');

it('uses one Orbit source for every launcher surface', async () => {
  for (const path of [
    'index.html',
    'src/components/AppHeader.tsx',
    'src/components/Settings.tsx',
  ]) {
    expect(readFileSync(path, 'utf8')).toContain('src="/orbit.svg"');
  }
  const expected = await sharp(source).resize(512, 512).raw().toBuffer();
  expect((await sharp('src-tauri/icons/icon.png').raw().toBuffer()).equals(expected)).toBe(true);
});

it('generates the desktop icons from Orbit', async () => {
  const count = ico.readUInt16LE(4);
  const sizes = [];
  for (let i = 0; i < count; i++) {
    const offset = 6 + i * 16;
    const start = ico.readUInt32LE(offset + 12);
    const frame = ico.subarray(start, start + ico.readUInt32LE(offset + 8));
    const image = await sharp(frame).metadata();
    expect(image.width).toBe(image.height);
    const expected = await sharp('src-tauri/icons/icon.png')
      .resize(image.width, image.height)
      .raw()
      .toBuffer();
    expect((await sharp(frame).raw().toBuffer()).equals(expected)).toBe(true);
    sizes.push(image.width);
  }
  expect(sizes).toEqual([16, 32, 48, 64, 128, 256]);
  const mac = readFileSync('src-tauri/icons/icon.icns');
  expect(mac.toString('ascii', 0, 4)).toBe('icns');
  expect(mac.readUInt32BE(4)).toBe(mac.length);
  const size = mac.readUInt32BE(12);
  const expected = await sharp(source).resize(128, 128).raw().toBuffer();
  expect(
    (
      await sharp(mac.subarray(16, 8 + size))
        .raw()
        .toBuffer()
    ).equals(expected)
  ).toBe(true);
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

if (process.env.LAUNCHER_EXE) {
  const exe = process.env.LAUNCHER_EXE;
  it('embeds each generated Windows icon size in the built executable', () => {
    const binary = readFileSync(exe);
    for (let i = 0; i < ico.readUInt16LE(4); i++) {
      const offset = 6 + i * 16;
      const start = ico.readUInt32LE(offset + 12);
      const frame = ico.subarray(start, start + ico.readUInt32LE(offset + 8));
      expect(binary.includes(frame), `Missing Orbit icon at ${ico[offset] || 256}px`).toBe(true);
    }
  });
}
