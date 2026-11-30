"use strict";

// Looks up first-release years on MusicBrainz for songs that don't have one yet.
// Unresolved songs are listed (and retried on the next run); they just can't be
// used in release-year mode.

const {
  loadCatalog,
  saveCatalog,
  entries,
  normalize,
  sleep,
  report
} = require("./lib/catalog");

const catalog = loadCatalog();
const pending = entries(catalog).filter(
  ({ song }) => !Number.isInteger(song.releaseYear)
);
const batchSize = Math.max(1, Number(process.env.YEAR_BATCH_SIZE || 10));

const escapeQuery = (value) =>
  String(value).replace(/[+\-&|!(){}\[\]^"~*?:\\/]/g, "\\$&");

async function enrichBatch(batch) {
  const query = batch
    .map(
      ({ song }) =>
        `(recording:"${escapeQuery(song.title)}" AND artist:"${escapeQuery(song.artist)}")`
    )
    .join(" OR ");
  const url = new URL("https://musicbrainz.org/ws/2/recording");
  url.searchParams.set("query", query);
  url.searchParams.set("fmt", "json");
  url.searchParams.set("limit", "100");
  let response;
  for (let attempt = 1; attempt <= 5; attempt++) {
    response = await fetch(url, {
      headers: { "User-Agent": "NameThatJam/2.0 (music trivia catalog)" }
    });
    if (response.ok) break;
    if (![429, 502, 503, 504].includes(response.status) || attempt === 5) {
      if (batch.length > 1) {
        const middle = Math.ceil(batch.length / 2);
        await enrichBatch(batch.slice(0, middle));
        await sleep(1100);
        await enrichBatch(batch.slice(middle));
        return;
      }
      console.warn(
        `\nSkipping unavailable lookup: ${batch[0].song.artist} — ${batch[0].song.title}`
      );
      return;
    }
    await sleep(attempt * 2000);
  }
  const { recordings = [] } = await response.json();
  for (const entry of batch) {
    const title = normalize(entry.song.title);
    const decadeStart = Number(entry.decade.slice(0, 4));
    const expectedArtist = normalize(
      entry.song.artist.replace(/\b(ft\.?|feat\.?).*$/i, "")
    );
    // Earliest matching release: later dates are usually compilations, live albums or reissues.
    const candidates = recordings
      .filter((recording) => {
        const year = Number(
          String(recording["first-release-date"] || "").slice(0, 4)
        );
        const credited = normalize(
          (recording["artist-credit"] || [])
            .map((item) => item.name || item.artist?.name)
            .join(" ")
        );
        return (
          normalize(recording.title) === title &&
          credited.includes(expectedArtist) &&
          year >= decadeStart - 1 &&
          year <= decadeStart + 9
        );
      })
      .sort((a, b) =>
        a["first-release-date"].localeCompare(b["first-release-date"])
      );
    if (candidates[0])
      entry.song.releaseYear = Number(
        candidates[0]["first-release-date"].slice(0, 4)
      );
  }
}

(async () => {
  for (let index = 0; index < pending.length; index += batchSize) {
    await enrichBatch(pending.slice(index, index + batchSize));
    saveCatalog(catalog);
    process.stdout.write(
      `\rChecked ${Math.min(index + batchSize, pending.length)} / ${pending.length}`
    );
    if (index + batchSize < pending.length) await sleep(1100);
  }
  saveCatalog(catalog);
  const resolved = pending.filter(({ song }) =>
    Number.isInteger(song.releaseYear)
  );
  const unresolved = pending.filter(
    ({ song }) => !Number.isInteger(song.releaseYear)
  );
  console.log(
    `\nResolved ${resolved.length}; unresolved ${unresolved.length}.`
  );
  unresolved.forEach(({ decade, song }) =>
    console.log(`${decade}: ${song.artist} — ${song.title}`)
  );
  if (resolved.length) {
    report(
      `### Release years found on MusicBrainz\n\n${resolved
        .map(
          ({ decade, song }) =>
            `- ${decade} · ${song.artist} — ${song.title}: **${song.releaseYear}**`
        )
        .join("\n")}`
    );
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
