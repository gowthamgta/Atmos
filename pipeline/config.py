"""Domain, variables and quantisation ranges for the AtmosIQ forecast pipeline."""
from __future__ import annotations
from dataclasses import dataclass

BUCKET_URL = "https://openmeteo.s3.amazonaws.com"
LATEST_URL = f"{BUCKET_URL}/data_spatial/ecmwf_ifs/latest.json"  # ECMWF IFS

# Legacy South India box (5.5-14.5 N, 73-89.5 E). It is no longer the app's domain: every model, terrain tile and satellite
# overlay is cut to the forecast box below (IFS_*). It remains only as the default of build_terrain.py without --india and as the
# fallback in run.py for a fetcher that declares no GRID of its own; do not use it for new data. A regular 0.1 degree grid (~11 km).
LAT_MAX, LAT_MIN = 14.5, 5.5
LON_MIN, LON_MAX = 73.0, 89.5
# Changing the domain (or anything that makes the published grids differ) changes this id: every live model is then built again
DOMAIN = "south-india-5.5-14.5N-73-89.5E"
STEP_DEG = 0.1
NY = round((LAT_MAX - LAT_MIN) / STEP_DEG) + 1      # 91 rows, north to south
NX = round((LON_MAX - LON_MIN) / STEP_DEG) + 1      # 166 columns, west to east

# ECMWF IFS (9 km) is cut to the forecast box on a 0.1 degree lattice (the grid the 0.1 degree models and the terrain use).
# the forecast box: South India, the Arabian Sea's east, the Bay of Bengal and the sea south of Sri Lanka, 2-20 N, 70-99 E (the owner,
# 6 Nov 2026, a cropped screenshot: "i want this region alone, for all models", then "why u missed the below region": the crop reached
# 2 N and 99 E; was all of India, 5-37.5 N, 68-97.5 E). The app's FORECAST_BOX is the same.
IFS_LAT_MAX, IFS_LAT_MIN = 20.0, 2.0
IFS_LON_MIN, IFS_LON_MAX = 70.0, 99.0
IFS_DOMAIN = "box-2-20N-70-99E"
IFS_NY = round((IFS_LAT_MAX - IFS_LAT_MIN) / STEP_DEG) + 1
IFS_NX = round((IFS_LON_MAX - IFS_LON_MIN) / STEP_DEG) + 1

# Kralveth Blend 5 km (0.05 deg exact /2 subdivision of the 0.1 deg lattice) on the South India box
BLEND_STEP_DEG = 0.05
BLEND_NY = round((IFS_LAT_MAX - IFS_LAT_MIN) / BLEND_STEP_DEG) + 1
BLEND_NX = round((IFS_LON_MAX - IFS_LON_MIN) / BLEND_STEP_DEG) + 1

# Each model module (fetch_ifs.py) declares its own MODEL_ID, RUN_HOURS, STEP_HOURS and rain semantics.


@dataclass(frozen=True)
class Var:
    id: str
    unit: str
    lo: float          # value at encoded 0
    hi: float          # value at encoded 65535
    bits: int = 16     # precision actually stored: smooth upper-air fields keep 12 bits, which compresses ~25% better


# Pressure levels offered as "altitude" (hPa) and how high they are in the standard atmosphere, to 100 m (the app has the same table in forecast-layers.ts).
# 800 hPa is synthesized dynamically via log-linear (ln p) interpolation in FieldLoaderService from 850 and 700 hPa.
LEVELS = (850, 700, 600, 200)
LEVEL_KM = {850: 1.5, 800: 2.0, 700: 3.0, 600: 4.2, 200: 11.8}

# Encoding ranges per level: temperature (degC) and geopotential height (m). Generous, so no value can clip.
# wide enough for the whole domain (Ladakh's winter, the jet's cold core at 200 hPa down to -100 °C): the app colours them on Windy's scale
_LEVEL_T = {925: (-10, 40), 850: (-20, 35), 800: (-25, 30), 700: (-35, 25), 600: (-45, 15), 500: (-55, 5), 300: (-75, -15), 250: (-85, -25), 200: (-100, -30)}
_LEVEL_GH = {925: (400, 1100), 850: (1100, 1800), 800: (1600, 2400), 700: (2600, 3300), 600: (3900, 4700), 500: (5500, 6100), 300: (9000, 10000), 250: (10200, 11200), 200: (11800, 12800)}


def _level_vars() -> list[Var]:
    out: list[Var] = []
    for lvl in LEVELS:
        out += [
            Var(f"u{lvl}", "m/s", -90, 90, 12),
            Var(f"v{lvl}", "m/s", -90, 90, 12),
            Var(f"t{lvl}", "°C", *_LEVEL_T[lvl], 12),
            Var(f"rh{lvl}", "%", 0, 100, 12),
            Var(f"gh{lvl}", "m", *_LEVEL_GH[lvl], 12),
            Var(f"w{lvl}", "m/s", -2, 2, 12),          # vertical velocity, positive upwards (the models that publish it)
            Var(f"vo{lvl}", "10⁻⁵ s⁻¹", -60, 60, 12),  # relative vorticity, positive = anticlockwise (cyclonic in the north); derived from u and v
            Var(f"dv{lvl}", "10⁻⁵ s⁻¹", -40, 40, 12),  # horizontal divergence, positive = air spreading out; derived from u and v
        ]
    return out


VARS: dict[str, Var] = {v.id: v for v in [
    Var("t2m", "°C", -40, 50),
    Var("rh", "%", 0, 100),
    Var("feels", "°C", -50, 60),
    Var("dew", "°C", -50, 40),
    Var("u10", "m/s", -60, 60),
    Var("v10", "m/s", -60, 60),
    Var("gust", "m/s", 0, 80),
    Var("msl", "hPa", 950, 1050),
    Var("precip", "mm", 0, 100),
    Var("cloud", "%", 0, 100),
    Var("cloud_low", "%", 0, 100, 12),
    Var("cloud_mid", "%", 0, 100, 12),
    Var("cloud_high", "%", 0, 100, 12),
    Var("vis", "km", 0, 60, 12),
    Var("solar", "W/m²", 0, 1400, 12),
    Var("cape", "J/kg", 0, 6000, 12),
    Var("tcwv", "kg/m²", 0, 80, 12),
    Var("li", "°C", -15, 25, 12),         # lifted index: negative means unstable air
    Var("cin", "J/kg", 0, 1000, 12),      # convective inhibition (magnitude)
    Var("tmin24", "°C", -40, 50, 12),        # lowest and highest temperature in the next 24 hours from this step (derived across steps,
    Var("tmax24", "°C", -40, 50, 12),        # see derive.forward_extreme)
    Var("rain24", "mm", 0, 600),          # rain over the next 24 hours from this step (derived across steps, see derive.forward_accumulation)
    Var("extreme", "%", 0, 100, 12),          # multi-model probability of rain over the next 24 hours (0 to 100 %, derived from rain24 across models)
    Var("raintot", "mm", 0, 1500),        # rain from the start of the run to this step (derived across steps, see derive.cumulative_accumulation)
    *_level_vars(),
]}

# Variables read from the 9 km IFS surface file (pressure levels come from the 0.25 degree IFS dataset)
SOURCE_VARS = [
    "temperature_2m", "dew_point_2m", "wind_u_component_10m", "wind_v_component_10m",
    "wind_gusts_10m", "pressure_msl", "precipitation", "cloud_cover", "cape",
    "total_column_integrated_water_vapour",
    "cloud_cover_low", "cloud_cover_mid", "cloud_cover_high", "visibility", "shortwave_radiation",
    "convective_inhibition",
]
