// Lists the movies District shows for a city, as JSON on stdout:
//
//   pnpm movies kochi              now showing + releasing in the next 30 days
//   pnpm movies kochi --now        only now showing
//   pnpm movies kochi --upcoming   only upcoming
//   pnpm movies kochi --days 90    upcoming releases in the next 90 days
//
// Each entry has the `name`, `slug` and `code` that config.json needs, plus
// the `release_date` ("YYYY-MM-DD"). Progress and errors go to stderr, so
// stdout can be piped into jq.
import puppeteer, { type Browser } from "puppeteer";

const ORIGIN = "https://www.district.in";
const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const HEADERS = { "User-Agent": USER_AGENT, "Accept-Language": "en-IN,en;q=0.9" };
const DEFAULT_DAYS = 30;

interface Movie {
  name: string;
  slug: string;
  code: string;
  status: "now_showing" | "upcoming";
  // "YYYY-MM-DD", or null when District has none. For a re-release this is
  // the original release date.
  release_date: string | null;
  languages: string[];
  url: string;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

// Like the watcher, pages are read with a plain fetch; puppeteer is only
// launched when that is blocked, which is what a bot challenge looks like.
let browser: Browser | null = null;

async function getBrowser(): Promise<Browser> {
  if (!browser) {
    browser = await puppeteer.launch({
      headless: true,
      args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-blink-features=AutomationControlled"],
    });
  }
  return browser;
}

class NotFoundError extends Error {}

// `locationCookie` is the value of the userLocation cookie, when the page
// should be rendered for a specific city.
async function fetchHtml(url: string, locationCookie?: string): Promise<string> {
  try {
    const response = await fetch(url, {
      headers: locationCookie ? { ...HEADERS, Cookie: `userLocation=${locationCookie}` } : HEADERS,
    });
    if (response.ok) return await response.text();
    if (response.status === 404) throw new NotFoundError(`District returned HTTP 404 for ${url}`);
    console.error(`HTTP ${response.status} for ${url}, retrying in a browser`);
  } catch (err) {
    if (err instanceof NotFoundError) throw err;
    console.error(`Fetch failed for ${url} (${String(err)}), retrying in a browser`);
  }

  const page = await (await getBrowser()).newPage();
  try {
    await page.setUserAgent(USER_AGENT);
    if (locationCookie) {
      await page.setCookie({ name: "userLocation", value: locationCookie, domain: "www.district.in", path: "/" });
    }
    const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
    if (response?.status() === 404) throw new NotFoundError(`District returned HTTP 404 for ${url}`);
    // The raw response, not page.content(): the parsers below read the
    // inline scripts as they were served.
    return (await response?.text()) ?? "";
  } finally {
    await page.close();
  }
}

function toMovie(data: Json, city: string, status: Movie["status"]): Movie | null {
  // web_url is ".../movies/<slug>-movie-tickets-MV<id>".
  const link = String(data?.web_url ?? "").match(/\/movies\/([^/?#]+)-movie-tickets-(MV\d+)/);
  if (!link) return null;
  const seconds = Number(data.release_date);
  const variants: Json[] = data.movie_variants ?? [];
  const languages: string[] = data.languages ?? variants.map((variant) => variant?.language);
  return {
    name: data.name ?? link[1],
    slug: link[1],
    code: link[2],
    status,
    // District sends midnight UTC of the release day, in seconds.
    release_date: seconds > 0 ? new Date(seconds * 1000).toISOString().slice(0, 10) : null,
    languages: [...new Set(languages.filter(Boolean).map((language) => language.toLowerCase()))],
    url: `${ORIGIN}/movies/${link[1]}-movie-tickets-in-${city}-${link[2]}`,
  };
}

function railMovies(rail: Json, city: string, status: Movie["status"]): Movie[] {
  const movies: Movie[] = [];
  for (const item of rail?.items ?? []) {
    const movie = toMovie(item?.ItemDetails?.MovieData, city, status);
    if (movie) movies.push(movie);
  }
  return movies;
}

// The upcoming page is a classic Next.js page: every upcoming movie is in
// its __NEXT_DATA__ blob, along with the coordinates District uses for the
// city (needed to ask for the now-showing list).
async function fetchUpcoming(city: string): Promise<{ movies: Movie[]; location: Json }> {
  let html: string;
  try {
    html = await fetchHtml(`${ORIGIN}/movies/upcoming-movies-in-${city}`);
  } catch (err) {
    if (err instanceof NotFoundError) {
      throw new Error(`District has no movie listing for "${city}" (is the city name right?)`);
    }
    throw err;
  }
  const match = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!match) throw new Error("Upcoming page had no __NEXT_DATA__");
  const state = JSON.parse(match[1])?.props?.pageProps?.data?.serverState;
  const rails: Json[] = state?.EDSResponse?.rails ?? [];
  const rail = rails.find((rail) => String(rail?.snippet_type).includes("upcoming_movies_grid"));
  if (!rail) throw new Error("Upcoming movies rail missing from the page data");
  return { movies: railMovies(rail, city, "upcoming"), location: state?.locationData };
}

// District has no per-city URL for what is showing now: /movies/ renders
// for whatever city the userLocation cookie names (falling back to the
// caller's IP). The cookie has to carry District's internal ids for the
// city, which its own location lookup returns for a pair of coordinates.
async function locationCookie(location: Json): Promise<string> {
  if (typeof location?.lat !== "number" || typeof location?.long !== "number") {
    throw new Error("City coordinates missing from the upcoming page data");
  }
  const request = {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-guest-token": "1212",
      "x-app-type": "ed_web",
      "x-app-version": "11.11.1",
    },
    body: JSON.stringify({ user_lat: location.lat, user_lng: location.long }),
  };

  let body: string;
  const response = await fetch(`${ORIGIN}/gw/web/pre-home`, {
    ...request,
    headers: { ...HEADERS, ...request.headers, origin: ORIGIN, referer: `${ORIGIN}/movies/` },
  }).catch(() => null);
  if (response?.ok) {
    body = await response.text();
  } else {
    console.error(`Location lookup failed (${response?.status ?? "network error"}), retrying in a browser`);
    const page = await (await getBrowser()).newPage();
    try {
      await page.setUserAgent(USER_AGENT);
      await page.goto(`${ORIGIN}/movies/`, { waitUntil: "domcontentloaded", timeout: 60000 });
      body = await page.evaluate(
        async (request) => (await fetch("/gw/web/pre-home", request)).text(),
        request
      );
    } finally {
      await page.close();
    }
  }

  const found = JSON.parse(body)?.location_data;
  if (!found?.p_city_key) throw new Error("Location lookup returned no city");
  const cookie = {
    location_data: {
      gps_lat: found.user_lat,
      gps_lng: found.user_lng,
      user_lat: found.user_lat,
      user_lng: found.user_lng,
      city_id: found.city_id,
      city_name: found.city_name,
      country_id: found.country_id,
      z_subzone_id: found.z_subzone_id,
      z_zone_id: found.z_zone_id,
      p_city_id: found.p_city_id,
      p_city_key: found.p_city_key,
      poi_id: 0,
      is_location_unsupported: false,
    },
    available_tabs: ["dining", "movies", "events"],
  };
  return Buffer.from(JSON.stringify(cookie)).toString("base64").replace(/=+$/, "");
}

// Returns the JSON object that starts at `start`, by matching braces.
function objectAt(text: string, start: number): string | null {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      if (char === "\\") i++;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === "{") depth++;
    else if (char === "}" && --depth === 0) return text.slice(start, i + 1);
  }
  return null;
}

// /movies/ is an app-router page: its data is not one JSON blob but a
// stream of self.__next_f.push([1,"..."]) chunks. Joined together, the
// stream contains the same rail objects as __NEXT_DATA__ pages do.
async function fetchNowShowing(city: string, location: Json): Promise<Movie[]> {
  const html = await fetchHtml(`${ORIGIN}/movies/`, await locationCookie(location));
  // A cookie District does not accept silently gives the list for the
  // caller's own city instead, so check which city the page is for.
  if (!html.includes(`-movie-tickets-in-${city}-MV`)) {
    throw new Error(`District did not return the now-showing list for "${city}"`);
  }

  let stream = "";
  for (const chunk of html.matchAll(/self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g)) {
    stream += JSON.parse(chunk[1]);
  }
  for (let at = stream.indexOf('{"rail_id":'); at !== -1; at = stream.indexOf('{"rail_id":', at + 1)) {
    const raw = objectAt(stream, at);
    if (!raw) continue;
    let rail: Json;
    try {
      rail = JSON.parse(raw);
    } catch {
      continue;
    }
    if (rail?.rail_identifier === "movies_listing_grid") return railMovies(rail, city, "now_showing");
  }
  throw new Error("Now-showing rail missing from the page data");
}

// Local calendar date `offsetDays` from today, as "YYYY-MM-DD".
function isoDate(offsetDays: number): string {
  const date = new Date();
  date.setDate(date.getDate() + offsetDays);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function usage(): never {
  console.error("Usage: movies <city> [--now | --upcoming] [--days <n>]");
  process.exit(2);
}

async function main() {
  const args = process.argv.slice(2);
  let city = "";
  let only: Movie["status"] | null = null;
  let days = DEFAULT_DAYS;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--now") only = "now_showing";
    else if (arg === "--upcoming") only = "upcoming";
    else if (arg === "--days") {
      days = Number(args[++i]);
      if (!Number.isInteger(days) || days < 1) usage();
    } else if (arg.startsWith("-") || city) usage();
    else city = arg;
  }
  if (!city) usage();
  // District city keys are lowercase and hyphenated ("navi-mumbai").
  city = city.trim().toLowerCase().replace(/\s+/g, "-");

  try {
    // Always fetched: it is also where the city's coordinates come from.
    const upcoming = await fetchUpcoming(city);
    const movies = new Map<string, Movie>();
    if (only !== "upcoming") {
      for (const movie of await fetchNowShowing(city, upcoming.location)) movies.set(movie.code, movie);
      console.error(`now showing: ${movies.size} movies`);
    }
    if (only !== "now_showing") {
      const from = isoDate(0);
      const until = isoDate(days);
      const soon = upcoming.movies
        // Titles without an announced date are left out.
        .filter((movie) => movie.release_date && movie.release_date >= from && movie.release_date <= until)
        .sort((a, b) => a.release_date!.localeCompare(b.release_date!));
      console.error(`upcoming: ${soon.length} of ${upcoming.movies.length} release by ${until}`);
      // A movie with advance booking open is on both lists: it stays as
      // now showing.
      for (const movie of soon) if (!movies.has(movie.code)) movies.set(movie.code, movie);
    }
    console.log(JSON.stringify([...movies.values()], null, 2));
  } finally {
    await browser?.close().catch(() => {});
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
