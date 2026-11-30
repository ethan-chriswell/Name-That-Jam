"use strict";

// Adds a hand-picked batch of songs to data/songs.json.
//   node scripts/add-songs.js my-batch.json
//
// The batch file is a JSON list; only title and artist are required:
//   [{ "title": "Venus", "artist": "Frankie Avalon", "releaseYear": 1959, "difficulty": "easy",
//      "videoId": "gkQjIpeCl8U", "decade": "1950s", "startSeconds": 30 }]
// decade defaults from releaseYear, difficulty defaults to "normal", and a missing videoId
// is looked up on YouTube. Songs already in the catalog are skipped, so a batch can be
// re-run after fixing problems. The batch file is scratch input — don't commit it.

const fs = require("node:fs");
const path = require("node:path");
const {
  DIFFICULTIES,
  loadCatalog,
  saveCatalog,
  validateCatalog,
  entries,
  decadeOf,
  songKey,
  checkEmbed,
  findVideo
} = require("./lib/catalog");

const batchPath = process.argv[2];
if (!batchPath) {
  console.error("Usage: node scripts/add-songs.js <batch.json>");
  process.exit(1);
}
const batch = JSON.parse(fs.readFileSync(path.resolve(batchPath), "utf8"));
if (!Array.isArray(batch)) {
  console.error("The batch file must contain a JSON list of songs.");
  process.exit(1);
}

(async () => {
  const catalog = loadCatalog();
  const keys = new Set(
    entries(catalog).map(({ song }) => songKey(song.title, song.artist))
  );
  const videoIds = new Set(entries(catalog).map(({ song }) => song.videoId));
  const failures = [];
  let added = 0;
  for (const item of batch) {
    const label = `${item.artist} — ${item.title}`;
    if (!item.title || !item.artist) {
      failures.push(`${label}: title and artist are required`);
      continue;
    }
    if (keys.has(songKey(item.title, item.artist))) {
      console.log(`skip     ${label} (already in catalog)`);
      continue;
    }
    const decade =
      item.decade ||
      (Number.isInteger(item.releaseYear) ? decadeOf(item.releaseYear) : null);
    if (!decade) {
      failures.push(`${label}: needs releaseYear or decade`);
      continue;
    }
    const difficulty = item.difficulty || "normal";
    if (!DIFFICULTIES.includes(difficulty)) {
      failures.push(`${label}: difficulty must be ${DIFFICULTIES.join("/")}`);
      continue;
    }
    let videoId = item.videoId;
    if (videoId) {
      const status = await checkEmbed(videoId);
      if (status !== "ok" && status !== "unknown") {
        failures.push(`${label}: video ${videoId} is ${status}`);
        continue;
      }
    } else {
      try {
        videoId = (
          await findVideo(item.title, item.artist, { exclude: videoIds })
        )?.videoId;
      } catch (error) {
        failures.push(`${label}: ${error.message}`);
        continue;
      }
      if (!videoId) {
        failures.push(
          `${label}: no embeddable YouTube upload found; add a videoId by hand`
        );
        continue;
      }
    }
    if (videoIds.has(videoId)) {
      failures.push(
        `${label}: video ${videoId} is already used by another song`
      );
      continue;
    }
    const song = {
      title: item.title,
      artist: item.artist,
      videoId,
      releaseYear: item.releaseYear,
      difficulty,
      startSeconds: item.startSeconds
    };
    (catalog[decade] ||= []).push(song);
    const problems = validateCatalog(catalog);
    if (problems.length) {
      catalog[decade].pop();
      failures.push(...problems);
      continue;
    }
    keys.add(songKey(song.title, song.artist));
    videoIds.add(videoId);
    saveCatalog(catalog);
    added += 1;
    console.log(`added    ${decade} ${label} (${videoId})`);
  }
  console.log(
    `\nAdded ${added} song(s). Run npm run db:build to update the database.`
  );
  if (failures.length) {
    console.error(
      `\n${failures.length} song(s) not added:\n  ${failures.join("\n  ")}`
    );
    process.exitCode = 1;
  }
})();
