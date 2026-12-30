import { Reveal } from './Reveal';
import React, { useRef, useState } from 'react';
import { ImageSquareIcon as ImagePlus } from '@phosphor-icons/react/dist/icons/ImageSquare';
import { ArrowsClockwiseIcon as RefreshCw } from '@phosphor-icons/react/dist/icons/ArrowsClockwise';
import { XIcon as X } from '@phosphor-icons/react/dist/icons/X';

// `url` is the full data URL for sending; it stays empty while `file` is
// set (a deferred File, materialized by attachmentUrl at send time).
// `thumb` is a small JPEG for the strip, so the full-resolution original
// is never rendered at thumbnail size.
export type Attachment = { name: string; url: string; bytes: number; thumb: string; file?: File };
export type PickedImage = { name: string; mime: string; data: string };

// llama.cpp decodes images with stb_image; anything else the webview can show
// (WebP, AVIF, SVG) is redrawn as PNG before it is sent.
const native = ['image/png', 'image/jpeg', 'image/gif', 'image/bmp'];
const MAX_BYTES = 60 * 1024 * 1024;
// Over this size the app warns once that a smaller file may be faster.
export const LARGE_IMAGE_BYTES = 15 * 1024 * 1024;
// Everything attached travels as base64 through IPC in one request.
export const MAX_TOTAL_BYTES = 60 * 1024 * 1024;

const readAsDataUrl = (blob: Blob) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result));
  reader.onerror = () => reject(reader.error ?? new Error('Could not read the file.'));
  reader.readAsDataURL(blob);
});

const canvasBlob = (canvas: HTMLCanvasElement, type: string, quality?: number) => new Promise<Blob | null>(resolve => canvas.toBlob(resolve, type, quality));

// Small JPEG for the thumbnail strip. Rendering the full-size original in
// a 72px thumb makes the webview keep a full-resolution bitmap, which
// lags badly on 25 MB+ photos.
const thumbnailSize = (width: number, height: number) => {
  const scale = Math.min(1, 320 / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
};

async function drawThumbnail(source: CanvasImageSource, width: number, height: number): Promise<string> {
  if (!width || !height) return '';
  try {
    const size = thumbnailSize(width, height);
    const canvas = document.createElement('canvas');
    canvas.width = size.width; canvas.height = size.height;
    const context = canvas.getContext('2d')!;
    context.fillStyle = '#fff';
    context.fillRect(0, 0, size.width, size.height);
    context.drawImage(source, 0, 0, size.width, size.height);
    const blob = await canvasBlob(canvas, 'image/jpeg', 0.85);
    return blob ? await readAsDataUrl(blob) : '';
  } catch { return ''; }
}

// Scaling via createImageBitmap happens in the image decoder, off the
// main thread. Drawing the full-resolution bitmap into a small canvas
// instead blocks the UI for hundreds of ms on large photos: the spinner
// freezes, then the thumbnail pops in all at once.
async function thumbnailBitmap(bitmap: ImageBitmap): Promise<string> {
  const size = thumbnailSize(bitmap.width, bitmap.height);
  try {
    const small = await createImageBitmap(bitmap, { resizeWidth: size.width, resizeHeight: size.height, resizeQuality: 'high' });
    try { return await drawThumbnail(small, bitmap.width, bitmap.height); } finally { small.close(); }
  } catch { return drawThumbnail(bitmap, bitmap.width, bitmap.height); }
}

async function thumbnailFromImage(image: HTMLImageElement): Promise<string> {
  if (!image.naturalWidth || !image.naturalHeight) return '';
  try {
    const bitmap = await createImageBitmap(image);
    try { return await thumbnailBitmap(bitmap); } finally { bitmap.close(); }
  } catch { return drawThumbnail(image, image.naturalWidth, image.naturalHeight); }
}

async function thumbnailFromBlob(blob: Blob): Promise<string> {
  try {
    const bitmap = await createImageBitmap(blob);
    try { return await thumbnailBitmap(bitmap); } finally { bitmap.close(); }
  } catch {
    const url = URL.createObjectURL(blob);
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      return thumbnailFromImage(image);
    } catch { return ''; } finally { URL.revokeObjectURL(url); }
  }
}

async function thumbnailFromUrl(url: string): Promise<string> {
  const image = new Image();
  image.src = url;
  try { await image.decode(); } catch { return ''; }
  return thumbnailFromImage(image);
}

async function thumbnailFromDataUrl(url: string): Promise<string> {
  try { return await thumbnailFromBlob(await (await fetch(url)).blob()); }
  catch { return thumbnailFromUrl(url); }
}

// Let the spinner keep animating between files in a batch.
const nextFrame = () => new Promise<void>(resolve => setTimeout(resolve, 0));

async function toPng(url: string, name: string) {
  const image = new Image();
  image.src = url;
  try { await image.decode(); } catch { throw new Error(`${name} is not an image this app can read.`); }
  // An image with no size (some SVGs) has nothing to convert.
  if (!image.naturalWidth || !image.naturalHeight) throw new Error(`${name} could not be converted to PNG.`);
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
  canvas.getContext('2d')!.drawImage(image, 0, 0);
  const thumb = await thumbnailFromImage(image);
  // toBlob encodes without blocking the UI the way toDataURL does on a
  // full-size canvas (seconds of freeze on large photos).
  const blob = await canvasBlob(canvas, 'image/png');
  if (!blob?.size) throw new Error(`${name} could not be converted to PNG.`);
  return { url: await readAsDataUrl(blob), thumb };
}

const dataUrlBytes = (url: string) => {
  const padding = url.endsWith('==') ? 2 : url.endsWith('=') ? 1 : 0;
  return (url.length - url.indexOf(',') - 1) * 3 / 4 - padding;
};

// `source` is a loadable URL (data: or blob:) for decoding. A native-format
// File keeps its File instead of a base64 copy: the data URL is only
// materialized when the decision runs (attachmentUrl), so attaching a
// 30 MB file costs an object URL and a thumbnail, not a 40 MB string
// through React state.
async function prepareImage(name: string, mime: string, source: string, file?: File): Promise<Attachment> {
  if (!native.includes(mime)) {
    const { url, thumb } = await toPng(source, name);
    const bytes = dataUrlBytes(url);
    if (bytes > MAX_BYTES) throw new Error(`${name} is larger than 60 MB after converting it to PNG.`);
    return { name, url, bytes, thumb: thumb || url };
  }
  const thumb = file ? await thumbnailFromBlob(file) : await thumbnailFromDataUrl(source);
  if (file) return { name, url: '', bytes: file.size, thumb: thumb || source, file };
  const bytes = dataUrlBytes(source);
  if (bytes > MAX_BYTES) throw new Error(`${name} is larger than 60 MB.`);
  return { name, url: source, bytes, thumb: thumb || source };
}

/** The full data URL for sending: materializes a deferred File on demand. */
export async function attachmentUrl(image: Attachment): Promise<string> {
  return image.file ? readAsDataUrl(image.file) : image.url;
}

export async function readPickedImages(picked: PickedImage[]): Promise<Attachment[]> {
  const images: Attachment[] = [];
  for (const { name, mime, data } of picked) {
    images.push(await prepareImage(name, mime, `data:${mime};base64,${data}`));
    await nextFrame();
  }
  return images;
}

export async function readImages(files: Iterable<File>): Promise<Attachment[]> {
  const images: Attachment[] = [];
  for (const file of files) {
    if (!file.type.startsWith('image/')) throw new Error(`${file.name || 'That file'} is not an image.`);
    if (file.size > MAX_BYTES) throw new Error(`${file.name} is larger than 60 MB.`);
    const source = URL.createObjectURL(file);
    try { images.push(await prepareImage(file.name || 'Pasted image', file.type, source, file)); }
    finally { URL.revokeObjectURL(source); }
    await nextFrame();
  }
  return images;
}

// Thumbs already painted once (by index+name), so returning to the tab
// does not fade them in again.
const paintedThumbs = new Set<string>();

export function ImageAttachments({ images, onFiles, onPick, onRemove, disabled, loading }: {
  images: Attachment[];
  onFiles: (files: File[]) => void;
  onPick?: () => void;
  onRemove: (index: number) => void;
  disabled?: boolean;
  loading?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [, setPaintedTick] = useState(0);
  return <div className="image-strip">
    {images.map((image, index) => <figure className="image-thumb" key={`${image.name}-${index}`} title={image.name}>
      <img className={paintedThumbs.has(`${index}:${image.name}`) ? 'ready' : undefined} src={image.thumb} alt={image.name} decoding="async" onLoad={() => { paintedThumbs.add(`${index}:${image.name}`); setPaintedTick(tick => tick + 1); }}/>
      <button type="button" className="icon-button small image-remove" aria-label={`Remove ${image.name}`} onClick={() => onRemove(index)}><X size={12}/></button>
    </figure>)}
    {loading && <div className="image-thumb image-loading" role="status" aria-label="Loading images"><RefreshCw className="spin" size={20}/></div>}
    <button type="button" className="image-add" disabled={disabled} onClick={onPick ?? (() => input.current?.click())}><ImagePlus size={18}/><span>{images.length ? 'Add more' : 'Add images'}</span></button>
    <Reveal open={!images.length}>{!images.length && <small>Or drop or paste images here. They are sent with the state.</small>}</Reveal>
    {!onPick && <input ref={input} type="file" accept="image/*" multiple hidden onChange={event => {
      const files = [...(event.target.files ?? [])];
      event.target.value = '';
      onFiles(files);
    }}/>}
  </div>;
}
