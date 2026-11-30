(function () {
  "use strict";
  const socket = io();
  // Filled from the catalog, so newly added decades show up automatically.
  const selected = new Set();
  let state = null,
    player = null,
    timerHandle = null,
    playerCreating = false,
    pendingPlayback = null,
    lastPlaybackState = "",
    playbackAck = "",
    failureReported = "",
    autoplayHint = null,
    typedRound = 0,
    yearRound = 0;
  const $ = (id) => document.getElementById(id);
  function screen(id) {
    document
      .querySelectorAll(".screen")
      .forEach((el) => el.classList.toggle("active", el.id === id));
  }
  function toast(message) {
    $("toast").textContent = message;
    $("toast").style.display = "block";
    setTimeout(() => ($("toast").style.display = "none"), 3500);
  }

  // A saved session lets a phone that slept or reloaded take its seat back.
  const SESSION_KEY = "ntj-session";
  function loadSession() {
    try {
      return JSON.parse(localStorage.getItem(SESSION_KEY));
    } catch {
      return null;
    }
  }
  function saveSession(session) {
    try {
      localStorage.setItem(SESSION_KEY, JSON.stringify(session));
    } catch {}
  }
  function clearSession() {
    try {
      localStorage.removeItem(SESSION_KEY);
    } catch {}
  }
  function resume() {
    const session = loadSession();
    if (!session?.code || !session?.token) return;
    const query = new URLSearchParams(location.search),
      linkedRoom = query.get("room") || query.get("host");
    if (linkedRoom && linkedRoom !== session.code) return;
    socket.emit(
      "resume",
      { code: session.code, token: session.token },
      (result) => {
        if (result?.ok) return;
        clearSession();
        if (state?.code === session.code) {
          state = null;
          screen("home");
        }
        if (new URLSearchParams(location.search).has("host"))
          history.replaceState(null, "", "/");
      }
    );
  }
  socket.on("connect", resume);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && !socket.connected)
      socket.connect();
  });

  fetch("/api/decades")
    .then((response) => response.json())
    .then((decades) =>
      decades.forEach((decade) => {
        selected.add(decade);
        const b = document.createElement("button");
        b.className = "decade on";
        b.textContent = decade;
        b.onclick = () => {
          selected.has(decade) ? selected.delete(decade) : selected.add(decade);
          b.classList.toggle("on");
        };
        $("decades").appendChild(b);
      })
    )
    .catch(() =>
      toast("Couldn't load the song catalog. Refresh to try again.")
    );
  $("show-setup").onclick = () => {
    document.body.classList.add("is-host");
    screen("setup");
  };
  $("play-again").onclick = () => {
    $("create-room").textContent = "Save & return to lobby";
    screen("setup");
  };
  $("create-room").onclick = () => {
    const payload = {
      decades: [...selected],
      rounds: +$("rounds").value,
      difficulty: $("difficulty").value,
      mode: $("answer-mode").value
    };
    const restarting = Boolean(state?.isHost && state?.code);
    socket.emit(
      restarting ? "restart-room" : "create-room",
      payload,
      (result) => {
        if (!result.ok) return toast(result.error);
        if (!restarting) {
          saveSession({ code: result.code, token: result.token, role: "host" });
          history.replaceState(null, "", `/?host=${result.code}`);
        }
      }
    );
  };
  $("join-form").onsubmit = (e) => {
    e.preventDefault();
    join($("room-code").value, $("player-name").value);
  };
  function join(code, name) {
    socket.emit("join-room", { code, name }, (result) => {
      if (!result.ok) return toast(result.error);
      saveSession({ code: result.code, token: result.token, role: "player" });
      history.replaceState(null, "", `/?room=${result.code}`);
    });
  }
  $("start-game").onclick = () => socket.emit("start-game");
  $("reveal").onclick = () => socket.emit("reveal");
  $("skip-song").onclick = () => socket.emit("skip-song");
  $("end-game").onclick = () => {
    if (confirm("End the game now and show final scores?"))
      socket.emit("end-game");
  };
  $("exit-home").onclick = () => {
    if (
      state?.isHost &&
      !confirm("Leaving closes the room for everyone. Leave?")
    )
      return;
    const done = () => {
      clearSession();
      location.href = "/";
    };
    if (!state?.code) return done();
    socket.timeout(1500).emit("leave-room", null, done);
  };
  $("typed-answer-form").onsubmit = (e) => {
    e.preventDefault();
    const value = $("typed-answer").value.trim();
    if (value) socket.emit("answer", value);
  };
  $("year-answer-form").onsubmit = (e) => {
    e.preventDefault();
    const title = $("year-song-answer").value.trim();
    if (!title) return;
    socket.emit("answer", {
      title,
      year: $("year-answer").value ? +$("year-answer").value : null,
      artist: $("artist-bonus").value.trim()
    });
  };

  const attemptKey = (s) => `${s.round}:${s.playbackAttempt}`;
  function elapsedSeconds() {
    if (!state?.deadline) return 0;
    return Math.max(
      0,
      state.settings.seconds - (state.deadline - Date.now()) / 1000
    );
  }
  function runPlayback(action) {
    if (!player) return;
    if (action === "stop") return player.stopVideo();
    if (!state?.videoId) return;
    const video = {
      videoId: state.videoId,
      startSeconds: state.startSeconds ?? 20
    };
    if (action === "cue") player.cueVideoById(video);
    if (action === "play") {
      player.loadVideoById(video);
      watchForBlockedAutoplay();
    }
    if (action === "ensure") {
      // Question already running (e.g. the host page just reconnected): rejoin the clip mid-way.
      const current = player.getVideoData?.()?.video_id,
        status = player.getPlayerState?.();
      if (
        current === state.videoId &&
        [YT.PlayerState.PLAYING, YT.PlayerState.BUFFERING].includes(status)
      )
        return;
      player.loadVideoById({
        videoId: state.videoId,
        startSeconds: video.startSeconds + elapsedSeconds()
      });
    }
  }
  function watchForBlockedAutoplay() {
    clearTimeout(autoplayHint);
    const key = attemptKey(state);
    autoplayHint = setTimeout(() => {
      if (state?.phase !== "loading" || attemptKey(state) !== key) return;
      const status = player?.getPlayerState?.();
      if (status === YT.PlayerState.UNSTARTED || status === YT.PlayerState.CUED)
        toast("The browser blocked autoplay — press ▶ Play now.");
    }, 6000);
  }
  function playbackChanged(event) {
    if (
      event.data === YT.PlayerState.PLAYING &&
      state?.isHost &&
      state.phase === "loading" &&
      playbackAck !== attemptKey(state)
    ) {
      playbackAck = attemptKey(state);
      socket.emit("playback-started", {
        round: state.round,
        attempt: state.playbackAttempt
      });
    }
  }
  function playbackError(event) {
    // Errors while cueing during the countdown are reported once the real load fails.
    if (
      !state?.isHost ||
      state.phase !== "loading" ||
      failureReported === attemptKey(state)
    )
      return;
    failureReported = attemptKey(state);
    socket.emit("playback-failed", {
      round: state.round,
      attempt: state.playbackAttempt,
      code: event.data
    });
  }
  function withPlayer(action) {
    pendingPlayback = action;
    if (player) return runPlayback(action);
    if (playerCreating || !window.YT?.Player) return;
    playerCreating = true;
    new YT.Player("yt-player", {
      height: "1",
      width: "1",
      playerVars: { controls: 0 },
      events: {
        onReady: (e) => {
          player = e.target;
          playerCreating = false;
          runPlayback(pendingPlayback);
        },
        onStateChange: playbackChanged,
        onError: playbackError
      }
    });
  }
  function syncPlayback(s) {
    if (!s.isHost) return;
    const key = `${s.round}:${s.phase}:${s.playbackAttempt}`;
    if (key === lastPlaybackState) return;
    lastPlaybackState = key;
    if (s.phase === "countdown") withPlayer("cue");
    else if (s.phase === "loading") withPlayer("play");
    else if (s.phase === "question") withPlayer("ensure");
    else if (player) withPlayer("stop");
  }
  window.onYouTubeIframeAPIReady = () => {
    lastPlaybackState = "";
    if (state?.isHost) syncPlayback(state);
  };
  $("play-clip").onclick = () => withPlayer("play");

  function list(target, players) {
    $(target).innerHTML = players
      .map(
        (p, i) =>
          `<li class="${p.connected ? "" : "away"}"><span>${i + 1}. ${escapeHtml(p.name)} ${p.connected ? "" : '<span class="away-tag">away</span>'}${p.answered ? '<span class="answered">✓</span>' : ""}${p.roundPoints > 0 ? `<span class="points-earned">+${p.roundPoints}</span>` : ""}</span><strong>${p.score}</strong></li>`
      )
      .join("");
  }
  function escapeHtml(s) {
    const d = document.createElement("div");
    d.textContent = s;
    return d.innerHTML;
  }
  function render(s) {
    state = s;
    document.body.classList.toggle("is-host", !!s.isHost);
    clearInterval(timerHandle);
    $("host-away").hidden = s.isHost || s.hostConnected;
    if (s.phase === "lobby") {
      if (player) withPlayer("stop");
      screen("lobby");
      lastPlaybackState = "";
      playbackAck = "";
      failureReported = "";
      typedRound = 0;
      yearRound = 0;
      $("room-code-display").textContent = s.code;
      $("join-address").textContent = location.host;
      $("qr").src = `/api/rooms/${s.code}/qr`;
      $("player-count").textContent = s.players.length;
      $("lobby-players").innerHTML = s.players
        .map(
          (p) =>
            `<span class="player${p.connected ? "" : " away"}">${escapeHtml(p.name)}</span>`
        )
        .join("");
      const anyConnected = s.players.some((p) => p.connected);
      $("start-game").disabled = !anyConnected;
      $("start-game").hidden = !s.isHost;
      $("start-note").hidden = s.isHost && anyConnected;
      return;
    }
    syncPlayback(s);
    if (s.phase === "finished") {
      screen("finished");
      list("final-leaderboard", s.players);
      $("play-again").hidden = !s.isHost;
      $("waiting-note").hidden = s.isHost;
      return;
    }
    screen("game");
    $("round-label").textContent = `ROUND ${s.round} / ${s.totalRounds}`;
    $("decade-label").textContent = s.decade;
    $("host-stage").hidden =
      !s.isHost || !["loading", "question"].includes(s.phase);
    $("countdown-panel").hidden = s.phase !== "countdown";
    $("loading-panel").hidden = s.phase !== "loading" || s.isHost;
    $("question").hidden = s.phase !== "question" || s.isHost;
    $("reveal-panel").hidden = s.phase !== "reveal";
    $("reveal").hidden = !s.isHost || s.phase !== "question";
    $("host-controls").hidden = !s.isHost;
    $("stall-note").hidden = !(
      s.isHost &&
      s.phase === "loading" &&
      s.playbackStalled
    );
    $("skip-song").hidden = !["loading", "question"].includes(s.phase);
    const present = s.players.filter((p) => p.connected),
      answeredCount = present.filter((p) => p.answered).length,
      responsePercent = present.length
        ? (answeredCount / present.length) * 100
        : 0;
    $("response-fill").style.width = `${responsePercent}%`;
    $("host-response-count").textContent =
      `${answeredCount} of ${present.length} players answered`;
    $("host-record").classList.toggle("playing", s.phase === "question");
    const tick = () => {
      const remaining = s.deadline
        ? Math.max(0, Math.ceil((s.deadline - Date.now()) / 1000))
        : 0;
      $("timer").textContent = s.deadline ? `${remaining}s` : "";
      if (s.phase === "countdown")
        $("countdown-number").textContent = remaining;
      if (s.phase === "reveal")
        $("next-countdown").textContent =
          s.round === s.totalRounds
            ? `Final scores in ${remaining}…`
            : `Next round in ${remaining}…`;
    };
    tick();
    if (s.deadline) timerHandle = setInterval(tick, 250);
    $("choices").innerHTML = s.choices
      .map(
        (c) =>
          `<button class="choice" ${s.isHost || s.answered ? "disabled" : ""}>${escapeHtml(c)}</button>`
      )
      .join("");
    document.querySelectorAll(".choice").forEach(
      (b) =>
        (b.onclick = () => {
          socket.emit("answer", b.textContent);
          b.classList.add("selected");
        })
    );
    const typed = s.settings.mode === "type" && !s.isHost;
    if (typed && typedRound !== s.round) {
      typedRound = s.round;
      $("typed-answer").value = "";
    }
    $("typed-answer-form").hidden = !typed;
    $("typed-answer").disabled = s.answered;
    if (typed && !s.answered && s.phase === "question")
      $("typed-answer").focus();
    const yearMode = s.settings.mode === "year" && !s.isHost;
    if (yearMode && yearRound !== s.round) {
      yearRound = s.round;
      $("year-song-answer").value = "";
      $("year-answer").value = "";
      $("artist-bonus").value = "";
    }
    $("year-answer-form").hidden = !yearMode;
    $("year-song-answer").disabled = s.answered;
    $("year-answer").disabled = s.answered;
    $("artist-bonus").disabled = s.answered;
    $("question-prompt").textContent = yearMode
      ? "What song is this? (+bonus for year & artist)"
      : "What song is this?";
    if (yearMode && !s.answered && s.phase === "question")
      $("year-song-answer").focus();
    $("answer-status").textContent = s.isHost
      ? `${answeredCount} of ${present.length} answered`
      : s.answered
        ? "Answer locked in!"
        : "Choose your answer";
    if (s.answer) {
      $("answer-title").textContent = s.answer.title;
      $("answer-artist").textContent = s.answer.artist;
      $("answer-year").textContent =
        s.settings.mode === "year" ? `Released ${s.answer.releaseYear}` : "";
    }
    $("round-results").innerHTML =
      s.phase === "reveal"
        ? s.players
            .map((p) => {
              const badges = `${p.roundYearBonus ? '<span class="points-earned">★ year</span>' : ""}${p.roundArtistBonus ? '<span class="points-earned">★ artist</span>' : ""}`;
              const result = p.roundPoints > 0 ? `+${p.roundPoints}` : "Wrong";
              return `<li><span class="result-icon ${p.roundCorrect ? "right" : "wrong"}">${p.roundCorrect ? "✓" : "✕"}</span><span class="result-name">${escapeHtml(p.name)}${badges}</span><strong class="${p.roundPoints > 0 ? "right" : "wrong"}">${result}</strong></li>`;
            })
            .join("")
        : "";
    list("leaderboard", s.players);
  }
  socket.on("state", render);
  socket.on("room-closed", () => {
    clearSession();
    toast("The host closed the room.");
    setTimeout(() => (location.href = "/"), 1200);
  });
  socket.on("session-replaced", () => {
    state = null;
    screen("home");
    toast("This seat was opened in another tab or device.");
  });
  const params = new URLSearchParams(location.search);
  if (params.has("room")) {
    const code = params.get("room");
    $("room-code").value = code;
    $("room-code").hidden = true;
    $("join-hint").textContent = `Joining room ${code} — just add your name.`;
    $("player-name").focus();
  }
})();
