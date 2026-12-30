
from pathlib import Path
from datetime import datetime, timezone
import gzip
import re
import struct
import time

import numpy as np
import xarray as xr


# --------------------------------------------------
# Configuration
# --------------------------------------------------

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"

TILE_SIZE = 10
GRID_STEP = 0.25
POINTS_PER_TILE = 41
FORECAST_STEPS = 57
SCALE = 100

MAGIC = b"SURFWND1"
VERSION = 1

# Find the seven-day GRIB file in data/
grib_files = sorted(DATA_DIR.glob("gfs_wind_*_f000-f168.grib2"))

if not grib_files:
    raise FileNotFoundError(
        "No seven-day GFS wind GRIB file found in the data folder."
    )

GRIB_FILE = grib_files[-1]

match = re.search(r"gfs_wind_(\d{8})_(\d{2})z_", GRIB_FILE.name)
if not match:
    raise ValueError(f"Could not read cycle date from filename: {GRIB_FILE.name}")

cycle_date, cycle_hour = match.groups()
cycle_time = datetime.strptime(
    cycle_date + cycle_hour, "%Y%m%d%H"
).replace(tzinfo=timezone.utc)

base_timestamp = int(cycle_time.timestamp())

OUTPUT_DIR = DATA_DIR / "wind_fast" / f"{cycle_date}_{cycle_hour}z"
OUTPUT_DIR.mkdir(parents=True, exist_ok=True)


# --------------------------------------------------
# Helpers
# --------------------------------------------------

def encode_component(values):
    """Encode wind component values as little-endian int16."""
    values = np.nan_to_num(values, nan=0.0, posinf=0.0, neginf=0.0)
    scaled = np.rint(values * SCALE)
    scaled = np.clip(scaled, -32768, 32767)
    return scaled.astype("<i2")


def write_tile(path, latitudes, longitudes, forecast_hours, u_tile, v_tile):
    """Write one tile using the existing SURFWND1 binary layout."""

    nlat = len(latitudes)
    nlon = len(longitudes)
    nsteps = len(forecast_hours)

    header = struct.pack(
        "<8sHHHHHQ",
        MAGIC,
        VERSION,
        nlat,
        nlon,
        nsteps,
        SCALE,
        base_timestamp,
    )

    with gzip.open(path, "wb", compresslevel=6) as output:
        output.write(header)

        output.write(np.asarray(latitudes, dtype="<f4").tobytes())
        output.write(np.asarray(longitudes, dtype="<f4").tobytes())
        output.write(np.asarray(forecast_hours, dtype="<u2").tobytes())

        # All U values first, in forecast-time order.
        for step in range(nsteps):
            output.write(encode_component(u_tile[step]).tobytes())

        # Then all V values, in forecast-time order.
        for step in range(nsteps):
            output.write(encode_component(v_tile[step]).tobytes())


# --------------------------------------------------
# Load forecast once
# --------------------------------------------------

start_time = time.time()

print(f"Opening {GRIB_FILE.name}...")
ds = xr.open_dataset(
    GRIB_FILE,
    engine="cfgrib",
    backend_kwargs={"indexpath": ""},
)

print("Reading wind arrays into memory...")

# This is the key optimization: decode the full forecast only once,
# rather than repeatedly asking xarray/cfgrib for every tile.
u_all = np.asarray(
    ds["u10"].transpose("step", "latitude", "longitude").values,
    dtype=np.float32,
)
v_all = np.asarray(
    ds["v10"].transpose("step", "latitude", "longitude").values,
    dtype=np.float32,
)

latitudes_all = ds["latitude"].values
longitudes_all = ds["longitude"].values

if u_all.shape != (FORECAST_STEPS, 721, 1440):
    raise ValueError(f"Unexpected U array shape: {u_all.shape}")

if v_all.shape != u_all.shape:
    raise ValueError(f"Unexpected V array shape: {v_all.shape}")

print(f"Forecast array shape: {u_all.shape}")
print(f"Wind arrays in memory: {(u_all.nbytes + v_all.nbytes) / 1e6:.1f} MB")

# Forecast hours are stored as uint16.
forecast_hours = (
    ds["step"].values / np.timedelta64(1, "h")
).astype(np.uint16)

if len(forecast_hours) != FORECAST_STEPS:
    raise ValueError(f"Unexpected number of forecast steps: {len(forecast_hours)}")

# Sort native longitudes into -180 through +179.75 order.
normalized_longitudes = ((longitudes_all + 180) % 360) - 180
longitude_order = np.argsort(normalized_longitudes)

print(f"Forecast cycle: {cycle_date} {cycle_hour}Z")
print(f"Output folder: {OUTPUT_DIR}")


# --------------------------------------------------
# Generate global tiles
# --------------------------------------------------

tiles_created = 0
total_tiles = 18 * 36

for row in range(18):
    south = -90 + row * TILE_SIZE
    north = south + TILE_SIZE

    # Latitude indices are contiguous in the source grid.
    lat_indices = np.where(
        (latitudes_all >= south - 0.001)
        & (latitudes_all <= north + 0.001)
    )[0]

    if len(lat_indices) != POINTS_PER_TILE:
        raise ValueError(
            f"Expected 41 latitude points for {south} to {north}; "
            f"found {len(lat_indices)}"
        )

    tile_latitudes = latitudes_all[lat_indices]

    for col in range(36):
        west = -180 + col * TILE_SIZE

        # Each tile has 41 points, including both boundaries.
        grid_positions = col * 40 + np.arange(POINTS_PER_TILE)
        lon_indices = longitude_order[grid_positions % 1440]

        tile_longitudes = (
            west + np.arange(POINTS_PER_TILE) * GRID_STEP
        )

        # Extract only this tile from the already-loaded arrays.
        # The intermediate arrays are small compared with the full forecast.
        u_tile = u_all[:, lat_indices, :][:, :, lon_indices]
        v_tile = v_all[:, lat_indices, :][:, :, lon_indices]

        filename = (
            f"wind_lat{south:+03.0f}_lon{west:+04.0f}.bin.gz"
        )
        output_path = OUTPUT_DIR / filename
        temp_path = output_path.with_suffix(output_path.suffix + ".part")

        write_tile(
            temp_path,
            tile_latitudes,
            tile_longitudes,
            forecast_hours,
            u_tile,
            v_tile,
        )

        temp_path.replace(output_path)

        tiles_created += 1

        if tiles_created % 36 == 0:
            elapsed = time.time() - start_time
            print(
                f"Created {tiles_created}/{total_tiles} tiles "
                f"({elapsed:.1f} seconds)"
            )

print("\nGlobal tile generation complete!")
print(f"Tiles created: {tiles_created}")
print(f"Elapsed time: {time.time() - start_time:.1f} seconds")
print(f"Output folder: {OUTPUT_DIR}")

total_size = sum(
    path.stat().st_size for path in OUTPUT_DIR.glob("*.bin.gz")
)
print(f"Total compressed size: {total_size / 1e6:.2f} MB")

ds.close()
