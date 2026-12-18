import { qrcode } from './vendor/qrcode.mjs';

let scanCanvas;

export function drawQR(canvas, value) {
  try {
    const code = qrcode(0, 'L'); code.addData(value); code.make();
    const count = code.getModuleCount(), scale = Math.max(3, Math.floor(800 / (count + 8)));
    canvas.width = canvas.height = (count + 8) * scale;
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff'; context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = '#000';
    for (let y = 0; y < count; y++) for (let x = 0; x < count; x++) if (code.isDark(y, x)) context.fillRect((x + 4) * scale, (y + 4) * scale, scale, scale);
    canvas.hidden = false;
  } catch { canvas.hidden = true; }
}

export function readQR(image, width, height, maxDim = 1600) {
  if (!width || !height) return null;
  if (!scanCanvas) scanCanvas = document.createElement('canvas');
  const scale = Math.min(1, maxDim / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  if (scanCanvas.width !== w || scanCanvas.height !== h) {
    scanCanvas.width = w; scanCanvas.height = h;
  }
  const context = scanCanvas.getContext('2d', { willReadFrequently: true });
  context.drawImage(image, 0, 0, w, h);
  const pixels = context.getImageData(0, 0, w, h);
  return window.jsQR(pixels.data, pixels.width, pixels.height)?.data || null;
}

export async function readQRPhoto(file) {
  const image = new Image(), url = URL.createObjectURL(file);
  try { image.src = url; await image.decode(); return readQR(image, image.naturalWidth, image.naturalHeight, 1600); }
  finally { URL.revokeObjectURL(url); }
}
