
/* noaa.js
   NOAA / National Weather Service data layer
*/

(() => {
    const pointCache = new Map();
    const gridCache = new Map();
    // Share requests that are already in progress.
    const pointRequests = new Map();
    const gridRequests = new Map();

    const CACHE_TTL = 3 * 60 * 60 * 1000; // 3 hours

    async function nwsFetch(url) {
        const response = await fetch(url, {
            headers: {
                "Accept": "application/geo+json"
            }
        });

        if (!response.ok) {
            const message = await response.text();

            throw new Error(
                `NWS request failed (${response.status}): ${message.slice(0, 300)}`
            );
        }

        return response.json();
    }

    function getCached(cache, key) {
        const entry = cache.get(key);

        if (!entry) return null;

        if (Date.now() - entry.time > CACHE_TTL) {
            cache.delete(key);
            return null;
        }

        return entry.data;
    }

    function setCached(cache, key, data) {
        cache.set(key, {
            time: Date.now(),
            data
        });
    }

    async function resolvePoint(lat, lon) {
        const key = `${lat.toFixed(4)},${lon.toFixed(4)}`;

        const cached = getCached(pointCache, key);
        if (cached) return cached;

        if (pointRequests.has(key)) {
            return pointRequests.get(key);
        }

        const request = (async () => {
            const result = await nwsFetch(
                `https://api.weather.gov/points/${lat},${lon}`
            );

            const p = result.properties;

            if (!p.forecastGridData) {
                throw new Error("NWS did not provide a forecast grid URL.");
            }

            const point = {
                lat,
                lon,
                type: p.type,
                office: p.gridId,
                gridX: p.gridX,
                gridY: p.gridY,
                timeZone: p.timeZone,
                gridUrl: p.forecastGridData
            };

            setCached(pointCache, key, point);

            return point;
        })();

        pointRequests.set(key, request);

        try {
            return await request;
        } finally {
            pointRequests.delete(key);
        }
    }

    async function getGridData(lat, lon) {
        const point = await resolvePoint(lat, lon);

        const key = `${point.office}/${point.gridX},${point.gridY}`;

        const cached = getCached(gridCache, key);
        if (cached) {
            return { point, grid: cached };
        }

        if (gridRequests.has(key)) {
            const grid = await gridRequests.get(key);
            return { point, grid };
        }

        const request = (async () => {
            const grid = await nwsFetch(point.gridUrl);


            setCached(gridCache, key, grid);

            return grid;
        })();

        gridRequests.set(key, request);

        try {
            const grid = await request;
            return { point, grid };
        } finally {
            gridRequests.delete(key);
        }
    }

    // Convert an ISO 8601 duration into milliseconds.
    function parseDuration(duration) {
        const match = duration.match(
            /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/
        );

        if (!match) {
            throw new Error(`Unsupported NOAA duration: ${duration}`);
        }

        const days = Number(match[1] || 0);
        const hours = Number(match[2] || 0);
        const minutes = Number(match[3] || 0);
        const seconds = Number(match[4] || 0);

        return (
            days * 86400000 +
            hours * 3600000 +
            minutes * 60000 +
            seconds * 1000
        );
    }

    // Turn a NOAA validTime into a start/end interval.
    function parseInterval(validTime) {
        const [startText, durationText] = validTime.split("/");

        const start = Date.parse(startText);
        const duration = parseDuration(durationText);

        if (!Number.isFinite(start) || duration <= 0) {
            throw new Error(`Invalid NOAA interval: ${validTime}`);
        }

        return {
            start,
            end: start + duration,
            duration
        };
    }



    // Get a date string (YYYY-MM-DD) in a location's timezone.
    function localDateString(timestamp, timeZone) {
        const parts = new Intl.DateTimeFormat("en-CA", {
            timeZone,
            year: "numeric",
            month: "2-digit",
            day: "2-digit"
        }).formatToParts(timestamp);

        const values = Object.fromEntries(
            parts.map(part => [part.type, part.value])
        );

        return `${values.year}-${values.month}-${values.day}`;
    }

    // Get the UTC timestamp corresponding to local midnight.
    function localMidnight(dateString, timeZone) {
        const [year, month, day] = dateString.split("-").map(Number);

        const target = Date.UTC(year, month - 1, day);

        // Start with UTC midnight, then correct for the timezone offset.
        let guess = target;

        for (let i = 0; i < 3; i++) {
            const formatted = new Intl.DateTimeFormat("en-US", {
                timeZone,
                year: "numeric",
                month: "2-digit",
                day: "2-digit",
                hour: "2-digit",
                minute: "2-digit",
                second: "2-digit",
                hourCycle: "h23"
            }).formatToParts(guess);

            const values = Object.fromEntries(
                formatted.map(part => [part.type, part.value])
            );

            const represented = Date.UTC(
                Number(values.year),
                Number(values.month) - 1,
                Number(values.day),
                Number(values.hour),
                Number(values.minute),
                Number(values.second)
            );

            guess += target - represented;
        }

        return guess;
    }

    // Generate seven local calendar days, including today.
    function getLocalDays(timeZone, count = 7) {
        const today = localDateString(Date.now(), timeZone);
        const [year, month, day] = today.split("-").map(Number);

        const days = [];

        for (let i = 0; i < count; i++) {
            const date = new Date(Date.UTC(year, month - 1, day + i))
                .toISOString()
                .slice(0, 10);

            days.push({
                date,
                start: localMidnight(date, timeZone),
                end: localMidnight(
                    new Date(Date.UTC(year, month - 1, day + i + 1))
                        .toISOString()
                        .slice(0, 10),
                    timeZone
                )
            });
        }

        return days;
    }


    // Calculate duration-weighted daily averages for a NOAA field.
    function dailyAverage(values, days) {
        if (!Array.isArray(values)) return days.map(() => null);

        return days.map(day => {
            let weightedTotal = 0;
            let totalDuration = 0;

            for (const item of values) {
                if (item.value == null || !Number.isFinite(item.value)) {
                    continue;
                }

                const interval = parseInterval(item.validTime);

                // Find how much of this interval overlaps this day.
                const overlapStart = Math.max(interval.start, day.start);
                const overlapEnd = Math.min(interval.end, day.end);
                const overlap = overlapEnd - overlapStart;

                if (overlap <= 0) continue;

                weightedTotal += item.value * overlap;
                totalDuration += overlap;
            }

            return totalDuration > 0
                ? weightedTotal / totalDuration
                : null;
        });
    }


    // Calculate duration-weighted circular daily averages.
    function dailyDirection(values, days, companionValues = null) {
        if (!Array.isArray(values)) return days.map(() => null);

        return days.map(day => {
            let sinTotal = 0;
            let cosTotal = 0;
            let totalDuration = 0;

            for (const item of values) {
                if (
                    item.value == null ||
                    !Number.isFinite(item.value)
                ) {
                    continue;
                }

                // Optionally ignore directions when the associated
                // wave or swell height is zero or unavailable.
                if (companionValues) {
                    const interval = parseInterval(item.validTime);

                    const hasHeight = companionValues.some(heightItem => {
                        if (
                            heightItem.value == null ||
                            !Number.isFinite(heightItem.value) ||
                            heightItem.value <= 0
                        ) return false;

                        const heightInterval = parseInterval(
                            heightItem.validTime
                        );

                        return (
                            heightInterval.start < interval.end &&
                            heightInterval.end > interval.start
                        );
                    });

                    if (!hasHeight) continue;
                }

                const interval = parseInterval(item.validTime);

                const overlapStart = Math.max(interval.start, day.start);
                const overlapEnd = Math.min(interval.end, day.end);
                const overlap = overlapEnd - overlapStart;

                if (overlap <= 0) continue;

                const radians = item.value * Math.PI / 180;

                sinTotal += Math.sin(radians) * overlap;
                cosTotal += Math.cos(radians) * overlap;
                totalDuration += overlap;
            }

            if (!totalDuration) return null;

            const angle = Math.atan2(sinTotal, cosTotal) * 180 / Math.PI;

            return (angle + 360) % 360;
        });
    }


    // Get the maximum forecast value during each day.
    function dailyMaximum(values, days) {
        if (!Array.isArray(values)) return days.map(() => null);

        return days.map(day => {
            let maximum = null;

            for (const item of values) {
                if (
                    item.value == null ||
                    !Number.isFinite(item.value)
                ) continue;

                const interval = parseInterval(item.validTime);

                const overlaps =
                    interval.start < day.end &&
                    interval.end > day.start;

                if (!overlaps) continue;

                maximum = maximum === null
                    ? item.value
                    : Math.max(maximum, item.value);
            }

            return maximum;
        });
    }


    // Get the minimum forecast value during each day.
    function dailyMinimum(values, days) {
        if (!Array.isArray(values)) return days.map(() => null);

        return days.map(day => {
            let minimum = null;

            for (const item of values) {
                if (
                    item.value == null ||
                    !Number.isFinite(item.value)
                ) continue;

                const interval = parseInterval(item.validTime);

                const overlaps =
                    interval.start < day.end &&
                    interval.end > day.start;

                if (!overlaps) continue;

                minimum = minimum === null
                    ? item.value
                    : Math.min(minimum, item.value);
            }

            return minimum;
        });
    }


    // Sum daily precipitation, prorating intervals across midnight.
    function dailyTotal(values, days) {
        if (!Array.isArray(values)) return days.map(() => null);

        return days.map(day => {
            let total = 0;
            let hasData = false;

            for (const item of values) {
                if (
                    item.value == null ||
                    !Number.isFinite(item.value)
                ) continue;

                const interval = parseInterval(item.validTime);

                const overlapStart = Math.max(interval.start, day.start);
                const overlapEnd = Math.min(interval.end, day.end);
                const overlap = overlapEnd - overlapStart;

                if (overlap <= 0) continue;

                total += item.value * (overlap / interval.duration);
                hasData = true;
            }

            return hasData ? total : null;
        });
    }


    // Convert Celsius to Fahrenheit.
    function toFahrenheit(c) {
        return c == null ? null : c * 9 / 5 + 32;
    }

    // Convert km/h to mph.
    function toMph(kmh) {
        return kmh == null ? null : kmh * 0.621371;
    }

    // Convert meters to feet.
    function toFeet(meters) {
        return meters == null ? null : meters * 3.28084;
    }

    // Convert millimeters to inches.
    function toInches(mm) {
        return mm == null ? null : mm / 25.4;
    }

    // Assemble seven days of NOAA forecast data.
    async function getDailyForecast(lat, lon) {
        const { point, grid } = await getGridData(lat, lon);
        const data = grid.properties;
        const days = getLocalDays(point.timeZone);

        const temperature = data.temperature?.values || [];
        const windSpeed = data.windSpeed?.values || [];
        const windDirection = data.windDirection?.values || [];
        const rainProbability =
            data.probabilityOfPrecipitation?.values || [];
        const precipitation =
            data.quantitativePrecipitation?.values || [];
        const waveHeight = data.waveHeight?.values || [];
        const wavePeriod = data.wavePeriod?.values || [];
        const swellHeight = data.primarySwellHeight?.values || [];
        const swellDirection = data.primarySwellDirection?.values || [];

        const highs = dailyMaximum(temperature, days);
        const lows = dailyMinimum(temperature, days);

        const winds = dailyAverage(windSpeed, days);
        const windDirs = dailyDirection(windDirection, days);

        const rain = dailyMaximum(rainProbability, days);
        const rainTotal = dailyTotal(precipitation, days);

        const waves = dailyAverage(waveHeight, days);
        const periods = dailyAverage(wavePeriod, days);

        const swells = dailyAverage(swellHeight, days);
        const swellDirs = dailyDirection(
            swellDirection,
            days,
            swellHeight
        );

        const current = toFahrenheit(currentValue(temperature));
        const forecast = days.map((day, i) => ({
            date: day.date,

            hi: toFahrenheit(highs[i]),
            lo: toFahrenheit(lows[i]),

            wind: toMph(winds[i]),
            dir: windDirs[i],

            rain: rain[i],
            rainAmount: toInches(rainTotal[i]),

            wave: toFeet(waves[i]),
            period: periods[i],

            height: toFeet(swells[i]),
            swellDir: swellDirs[i]
        }));

        return {
            location: {
                lat,
                lon,
                type: point.type,
                office: point.office,
                gridX: point.gridX,
                gridY: point.gridY,
                timeZone: point.timeZone
            },
            current,
            days: forecast
        };
    }

    // Find the forecast value whose interval contains the current time.
    function currentValue(values, timestamp = Date.now()) {
        if (!Array.isArray(values)) return null;

        for (const item of values) {
            if (item.value == null || !Number.isFinite(item.value)) {
                continue;
            }

            const interval = parseInterval(item.validTime);

            if (timestamp >= interval.start && timestamp < interval.end) {
                return item.value;
            }
        }

        return null;
    }

    window.NOAA = {
        resolvePoint,
        getGridData,
        parseDuration,
        parseInterval,
        getLocalDays,
        dailyAverage,
        dailyDirection,
        dailyMaximum,
        dailyMinimum,
        dailyTotal,
        getDailyForecast
    };


    // Temporary test function.
    window.testNOAA = async function () {
        try {
            const result = await NOAA.getGridData(30.37, -86.61);

            console.log("NOAA connection successful!");
            console.log("Point:", result.point);
            console.log("Grid data:", result.grid.properties);

            return result;
        } catch (error) {
            console.error("NOAA test failed:", error);
            return null;
        }
    };
})();