// Thumbnail generation and PNG conversion off the main thread. Measured
// in WebKitGTK: decoding a 7680x3264 image here keeps frame gaps at
// ~7ms, while the same decode on the main thread stalls rendering for
// ~550ms (the spinner freezes).
type TaskData = { id: number; kind: 'thumb' | 'convert'; blob?: Blob; dataUrl?: string };
type WorkerScope = {
  onmessage: ((event: { data: TaskData }) => void) | null;
  postMessage: (message: unknown, transfer?: unknown[]) => void;
};
const scope = self as unknown as WorkerScope;

function thumbnailSize(width: number, height: number) {
  const scale = Math.min(1, 320 / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

async function thumbOf(bitmap: ImageBitmap): Promise<ArrayBuffer | null> {
  const size = thumbnailSize(bitmap.width, bitmap.height);
  const canvas = new OffscreenCanvas(size.width, size.height);
  const context = canvas.getContext('2d');
  if (!context) return null;
  context.imageSmoothingQuality = 'high';
  context.fillStyle = '#fff';
  context.fillRect(0, 0, size.width, size.height);
  context.drawImage(bitmap, 0, 0, size.width, size.height);
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
  return blob.arrayBuffer();
}

scope.onmessage = async event => {
  const { id, kind, blob, dataUrl } = event.data;
  try {
    const source = blob ?? await (await fetch(dataUrl!)).blob();
    const bitmap = await createImageBitmap(source);
    try {
      const thumb = await thumbOf(bitmap).catch(() => null);
      if (kind === 'thumb') {
        scope.postMessage({ id, ok: true, thumb }, thumb ? [thumb] : []);
        return;
      }
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext('2d');
      if (!context) throw new Error('no 2d context');
      context.drawImage(bitmap, 0, 0);
      const png = await canvas.convertToBlob({ type: 'image/png' });
      scope.postMessage({ id, ok: true, png, thumb }, thumb ? [thumb] : []);
    } finally { bitmap.close(); }
  } catch (error) {
    scope.postMessage({ id, ok: false, error: String(error) });
  }
};
