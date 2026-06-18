const $ = (id) => document.getElementById(id);

const els = {
  username: $("username"),
  messages: $("messages"),
  interval: $("interval"),
  jitter: $("jitter"),
  spamMinCount: $("spamMinCount"),
  spamMinSenders: $("spamMinSenders"),
  spamWindowSeconds: $("spamWindowSeconds"),
  spamMaxWordLen: $("spamMaxWordLen"),
  spamCooldownSeconds: $("spamCooldownSeconds"),
  toggle: $("toggle"),
  testBtn: $("testBtn"),
  odds: $("odds"),
  dot: $("statusDot"),
  panelRandom: $("panel-random"),
  panelSpam: $("panel-spamalong"),
  tokenState: $("tokenState"),
  chatroomState: $("chatroomState"),
  rateState: $("rateState"),
  sentState: $("sentState"),
  confirmedState: $("confirmedState"),
  lastState: $("lastState"),
  joinRow: $("joinRow"),
  joinState: $("joinState"),
  errState: $("errState"),
};

let active = false;
let mode = "random";

function send(action, extra = {}) {
  return chrome.runtime.sendMessage({ action, ...extra });
}

function readForm() {
  return {
    username: els.username.value.trim(),
    mode,
    messages: els.messages.value.split("\n"),
    intervalSeconds: Number(els.interval.value) || 30,
    jitter: els.jitter.checked,
    spamMinCount: Number(els.spamMinCount.value) || 5,
    spamMinSenders: Number(els.spamMinSenders.value) || 3,
    spamWindowSeconds: Number(els.spamWindowSeconds.value) || 8,
    spamMaxWordLen: Number(els.spamMaxWordLen.value) || 5,
    spamCooldownSeconds: Number(els.spamCooldownSeconds.value) || 20,
  };
}

function applyMode(m) {
  mode = m === "spamalong" ? "spamalong" : "random";
  document.querySelectorAll(".mode").forEach((b) =>
    b.classList.toggle("active", b.dataset.mode === mode)
  );
  els.panelRandom.hidden = mode !== "random";
  els.panelSpam.hidden = mode !== "spamalong";
  els.testBtn.hidden = mode !== "random";
  els.joinRow.hidden = mode !== "spamalong";
}

function updateOdds() {
  const n = els.messages.value.split("\n").filter((l) => l.trim()).length;
  els.odds.textContent = n
    ? `${n} message${n > 1 ? "s" : ""} · ${(100 / n).toFixed(1)}% chance each`
    : "";
}

function render(status) {
  const { config, runtime, hasToken } = status;
  active = runtime.active;

  els.dot.classList.toggle("on", active);
  els.toggle.textContent = active ? "Stop" : "Start";
  els.toggle.classList.toggle("stop", active);

  if (!document.body.dataset.loaded) {
    els.username.value = config.username || "";
    els.messages.value = (config.messages || []).join("\n");
    els.interval.value = config.intervalSeconds || 30;
    els.jitter.checked = !!config.jitter;
    els.spamMinCount.value = config.spamMinCount ?? 5;
    els.spamMinSenders.value = config.spamMinSenders ?? 3;
    els.spamWindowSeconds.value = config.spamWindowSeconds ?? 8;
    els.spamMaxWordLen.value = config.spamMaxWordLen ?? 5;
    els.spamCooldownSeconds.value = config.spamCooldownSeconds ?? 20;
    applyMode(config.mode || "random");
    document.body.dataset.loaded = "1";
    updateOdds();
  }

  const inputs = [
    els.username,
    els.messages,
    els.interval,
    els.jitter,
    els.spamMinCount,
    els.spamMinSenders,
    els.spamWindowSeconds,
    els.spamMaxWordLen,
    els.spamCooldownSeconds,
  ];
  inputs.forEach((e) => (e.disabled = active));
  document
    .querySelectorAll(".mode")
    .forEach((b) => (b.disabled = active));

  els.tokenState.textContent = hasToken ? "captured ✓" : "missing";
  els.tokenState.style.color = hasToken ? "var(--kick)" : "var(--err)";
  els.chatroomState.textContent = config.chatroomId || "—";
  els.rateState.textContent = `${runtime.chatRate || 0} msg/s`;
  els.sentState.textContent = runtime.messagesSent;
  els.confirmedState.textContent = runtime.confirmed;
  els.lastState.textContent = runtime.lastSent || "—";
  els.lastState.title = runtime.lastSent || "";
  els.joinState.textContent = runtime.lastJoin || "—";
  els.errState.textContent = runtime.lastError || "";
}

async function refresh() {
  const status = await send("getStatus");
  if (status) render(status);
}

els.messages.addEventListener("input", updateOdds);

document.querySelectorAll(".mode").forEach((btn) =>
  btn.addEventListener("click", () => {
    if (active) return;
    applyMode(btn.dataset.mode);
  })
);

els.toggle.addEventListener("click", async () => {
  if (active) {
    await send("stop");
  } else {
    els.errState.textContent = "";
    const res = await send("start", { config: readForm() });
    if (res && !res.ok) {
      els.errState.textContent = res.error || "Failed to start.";
      return;
    }
  }
  refresh();
});

els.testBtn.addEventListener("click", async () => {
  els.errState.textContent = "Sending…";
  await send("saveConfig", { config: readForm() });
  const res = await send("sendOnce");
  els.errState.textContent = res && res.ok ? "" : (res && res.error) || "Failed.";
  refresh();
});

refresh();
setInterval(refresh, 1000);
