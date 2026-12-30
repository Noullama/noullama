import { Reveal } from './Reveal';
import React, { useRef } from 'react';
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
async function thumbnail(source: HTMLImageElement): Promise<string> {
  const { naturalWidth: width, naturalHeight: height } = source;
  if (!width || !height) return '';
  try {
    const scale = Math.min(1, 320 / Math.max(width, height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext('2d')!;
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(source, 0, 0, canvas.width, canvas.height);
    const blob = await canvasBlob(canvas, 'image/jpeg', 0.85);
    return blob ? await readAsDataUrl(blob) : '';
  } catch { return ''; }
}

async function thumbnailFromUrl(url: string): Promise<string> {
  const image = new Image();
  image.src = url;
  try { await image.decode(); } catch { return ''; }
  return thumbnail(image);
}

async function toPng(url: string, name: string) {
  const image = new Image();
  image.src = url;
  try { await image.decode(); } catch { throw new Error(`${name} is not an image this app can read.`); }
  // An image with no size (some SVGs) has nothing to convert.
  if (!image.naturalWidth || !image.naturalHeight) throw new Error(`${name} could not be converted to PNG.`);
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
  canvas.getContext('2d')!.drawImage(image, 0, 0);
  const thumb = await thumbnail(image);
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
  const thumb = await thumbnailFromUrl(source);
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
    {loading && <div className="image-thumb image-loading" role="status" aria-label="Loading images"><RefreshCw className="spin" size={20}/></div>}
    {images.map((image, index) => <figure className="image-thumb" key={`${image.name}-${index}`} title={image.name}>
      <img src={image.thumb} alt={image.name} decoding="async"/>
      <button type="button" className="icon-button small image-remove" aria-label={`Remove ${image.name}`} onClick={() => onRemove(index)}><X size={12}/></button>
    </figure>)}
    <button type="button" className="image-add" disabled={disabled} onClick={onPick ?? (() => input.current?.click())}><ImagePlus size={18}/><span>{images.length ? 'Add more' : 'Add images'}</span></button>
    <Reveal open={!images.length}>{!images.length && <small>Or drop or paste images here. They are sent with the state.</small>}</Reveal>
    {!onPick && <input ref={input} type="file" accept="image/*" multiple hidden onChange={event => {
      const files = [...(event.target.files ?? [])];
      event.target.value = '';
      onFiles(files);
    }}/>}
  </div>;
}
