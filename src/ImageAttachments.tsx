import { Reveal } from './Reveal';
import React, { useRef } from 'react';
import { ImageSquareIcon as ImagePlus } from '@phosphor-icons/react/dist/icons/ImageSquare';
import { ArrowsClockwiseIcon as RefreshCw } from '@phosphor-icons/react/dist/icons/ArrowsClockwise';
import { XIcon as X } from '@phosphor-icons/react/dist/icons/X';
import { invoke } from './backend';

// `url` is the full data URL for sending; it stays empty while `file` or
// `path` is set (deferred bytes, materialized by attachmentUrl at send
// time). `thumb` is a small JPEG for the strip, so the full-resolution
// original is never rendered at thumbnail size.
export type Attachment = { name: string; url: string; bytes: number; thumb: string; file?: File; path?: string };
export type PickedImage = { name: string; mime: string; data?: string | null; path?: string | null; bytes?: number; thumb?: string | null };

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
//
// Measured in WebKitGTK at 7680x3264: HTMLImageElement decode blocks the
// main thread ~550ms, while createImageBitmap decodes off-thread (max
// frame gap 27ms) and its resize is another 57ms. So thumbnails are made
// from bitmaps, never via Image.decode() of the full image.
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

// Fallback only (formats the backend picker could not decode).
async function thumbnailFromUrl(url: string): Promise<string> {
  const image = new Image();
  image.src = url;
  try { await image.decode(); } catch { return ''; }
  return thumbnailFromImage(image);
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

// Conversion starting from a bitmap (decoded off the main thread by
// createImageBitmap) instead of an <img> decode, which blocks ~550ms
// on a 25 MP file in WebKitGTK.
async function toPngFromBlob(blob: Blob, name: string) {
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width; canvas.height = bitmap.height;
    canvas.getContext('2d')!.drawImage(bitmap, 0, 0);
    const thumb = await thumbnailBitmap(bitmap);
    const png = await canvasBlob(canvas, 'image/png');
    if (!png?.size) throw new Error(`${name} could not be converted to PNG.`);
    return { url: await readAsDataUrl(png), thumb };
  } finally { bitmap.close(); }
}

async function prepareFileImage(name: string, mime: string, file: File): Promise<Attachment> {
  if (!native.includes(mime)) {
    let converted: { url: string; thumb: string } | null = null;
    if (mime !== 'image/svg+xml') {
      try { converted = await toPngFromBlob(file, name); } catch { converted = null; }
    }
    if (!converted) {
      const source = URL.createObjectURL(file);
      try { converted = await toPng(source, name); } finally { URL.revokeObjectURL(source); }
    }
    const bytes = dataUrlBytes(converted.url);
    if (bytes > MAX_BYTES) throw new Error(`${name} is larger than 60 MB after converting it to PNG.`);
    return { name, url: converted.url, bytes, thumb: converted.thumb || converted.url };
  }
  // No FileReader and no Image decode here (both block the main thread
  // on a 25 MP file): the thumbnail comes from createImageBitmap, and
  // the full data URL is only materialized when the decision runs.
  const thumb = await thumbnailFromBlob(file);
  return { name, url: '', bytes: file.size, thumb, file };
}

async function preparePickedImage(picked: PickedImage): Promise<Attachment> {
  const { name, mime } = picked;
  if (picked.path) {
    // Native format: thumbnail made by the backend picker, full bytes
    // deferred by path (encoded at send time by encode_image_file).
    const thumb = picked.thumb ?? await thumbnailFromUrl(await invoke<string>('encode_image_file', { path: picked.path })).catch(() => '');
    return { name, url: '', bytes: picked.bytes ?? 0, thumb, path: picked.path };
  }
  const source = `data:${mime};base64,${picked.data ?? ''}`;
  if (native.includes(mime)) {
    // Already converted to PNG by the backend picker.
    const bytes = dataUrlBytes(source);
    if (bytes > MAX_BYTES) throw new Error(`${name} is larger than 60 MB.`);
    return { name, url: source, bytes, thumb: picked.thumb || source };
  }
  const { url, thumb } = await toPng(source, name);
  const bytes = dataUrlBytes(url);
  if (bytes > MAX_BYTES) throw new Error(`${name} is larger than 60 MB after converting it to PNG.`);
  return { name, url, bytes, thumb: picked.thumb || thumb || url };
}

/** The full data URL for sending: materializes deferred bytes on demand. */
export async function attachmentUrl(image: Attachment): Promise<string> {
  if (image.file) return readAsDataUrl(image.file);
  if (image.path) return invoke<string>('encode_image_file', { path: image.path });
  return image.url;
}

export async function readPickedImages(picked: PickedImage[]): Promise<Attachment[]> {
  const images: Attachment[] = [];
  for (const pickedImage of picked) {
    images.push(await preparePickedImage(pickedImage));
    await nextFrame();
  }
  return images;
}

export async function readImages(files: Iterable<File>): Promise<Attachment[]> {
  const images: Attachment[] = [];
  for (const file of files) {
    if (!file.type.startsWith('image/')) throw new Error(`${file.name || 'That file'} is not an image.`);
    if (file.size > MAX_BYTES) throw new Error(`${file.name} is larger than 60 MB.`);
    images.push(await prepareFileImage(file.name || 'Pasted image', file.type, file));
    await nextFrame();
  }
  return images;
}

export function ImageAttachments({ images, onFiles, onPick, onRemove, disabled, loading }: {
  images: Attachment[];
  onFiles: (files: File[]) => void;
  onPick?: () => void;
  onRemove: (index: number) => void;
  disabled?: boolean;
  loading?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  return <div className="image-strip">
    {images.map((image, index) => <figure className="image-thumb" key={`${image.name}-${index}`} title={image.name}>
      <img src={image.thumb} alt={image.name} decoding="async"/>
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
