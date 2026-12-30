
from datetime import datetime, timedelta, timezone
from pathlib import Path
import os
import time

import requests
import xarray as xr


ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"

BUCKET = "https://noaa-gfs-bdp-pds.s3.amazonaws.com"
PRODUCT = "pgrb2.0p25"

FORECAST_HOURS = range(0, 169, 3)
MAX_CYCLES_BACK = 12

REQUEST_TIMEOUT = (30, 180)
MAX_RETRIES = 3


def request_with_retries(session, url, **kwargs):
    for attempt in range(MAX_RETRIES):
        try:
            response = session.get(
                url,
                timeout=REQUEST_TIMEOUT,
                **kwargs
            )

            if response.status_code >= 500:
                response.raise_for_status()

            return response

        except requests.RequestException:
            if attempt == MAX_RETRIES - 1:
                raise

            print(f"  Request failed. Retrying ({attempt + 1}/{MAX_RETRIES})...")
            time.sleep(5)


def get_index(session, date, cycle_hour, forecast_hour):
    filename = (
        f"gfs.t{cycle_hour}z.{PRODUCT}.f{forecast_hour:03d}"
    )

    url = (
        f"{BUCKET}/gfs.{date}/{cycle_hour}/atmos/"
        f"{filename}.idx"
    )

    try:
        response = request_with_retries(session, url)

        if response.status_code != 200:
            return None

        return response.text

    except requests.RequestException:
        return None



def find_latest_cycle(session, start_cycle=None):
    if start_cycle is None:
        now = datetime.now(timezone.utc)

        cycle = now.replace(
            hour=(now.hour // 6) * 6,
            minute=0,
            second=0,
            microsecond=0
        )
    else:
        cycle = start_cycle

    for _ in range(MAX_CYCLES_BACK):
        date = cycle.strftime("%Y%m%d")
        hour = cycle.strftime("%H")

        print(f"\nChecking GFS cycle {date} {hour}Z...")

        indexes = {}
        missing = []

        for forecast_hour in FORECAST_HOURS:
            index = get_index(
                session, date, hour, forecast_hour
            )

            if index is None:
                missing.append(f"f{forecast_hour:03d}")
            else:
                indexes[forecast_hour] = index

        if not missing:
            print(f"\nFound complete seven-day cycle: {date} {hour}Z")
            return date, hour, indexes

        print(
            f"Cycle unavailable. Missing {len(missing)} "
            f"of {len(FORECAST_HOURS)} forecast files."
        )

        cycle -= timedelta(hours=6)

    raise RuntimeError(
        "Could not find a complete seven-day GFS cycle."
    )


def find_wind_records(index_text):
    lines = [
        line for line in index_text.splitlines()
        if line.strip()
    ]

    records = []

    for i, line in enumerate(lines):
        parts = line.split(":")

        if len(parts) < 5:
            continue

        variable = parts[3]
        level = parts[4]

        if (
            variable in ("UGRD", "VGRD")
            and level == "10 m above ground"
        ):
            if i + 1 >= len(lines):
                raise RuntimeError(
                    f"Could not determine size of {variable} message."
                )

            start = int(parts[1])
            end = int(lines[i + 1].split(":")[1]) - 1

            records.append((variable, start, end))

    if len(records) != 2:
        raise RuntimeError(
            f"Expected two wind records, found {len(records)}."
        )

    return records


def download_forecast(
    session, date, cycle_hour, indexes, output_path
):
    temporary_path = output_path.with_suffix(
        output_path.suffix + ".part"
    )

    total_bytes = 0
    total_files = len(FORECAST_HOURS) * 2
    completed_files = 0

    try:
        with temporary_path.open("wb") as output:

            for forecast_hour in FORECAST_HOURS:
                index_text = indexes[forecast_hour]
                records = find_wind_records(index_text)

                filename = (
                    f"gfs.t{cycle_hour}z.{PRODUCT}."
                    f"f{forecast_hour:03d}"
                )

                url = (
                    f"{BUCKET}/gfs.{date}/{cycle_hour}/atmos/"
                    f"{filename}"
                )

                print(
                    f"\nForecast f{forecast_hour:03d} "
                    f"({forecast_hour / 24:.1f} days)"
                )

                for variable, start, end in records:
                    expected_bytes = end - start + 1

                    print(f"  Downloading {variable}...")

                    response = request_with_retries(
                        session,
                        url,
                        headers={
                            "Range": f"bytes={start}-{end}"
                        }
                    )

                    if response.status_code != 206:
                        raise RuntimeError(
                            f"Expected HTTP 206 for {variable}, "
                            f"received {response.status_code}"
                        )

                    if len(response.content) != expected_bytes:
                        raise RuntimeError(
                            f"Incomplete {variable} download: "
                            f"expected {expected_bytes:,} bytes, "
                            f"received {len(response.content):,}"
                        )

                    output.write(response.content)

                    total_bytes += len(response.content)
                    completed_files += 1

                    percent = completed_files / total_files * 100

                    print(
                        f"  Progress: {completed_files}/{total_files} "
                        f"({percent:.1f}%) | "
                        f"{total_bytes / 1024 / 1024:.1f} MB downloaded"
                    )

        # Only publish the final filename after all downloads succeed.
        os.replace(temporary_path, output_path)

    except Exception:
        if temporary_path.exists():
            temporary_path.unlink()

        raise

    print("\nAll forecast messages downloaded successfully.")
    print(f"Total download: {total_bytes / 1024 / 1024:.2f} MB")

    return total_bytes


def inspect_grib(output_path):
    print("\nDecoding seven-day GRIB2 data...")

    with xr.open_dataset(
        output_path,
        engine="cfgrib",
        backend_kwargs={"indexpath": ""}
    ) as dataset:

        dataset.load()

        print("\nVariables found:")
        print(list(dataset.data_vars))

        print("\nGrid dimensions:")
        print(dataset.sizes)

        # Check that both wind components exist.
        required_variables = {"u10", "v10"}
        missing_variables = required_variables - set(dataset.data_vars)

        if missing_variables:
            raise ValueError(
                f"Missing required wind variables: {missing_variables}"
            )

        # Check that all 57 forecast steps are present.
        if "step" not in dataset.coords:
            raise ValueError("Forecast step coordinate is missing.")

        steps = dataset["step"].values

        print(f"\nForecast steps found: {len(steps)}")
        print("First step:", steps[0])
        print("Last step:", steps[-1])

        if len(steps) != 57:
            raise ValueError(
                f"Expected 57 forecast steps, found {len(steps)}."
            )

        # Check the global grid dimensions.
        expected_dimensions = (721, 1440)

        for name in ("u10", "v10"):
            values = dataset[name]

            if values.shape[-2:] != expected_dimensions:
                raise ValueError(
                    f"{name} has unexpected grid dimensions: "
                    f"{values.shape[-2:]}. "
                    f"Expected {expected_dimensions}."
                )

        # Print diagnostic information.
        for name in dataset.data_vars:
            values = dataset[name]

            print(f"\n{name}")
            print(f"  Units: {values.attrs.get('units', 'unknown')}")
            print(f"  Shape: {values.shape}")
            print(f"  Minimum: {float(values.min()):.2f}")
            print(f"  Maximum: {float(values.max()):.2f}")

    print("\nGRIB validation successful.")


def main():
    DATA_DIR.mkdir(exist_ok=True)

    start_time = time.time()

    cycle = None

    with requests.Session() as session:
        for attempt in range(MAX_CYCLES_BACK):
            try:
                date, hour, indexes = find_latest_cycle(
                    session, cycle
                )

                # Remember the cycle we are attempting.
                attempted_cycle = datetime.strptime(
                    f"{date}{hour}", "%Y%m%d%H"
                ).replace(tzinfo=timezone.utc)

                output_path = DATA_DIR / (
                    f"gfs_wind_{date}_{hour}z_f000-f168.grib2"
                )

                print(f"\nOutput file: {output_path.name}")

                download_forecast(
                    session, date, hour, indexes, output_path
                )

                inspect_grib(output_path)

                print("\nSeven-day GFS wind download completed successfully!")
                break

            except Exception as error:
                print(f"\nCycle failed: {error}")

                if attempt == MAX_CYCLES_BACK - 1:
                    raise RuntimeError(
                        "All available GFS cycle attempts failed."
                    ) from error

                # Resume searching six hours before the attempted cycle.
                if attempted_cycle is not None:
                    cycle = attempted_cycle - timedelta(hours=6)
                elif cycle is None:
                    now = datetime.now(timezone.utc)
                    cycle = now.replace(
                        hour=(now.hour // 6) * 6,
                        minute=0,
                        second=0,
                        microsecond=0
                    )

                print("Trying an older GFS cycle...")

    elapsed = time.time() - start_time

    print(f"\nTotal elapsed time: {elapsed / 60:.1f} minutes")


if __name__ == "__main__":
    main()
