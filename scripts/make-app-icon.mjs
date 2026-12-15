// Builds the Windows app icon (electron/assets/icon.ico), electron/assets/icon.png,
// client/public/favicon-dark.png, client/public/favicon.ico, and client/public/icon.png
// from the transparent brand logo.
// Renders a rounded-edge white squircle card (22% corner radius, subtle border, aspect-ratio centered logo)
// across every standard Windows size (16-256 px) so desktop, taskbar, and installer icons stay sharp.
//
// Usage: node scripts/make-app-icon.mjs [source.png]   (default: client/public/logo-transparent.png)
import fs from 'node:fs';
import path from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';

const src = path.resolve(process.argv[2] || 'client/public/logo-transparent.png');
const outIco = path.resolve('electron/assets/icon.ico');
const outPng = path.resolve('electron/assets/icon.png');
const outFaviconDark = path.resolve('client/public/favicon-dark.png');
const outFaviconIco = path.resolve('client/public/favicon.ico');
const outPublicIconPng = path.resolve('client/public/icon.png');
const SIZES = [16, 24, 32, 48, 64, 128, 256];

const img = await loadImage(fs.readFileSync(src));

function drawRoundedRectPath(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

async function pngAt(size, { withBorder = true } = {}) {
  const canvas = createCanvas(size, size);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  const pad = size >= 32 ? Math.max(1, Math.round(size * 0.03)) : 0;
  const cardSize = size - pad * 2;
  const radius = Math.round(cardSize * 0.22);

  drawRoundedRectPath(ctx, pad, pad, cardSize, cardSize, radius);
  ctx.fillStyle = '#ffffff';
  ctx.fill();

  if (withBorder && size >= 24) {
    ctx.lineWidth = Math.max(1, size * 0.02);
    ctx.strokeStyle = 'rgba(15, 23, 42, 0.12)';
    ctx.stroke();
  }

  // Aspect-ratio fit centered inside the squircle card
  const innerPad = cardSize * 0.14;
  const maxW = cardSize - innerPad * 2;
  const maxH = cardSize - innerPad * 2;
  const scale = Math.min(maxW / img.width, maxH / img.height);
  const drawW = img.width * scale;
  const drawH = img.height * scale;
  const drawX = pad + (cardSize - drawW) / 2;
  const drawY = pad + (cardSize - drawH) / 2;

  ctx.drawImage(img, drawX, drawY, drawW, drawH);
  return canvas.encode('png');
}

fs.mkdirSync(path.dirname(outIco), { recursive: true });
fs.mkdirSync(path.dirname(outFaviconDark), { recursive: true });

const images = [];
for (const size of SIZES) images.push({ size, data: await pngAt(size) });

// ICO = 6-byte header + 16-byte directory entry per image + PNG payloads.
const header = Buffer.alloc(6);
header.writeUInt16LE(0, 0); // reserved
header.writeUInt16LE(1, 2); // type: icon
header.writeUInt16LE(images.length, 4);
const dir = Buffer.alloc(16 * images.length);
let offset = 6 + dir.length;
images.forEach(({ size, data }, i) => {
  const e = i * 16;
  dir.writeUInt8(size >= 256 ? 0 : size, e); // width (0 means 256)
  dir.writeUInt8(size >= 256 ? 0 : size, e + 1); // height
  dir.writeUInt8(0, e + 2); // palette colours
  dir.writeUInt8(0, e + 3); // reserved
  dir.writeUInt16LE(1, e + 4); // colour planes
  dir.writeUInt16LE(32, e + 6); // bits per pixel
  dir.writeUInt32LE(data.length, e + 8);
  dir.writeUInt32LE(offset, e + 12);
  offset += data.length;
});

fs.writeFileSync(outIco, Buffer.concat([header, dir, ...images.map((x) => x.data)]));
fs.writeFileSync(outPng, await pngAt(512));
fs.writeFileSync(outFaviconDark, await pngAt(256, { withBorder: false }));
fs.copyFileSync(outIco, outFaviconIco);
fs.copyFileSync(outPng, outPublicIconPng);

console.log(
  `Wrote ${path.relative(process.cwd(), outIco)} (${SIZES.join(', ')} px), ${path.relative(process.cwd(), outPng)}, ${path.relative(process.cwd(), outFaviconDark)}, ${path.relative(process.cwd(), outFaviconIco)}, and ${path.relative(process.cwd(), outPublicIconPng)}`
);
