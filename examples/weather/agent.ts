import { defineAgent, fn, functions } from "skymote";

const get = async (url: string, query: Record<string, string>, signal: AbortSignal) => {
  const answer = await fetch(`${url}?${new URLSearchParams(query)}`, { signal });
  if (!answer.ok) throw new Error(`The weather service answered ${answer.status}`);
  return await answer.json() as Record<string, any>;
};

// From open-meteo.com, which needs no key for personal use.
const weather = functions("weather", "Find places, and their weather forecast.", {
  places: fn<{ name: string }>({
    description: "Places with this name, the largest first.",
    input: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
    output: { type: "array", items: { type: "object", properties: { name: { type: "string" }, country: { type: "string" }, latitude: { type: "number" }, longitude: { type: "number" } }, required: ["name", "latitude", "longitude"] } },
    replay: "safe",
    run: async ({ name }, { signal }) => ((await get("https://geocoding-api.open-meteo.com/v1/search", { name, count: "5" }, signal))["results"] ?? [])
      .map(({ name, country, latitude, longitude }: Record<string, unknown>) => ({ name, country, latitude, longitude })),
  }),
  forecast: fn<{ latitude: number; longitude: number; days: number }>({
    description: "Highest and lowest temperature in °C, and rain in mm, for each of the next days.",
    input: { type: "object", properties: { latitude: { type: "number" }, longitude: { type: "number" }, days: { type: "integer", minimum: 1, maximum: 14 } }, required: ["latitude", "longitude", "days"] },
    output: { type: "array", items: { type: "object", properties: { date: { type: "string" }, high: { type: "number" }, low: { type: "number" }, rain: { type: "number" } }, required: ["date", "high", "low", "rain"] } },
    replay: "safe",
    run: async ({ latitude, longitude, days }, { signal }) => {
      const { daily } = await get("https://api.open-meteo.com/v1/forecast", { latitude: String(latitude), longitude: String(longitude), forecast_days: String(days), timezone: "auto", daily: "temperature_2m_max,temperature_2m_min,precipitation_sum" }, signal);
      return daily.time.map((date: string, i: number) => ({ date, high: daily.temperature_2m_max[i], low: daily.temperature_2m_min[i], rain: daily.precipitation_sum[i] }));
    },
  }),
});

export default defineAgent({
  prompt: "You help people to plan around the weather. Say what you would do, in two or three sentences.",
  parts: [weather], // no sandbox()
});
