"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { io: connect } = require("socket.io-client");
const {
  server,
  rooms,
  TIMING,
  videoFailures,
  recentPlays,
  makeQueue,
  recencyWeight,
  MAX_CONSECUTIVE_FAILURES
} = require("../server");

const SETTINGS = {
  decades: ["1980s", "1990s"],
  rounds: 5,
  difficulty: "normal",
  mode: "mc",
  seconds: 30
};
let url;
const clients = [];

test.before(async () => {
  Object.assign(TIMING, {
    countdownMs: 20,
    revealMs: 20,
    loadingTimeoutMs: 5000,
    hostGraceMs: 5000,
    lobbyGraceMs: 5000
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${server.address().port}`;
});

test.afterEach(() => {
  clients.splice(0).forEach((client) => client.close());
  [...rooms.values()].forEach((room) => {
    clearTimeout(room.timer);
    clearTimeout(room.host.timer);
    room.players.forEach((player) => clearTimeout(player.timer));
  });
  rooms.clear();
  videoFailures.clear();
  recentPlays.clear();
});

test.after(() => new Promise((resolve) => server.close(resolve)));

function client() {
  const socket = connect(url, {
    transports: ["websocket"],
    forceNew: true,
    reconnection: false
  });
  socket.states = [];
  socket.on("state", (state) => socket.states.push(state));
  clients.push(socket);
  return new Promise((resolve) => socket.on("connect", () => resolve(socket)));
}

const call = (socket, event, payload) =>
  new Promise((resolve) => socket.emit(event, payload, resolve));

function nextState(socket, predicate, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off("state", check);
      reject(
        new Error(
          `Timed out waiting for state; last: ${JSON.stringify(socket.states.at(-1)?.phase)}`
        )
      );
    }, timeoutMs);
    function check(state) {
      if (!predicate(state)) return;
      clearTimeout(timer);
      socket.off("state", check);
      resolve(state);
    }
    if (socket.states.length && predicate(socket.states.at(-1)))
      return check(socket.states.at(-1));
    socket.on("state", check);
  });
}

async function startedGame() {
  const host = await client();
  const created = await call(host, "create-room", SETTINGS);
  const player = await client();
  const joined = await call(player, "join-room", {
    code: created.code,
    name: "Ana"
  });
  const loading = nextState(host, (state) => state.phase === "loading");
  host.emit("start-game");
  return {
    host,
    player,
    code: created.code,
    hostToken: created.token,
    playerToken: joined.token,
    loading: await loading
  };
}

test("songs a room already heard are not picked again while fresh ones remain", () => {
  const first = makeQueue(SETTINGS);
  const roomPlayed = new Set(first.queue.map((song) => song.id));
  for (let i = 0; i < 20; i++) {
    const next = makeQueue(SETTINGS, { roomPlayed });
    assert.equal(next.queue.length, 5);
    assert.ok(
      next.queue.every((song) => !roomPlayed.has(song.id)),
      "repeated a played song"
    );
    next.queue.forEach((song) => roomPlayed.add(song.id));
  }
});

test("a room that has heard everything still gets a full queue", () => {
  const settings = { ...SETTINGS, decades: ["1950s"], rounds: 15 };
  const everything = makeQueue({ ...settings, rounds: 1000 });
  const roomPlayed = new Set(
    [...everything.queue, ...everything.reserve].map((song) => song.id)
  );
  assert.equal(makeQueue(settings, { roomPlayed }).queue.length, 15);
});

test("recently played songs recover their odds over time", () => {
  const now = Date.now();
  const recent = new Map([
    [1, now],
    [2, now - 3 * 60 * 60 * 1000]
  ]);
  assert.ok(
    recencyWeight({ id: 1 }, { recent, now }) <
      recencyWeight({ id: 2 }, { recent, now })
  );
  assert.equal(recencyWeight({ id: 3 }, { recent, now }), 1);
});

test("queues include reserve songs and skip videos that failed in this room", () => {
  const { queue, reserve } = makeQueue(SETTINGS);
  assert.ok(reserve.length > 0);
  const roomFailed = new Set([queue[0].videoId]);
  for (let i = 0; i < 10; i++) {
    assert.ok(
      !makeQueue(SETTINGS, { roomFailed }).queue.some((song) =>
        roomFailed.has(song.videoId)
      )
    );
  }
});

test("a video is only blocked server-wide after failing in two rooms", () => {
  const settings = { ...SETTINGS, decades: ["1950s"], rounds: 1000 };
  const videoId = makeQueue(settings).queue[0].videoId;
  const included = () =>
    makeQueue(settings).queue.some((song) => song.videoId === videoId);
  videoFailures.set(videoId, new Set(["111111"]));
  assert.ok(included(), "one room's failure should not block it for everyone");
  videoFailures.get(videoId).add("222222");
  assert.ok(!included());
});

test("a disconnected player resumes their seat and score with their token", async () => {
  const { host, player, code, playerToken, loading } = await startedGame();
  const playerId = player.states.at(-1).playerId;
  const question = nextState(player, (state) => state.phase === "question");
  host.emit("playback-started", {
    round: loading.round,
    attempt: loading.playbackAttempt
  });
  const asked = await question;
  const revealed = nextState(host, (state) => state.phase === "reveal");
  player.emit(
    "answer",
    asked.choices.find((choice) => choice.length) /* any valid choice */
  );
  host.emit("reveal");
  const scoreBefore = (await revealed).players.find(
    (p) => p.id === playerId
  ).score;

  const away = nextState(host, (state) =>
    state.players.some((p) => p.id === playerId && !p.connected)
  );
  player.close();
  await away;

  const phone = await client();
  const resumed = await call(phone, "resume", { code, token: playerToken });
  assert.deepEqual(resumed, { ok: true, role: "player" });
  const state = await nextState(phone, (s) => s.playerId === playerId);
  const seat = state.players.find((p) => p.id === playerId);
  assert.equal(seat.connected, true);
  assert.equal(seat.score, scoreBefore);
  assert.equal(state.players.length, 1);
});

test("a wrong token cannot resume a seat", async () => {
  const { code } = await startedGame();
  const intruder = await client();
  assert.equal(
    (await call(intruder, "resume", { code, token: "nope" })).ok,
    false
  );
});

test("new players can join a game in progress", async () => {
  const { code } = await startedGame();
  const late = await client();
  const joined = await call(late, "join-room", { code, name: "Late Larry" });
  assert.equal(joined.ok, true);
  const state = await nextState(late, (s) => s.players.length === 2);
  assert.notEqual(state.phase, "lobby");
});

test("rejoining by name reclaims a disconnected seat", async () => {
  const { host, player, code } = await startedGame();
  const playerId = player.states.at(-1).playerId;
  const away = nextState(host, (state) =>
    state.players.some((p) => p.id === playerId && !p.connected)
  );
  player.close();
  await away;
  const phone = await client();
  await call(phone, "join-room", { code, name: "ana" });
  const state = await nextState(phone, (s) => s.playerId === playerId);
  assert.equal(state.players.length, 1);
});

test("a YouTube error swaps in another song and excludes the video from the room", async () => {
  const { host, code, loading } = await startedGame();
  const swapped = nextState(
    host,
    (state) =>
      state.phase === "loading" &&
      state.playbackAttempt > loading.playbackAttempt
  );
  host.emit("playback-failed", {
    round: loading.round,
    attempt: loading.playbackAttempt,
    code: 150
  });
  const state = await swapped;
  assert.notEqual(state.videoId, loading.videoId);
  assert.equal(state.round, loading.round);
  assert.ok(rooms.get(code).failedVideoIds.has(loading.videoId));
  assert.deepEqual([...videoFailures.get(loading.videoId)], [code]);
});

test("replacements fall back to the wider pool once reserves are gone", async () => {
  const { host, code, loading } = await startedGame();
  rooms.get(code).reserve = [];
  const swapped = nextState(
    host,
    (s) => s.phase === "loading" && s.playbackAttempt > loading.playbackAttempt
  );
  host.emit("playback-failed", {
    round: loading.round,
    attempt: loading.playbackAttempt,
    code: 150
  });
  const state = await swapped;
  assert.notEqual(state.videoId, loading.videoId);
  assert.equal(state.totalRounds, loading.totalRounds);
});

test("after repeated failures the room stops auto-skipping until the host acts", async () => {
  const { host, code } = await startedGame();
  const room = rooms.get(code);
  for (let i = 0; i < MAX_CONSECUTIVE_FAILURES; i++) {
    const attempt = room.playbackAttempt;
    const next = nextState(host, (s) => s.playbackAttempt > attempt);
    host.emit("playback-failed", { round: 1, attempt, code: 150 });
    await next;
  }
  const stalled = host.states.at(-1);
  assert.equal(stalled.playbackStalled, true);
  host.emit("playback-failed", {
    round: 1,
    attempt: stalled.playbackAttempt,
    code: 150
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(
    room.playbackAttempt,
    stalled.playbackAttempt,
    "should ignore failures while stalled"
  );
  const resumed = nextState(
    host,
    (s) => s.playbackAttempt > stalled.playbackAttempt
  );
  host.emit("skip-song");
  assert.equal((await resumed).playbackStalled, false);
});

test("stale playback reports for an earlier attempt are ignored", async () => {
  const { host, loading } = await startedGame();
  host.emit("playback-failed", {
    round: loading.round,
    attempt: loading.playbackAttempt - 1,
    code: 150
  });
  host.emit("playback-started", {
    round: loading.round,
    attempt: loading.playbackAttempt + 7
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(host.states.at(-1).videoId, loading.videoId);
  assert.equal(host.states.at(-1).phase, "loading");
});

test("the loading watchdog skips a clip that never starts", async () => {
  TIMING.loadingTimeoutMs = 150;
  try {
    const { host, loading } = await startedGame();
    const state = await nextState(
      host,
      (s) =>
        s.phase === "loading" && s.playbackAttempt > loading.playbackAttempt
    );
    assert.notEqual(state.videoId, loading.videoId);
    assert.ok(
      !videoFailures.has(loading.videoId),
      "a stall should not count as a broken video"
    );
  } finally {
    TIMING.loadingTimeoutMs = 5000;
  }
});

test("rounds are dropped when no songs are left, ending the game cleanly", async () => {
  const { host, code } = await startedGame();
  const room = rooms.get(code);
  room.reserve = [];
  room.pool = [];
  for (let remaining = room.queue.length; remaining > 0; remaining--) {
    const attempt = room.playbackAttempt;
    const next = nextState(
      host,
      (s) =>
        s.phase === "finished" ||
        (s.phase === "loading" && s.playbackAttempt > attempt)
    );
    host.emit("skip-song");
    await next;
  }
  assert.equal(host.states.at(-1).phase, "finished");
});

test("the host can end the game early", async () => {
  const { host, player } = await startedGame();
  const finished = nextState(player, (state) => state.phase === "finished");
  host.emit("end-game");
  await finished;
});

test("players cannot end the game or skip songs", async () => {
  const { player, code } = await startedGame();
  player.emit("end-game");
  player.emit("skip-song");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(rooms.get(code).phase, "loading");
  assert.equal(rooms.get(code).playbackAttempt, 1);
});

test("the room survives a host reconnecting within the grace period", async () => {
  const { host, player, code, hostToken } = await startedGame();
  const hostAway = nextState(player, (state) => !state.hostConnected);
  host.close();
  await hostAway;
  const tv = await client();
  assert.deepEqual(await call(tv, "resume", { code, token: hostToken }), {
    ok: true,
    role: "host"
  });
  const state = await nextState(tv, (s) => s.isHost);
  assert.ok(state.videoId, "host should get the video back");
  await nextState(player, (s) => s.hostConnected);
});

test("the room closes when the host stays away past the grace period", async () => {
  TIMING.hostGraceMs = 150;
  try {
    const { host, player } = await startedGame();
    const closed = new Promise((resolve) =>
      player.once("room-closed", resolve)
    );
    host.close();
    await closed;
  } finally {
    TIMING.hostGraceMs = 5000;
  }
});

test("the loading watchdog waits while the host is away", async () => {
  TIMING.loadingTimeoutMs = 150;
  try {
    const { host, code, loading } = await startedGame();
    host.close();
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(rooms.get(code).playbackAttempt, loading.playbackAttempt);
  } finally {
    TIMING.loadingTimeoutMs = 5000;
  }
});
