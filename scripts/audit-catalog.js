"use strict";

// Deep check of every catalog video with yt-dlp (run locally — YouTube's bot check
// usually blocks it on CI). Flags unplayable videos and music videos whose intros
// mean the song isn't playing at the default 20-second start.
//
//   node scripts/audit-catalog.js              audit (resumable; cached in data/catalog-audit.json)
//   node scripts/audit-catalog.js --refresh    re-check videos even if already cached
//   node scripts/audit-catalog.js --apply      also rewrite data/songs.json: flagged music videos
//       are swapped for an embeddable audio upload when one matches; otherwise they get a
//       start offset from YouTube's "most replayed" heatmap
//   Review `git diff data/songs.json`, then run `npm run db:build`.
//
// Anything after `--` is passed to yt-dlp, e.g. `-- --cookies-from-browser chrome` if
// YouTube asks yt-dlp to "confirm you're not a bot". Rate-limited lookups are never
// cached; the run stops early and picks up where it left off next time.

const fs = require("node:fs");
const path = require("node:path");
const {
  root,
  loadCatalog,
  saveCatalog,
  entries,
  looksLikeMusicVideo,
  ytDlp,
  findVideo,
  eachLimit
} = require("./lib/catalog");

const auditPath = path.join(root, "data", "catalog-audit.json");
const separator = process.argv.indexOf("--");
const args = new Set(
  process.argv.slice(2, separator === -1 ? undefined : separator)
);
const ytDlpExtraArgs =
  separator === -1 ? [] : process.argv.slice(separator + 1);
const DEFAULT_START_SECONDS = 20;
const LONG_VIDEO_SECONDS = 6 * 60;
const MAX_RATE_LIMITED = 3;
const RATE_LIMITED = /not a bot|HTTP Error 429|too many requests|rate.?limit/i;

const catalog = loadCatalog();
const audit = fs.existsSync(auditPath)
  ? JSON.parse(fs.readFileSync(auditPath, "utf8"))
  : {};
// Rate-limit errors say nothing about the video; drop any cached by older runs.
for (const [videoId, result] of Object.entries(audit)) {
  if (RATE_LIMITED.test(result.error || "")) delete audit[videoId];
}
const saveAudit = () =>
  fs.writeFileSync(auditPath, `${JSON.stringify(audit, null, 2)}\n`);

// Start a few seconds before the most-replayed segment (usually the hook or chorus),
// ignoring the very start and the outro.
function peakStart(info) {
  const segments = (info.heatmap || []).filter(
    (segment) =>
      segment.start_time >= 10 &&
      segment.end_time <= (info.duration || Infinity) - 30
  );
  if (!segments.length) return null;
  const peak = segments.reduce((best, segment) =>
    segment.value > best.value ? segment : best
  );
  return Math.max(0, Math.round(peak.start_time) - 3);
}

async function inspect(videoId) {
  const { data, error } = await ytDlp([
    "--skip-download",
    "--dump-json",
    ...ytDlpExtraArgs,
    `https://www.youtube.com/watch?v=${videoId}`
  ]);
  const checkedAt = new Date().toISOString();
  if (error) return { checkedAt, error, rateLimited: RATE_LIMITED.test(error) };
  return {
    checkedAt,
    title: data.title,
    channel: data.channel,
    duration: data.duration,
    availability: data.availability,
    playableInEmbed: data.playable_in_embed,
    ageLimit: data.age_limit,
    peakStart: peakStart(data)
  };
}

function problems(result) {
  if (!result) return [];
  if (result.error)
    return [
      `unavailable: ${result.error.replace(/^ERROR: \[youtube\] \S+ /, "")}`
    ];
  const found = [];
  if (!["public", "unlisted"].includes(result.availability))
    found.push(`availability: ${result.availability}`);
  if (result.playableInEmbed === false) found.push("embedding disabled");
  if (result.ageLimit >= 18) found.push("age-restricted (cannot embed)");
  if (looksLikeMusicVideo(result.title || "")) found.push("music video");
  if (result.duration > LONG_VIDEO_SECONDS)
    found.push(`long video (${Math.round(result.duration / 60)} min)`);
  return found;
}

async function main() {
  const all = entries(catalog);
  const pending = [...new Set(all.map(({ song }) => song.videoId))].filter(
    (videoId) => args.has("--refresh") || !audit[videoId]
  );
  console.log(`Checking ${pending.length} of ${all.length} videos…`);
  let done = 0,
    rateLimitedInARow = 0,
    stopped = false;
  await eachLimit(
    pending,
    2,
    async (videoId) => {
      const result = await inspect(videoId);
      if (result.rateLimited) {
        if (++rateLimitedInARow >= MAX_RATE_LIMITED) stopped = true;
        return;
      }
      rateLimitedInARow = 0;
      audit[videoId] = result;
      if (++done % 10 === 0) {
        saveAudit();
        console.log(`  ${done}/${pending.length}`);
      }
    },
    { pauseMs: 1500, shouldStop: () => stopped }
  );
  saveAudit();
  if (stopped) {
    console.error(
      `\nYouTube is rate-limiting yt-dlp ("confirm you're not a bot"). Progress is saved: ${done} checked.` +
        "\nWait a while and rerun, or pass browser cookies: npm run catalog:audit -- -- --cookies-from-browser chrome"
    );
    process.exit(2);
  }

  const flagged = all
    .map((entry) => ({ ...entry, issues: problems(audit[entry.song.videoId]) }))
    .filter((entry) => entry.issues.length);
  console.log(`\n${flagged.length} flagged songs:`);
  for (const { decade, song, issues } of flagged) {
    console.log(
      `  ${decade}  ${song.artist} — ${song.title} (${song.videoId}): ${issues.join("; ")}`
    );
  }
  if (!args.has("--apply")) {
    if (flagged.length)
      console.log(
        "\nRun again with --apply to swap in audio uploads / set start offsets, then review the diff."
      );
    return;
  }

  console.log("\nLooking for replacement audio uploads…");
  const usedIds = new Set(all.map(({ song }) => song.videoId));
  const unresolved = [];
  for (const { decade, song, issues } of flagged) {
    const label = `${decade}  ${song.artist} — ${song.title}`;
    let replacement = null;
    try {
      replacement = await findVideo(song.title, song.artist, {
        exclude: usedIds
      });
    } catch (error) {
      console.warn(`  search failed for ${label}: ${error.message}`);
    }
    if (replacement) {
      usedIds.add(replacement.videoId);
      song.videoId = replacement.videoId;
      delete song.startSeconds;
      console.log(
        `  swapped  ${label} → ${replacement.videoId} (${replacement.channel})`
      );
      continue;
    }
    const start = audit[song.videoId]?.peakStart ?? null;
    const playable = issues.every(
      (issue) => issue === "music video" || issue.startsWith("long video")
    );
    if (playable && start !== null && start !== DEFAULT_START_SECONDS) {
      song.startSeconds = start;
      console.log(`  start    ${label} → ${start}s (most-replayed segment)`);
      continue;
    }
    unresolved.push(`${label}: ${issues.join("; ")}`);
  }
  saveCatalog(catalog);
  if (unresolved.length) {
    console.log(
      `\n${unresolved.length} songs need a manual fix (replace the videoId or remove the song):`
    );
    unresolved.forEach((line) => console.log(`  ${line}`));
  }
  console.log(
    "\nUpdated data/songs.json — review `git diff data/songs.json`, then run `npm run db:build`."
  );
}

main().catch((error) => {
  saveAudit();
  console.error(error);
  process.exit(1);
});
