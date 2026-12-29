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
