"use strict";

// Pulls songs from Apple Music's public "most played" chart that aren't in the
// catalog yet, finds an embeddable YouTube upload for each, and adds them.
//   node scripts/discover-songs.js [--limit 10] [--dry-run]
// CHART_COUNTRY picks the chart (default "us"). Chart positions 1-50 are added as
// "easy", the rest as "normal". The weekly maintenance PR is where these get reviewed.

const {
  loadCatalog,
  saveCatalog,
  entries,
  decadeOf,
  songKey,
  stripTitleExtras,
  findVideo,
  sleep,
  report
} = require("./lib/catalog");

const args = process.argv.slice(2);
const limitIndex = args.indexOf("--limit");
const limit = limitIndex === -1 ? 10 : Number(args[limitIndex + 1]);
const dryRun = args.includes("--dry-run");
if (!Number.isInteger(limit) || limit < 0) {
  console.error("--limit must be a whole number");
  process.exit(1);
}
const country = (process.env.CHART_COUNTRY || "us").toLowerCase();
const FEED = `https://rss.marketingtools.apple.com/api/v2/${country}/music/most-played/100/songs.json`;
const OLDEST_YEAR = 1950;
// Holiday songs top the charts every winter but would come up in games all year.
const HOLIDAY =
  /christmas|xmas|holiday|santa|sleigh|jingle|reindeer|mistletoe|snow(?!b)|navidad|feliz|underneath the tree|winter wonderland|let it snow|silent night|frosty|rudolph|new year/i;

(async () => {
  let response;
  for (let attempt = 1; attempt <= 4; attempt++) {
    response = await fetch(FEED, { signal: AbortSignal.timeout(20000) }).catch(
      (error) => ({ ok: false, status: error.message })
    );
    if (response.ok || attempt === 4) break;
    await sleep(attempt * 5000);
  }
  if (!response.ok)
    throw new Error(`Chart feed returned HTTP ${response.status}`);
  const chart = (await response.json()).feed?.results || [];
  if (!chart.length) throw new Error("Chart feed was empty");

  const catalog = loadCatalog();
  const keys = new Set(
    entries(catalog).map(({ song }) => songKey(song.title, song.artist))
  );
  const videoIds = new Set(entries(catalog).map(({ song }) => song.videoId));
  const added = [],
    unresolved = [],
    seasonal = [];
  for (const [index, item] of chart.entries()) {
    if (added.length >= limit) break;
    const title = stripTitleExtras(item.name);
    const artist = item.artistName;
    const releaseYear = Number(String(item.releaseDate || "").slice(0, 4));
    if (
      !title ||
      !artist ||
      !Number.isInteger(releaseYear) ||
      releaseYear < OLDEST_YEAR
    )
      continue;
    if (keys.has(songKey(title, artist))) continue;
    if (
      HOLIDAY.test(
        `${item.name} ${item.genres?.map((genre) => genre.name).join(" ")}`
      )
    ) {
      seasonal.push(`${artist} — ${title}`);
      continue;
    }
    keys.add(songKey(title, artist));
    const label = `#${index + 1} ${artist} — ${title} (${releaseYear})`;
    let video = null;
    try {
      video = await findVideo(title, artist, { exclude: videoIds });
    } catch (error) {
      unresolved.push(`- ${label}: search failed — ${error.message}`);
      continue;
    }
    if (!video) {
      unresolved.push(`- ${label}: no embeddable audio upload found`);
      continue;
    }
    const song = {
      title,
      artist,
      videoId: video.videoId,
      releaseYear,
      difficulty: index < 50 ? "easy" : "normal"
    };
    const decade = decadeOf(releaseYear);
    if (!dryRun) (catalog[decade] ||= []).push(song);
    videoIds.add(video.videoId);
    added.push(
      `- ${decade} · ${artist} — ${title} · ${song.difficulty} · [\`${video.videoId}\`](https://youtu.be/${video.videoId}) "${video.title}" by ${video.channel}`
    );
    console.log(
      `${dryRun ? "would add" : "added"}  ${label} → ${video.videoId} (${video.channel})`
    );
  }
  if (!dryRun) saveCatalog(catalog);
  console.log(
    `\n${added.length} new song(s) from the ${country.toUpperCase()} chart; ${unresolved.length} unresolved; ${seasonal.length} holiday songs skipped.`
  );
  unresolved.forEach((line) => console.log(line));
  if (dryRun) return;
  if (added.length)
    report(
      `### New songs from the Apple Music ${country.toUpperCase()} chart\n\nCheck the titles, decades and difficulty, and that each link plays the right song.\n\n${added.join("\n")}`
    );
  if (unresolved.length)
    report(
      `### Chart songs skipped (no video found)\n\n${unresolved.join("\n")}`
    );
  if (seasonal.length) {
    report(
      `<details><summary>${seasonal.length} holiday songs on the chart were skipped</summary>\n\n${seasonal.map((line) => `- ${line}`).join("\n")}\n\n</details>`
    );
  }
})().catch((error) => {
  console.error(error.message);
  report(`### ⚠️ Song discovery failed\n\n${error.message}`);
  process.exitCode = 1;
});
