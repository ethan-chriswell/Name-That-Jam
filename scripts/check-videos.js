"use strict";

// Quick health check of every catalog video via YouTube oEmbed (no API key, CI-friendly).
//   node scripts/check-videos.js          report removed/private/non-embeddable videos
//   node scripts/check-videos.js --fix    also replace them with another embeddable upload,
//                                         or drop the song when no replacement exists

const {
  loadCatalog,
  saveCatalog,
  entries,
  checkEmbed,
  findVideo,
  eachLimit,
  report
} = require("./lib/catalog");

// If a large share of the catalog suddenly looks broken, YouTube is probably
// misbehaving rather than the videos; refuse to touch anything.
const MAX_BROKEN_SHARE = 0.1;
const fix = process.argv.includes("--fix");

(async () => {
  const catalog = loadCatalog();
  const all = entries(catalog);
  const statuses = new Map();
  await eachLimit(
    [...new Set(all.map(({ song }) => song.videoId))],
    4,
    async (videoId) => {
      statuses.set(videoId, await checkEmbed(videoId));
    },
    { pauseMs: 200 }
  );

  const broken = all.filter(
    ({ song }) => !["ok", "unknown"].includes(statuses.get(song.videoId))
  );
  const unknown = all.filter(
    ({ song }) => statuses.get(song.videoId) === "unknown"
  ).length;
  console.log(
    `Checked ${all.length} songs: ${broken.length} broken, ${unknown} could not be checked.`
  );
  broken.forEach(({ decade, song }) =>
    console.log(
      `  ${decade} ${song.artist} — ${song.title} (${song.videoId}): ${statuses.get(song.videoId)}`
    )
  );
  if (!fix || !broken.length) return;
  if (broken.length > all.length * MAX_BROKEN_SHARE) {
    const message =
      `${broken.length} of ${all.length} videos look broken — more than ${MAX_BROKEN_SHARE * 100}%, ` +
      "which suggests a YouTube problem rather than the catalog. No changes made.";
    console.error(message);
    report(`### ⚠️ Video check skipped\n\n${message}`);
    process.exitCode = 1;
    return;
  }

  const usedIds = new Set(all.map(({ song }) => song.videoId));
  const replaced = [],
    removed = [],
    kept = [];
  for (const { decade, song } of broken) {
    const label = `${decade} · ${song.artist} — ${song.title}`;
    const reason = statuses.get(song.videoId);
    let replacement;
    try {
      replacement = await findVideo(song.title, song.artist, {
        exclude: usedIds
      });
    } catch (error) {
      // Couldn't search (rate limit, missing key): leave it for next time.
      kept.push(
        `- ${label} (\`${song.videoId}\`, ${reason}) — search failed: ${error.message}`
      );
      continue;
    }
    if (replacement) {
      replaced.push(
        `- ${label}: \`${song.videoId}\` (${reason}) → [\`${replacement.videoId}\`](https://youtu.be/${replacement.videoId}) "${replacement.title}" by ${replacement.channel}`
      );
      usedIds.add(replacement.videoId);
      song.videoId = replacement.videoId;
      delete song.startSeconds;
    } else {
      removed.push(`- ${label} (\`${song.videoId}\`, ${reason})`);
      catalog[decade] = catalog[decade].filter((other) => other !== song);
    }
  }
  saveCatalog(catalog);
  console.log(
    `Replaced ${replaced.length}, removed ${removed.length}, left ${kept.length} for next time.`
  );
  if (replaced.length)
    report(
      `### Broken videos replaced\n\nPlease spot-check these play the right song.\n\n${replaced.join("\n")}`
    );
  if (removed.length)
    report(
      `### Songs removed (video gone, no replacement found)\n\n${removed.join("\n")}`
    );
  if (kept.length)
    report(`### Broken videos not yet fixed\n\n${kept.join("\n")}`);
})();
