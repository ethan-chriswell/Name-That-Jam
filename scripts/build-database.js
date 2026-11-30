"use strict";

// Builds the SQLite catalog the server reads from data/songs.json.
//   node scripts/build-database.js [output path]   (default: data/songs.db)
// Runs automatically before npm start/dev/test and during the Docker build.

const fs = require("node:fs");
const path = require("node:path");
const Database = require("better-sqlite3");
const {
  root,
  loadCatalog,
  validateCatalog,
  entries
} = require("./lib/catalog");

const databasePath = path.resolve(
  process.argv[2] || path.join(root, "data", "songs.db")
);
const catalog = loadCatalog();
const problems = validateCatalog(catalog);
if (problems.length) {
  console.error(
    `data/songs.json has ${problems.length} problem(s):\n  ${problems.join("\n  ")}`
  );
  process.exit(1);
}

// Build into a temp file and swap it in, so a running server never sees a half-written catalog.
const temporaryPath = `${databasePath}.${process.pid}.tmp`;
fs.rmSync(temporaryPath, { force: true });
const database = new Database(temporaryPath);
database.exec(`
  CREATE TABLE songs (
    id INTEGER PRIMARY KEY,
    decade TEXT NOT NULL,
    title TEXT NOT NULL,
    artist TEXT NOT NULL,
    youtube_video_id TEXT NOT NULL,
    release_year INTEGER CHECK(release_year BETWEEN 1900 AND 2100),
    difficulty TEXT NOT NULL CHECK(difficulty IN ('easy', 'normal', 'hard')),
    start_seconds INTEGER CHECK(start_seconds >= 0),
    UNIQUE(decade, title, artist)
  );
  CREATE INDEX idx_songs_decade ON songs(decade);
`);
const insert = database.prepare(`
  INSERT INTO songs (decade, title, artist, youtube_video_id, release_year, difficulty, start_seconds)
  VALUES (@decade, @title, @artist, @videoId, @releaseYear, @difficulty, @startSeconds)
`);
database.transaction(() => {
  for (const { decade, song } of entries(catalog)) {
    insert.run({
      decade,
      title: song.title,
      artist: song.artist,
      videoId: song.videoId,
      releaseYear: song.releaseYear ?? null,
      difficulty: song.difficulty,
      startSeconds: song.startSeconds ?? null
    });
  }
})();
const { count, years } = database
  .prepare("SELECT COUNT(*) AS count, COUNT(release_year) AS years FROM songs")
  .get();
database.close();
fs.renameSync(temporaryPath, databasePath);
for (const suffix of ["-wal", "-shm"])
  fs.rmSync(`${databasePath}${suffix}`, { force: true });
console.log(
  `Built ${path.relative(root, databasePath)} with ${count} songs (${years} with release years).`
);
