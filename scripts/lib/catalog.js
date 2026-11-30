"use strict";

// Shared helpers for the catalog scripts. data/songs.json is the single source of
// truth; data/songs.db is generated from it by scripts/build-database.js.

const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

const root = path.join(__dirname, "..", "..");
const catalogPath = path.join(root, "data", "songs.json");
const DIFFICULTIES = ["easy", "normal", "hard"];
const FIELDS = [
  "title",
  "artist",
  "videoId",
  "releaseYear",
  "difficulty",
  "startSeconds"
];
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

function loadCatalog() {
  return JSON.parse(fs.readFileSync(catalogPath, "utf8"));
}

function cleanSong(song) {
  const clean = {};
  for (const field of FIELDS)
    if (song[field] !== undefined && song[field] !== null)
      clean[field] = song[field];
  return clean;
}

// One song per line keeps diffs (and automated PRs) easy to review.
function saveCatalog(catalog) {
  const body = Object.keys(catalog)
    .sort()
    .map((decade) => {
      const songs = catalog[decade].map(
        (song) => `    ${JSON.stringify(cleanSong(song))}`
      );
      return `  ${JSON.stringify(decade)}: ${songs.length ? `[\n${songs.join(",\n")}\n  ]` : "[]"}`;
    });
  fs.writeFileSync(catalogPath, `{\n${body.join(",\n")}\n}\n`);
}

function validateCatalog(catalog) {
  const problems = [];
  const seenKeys = new Set();
  const seenVideos = new Map();
  for (const [decade, songs] of Object.entries(catalog)) {
    if (!/^\d{3}0s$/.test(decade)) problems.push(`Bad decade key: ${decade}`);
    if (!Array.isArray(songs)) {
      problems.push(`${decade} is not a list`);
      continue;
    }
    for (const song of songs) {
      const label = `${decade} ${song?.artist} — ${song?.title}`;
      if (!song?.title || typeof song.title !== "string")
        problems.push(`${label}: missing title`);
      if (!song?.artist || typeof song.artist !== "string")
        problems.push(`${label}: missing artist`);
      if (!VIDEO_ID.test(song?.videoId || ""))
        problems.push(`${label}: invalid videoId ${song?.videoId}`);
      if (!DIFFICULTIES.includes(song?.difficulty))
        problems.push(`${label}: difficulty must be ${DIFFICULTIES.join("/")}`);
      if (
        song?.releaseYear !== undefined &&
        !(
          Number.isInteger(song.releaseYear) &&
          song.releaseYear >= 1900 &&
          song.releaseYear <= 2100
        )
      ) {
        problems.push(`${label}: invalid releaseYear ${song.releaseYear}`);
      }
      if (
        song?.startSeconds !== undefined &&
        !(Number.isInteger(song.startSeconds) && song.startSeconds >= 0)
      ) {
        problems.push(`${label}: invalid startSeconds ${song.startSeconds}`);
      }
      const key = `${decade}|${song?.title}|${song?.artist}`;
      if (seenKeys.has(key)) problems.push(`${label}: duplicate song`);
      seenKeys.add(key);
      if (seenVideos.has(song?.videoId))
        problems.push(
          `${label}: same video as ${seenVideos.get(song.videoId)}`
        );
      seenVideos.set(song?.videoId, label);
    }
  }
  return problems;
}

function entries(catalog) {
  return Object.entries(catalog).flatMap(([decade, songs]) =>
    songs.map((song) => ({ decade, song }))
  );
}

const decadeOf = (year) => `${Math.floor(year / 10) * 10}s`;

const normalize = (value) =>
  String(value || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]/g, "");

// "Dracula (with JENNIE)" -> "Dracula"; "Song - 2011 Remaster" -> "Song"
function stripTitleExtras(title) {
  return String(title)
    .replace(/\s*[([](?:feat\.?|ft\.?|with|from)\b[^)\]]*[)\]]/gi, "")
    .replace(
      /\s+-\s+(?:\d{4}\s+)?(?:remaster(?:ed)?|single version|radio edit|mono|stereo)\b.*$/i,
      ""
    )
    .trim();
}

function primaryArtist(artist) {
  return String(artist).split(
    /\s*(?:,|&|\bfeat\.?|\bft\.?|\bwith\b|\bx\b|\band\b)\s*/i
  )[0];
}

// Loose identity used to avoid adding the same song twice under slightly different names.
const songKey = (title, artist) =>
  `${normalize(stripTitleExtras(title))}|${normalize(primaryArtist(artist))}`;

function looksLikeMusicVideo(title) {
  return (
    /official\s+(music\s+)?video|music\s+video|\(video\)|\[video\]|\bm\/?v\b/i.test(
      title
    ) && !/\b(audio|lyrics?|visuali[sz]er)\b/i.test(title)
  );
}

const sleep = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

async function eachLimit(
  items,
  limit,
  worker,
  { pauseMs = 0, shouldStop = () => false } = {}
) {
  let next = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (!shouldStop() && next < items.length) {
        const index = next++;
        await worker(items[index], index);
        if (pauseMs) await sleep(pauseMs);
      }
    })
  );
}

// Appends a Markdown section to $CATALOG_REPORT (used as the weekly PR description).
function report(markdown) {
  if (process.env.CATALOG_REPORT)
    fs.appendFileSync(process.env.CATALOG_REPORT, `${markdown.trim()}\n\n`);
}

function ytDlp(args) {
  return new Promise((resolve) => {
    const child = spawn("python3", ["-m", "yt_dlp", "--no-warnings", ...args], {
      cwd: root,
      env: { ...process.env, PYTHONPATH: path.join(root, ".tools") }
    });
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) =>
      resolve({
        error: `could not run yt-dlp (${error.message}); run npm run tools:install`
      })
    );
    const timer = setTimeout(() => child.kill("SIGKILL"), 90000);
    child.on("close", (status) => {
      clearTimeout(timer);
      if (status !== 0)
        return resolve({
          error: stderr.trim().split("\n").at(-1) || `yt-dlp exited ${status}`
        });
      try {
        resolve({ data: JSON.parse(stdout) });
      } catch {
        resolve({ error: "unparseable yt-dlp output" });
      }
    });
  });
}

// YouTube's oEmbed endpoint is cheap, needs no key, and isn't behind the bot check
// that blocks yt-dlp on CI runners. It catches removed/private videos and disabled
// embedding, but not region blocks (the game skips those at runtime).
async function checkEmbed(videoId) {
  const url = `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}`;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (response.ok) return "ok";
    if (response.status === 401) return "embedding disabled";
    if ([400, 403, 404].includes(response.status)) return "private or removed";
    return "unknown";
  } catch {
    return "unknown";
  }
}

const decodeEntities = (value) =>
  String(value)
    .replace(/&amp;/g, "&")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");

// Uses the YouTube Data API when YOUTUBE_API_KEY is set (reliable on CI), otherwise yt-dlp.
async function searchYouTube(query, limit = 8) {
  if (process.env.YOUTUBE_API_KEY) {
    const url = new URL("https://www.googleapis.com/youtube/v3/search");
    Object.entries({
      part: "snippet",
      type: "video",
      videoEmbeddable: "true",
      maxResults: String(limit),
      q: query,
      key: process.env.YOUTUBE_API_KEY
    }).forEach(([key, value]) => url.searchParams.set(key, value));
    const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!response.ok)
      throw new Error(
        `YouTube Data API search failed: HTTP ${response.status}`
      );
    const { items = [] } = await response.json();
    return items.map((item) => ({
      id: item.id.videoId,
      title: decodeEntities(item.snippet.title),
      channel: decodeEntities(item.snippet.channelTitle)
    }));
  }
  const { data, error } = await ytDlp([
    "--flat-playlist",
    "--dump-single-json",
    `ytsearch${limit}:${query}`
  ]);
  if (error) throw new Error(`yt-dlp search failed: ${error}`);
  return (data.entries || []).map((entry) => ({
    id: entry.id,
    title: entry.title || "",
    channel: entry.channel || entry.uploader || ""
  }));
}

// Other recordings of the song. Remasters and stereo/mono mixes are fine.
const UNWANTED_VERSION =
  /\b(live|cover|karaoke|instrumental|remix|sped up|slowed|reverb|8d|nightcore|reaction|tutorial|lesson|demo|acoustic|unplugged|session|rehearsal|alternate|outtake|piano version|orchestral|re-?recorded|tribute)\b/i;

// Finds an embeddable upload of the studio track, preferring the auto-generated
// "Artist - Topic" audio (no intro or skit), then other audio uploads.
// Throws if the search itself fails; returns null if nothing suitable turned up.
async function findVideo(title, artist, { exclude = new Set() } = {}) {
  const wanted = normalize(stripTitleExtras(title));
  const artistName = normalize(primaryArtist(artist));
  const results = await searchYouTube(
    `${primaryArtist(artist)} ${stripTitleExtras(title)} audio`
  );
  const ranked = results
    .filter((result) => VIDEO_ID.test(result.id) && !exclude.has(result.id))
    .filter((result) => normalize(result.title).includes(wanted))
    // The artist has to appear somewhere: Topic channels are named after the artist,
    // other uploads usually put it in the title. Filters out soundalikes and covers.
    .filter(
      (result) =>
        !artistName ||
        normalize(`${result.channel} ${result.title}`).includes(artistName)
    )
    .filter(
      (result) =>
        !UNWANTED_VERSION.test(result.title) || UNWANTED_VERSION.test(title)
    )
    .map((result) => ({
      ...result,
      score:
        (/ - Topic$/.test(result.channel) ? 3 : 0) +
        (artistName && normalize(result.channel).includes(artistName) ? 2 : 0) +
        (/\baudio\b/i.test(result.title) ? 2 : 0) -
        (looksLikeMusicVideo(result.title) ? 2 : 0)
    }))
    .sort((a, b) => b.score - a.score);
  for (const candidate of ranked) {
    if ((await checkEmbed(candidate.id)) === "ok") {
      return {
        videoId: candidate.id,
        title: candidate.title,
        channel: candidate.channel
      };
    }
  }
  return null;
}

module.exports = {
  root,
  catalogPath,
  DIFFICULTIES,
  loadCatalog,
  saveCatalog,
  validateCatalog,
  entries,
  decadeOf,
  normalize,
  stripTitleExtras,
  primaryArtist,
  songKey,
  looksLikeMusicVideo,
  sleep,
  eachLimit,
  report,
  ytDlp,
  checkEmbed,
  searchYouTube,
  findVideo
};
