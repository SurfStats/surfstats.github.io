
const WindTiles = (() => {
    const HEADER_SIZE = 26;
    const HEADER_MAGIC = "SURFWND1";
    const TILE_SIZE = 10;
    const GRID_STEP = 0.25;

    // Current test forecast. We will make this dynamic
    // when we automate forecast generation.
    let baseUrl = "data/wind_fast/20261229_18z/";
    const cache = new Map();
    let maxCacheSize = 48;




    const compassDirections = [
        "N", "NNE", "NE", "ENE",
        "E", "ESE", "SE", "SSE",
        "S", "SSW", "SW", "WSW",
        "W", "WNW", "NW", "NNW"
    ];

    // -----------------------------------------------
    // COORDINATE HELPERS
    // -----------------------------------------------

    function normalizeLongitude(lon) {
        return ((lon + 180) % 360 + 360) % 360 - 180;
    }

    function tileCoordinate(value, minimum) {
        return Math.floor((value - minimum) / TILE_SIZE);
    }

    function formatCoordinate(value, digits) {
        const sign = value < 0 ? "-" : "+";
        return sign + String(Math.abs(value)).padStart(digits, "0");
    }

    function getTileCoordinates(lat, lon) {
        const normalizedLon = normalizeLongitude(lon);

        const latRow = Math.max(
            0,
            Math.min(17, tileCoordinate(lat, -90))
        );

        const lonCol = Math.max(
            0,
            Math.min(35, tileCoordinate(normalizedLon, -180))
        );

        return {
            south: -90 + latRow * TILE_SIZE,
            west: -180 + lonCol * TILE_SIZE
        };
    }

    function getTileFilename(south, west) {
        return (
            "wind_lat" +
            formatCoordinate(south, 2) +
            "_lon" +
            formatCoordinate(west, 3) +
            ".bin.gz"
        );
    }

    // -----------------------------------------------
    // BOUNDS HELPERS
    // -----------------------------------------------

    function readBounds(bounds) {
        if (bounds && typeof bounds.getSouth === "function") {
            return {
                south: bounds.getSouth(),
                north: bounds.getNorth(),
                west: bounds.getWest(),
                east: bounds.getEast()
            };
        }

        return bounds;
    }

    function getLongitudeRanges(west, east) {
        const width = east - west;

        if (width >= 360) {
            return [[-180, 180]];
        }

        const w = normalizeLongitude(west);
        const e = normalizeLongitude(east);

        if (w <= e && width >= 0) {
            return [[w, e]];
        }

        return [
            [w, 180],
            [-180, e]
        ];
    }

    function getTilesForBounds(bounds) {
        const b = readBounds(bounds);

        const south = Math.max(-90, b.south);
        const north = Math.min(90, b.north);

        if (south > north) return [];

        const firstLatRow = Math.max(
            0,
            Math.min(17, tileCoordinate(south, -90))
        );

        const lastLatRow = Math.max(
            0,
            Math.min(
                17,
                Math.floor((north + 90 - 0.000001) / TILE_SIZE)
            )
        );

        const longitudeRanges = getLongitudeRanges(
            b.west,
            b.east
        );

        const tiles = new Map();

        for (let row = firstLatRow; row <= lastLatRow; row++) {
            const tileSouth = -90 + row * TILE_SIZE;

            for (const [west, east] of longitudeRanges) {
                const firstCol = Math.max(
                    0,
                    Math.min(35, tileCoordinate(west, -180))
                );

                const lastCol = Math.max(
                    0,
                    Math.min(
                        35,
                        Math.floor((east + 180 - 0.000001) / TILE_SIZE)
                    )
                );

                for (let col = firstCol; col <= lastCol; col++) {
                    const tileWest = -180 + col * TILE_SIZE;
                    const key = `${tileSouth},${tileWest}`;

                    tiles.set(key, {
                        south: tileSouth,
                        west: tileWest,
                        filename: getTileFilename(tileSouth, tileWest)
                    });
                }
            }
        }

        return [...tiles.values()];
    }

        async function loadForBounds(bounds) {
        const tilesToLoad = getTilesForBounds(bounds);
        const errors = [];

        const results = await Promise.all(
            tilesToLoad.map(async (item) => {
                try {
                    return await getTile(item.south, item.west);
                } catch (error) {
                    errors.push({
                        filename: item.filename,
                        message: error.message
                    });

                    return null;
                }
            })
        );

        return {
            requested: tilesToLoad.length,
            tiles: results.filter(Boolean),
            errors
        };
    }

    // -----------------------------------------------
    // BINARY DECODER
    // -----------------------------------------------

    async function decodeTile(buffer) {
        const view = new DataView(buffer);

        let magic = "";

        for (let i = 0; i < 8; i++) {
            magic += String.fromCharCode(view.getUint8(i));
        }

        if (magic !== HEADER_MAGIC) {
            throw new Error("Invalid wind tile format.");
        }

        const version = view.getUint16(8, true);
        const nlat = view.getUint16(10, true);
        const nlon = view.getUint16(12, true);
        const nsteps = view.getUint16(14, true);
        const scale = view.getUint16(16, true);

        const baseTimestamp = Number(
            view.getBigUint64(18, true)
        );

        let offset = HEADER_SIZE;

        const latitudes = [];

        for (let i = 0; i < nlat; i++) {
            latitudes.push(view.getFloat32(offset, true));
            offset += 4;
        }

        const longitudes = [];

        for (let i = 0; i < nlon; i++) {
            longitudes.push(view.getFloat32(offset, true));
            offset += 4;
        }

        const forecastHours = [];

        for (let i = 0; i < nsteps; i++) {
            forecastHours.push(view.getUint16(offset, true));
            offset += 2;
        }

        const arraySize = nsteps * nlat * nlon;
        const componentBytes = arraySize * 2;

        if (buffer.byteLength !== offset + componentBytes * 2) {
            throw new Error("Unexpected wind tile size.");
        }

        const u = new Int16Array(
            buffer.slice(offset, offset + componentBytes)
        );

        offset += componentBytes;

        const v = new Int16Array(
            buffer.slice(offset, offset + componentBytes)
        );

        return {
            version,
            nlat,
            nlon,
            nsteps,
            scale,
            baseTimestamp,
            latitudes,
            longitudes,
            forecastHours,
            u,
            v
        };
    }

    // -----------------------------------------------
    // DOWNLOAD AND DECOMPRESS
    // -----------------------------------------------

    async function downloadTile(filename) {
        const url = baseUrl + filename;

        const response = await fetch(url);

        if (!response.ok) {
            throw new Error(
                `Could not load ${filename}: HTTP ${response.status}`
            );
        }

        const compressed = await response.arrayBuffer();

        if (!("DecompressionStream" in window)) {
            throw new Error(
                "Browser does not support gzip decompression."
            );
        }

        const stream = new Blob([compressed])
            .stream()
            .pipeThrough(new DecompressionStream("gzip"));

        const buffer = await new Response(stream).arrayBuffer();

        return decodeTile(buffer);
    }

    // -----------------------------------------------
    // CACHE MANAGEMENT
    // -----------------------------------------------

    function trimCache() {
        while (cache.size > maxCacheSize) {
            const oldestKey = cache.keys().next().value;
            cache.delete(oldestKey);
        }
    }

    async function getTile(south, west) {
            const key = `${south},${west}`;

            console.log(
                cache.has(key) ? "CACHE HIT:" : "CACHE MISS:",
                key,
                "Existing keys:",
                [...cache.keys()]
            );

            if (cache.has(key)) {
                const existing = cache.get(key);

                // Move recently used entries to the end.
                cache.delete(key);
                cache.set(key, existing);

                return existing;
            }

            const filename = getTileFilename(south, west);
            const promise = downloadTile(filename);

            cache.set(key, promise);

            try {
                const tile = await promise;

                // Replace the Promise with the decoded tile.
                cache.set(key, tile);

                trimCache();
                return tile;
            } catch (error) {
                cache.delete(key);
                throw error;
            }
        }

        function getWindAtSync(lat, lon, step = 0) {
            const coords = getTileCoordinates(lat, lon);
            const key = `${coords.south},${coords.west}`;

            // Only sample tiles that have finished loading.
            const tile = cache.get(key);

            if (!tile || !tile.nsteps) return null;

            if (!Number.isInteger(step) || step < 0 || step >= tile.nsteps) {
                throw new RangeError("Invalid forecast step.");
            }

            let nearestRow = 0;
            let nearestCol = 0;

            for (let i = 1; i < tile.nlat; i++) {
                if (
                    Math.abs(tile.latitudes[i] - lat) <
                    Math.abs(tile.latitudes[nearestRow] - lat)
                ) {
                    nearestRow = i;
                }
            }

            const normalizedLon = normalizeLongitude(lon);

            for (let i = 1; i < tile.nlon; i++) {
                if (
                    Math.abs(tile.longitudes[i] - normalizedLon) <
                    Math.abs(tile.longitudes[nearestCol] - normalizedLon)
                ) {
                    nearestCol = i;
                }
            }

            const index =
                step * tile.nlat * tile.nlon +
                nearestRow * tile.nlon +
                nearestCol;

            const u = tile.u[index] / tile.scale;
            const v = tile.v[index] / tile.scale;

            const speedMs = Math.hypot(u, v);
            const speedMph = speedMs * 2.236936;
            const calm = speedMs < 0.5;

            const direction = calm
                ? null
                : (
                    Math.atan2(-u, -v) * 180 / Math.PI + 360
                ) % 360;

            const compass = calm
                ? "Calm"
                : compassDirections[
                Math.round(direction / 22.5) % 16
                ];

            return {
                latitude: tile.latitudes[nearestRow],
                longitude: tile.longitudes[nearestCol],
                forecastHour: tile.forecastHours[step],

                u,
                v,
                speedMs,
                speedMph,
                direction,
                compass
            };
        }

        async function getWindAt
        (lat, lon, step = 0) {
            const coords = getTileCoordinates(lat, lon);

            const tile = await getTile(
                coords.south,
                coords.west
            );

            if (
                !Number.isInteger(step) ||
                step < 0 ||
                step >= tile.nsteps
            ) {
                throw new RangeError("Invalid forecast step.");
            }

            let nearestRow = 0;
            let nearestCol = 0;

            for (let i = 1; i < tile.nlat; i++) {
                if (
                    Math.abs(tile.latitudes[i] - lat) <
                    Math.abs(tile.latitudes[nearestRow] - lat)
                ) {
                    nearestRow = i;
                }
            }

            const normalizedLon = normalizeLongitude(lon);

            for (let i = 1; i < tile.nlon; i++) {
                if (
                    Math.abs(tile.longitudes[i] - normalizedLon) <
                    Math.abs(tile.longitudes[nearestCol] - normalizedLon)
                ) {
                    nearestCol = i;
                }
            }

            const index =
                step * tile.nlat * tile.nlon +
                nearestRow * tile.nlon +
                nearestCol;

            const u = tile.u[index] / tile.scale;
            const v = tile.v[index] / tile.scale;

            const speedMs = Math.hypot(u, v);
            const speedMph = speedMs * 2.236936;
            const calm = speedMs < 0.5;

            const direction = calm
                ? null
                : (Math.atan2(-u, -v) * 180 / Math.PI + 360) % 360;

            const compass = calm
                ? "Calm"
                : compassDirections[
                    Math.round(direction / 22.5) % 16
                ];

            return {
                latitude: tile.latitudes[nearestRow],
                longitude: tile.longitudes[nearestCol],
                forecastHour: tile.forecastHours[step],
                timestamp: new Date(
                    tile.baseTimestamp * 1000 +
                    tile.forecastHours[step] * 60 * 60 * 1000
                ),
                u,
                v,
                speedMs,
                speedMph,
                direction,
                compass
            };
        }


        // -----------------------------------------------
        // LOCAL WIND PERIOD SUMMARIES
        // -----------------------------------------------

        async function getWindPeriods(lat, lon, timeZone) {
            const coords = getTileCoordinates(lat, lon);

            const tile = await getTile(
                coords.south,
                coords.west
            );

            // Find the nearest grid point once.
            let nearestRow = 0;
            let nearestCol = 0;

            for (let i = 1; i < tile.nlat; i++) {
                if (
                    Math.abs(tile.latitudes[i] - lat) <
                    Math.abs(tile.latitudes[nearestRow] - lat)
                ) {
                    nearestRow = i;
                }
            }

            const normalizedLon = normalizeLongitude(lon);

            for (let i = 1; i < tile.nlon; i++) {
                if (
                    Math.abs(tile.longitudes[i] - normalizedLon) <
                    Math.abs(tile.longitudes[nearestCol] - normalizedLon)
                ) {
                    nearestCol = i;
                }
            }

            const periods = {};

            const definitions = {
                morning: { start: 6, end: 12 },
                afternoon: { start: 12, end: 18 },
                evening: { start: 18, end: 24 }
            };

            const dateFormatter = new Intl.DateTimeFormat("en-CA", {
                timeZone,
                year: "numeric",
                month: "2-digit",
                day: "2-digit"
            });

            const hourFormatter = new Intl.DateTimeFormat("en-US", {
                timeZone,
                hour: "2-digit",
                hourCycle: "h23"
            });

            // Group U/V readings by local date and time period.
            for (let step = 0; step < tile.nsteps; step++) {
                const timestamp = new Date(
                    tile.baseTimestamp * 1000 +
                    tile.forecastHours[step] * 60 * 60 * 1000
                );

                const date = dateFormatter.format(timestamp);
                const hour = Number(hourFormatter.format(timestamp));

                let periodName = null;

                for (const [name, definition] of Object.entries(definitions)) {
                    if (hour >= definition.start && hour < definition.end) {
                        periodName = name;
                        break;
                    }
                }

                if (!periodName) continue;

                if (!periods[date]) {
                    periods[date] = {
                        morning: [],
                        afternoon: [],
                        evening: []
                    };
                }

                const index =
                    step * tile.nlat * tile.nlon +
                    nearestRow * tile.nlon +
                    nearestCol;

                const u = tile.u[index] / tile.scale;
                const v = tile.v[index] / tile.scale;

                periods[date][periodName].push({ u, v });
            }

            // Calculate each period's average wind.
            const result = {};

            for (const [date, dailyPeriods] of Object.entries(periods)) {
                result[date] = {};

                for (const [name, samples] of Object.entries(dailyPeriods)) {
                    if (!samples.length) {
                        result[date][name] = null;
                        continue;
                    }

                    const avgU =
                        samples.reduce((sum, wind) => sum + wind.u, 0) /
                        samples.length;

                    const avgV =
                        samples.reduce((sum, wind) => sum + wind.v, 0) /
                        samples.length;

                    const speedMs = Math.hypot(avgU, avgV);
                    const speedMph = speedMs * 2.236936;

                    const calm = speedMs < 0.5;

                    const direction = calm
                        ? null
                        : (Math.atan2(-avgU, -avgV) * 180 / Math.PI + 360) % 360;

                    const compass = calm
                        ? "Calm"
                        : compassDirections[
                            Math.round(direction / 22.5) % 16
                        ];

                    result[date][name] = {
                        speedMph,
                        direction,
                        compass,
                        samples: samples.length
                    };
                }
            }

            return result;
        }


        // -----------------------------------------------
        // PUBLIC API
        // -----------------------------------------------

        function setBaseUrl(url) {
            baseUrl = url.endsWith("/") ? url : url + "/";
            cache.clear();
        }

        function setMaxCacheSize(size) {
            maxCacheSize = Math.max(1, size);
            trimCache();
        }

        function clearCache() {
            cache.clear();
        }

        function getCacheInfo() {
            return {
                cachedTiles: cache.size,
                cachedKeys: [...cache.keys()],
                maxCacheSize,
                baseUrl
            };
        }

        return {
            getTile,
            getTilesForBounds,
            loadForBounds,
            getWindAt,
            getWindAtSync,
            getWindPeriods,
            getCacheInfo,
            clearCache,
            setBaseUrl,
            setMaxCacheSize
        };
        })();