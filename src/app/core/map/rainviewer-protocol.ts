import { recolorRainViewerPixels } from '../services/radar-field';

export const RAINVIEWER_PROTOCOL = 'atmos-rv';

let registered = false;

/** Registers the custom MapLibre raster protocol once so RainViewer tiles render using Atmos radar colors and smoothing. */
export function ensureRainViewerProtocol(ml: typeof import('maplibre-gl')): void {
  if (registered) return;
  registered = true;
  ml.addProtocol(RAINVIEWER_PROTOCOL, async (params, abortController) => {
    const url = params.url.slice(`${RAINVIEWER_PROTOCOL}://`.length);
    const res = await fetch(url, { mode: 'cors', signal: abortController.signal });
    if (!res.ok) throw new Error(`RainViewer tile ${res.status}`);
    if (typeof createImageBitmap === 'undefined') {
      return { data: await res.arrayBuffer() };
    }
    const blob = await res.blob();
    const rawBitmap = await createImageBitmap(blob);
    try {
      const w = rawBitmap.width;
      const h = rawBitmap.height;
      let ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null = null;
      let canvas: OffscreenCanvas | HTMLCanvasElement | null = null;
      if (typeof OffscreenCanvas !== 'undefined') {
        canvas = new OffscreenCanvas(w, h);
        ctx = canvas.getContext('2d');
      } else if (typeof document !== 'undefined') {
        canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        ctx = canvas.getContext('2d');
      }
      if (!ctx) return { data: rawBitmap };
      ctx.drawImage(rawBitmap, 0, 0);
      const src = ctx.getImageData(0, 0, w, h);
      const recolored = recolorRainViewerPixels(src.data, w, h);
      const outData = new ImageData(w, h);
      outData.data.set(recolored);
      const styled = await createImageBitmap(outData);
      rawBitmap.close?.();
      return { data: styled };
    } catch {
      return { data: rawBitmap };
    }
  });
}

/** Prefixes a RainViewer PNG template with the Atmos radar styling protocol when supported by the runtime. */
export function toStyledRainViewerTileUrl(tileUrl: string): string {
  return tileUrl.startsWith(`${RAINVIEWER_PROTOCOL}://`) ? tileUrl : `${RAINVIEWER_PROTOCOL}://${tileUrl}`;
}
