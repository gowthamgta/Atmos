"""Terrain for the South India forecast domain, from the Copernicus DEM (GLO-30 COG Page 3, ~250 m).

The app draws the forecast fields adjusted to the ground (lapse rate, humidity, slopes, coast). The ground is stored as:

  pipeline/data/terrain/L1/<tile>.webp   250 m: every 1 x 1 degree tile is 450 x 450 cells (Copernicus COG Page 3)
  pipeline/data/terrain/L2/<tile>.webp   1.08 km: area-averaged 100 x 100
  pipeline/data/terrain/smooth.png       the ground smoothed over ~4 km, on the 0.05 degree grid
  pipeline/data/terrain/model-<K>km.png  the ground as a K km model sees it (box mean over K km), on the forecast grid
  pipeline/data/terrain/index.json       domain, tile list (a tile without a file is open sea), grids and value ranges

Each tile covers [lat, lat+1) x [lon, lon+1) and is named by its south-west corner, e.g. N11E078.
Tile pixels are cell centres: pixel (r, c) of a tile is at lat = lat + 1 - (r + 0.5) / n, lon = lon + (c + 0.5) / n.

Encoding of the tiles and the smooth/model grids:
  metres = (R * 256 + G) / 65535 * 4000,  land fraction = B / 255,  worldcover class = A

The tiles are lossless WebP, so every value is kept exactly. The grids are 16-bit PNG.

Sources: Copernicus DEM GLO-30 (~250 m COG Page 3) via HTTP Range requests (copernicus-dem-30m, CC BY 4.0; "© DLR and Airbus"),
and ESA WorldCover 10 m v200 (© ESA WorldCover project 2021).

  python pipeline/build_terrain.py --india --cache C:/Temp/dem
Needs: numpy, Pillow, tifffile, imagecodecs, scipy, requests
"""
from __future__ import annotations
import argparse, io, json, math, os, sys, time
from concurrent.futures import ThreadPoolExecutor

import numpy as np
from PIL import Image
import requests
import tifffile
from scipy.ndimage import gaussian_filter, uniform_filter

import config as C

HERE = os.path.dirname(os.path.abspath(__file__))
OUT_DIR = os.path.join(HERE, "data", "terrain")          # published to GitHub Pages with the forecast (see nwp.yml)
BUCKET = "https://copernicus-dem-30m.s3.eu-central-1.amazonaws.com"
MAX_M = 4000.0
SRC_PER_DEG = 450                        # Copernicus COG Page 3 cells per degree (~250 m)
LEVELS = {1: 450, 2: 100}                # cells per degree in each level: 250 m, 1.08 km
SMOOTH_STEP = 0.05
SMOOTH_SIGMA_KM = 4.0
MODEL_KMS = (9, 10, 13, 28)              # native grid of the models the app offers (nearest one is used)
_SESSION: requests.Session | None = None


def _session() -> requests.Session:
    global _SESSION
    if _SESSION is None:
        _SESSION = requests.Session()
        adapter = requests.adapters.HTTPAdapter(pool_connections=32, pool_maxsize=32)
        _SESSION.mount("https://", adapter)
    return _SESSION


def tile_name(lat: int, lon: int) -> str:
    return f"N{lat:02d}E{lon:03d}"


def copernicus_name(lat: int, lon: int) -> str:
    ns, ew = ("N", "E")
    return f"Copernicus_DSM_COG_10_{ns}{abs(lat):02d}_00_{ew}{abs(lon):03d}_00_DEM"


def fetch_source(lat: int, lon: int, cache: str) -> str | None:
    """Path of the cached 250 m Page-3 DEM array (or legacy .tif), downloaded via COG Range if needed. None: open sea (404)."""
    name = copernicus_name(lat, lon)
    npy_path = os.path.join(cache, name + "_p3.npy")
    tif_path = os.path.join(cache, name + ".tif")
    absent = os.path.join(cache, name + ".none")
    if os.path.exists(absent):
        return None
    if os.path.exists(npy_path):
        return npy_path
    if os.path.exists(tif_path):
        return tif_path
    os.makedirs(cache, exist_ok=True)
    url = f"{BUCKET}/{name}/{name}.tif"
    sess = _session()
    for attempt in range(5):
        try:
            r = sess.get(url, headers={"Range": "bytes=0-16383"}, timeout=20)
            if r.status_code == 404:
                open(absent, "w").close()
                return None
            r.raise_for_status()
            with tifffile.TiffFile(io.BytesIO(r.content)) as tif:
                p = tif.pages[min(3, len(tif.pages) - 1)]
                off, bc = p.dataoffsets[0], p.databytecounts[0]
                shape = p.shape
                r2 = sess.get(url, headers={"Range": f"bytes={off}-{off + bc - 1}"}, timeout=30)
                r2.raise_for_status()
                arr = p.decode(r2.content, 0)[0][0, :shape[0], :shape[1], 0]
            arr = np.nan_to_num(arr.astype(np.float32), nan=0.0)
            tmp_npy = f"{npy_path}.{os.getpid()}.tmp.npy"
            np.save(tmp_npy, arr)
            os.replace(tmp_npy, npy_path)
            return npy_path
        except Exception:
            if attempt == 4:
                raise
            time.sleep(2 * (attempt + 1))
    return npy_path


def load_source(lat: int, lon: int, cache: str) -> np.ndarray | None:
    path = fetch_source(lat, lon, cache)
    if path is None:
        return None
    if path.endswith(".npy"):
        return np.load(path).astype(np.float32)
    return np.nan_to_num(tifffile.imread(path).astype(np.float32), nan=0.0)


def process_tile(lat: int, lon: int, cache: str, out: str) -> tuple[int, int, np.ndarray, np.ndarray] | None:
    """Writes the tile's 250 m (L1) and 1.08 km (L2) lossless WebP files, returning (lat, lon, z1, l1) for the mosaic."""
    src = load_source(lat, lon, cache)
    if src is None:
        return None
    levels = tile_levels(src)
    del src
    name = tile_name(lat, lon)

    wc_levels = {}
    try:
        import fetch_worldcover as W
        for lvl in levels.keys():
            wc_levels[lvl] = W.get_worldcover_1deg(lat, lon, per_deg=LEVELS[lvl])
    except Exception as e:
        print(f"  [terrain] land cover fetch note for {name}: {e}", flush=True)

    for lvl, (z, land) in levels.items():
        folder = os.path.join(out, f"L{lvl}")
        os.makedirs(folder, exist_ok=True)
        lc = wc_levels.get(lvl)
        Image.fromarray(encode_rgba(z, land, lc)).save(os.path.join(folder, name + ".webp"), format="WEBP", lossless=True, method=4)
    z1, l1 = levels[1]
    print(f"  {name}: land {float(l1.mean()):.2f}, highest {float(z1.max()):.0f} m", flush=True)
    return lat, lon, z1, l1


def block_mean(a: np.ndarray, k: int) -> np.ndarray:
    h, w = a.shape[0] // k * k, a.shape[1] // k * k
    return a[:h, :w].reshape(h // k, k, w // k, k).mean(axis=(1, 3)).astype(np.float32)


def _area_resize(a: np.ndarray, target_n: int) -> np.ndarray:
    if a.shape[0] == target_n and a.shape[1] == target_n:
        return a.astype(np.float32)
    if a.shape[0] % target_n == 0:
        return block_mean(a, a.shape[0] // target_n)
    return np.asarray(Image.fromarray(a.astype(np.float32), mode="F").resize((target_n, target_n), Image.Resampling.BILINEAR), dtype=np.float32)


def tile_levels(src: np.ndarray) -> dict[int, tuple[np.ndarray, np.ndarray]]:
    """(elevation metres, land fraction) of one tile at L1 (250 m) and L2 (1.08 km)."""
    z = np.clip(src, 0.0, MAX_M).astype(np.float32)
    land = (src > 0).astype(np.float32)
    z1 = _area_resize(z, LEVELS[1])
    l1 = np.clip(_area_resize(land, LEVELS[1]), 0.0, 1.0)
    z2 = _area_resize(z1, LEVELS[2])
    l2 = np.clip(_area_resize(l1, LEVELS[2]), 0.0, 1.0)
    return {1: (z1, l1), 2: (z2, l2)}


def encode_rgba(metres: np.ndarray, land: np.ndarray, lulc: np.ndarray | None = None) -> np.ndarray:
    """Encodes elevation (R, G), land fraction (B), and land cover class (A) into an RGBA image array."""
    q = np.clip(np.round(np.clip(metres, 0, MAX_M) / MAX_M * 65535), 0, 65535).astype(np.uint32)
    rgba = np.zeros(metres.shape + (4,), np.uint8)
    rgba[..., 0] = (q // 256).astype(np.uint8)
    rgba[..., 1] = (q % 256).astype(np.uint8)
    rgba[..., 2] = np.clip(np.round(land * 255), 0, 255).astype(np.uint8)
    if lulc is not None:
        rgba[..., 3] = lulc.astype(np.uint8)
    else:
        rgba[..., 3] = 0
    return rgba


encode_rgb = encode_rgba


def tile_range() -> tuple[list[int], list[int]]:
    """Whole-degree rows (latitudes) and columns (longitudes) of tiles that cover the forecast domain."""
    lats = list(range(math.floor(C.LAT_MIN), math.ceil(C.LAT_MAX)))
    lons = list(range(math.floor(C.LON_MIN), math.ceil(C.LON_MAX)))
    return lats, lons


def sample(grid: np.ndarray, top: float, left: float, per_deg: int, lat: np.ndarray, lon: np.ndarray) -> np.ndarray:
    """Nearest cell of a mosaic (its top-left corner at (top, left) degrees) at each latitude and longitude."""
    r = np.clip(np.round((top - lat) * per_deg - 0.5).astype(int), 0, grid.shape[0] - 1)
    c = np.clip(np.round((lon - left) * per_deg - 0.5).astype(int), 0, grid.shape[1] - 1)
    return grid[r, c]


def build(cache: str, out: str, workers: int) -> None:
    lats, lons = tile_range()
    todo = [(la, lo) for la in lats for lo in lons]
    print(f"domain {C.LAT_MIN}..{C.LAT_MAX} N, {C.LON_MIN}..{C.LON_MAX} E: {len(todo)} tiles to look at", flush=True)

    top = lats[-1] + 1                    # degrees north of the mosaic's first row
    left = lons[0]                        # degrees east of its first column
    mosaic_z = np.zeros(((top - lats[0]) * LEVELS[1], (lons[-1] + 1 - left) * LEVELS[1]), np.float32)
    mosaic_l = np.zeros_like(mosaic_z)
    present: list[str] = []
    with ThreadPoolExecutor(workers) as pool:
        for done in pool.map(lambda t: process_tile(t[0], t[1], cache, out), todo):
            if done is None:
                continue
            la, lo, z1, l1 = done
            present.append(tile_name(la, lo))
            r0 = (top - (la + 1)) * LEVELS[1]
            c0 = (lo - left) * LEVELS[1]
            mosaic_z[r0:r0 + LEVELS[1], c0:c0 + LEVELS[1]] = z1
            mosaic_l[r0:r0 + LEVELS[1], c0:c0 + LEVELS[1]] = l1

    # the smooth and model grids, on the forecast grid's nodes
    node_lat_s = C.LAT_MAX - SMOOTH_STEP * np.arange(round((C.LAT_MAX - C.LAT_MIN) / SMOOTH_STEP) + 1)
    node_lon_s = C.LON_MIN + SMOOTH_STEP * np.arange(round((C.LON_MAX - C.LON_MIN) / SMOOTH_STEP) + 1)
    px_km = LEVELS[1] / 111.2                # level-1 cells per km (about 3.6)
    sigma_cells = SMOOTH_SIGMA_KM * px_km
    smooth_z = gaussian_filter(mosaic_z, sigma=sigma_cells, mode="nearest")
    smooth_l = gaussian_filter(mosaic_l, sigma=sigma_cells, mode="nearest")
    la_g, lo_g = np.meshgrid(node_lat_s, node_lon_s, indexing="ij")
    write_grid(os.path.join(out, "smooth.png"),
               sample(smooth_z, top, left, LEVELS[1], la_g, lo_g), sample(smooth_l, top, left, LEVELS[1], la_g, lo_g))

    node_lat = C.LAT_MAX - C.STEP_DEG * np.arange(C.NY)
    node_lon = C.LON_MIN + C.STEP_DEG * np.arange(C.NX)
    la_m, lo_m = np.meshgrid(node_lat, node_lon, indexing="ij")
    model_grids = {}
    for km in MODEL_KMS:
        size = max(1, round(km * px_km))
        zb = uniform_filter(mosaic_z, size=size, mode="nearest")
        lb = uniform_filter(mosaic_l, size=size, mode="nearest")
        write_grid(os.path.join(out, f"model-{km}km.png"), sample(zb, top, left, LEVELS[1], la_m, lo_m), sample(lb, top, left, LEVELS[1], la_m, lo_m))
        model_grids[str(km)] = f"model-{km}km.png"

    index = {
        "version": 4,
        "worldcover": True,
        "domain": {"latMax": C.LAT_MAX, "latMin": C.LAT_MIN, "lonMin": C.LON_MIN, "lonMax": C.LON_MAX},
        "tileDeg": 1,
        "levels": [{"id": lvl, "perDeg": n, "dir": f"L{lvl}"} for lvl, n in LEVELS.items()],
        "tiles": sorted(present),                       # tiles with ground (their 250 m and 1.08 km files)
        "tilesL0": [],
        "min": 0,
        "max": MAX_M,
        "smooth": {"file": "smooth.png", "latMax": float(node_lat_s[0]), "latMin": float(node_lat_s[-1]),
                   "lonMin": float(node_lon_s[0]), "lonMax": float(node_lon_s[-1]), "step": SMOOTH_STEP,
                   "nx": int(len(node_lon_s)), "ny": int(len(node_lat_s))},
        "grid": {"latMax": C.LAT_MAX, "latMin": C.LAT_MIN, "lonMin": C.LON_MIN, "lonMax": C.LON_MAX,
                 "step": C.STEP_DEG, "nx": C.NX, "ny": C.NY},
        "model": model_grids,
        "source": "Copernicus DEM GLO-30 (~250 m Page 3 & 1.08 km) & ESA WorldCover 10 m",
    }
    with open(os.path.join(out, "index.json"), "w", encoding="utf-8") as f:
        json.dump(index, f, indent=1)
    print(f"wrote {len(present)} tiles, smooth and {len(MODEL_KMS)} model grids to {out}", flush=True)


def write_grid(path: str, metres: np.ndarray, land: np.ndarray) -> None:
    Image.fromarray(encode_rgb(metres, land)).save(path, optimize=True)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--cache", default=os.path.join(HERE, "..", ".dem-cache"), help="downloaded DEM tiles (git-ignored)")
    ap.add_argument("--out", default=OUT_DIR)
    ap.add_argument("--workers", type=int, default=6)
    ap.add_argument("--india", action="store_true", help="the forecast box (2-20 N, 70-99 E) on the ECMWF IFS grid (the default is the legacy South India box)")
    args = ap.parse_args()
    if args.india:
        # the terrain, its smooth and model grids follow the ECMWF India box (config.IFS_*), which contains the South India box
        C.LAT_MIN, C.LAT_MAX, C.LON_MIN, C.LON_MAX = C.IFS_LAT_MIN, C.IFS_LAT_MAX, C.IFS_LON_MIN, C.IFS_LON_MAX
        C.NX, C.NY = C.IFS_NX, C.IFS_NY
    os.makedirs(args.out, exist_ok=True)
    build(args.cache, args.out, args.workers)
    sys.exit(0)
