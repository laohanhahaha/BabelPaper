import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const { createCanvas, loadImage } = require('@napi-rs/canvas');
const directory = resolve(dirname(fileURLToPath(import.meta.url)), '../build');
const svg = await loadImage(readFileSync(resolve(directory, 'icon.svg')));

// 256x256 Windows .ico
const canvas256 = createCanvas(256, 256);
canvas256.getContext('2d').drawImage(svg, 0, 0, 256, 256);
const png256 = canvas256.toBuffer('image/png');
const header = Buffer.alloc(22);
header.writeUInt16LE(1, 2); header.writeUInt16LE(1, 4);
header.writeUInt16LE(1, 10); header.writeUInt16LE(32, 12);
header.writeUInt32LE(png256.length, 14); header.writeUInt32LE(22, 18);
writeFileSync(resolve(directory, 'icon.ico'), Buffer.concat([header, png256]));

// 512x512 macOS / Linux .png
const canvas512 = createCanvas(512, 512);
canvas512.getContext('2d').drawImage(svg, 0, 0, 512, 512);
writeFileSync(resolve(directory, 'icon.png'), canvas512.toBuffer('image/png'));
