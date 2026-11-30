"use strict";

const crypto = require("node:crypto");
const express = require("express");
const http = require("node:http");
const path = require("node:path");
const { Server } = require("socket.io");
const QRCode = require("qrcode");
const { listDecades, getSongsByDecades } = require("./database");

const PORT = Number(process.env.PORT || 8080);
const app = express();
const server = http.createServer(app);
const io = new Server(server);
const rooms = new Map();

const DECADES = listDecades();

// Mutable so tests can shorten the waits.
const TIMING = {
  countdownMs: 3000,
  revealMs: 6000,
  // Backstop for when the host's browser never reports that the clip started.
  loadingTimeoutMs: 20000,
  // How long a room survives its host disconnecting (sleeping laptop, reload).
  hostGraceMs: 2 * 60 * 1000,
  // How long a disconnected player keeps their seat in the lobby.
  lobbyGraceMs: 2 * 60 * 1000
};

const DEFAULT_START_SECONDS = 20;
const RESERVE_SONGS = 5;
// Songs any room played recently are drawn less often, recovering linearly to normal
// odds over a few hours. Songs this room already heard always rank below fresh ones.
const GLOBAL_REPEAT_WEIGHT = 0.1;
const GLOBAL_RECOVERY_MS = 6 * 60 * 60 * 1000;
// YouTube player errors meaning the video can never play embedded:
// 100 removed/private, 101 and 150 embedding disabled.
const PERMANENT_YOUTUBE_ERRORS = [100, 101, 150];

// A video that fails is always dropped from the room it failed in. It's dropped
// everywhere (until restart) only once it has failed in this many rooms, so one
// host whose network or browser blocks embeds can't empty the catalog for others.
const GLOBAL_BLOCK_AFTER_ROOMS = 2;
// After this many failed clips in a row, stop auto-skipping and tell the host.
const MAX_CONSECUTIVE_FAILURES = 8;

// videoId -> Set of room codes where YouTube refused to play it.
const videoFailures = new Map();
// songId -> timestamp it was last played in any room.
const recentPlays = new Map();

function code() {
  let value;
  do value = String(Math.floor(100000 + Math.random() * 900000));
  while (rooms.has(value));
  return value;
}

function newId() {
  return crypto.randomUUID();
}

function shuffle(items) {
  const copy = items.slice();
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function cleanName(value) {
  return (
    String(value || "Player")
      .trim()
      .replace(/\s+/g, " ")
      .slice(0, 24) || "Player"
  );
}

function normalizeAnswer(value) {
  return String(value || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\b(the|a|an)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function editDistance(a, b) {
  const previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = previous[0];
    previous[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = previous[j];
      previous[j] = Math.min(
        previous[j] + 1,
        previous[j - 1] + 1,
        diagonal + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
      diagonal = above;
    }
  }
  return previous[b.length];
}

function textMatches(value, candidate) {
  const guess = normalizeAnswer(value);
  if (guess.length < 2) return false;
  const expected = normalizeAnswer(candidate);
  const tolerance = expected.length >= 12 ? 2 : expected.length >= 6 ? 1 : 0;
  return guess === expected || editDistance(guess, expected) <= tolerance;
}

function typedAnswerMatches(value, song) {
  return [song.title, song.artist].some((candidate) =>
    textMatches(value, candidate)
  );
}

function recencyWeight(song, { recent = new Map(), now = Date.now() } = {}) {
  const lastPlayed = recent.get(song.id);
  if (lastPlayed === undefined) return 1;
  const recovered = Math.min(
    1,
    Math.max(0, (now - lastPlayed) / GLOBAL_RECOVERY_MS)
  );
  return GLOBAL_REPEAT_WEIGHT + (1 - GLOBAL_REPEAT_WEIGHT) * recovered;
}

// Weighted random sample without replacement (Efraimidis–Spirakis): a higher
// weight means a better chance of being picked.
function weightedSample(items, count, weightOf) {
  return items
    .map((item) => ({ item, key: Math.random() ** (1 / weightOf(item)) }))
    .sort((a, b) => b.key - a.key)
    .slice(0, count)
    .map((entry) => entry.item);
}

function isBlocked(videoId, roomFailed = new Set()) {
  return (
    roomFailed.has(videoId) ||
    (videoFailures.get(videoId)?.size || 0) >= GLOBAL_BLOCK_AFTER_ROOMS
  );
}

function withChoices(song, pool) {
  const distractors = shuffle(
    pool.filter((other) => other.title !== song.title)
  ).slice(0, 3);
  return {
    ...song,
    choices: shuffle([song, ...distractors]).map(
      (item) => `${item.title} — ${item.artist}`
    )
  };
}

function makeQueue(settings, history = {}) {
  const pool = getSongsByDecades(settings.decades)
    .filter(
      (song) => settings.mode !== "year" || Number.isInteger(song.releaseYear)
    )
    .filter((song) => !isBlocked(song.videoId, history.roomFailed));
  const target = Math.min(settings.rounds, pool.length);
  const wanted = Math.min(target + RESERVE_SONGS, pool.length);
  const tierOrder = {
    easy: ["easy", "normal", "hard"],
    normal: ["normal", "easy", "hard"],
    hard: ["hard", "normal", "easy"]
  }[settings.difficulty];
  const weightOf = (song) => recencyWeight(song, history);
  const heard = (song) => Boolean(history.roomPlayed?.has(song.id));
  const selected = [];
  // Songs this room hasn't heard come first, from every tier in fallback order;
  // repeats only fill in after that, favoring the least recently played.
  for (const wantHeard of [false, true]) {
    for (const tier of tierOrder) {
      const remaining = wanted - selected.length;
      if (!remaining) break;
      const candidates = pool.filter(
        (song) => song.difficulty === tier && heard(song) === wantHeard
      );
      selected.push(...weightedSample(candidates, remaining, weightOf));
    }
  }
  return {
    queue: shuffle(selected.slice(0, target)).map((song) =>
      withChoices(song, pool)
    ),
    reserve: selected.slice(target),
    pool
  };
}

function buildSettings(raw) {
  const decades = Array.isArray(raw?.decades)
    ? raw.decades.filter((d) => DECADES.includes(d))
    : [];
  const difficulty = ["easy", "normal", "hard"].includes(raw?.difficulty)
    ? raw.difficulty
    : "normal";
  return {
    decades: decades.length ? decades : DECADES,
    rounds: [5, 10, 15].includes(Number(raw?.rounds)) ? Number(raw.rounds) : 10,
    seconds: { easy: 45, normal: 30, hard: 20 }[difficulty],
    difficulty,
    mode: ["type", "year"].includes(raw?.mode) ? raw.mode : "mc"
  };
}

function publicState(room, viewerId) {
  const song = room.queue[room.round] || null;
  const isHost = viewerId === room.host.id;
  const viewer = room.players.get(viewerId);
  const reveal = room.phase === "reveal" || room.phase === "finished";
  return {
    code: room.code,
    phase: room.phase,
    isHost,
    playerId: viewer?.id || null,
    hostConnected: room.host.connected,
    round: room.round + 1,
    totalRounds: room.queue.length || room.settings.rounds,
    decade: song?.decade || null,
    videoId: isHost ? song?.videoId || null : null,
    startSeconds:
      isHost && song ? (song.startSeconds ?? DEFAULT_START_SECONDS) : null,
    playbackAttempt: isHost ? room.playbackAttempt : null,
    playbackStalled: isHost ? room.playbackStalled : false,
    choices: isHost || room.settings.mode !== "mc" ? [] : song?.choices || [],
    answer:
      reveal && song
        ? {
            title: song.title,
            artist: song.artist,
            releaseYear: song.releaseYear
          }
        : null,
    answered: Boolean(viewer?.answer),
    deadline: ["question", "countdown", "reveal"].includes(room.phase)
      ? room.deadline
      : null,
    players: [...room.players.values()]
      .map(({ id, name, score, answer, connected }) => ({
        id,
        name,
        score,
        connected,
        answered: Boolean(answer),
        roundPoints: reveal ? answer?.points || 0 : null,
        roundCorrect: reveal ? Boolean(answer?.correct) : null,
        roundArtistBonus: reveal ? Boolean(answer?.artistBonus) : null,
        roundYearBonus: reveal ? Boolean(answer?.yearBonus) : null
      }))
      .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name)),
    settings: room.settings
  };
}

function broadcast(room) {
  io.to(room.code)
    .fetchSockets()
    .then((sockets) => {
      sockets.forEach((socket) =>
        socket.emit("state", publicState(room, socket.data.memberId))
      );
    });
}

function finishGame(room) {
  clearTimeout(room.timer);
  room.timer = null;
  room.phase = "finished";
  room.deadline = null;
  broadcast(room);
}

function closeRoom(room) {
  clearTimeout(room.timer);
  clearTimeout(room.host.timer);
  room.players.forEach((player) => clearTimeout(player.timer));
  io.to(room.code).emit("room-closed");
  io.in(room.code).socketsLeave(room.code);
  rooms.delete(room.code);
}

function revealRound(room) {
  clearTimeout(room.timer);
  if (room.phase !== "question") return;
  room.players.forEach((player) => {
    if (player.answer?.points > 0 && !player.answer.scored) {
      player.score += player.answer.points;
      player.answer.scored = true;
    }
  });
  room.phase = "reveal";
  room.deadline = Date.now() + TIMING.revealMs;
  room.timer = setTimeout(() => advanceRound(room), TIMING.revealMs);
  broadcast(room);
}

function advanceRound(room) {
  clearTimeout(room.timer);
  if (room.phase !== "reveal") return;
  if (room.round + 1 >= room.queue.length) return finishGame(room);
  room.round += 1;
  room.players.forEach((player) => {
    player.answer = null;
  });
  beginCountdown(room);
}

function beginQuestion(room) {
  if (room.phase !== "loading") return;
  clearTimeout(room.timer);
  const song = room.queue[room.round];
  room.consecutiveFailures = 0;
  room.playbackStalled = false;
  room.playedSongIds.add(song.id);
  recentPlays.set(song.id, Date.now());
  room.phase = "question";
  room.deadline = Date.now() + room.settings.seconds * 1000;
  room.timer = setTimeout(() => {
    if (room.phase === "question") revealRound(room);
  }, room.settings.seconds * 1000);
  broadcast(room);
}

function armLoadingWatchdog(room) {
  clearTimeout(room.timer);
  room.timer = null;
  // With no host there is no audio; wait for them instead of burning through songs.
  if (room.phase !== "loading" || !room.host.connected || room.playbackStalled)
    return;
  const attempt = room.playbackAttempt;
  room.timer = setTimeout(() => {
    if (room.phase === "loading" && room.playbackAttempt === attempt) {
      replaceCurrentSong(room, "clip never started", { automatic: true });
    }
  }, TIMING.loadingTimeoutMs);
}

function beginLoading(room) {
  room.phase = "loading";
  room.deadline = null;
  room.playbackAttempt += 1;
  armLoadingWatchdog(room);
  broadcast(room);
}

function beginCountdown(room) {
  clearTimeout(room.timer);
  room.phase = "countdown";
  room.deadline = Date.now() + TIMING.countdownMs;
  room.timer = setTimeout(() => beginLoading(room), TIMING.countdownMs);
  broadcast(room);
}

function pickReplacement(room) {
  const queued = new Set(room.queue.map((song) => song.id));
  const usable = (song) =>
    !queued.has(song.id) && !isBlocked(song.videoId, room.failedVideoIds);
  while (room.reserve.length) {
    const candidate = room.reserve.shift();
    if (usable(candidate)) return candidate;
  }
  // Reserves used up: fall back to anything else in the pool, fresh songs first.
  const candidates = room.pool.filter(
    (song) => usable(song) && !room.playedSongIds.has(song.id)
  );
  const fallback = candidates.length ? candidates : room.pool.filter(usable);
  return (
    weightedSample(fallback, 1, (song) =>
      recencyWeight(song, { recent: recentPlays })
    )[0] || null
  );
}

// Swap the current round's song for another one (or drop the round if nothing is
// left) and try loading again. Used for broken videos, stalls, and host skips.
function replaceCurrentSong(
  room,
  reason,
  { failed = false, automatic = false } = {}
) {
  const current = room.queue[room.round];
  if (!current) return;
  console.warn(
    `Room ${room.code}: replacing ${current.artist} — ${current.title} (${current.videoId}): ${reason}`
  );
  if (failed) {
    room.failedVideoIds.add(current.videoId);
    if (!videoFailures.has(current.videoId))
      videoFailures.set(current.videoId, new Set());
    videoFailures.get(current.videoId).add(room.code);
  }
  clearTimeout(room.timer);
  room.players.forEach((player) => {
    player.answer = null;
  });
  room.consecutiveFailures = automatic ? room.consecutiveFailures + 1 : 0;
  room.playbackStalled = room.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES;
  if (room.playbackStalled) {
    console.warn(
      `Room ${room.code}: ${room.consecutiveFailures} clips failed in a row; waiting for the host.`
    );
  }
  const replacement = pickReplacement(room);
  if (replacement) {
    room.queue[room.round] = withChoices(replacement, room.pool);
  } else {
    room.queue.splice(room.round, 1);
    if (room.round >= room.queue.length) return finishGame(room);
  }
  beginLoading(room);
}

function makePlayer(name) {
  return {
    id: newId(),
    token: newId(),
    name: cleanName(name),
    score: 0,
    answer: null,
    socketId: null,
    connected: false,
    timer: null
  };
}

function scheduleLobbyRemoval(room, player) {
  clearTimeout(player.timer);
  player.timer = setTimeout(() => {
    if (player.connected || room.phase !== "lobby") return;
    room.players.delete(player.id);
    broadcast(room);
  }, TIMING.lobbyGraceMs);
}

function memberContext(socket) {
  const room = rooms.get(socket.data.roomCode);
  if (!room) return {};
  const memberId = socket.data.memberId;
  const isHost = room.host.id === memberId && room.host.socketId === socket.id;
  const player = room.players.get(memberId);
  return {
    room,
    isHost,
    player: player && player.socketId === socket.id ? player : null
  };
}

// Mark this socket's seat as away. Players keep their score; the host keeps the
// room alive for a grace period.
function handleDeparture(socket) {
  const { room, isHost, player } = memberContext(socket);
  socket.data.roomCode = null;
  socket.data.memberId = null;
  if (!room) return;
  socket.leave(room.code);
  if (isHost) {
    room.host.connected = false;
    room.host.socketId = null;
    clearTimeout(room.host.timer);
    room.host.timer = setTimeout(() => closeRoom(room), TIMING.hostGraceMs);
    if (room.phase === "loading") armLoadingWatchdog(room);
    broadcast(room);
  } else if (player) {
    player.connected = false;
    player.socketId = null;
    if (room.phase === "lobby") scheduleLobbyRemoval(room, player);
    broadcast(room);
  }
}

function attach(socket, room, member) {
  if (
    socket.data.roomCode &&
    (socket.data.roomCode !== room.code || socket.data.memberId !== member.id)
  ) {
    handleDeparture(socket);
  }
  if (member.socketId && member.socketId !== socket.id) {
    // Same seat opened in another tab or a stale connection: the newest one wins.
    const previous = io.sockets.sockets.get(member.socketId);
    if (previous) {
      previous.leave(room.code);
      previous.data.roomCode = null;
      previous.data.memberId = null;
      previous.emit("session-replaced");
    }
  }
  member.socketId = socket.id;
  member.connected = true;
  clearTimeout(member.timer);
  member.timer = null;
  socket.join(room.code);
  socket.data.roomCode = room.code;
  socket.data.memberId = member.id;
}

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));
app.get("/healthz", (_req, res) => res.type("text").send("ok\n"));
app.get("/api/decades", (_req, res) => res.json(DECADES));
app.get("/api/rooms/:code/qr", async (req, res) => {
  const room = rooms.get(req.params.code);
  if (!room) return res.status(404).end();
  const joinUrl = `${req.protocol}://${req.get("host")}/?room=${room.code}`;
  res
    .type("image/svg+xml")
    .send(
      await QRCode.toString(joinUrl, { type: "svg", margin: 1, width: 260 })
    );
});

io.on("connection", (socket) => {
  const reply = (callback) =>
    typeof callback === "function" ? callback : () => {};

  socket.on("create-room", (raw, callback) => {
    const settings = buildSettings(raw);
    const roomCode = code();
    const host = {
      id: newId(),
      token: newId(),
      socketId: null,
      connected: false,
      timer: null
    };
    const room = {
      code: roomCode,
      host,
      phase: "lobby",
      round: 0,
      settings,
      queue: [],
      reserve: [],
      pool: [],
      playedSongIds: new Set(),
      failedVideoIds: new Set(),
      playbackAttempt: 0,
      consecutiveFailures: 0,
      playbackStalled: false,
      players: new Map(),
      deadline: null,
      timer: null,
      createdAt: Date.now()
    };
    rooms.set(roomCode, room);
    attach(socket, room, host);
    reply(callback)({ ok: true, code: roomCode, token: host.token });
    broadcast(room);
  });

  socket.on("join-room", (raw, callback) => {
    const roomCode = String(raw?.code || "").replace(/\D/g, "");
    const room = rooms.get(roomCode);
    if (!room)
      return reply(callback)({ ok: false, error: "That room does not exist." });
    const name = cleanName(raw?.name);
    // Someone who lost their saved session (cleared storage, new browser) can take
    // back a disconnected seat by joining with the same name.
    const awaySeat = [...room.players.values()].find(
      (player) =>
        !player.connected && player.name.toLowerCase() === name.toLowerCase()
    );
    const player = awaySeat || makePlayer(name);
    room.players.set(player.id, player);
    attach(socket, room, player);
    reply(callback)({ ok: true, code: roomCode, token: player.token });
    broadcast(room);
  });

  socket.on("resume", (raw, callback) => {
    const room = rooms.get(String(raw?.code || ""));
    const token = String(raw?.token || "");
    if (!room || !token)
      return reply(callback)({ ok: false, error: "That room has ended." });
    if (token === room.host.token) {
      attach(socket, room, room.host);
      // Bump the attempt so the host's page restarts the clip after reconnecting.
      if (room.phase === "loading") {
        room.playbackAttempt += 1;
        armLoadingWatchdog(room);
      }
      reply(callback)({ ok: true, role: "host" });
      return broadcast(room);
    }
    const player = [...room.players.values()].find(
      (candidate) => candidate.token === token
    );
    if (!player)
      return reply(callback)({ ok: false, error: "That room has ended." });
    attach(socket, room, player);
    reply(callback)({ ok: true, role: "player" });
    broadcast(room);
  });

  socket.on("leave-room", (_raw, callback) => {
    const { room, isHost, player } = memberContext(socket);
    if (isHost) closeRoom(room);
    else if (player) {
      clearTimeout(player.timer);
      room.players.delete(player.id);
      socket.leave(room.code);
      broadcast(room);
    }
    socket.data.roomCode = null;
    socket.data.memberId = null;
    reply(callback)({ ok: true });
  });

  socket.on("restart-room", (raw, callback) => {
    const { room, isHost } = memberContext(socket);
    if (!room || !isHost)
      return reply(callback)({ ok: false, error: "Not the host." });
    if (!["lobby", "finished"].includes(room.phase)) {
      return reply(callback)({
        ok: false,
        error: "Game is still in progress."
      });
    }
    clearTimeout(room.timer);
    room.settings = buildSettings(raw);
    room.phase = "lobby";
    room.round = 0;
    room.queue = [];
    room.reserve = [];
    room.deadline = null;
    room.timer = null;
    room.players.forEach((player) => {
      player.score = 0;
      player.answer = null;
      if (!player.connected) scheduleLobbyRemoval(room, player);
    });
    reply(callback)({ ok: true });
    broadcast(room);
  });

  socket.on("start-game", () => {
    const { room, isHost } = memberContext(socket);
    if (!room || !isHost || room.phase !== "lobby") return;
    if (![...room.players.values()].some((player) => player.connected)) return;
    room.players.forEach((player) => {
      clearTimeout(player.timer);
      player.timer = null;
    });
    const { queue, reserve, pool } = makeQueue(room.settings, {
      roomPlayed: room.playedSongIds,
      roomFailed: room.failedVideoIds,
      recent: recentPlays
    });
    if (!queue.length) return;
    Object.assign(room, {
      queue,
      reserve,
      pool,
      round: 0,
      consecutiveFailures: 0,
      playbackStalled: false
    });
    beginCountdown(room);
  });

  socket.on("answer", (value) => {
    const { room, player } = memberContext(socket);
    const song = room?.queue[room.round];
    if (!room || !player || !song || room.phase !== "question" || player.answer)
      return;
    const millisecondsLeft = Math.max(0, room.deadline - Date.now());
    const speedRatio = Math.min(
      1,
      millisecondsLeft / (room.settings.seconds * 1000)
    );
    let answer,
      correct,
      artistBonus = false,
      yearBonus = false;
    if (room.settings.mode === "year") {
      const title = String(value?.title || "").trim();
      const artist = String(value?.artist || "").trim();
      const yearGuess = Number(value?.year);
      const hasYear =
        Number.isInteger(yearGuess) && yearGuess >= 1900 && yearGuess <= 2100;
      if (!title || title.length > 100 || artist.length > 100) return;
      answer = { title, year: hasYear ? yearGuess : null, artist };
      correct = textMatches(title, song.title);
      yearBonus = hasYear && yearGuess === song.releaseYear;
      artistBonus = Boolean(artist) && textMatches(artist, song.artist);
    } else {
      answer = String(value);
      if (room.settings.mode === "mc" && !song.choices.includes(answer)) return;
      if (
        room.settings.mode === "type" &&
        (!answer.trim() || answer.length > 100)
      )
        return;
      correct =
        room.settings.mode === "type"
          ? typedAnswerMatches(answer, song)
          : answer === `${song.title} — ${song.artist}`;
    }
    const points =
      (correct ? Math.round(500 + 500 * speedRatio) : 0) +
      (yearBonus ? 250 : 0) +
      (artistBonus ? 250 : 0);
    player.answer = {
      value: answer,
      correct,
      artistBonus,
      yearBonus,
      points,
      submittedAt: Date.now(),
      scored: false
    };
    broadcast(room);
  });

  socket.on("playback-started", (raw) => {
    const { room, isHost } = memberContext(socket);
    if (!room || !isHost || room.phase !== "loading") return;
    if (
      Number(raw?.round) !== room.round + 1 ||
      Number(raw?.attempt) !== room.playbackAttempt
    )
      return;
    beginQuestion(room);
  });

  socket.on("playback-failed", (raw) => {
    const { room, isHost } = memberContext(socket);
    if (!room || !isHost || room.phase !== "loading" || room.playbackStalled)
      return;
    if (Number(raw?.attempt) !== room.playbackAttempt) return;
    const errorCode = Number(raw?.code);
    replaceCurrentSong(room, `YouTube error ${errorCode}`, {
      failed: PERMANENT_YOUTUBE_ERRORS.includes(errorCode),
      automatic: true
    });
  });

  socket.on("skip-song", () => {
    const { room, isHost } = memberContext(socket);
    if (!room || !isHost || !["loading", "question"].includes(room.phase))
      return;
    replaceCurrentSong(room, "skipped by host");
  });

  socket.on("end-game", () => {
    const { room, isHost } = memberContext(socket);
    if (
      !room ||
      !isHost ||
      !["countdown", "loading", "question", "reveal"].includes(room.phase)
    )
      return;
    finishGame(room);
  });

  socket.on("reveal", () => {
    const { room, isHost } = memberContext(socket);
    if (!room || !isHost || room.phase !== "question") return;
    revealRound(room);
  });

  socket.on("next-round", () => {
    const { room, isHost } = memberContext(socket);
    if (!room || !isHost || room.phase !== "reveal") return;
    advanceRound(room);
  });

  socket.on("disconnect", () => handleDeparture(socket));
});

setInterval(
  () => {
    const now = Date.now();
    rooms.forEach((room) => {
      if (room.createdAt < now - 6 * 60 * 60 * 1000) closeRoom(room);
    });
    recentPlays.forEach((playedAt, songId) => {
      if (playedAt < now - GLOBAL_RECOVERY_MS) recentPlays.delete(songId);
    });
  },
  60 * 60 * 1000
).unref();

if (require.main === module) {
  server.listen(PORT, "0.0.0.0", () =>
    console.log(`Name That Jam listening on ${PORT}`)
  );
}

module.exports = {
  server,
  io,
  rooms,
  TIMING,
  videoFailures,
  recentPlays,
  MAX_CONSECUTIVE_FAILURES,
  makeQueue,
  recencyWeight,
  cleanName
};
