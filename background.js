/* Kick Auto Chatter - background service worker
 *
 * Responsibilities:
 *  - Capture the user's Authorization bearer token from real kick.com API traffic.
 *  - Resolve a channel's chatroom id.
 *  - Send randomized chat messages on a timer using the user's session.
 *  - Listen to the Kick pusher websocket to confirm our messages were broadcast.
 *  - Reflect the active/inactive state on the toolbar icon.
 */

const PUSHER_URL =
  "wss://ws-us2.pusher.com/app/32cbd69e4b950bf97679?protocol=7&client=js&version=8.5.0&flash=false";
const SEND_URL = (id) => `https://kick.com/api/v2/messages/send/${id}`;
const CHANNEL_URL = (name) =>
  `https://kick.com/api/v2/channels/${encodeURIComponent(name)}/`;
const HEADER_RULE_ID = 1;
const KEEPALIVE_ALARM = "kac-keepalive";

// ---- in-memory runtime (reset whenever the service worker restarts) ----
let ws = null;
let sendTimer = null;
let keepAliveTimer = null;
let statsTimer = null;
// cached config so the hot websocket path doesn't hit storage per message
let liveConfig = null;
// our own user id, learned from a send response, so we ignore our own messages
let selfUserId = null;
// recently sent messages awaiting websocket confirmation: {content, ref, at}
let pending = [];
// sliding window of observed chat messages: {content, senderId, at}
let chatWindow = [];

// ---------------------------------------------------------------------------
// State helpers
// ---------------------------------------------------------------------------
const DEFAULT_CONFIG = {
  username: "",
  chatroomId: null,
  // "random"  -> send random messages on a timer (mode 1)
  // "spamalong" -> watch chat and join spam waves (mode 2)
  mode: "random",
  messages: [],
  intervalSeconds: 30,
  jitter: false,
  // spam-along settings
  spamWindowSeconds: 8, // sliding analysis window
  spamMinCount: 5, // how many copies of a token before we join
  spamMinSenders: 3, // ...from at least this many distinct users
  spamMaxWordLen: 5, // a plain word qualifies only if this short
  spamCooldownSeconds: 20, // wait this long after joining a wave
};

const DEFAULT_RUNTIME = {
  active: false,
  messagesSent: 0,
  confirmed: 0,
  lastSent: "",
  lastSentAt: 0,
  lastError: "",
  chatRate: 0, // messages per second (last 1s)
  lastJoin: "", // last token we joined in on
  spamCooldownUntil: 0,
};

async function getConfig() {
  const { config } = await chrome.storage.local.get("config");
  return { ...DEFAULT_CONFIG, ...(config || {}) };
}
async function setConfig(patch) {
  const config = { ...(await getConfig()), ...patch };
  await chrome.storage.local.set({ config });
  return config;
}
async function getRuntime() {
  const { runtime } = await chrome.storage.local.get("runtime");
  return { ...DEFAULT_RUNTIME, ...(runtime || {}) };
}
async function setRuntime(patch) {
  const runtime = { ...(await getRuntime()), ...patch };
  await chrome.storage.local.set({ runtime });
  return runtime;
}
async function getAuthToken() {
  const { authToken } = await chrome.storage.local.get("authToken");
  return authToken || "";
}

// ---------------------------------------------------------------------------
// Auth token capture: snoop the Authorization header off real API requests.
// ---------------------------------------------------------------------------
chrome.webRequest.onSendHeaders.addListener(
  (details) => {
    const h = details.requestHeaders || [];
    const auth = h.find((x) => x.name.toLowerCase() === "authorization");
    if (auth && /^Bearer\s+\S+/i.test(auth.value || "")) {
      chrome.storage.local.set({ authToken: auth.value });
    }
  },
  { urls: ["https://kick.com/api/*"] },
  ["requestHeaders", "extraHeaders"]
);

// ---------------------------------------------------------------------------
// Cookies / headers
// ---------------------------------------------------------------------------
async function getXsrfToken() {
  try {
    const c = await chrome.cookies.get({
      url: "https://kick.com",
      name: "XSRF-TOKEN",
    });
    return c ? decodeURIComponent(c.value) : "";
  } catch {
    return "";
  }
}

// Use declarativeNetRequest to spoof Origin/Referer so the request looks like
// it came from the channel page, matching what the website itself sends.
async function setupHeaderRules(username) {
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [HEADER_RULE_ID],
      addRules: [
        {
          id: HEADER_RULE_ID,
          priority: 1,
          action: {
            type: "modifyHeaders",
            requestHeaders: [
              { header: "origin", operation: "set", value: "https://kick.com" },
              {
                header: "referer",
                operation: "set",
                value: `https://kick.com/${username}`,
              },
            ],
          },
          condition: {
            urlFilter: "||kick.com/api/v2/messages/send/",
            resourceTypes: ["xmlhttprequest"],
          },
        },
      ],
    });
  } catch (e) {
    console.warn("Could not set header rules:", e);
  }
}
async function clearHeaderRules() {
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [HEADER_RULE_ID],
    });
  } catch {}
}

// ---------------------------------------------------------------------------
// Kick API
// ---------------------------------------------------------------------------
async function resolveChatroom(username) {
  const res = await fetch(CHANNEL_URL(username.toLowerCase().trim()), {
    headers: { Accept: "application/json" },
    credentials: "include",
  });
  if (!res.ok) {
    throw new Error(`Channel lookup failed (HTTP ${res.status})`);
  }
  let data;
  try {
    data = await res.json();
  } catch {
    throw new Error("Channel lookup returned non-JSON (Cloudflare block?)");
  }
  if (!data || !data.chatroom || !data.chatroom.id) {
    throw new Error("Channel has no chatroom id");
  }
  return data.chatroom.id;
}

function pickMessage(messages) {
  if (!messages.length) return null;
  return messages[Math.floor(Math.random() * messages.length)];
}

async function sendChatMessage(chatroomId, content) {
  const authToken = await getAuthToken();
  if (!authToken) {
    throw new Error("No auth token captured — open kick.com while logged in.");
  }
  const xsrf = await getXsrfToken();
  const ref = Date.now().toString();
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json",
    Authorization: authToken,
  };
  if (xsrf) headers["X-XSRF-TOKEN"] = xsrf;

  const res = await fetch(SEND_URL(chatroomId), {
    method: "POST",
    headers,
    credentials: "include",
    body: JSON.stringify({ content, type: "message", message_ref: ref }),
  });

  const text = await res.text();
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const j = JSON.parse(text);
      msg = j.message || j.error || j.status?.message || msg;
    } catch {}
    throw new Error(msg);
  }
  // learn our own user id so spam analysis can skip our messages
  try {
    const j = JSON.parse(text);
    const sid = j?.data?.sender?.id ?? j?.sender?.id;
    if (sid) selfUserId = sid;
  } catch {}
  return ref;
}

// ---------------------------------------------------------------------------
// Pusher websocket (confirmation + keeps the worker alive while connected)
// ---------------------------------------------------------------------------
function connectPusher(chatroomId) {
  disconnectPusher();
  try {
    ws = new WebSocket(PUSHER_URL);
  } catch (e) {
    console.warn("WS connect failed", e);
    return;
  }
  ws.onopen = () => {
    ws.send(
      JSON.stringify({
        event: "pusher:subscribe",
        data: { auth: "", channel: `chatrooms.${chatroomId}.v2` },
      })
    );
  };
  ws.onmessage = (evt) => {
    // reset the service worker idle timer on every incoming message
    chrome.runtime.getPlatformInfo().catch(() => {});
    let frame;
    try {
      frame = JSON.parse(evt.data);
    } catch {
      return;
    }
    if (frame.event === "App\\Events\\ChatMessageEvent") {
      let payload;
      try {
        // frame.data is a JSON-encoded string in the pusher protocol
        payload = typeof frame.data === "string" ? JSON.parse(frame.data) : frame.data;
      } catch {
        return;
      }
      const content = payload && payload.content;
      maybeConfirm(content);
      onChatMessage(content, payload && payload.sender && payload.sender.id);
    }
  };
  ws.onclose = async () => {
    ws = null;
    // auto-reconnect if we're still meant to be running
    const rt = await getRuntime();
    if (rt.active && liveConfig && liveConfig.chatroomId) {
      setTimeout(() => connectPusher(liveConfig.chatroomId), 3000);
    }
  };
  ws.onerror = () => {
    try {
      ws.close();
    } catch {}
  };
}

function disconnectPusher() {
  if (ws) {
    try {
      ws.onclose = null;
      ws.close();
    } catch {}
    ws = null;
  }
}

async function maybeConfirm(content) {
  if (!content) return;
  const now = Date.now();
  // drop stale entries, match by content within a 15s window
  pending = pending.filter((p) => now - p.at < 15000);
  const idx = pending.findIndex((p) => p.content === content);
  if (idx !== -1) {
    pending.splice(idx, 1);
    const rt = await getRuntime();
    await setRuntime({ confirmed: rt.confirmed + 1 });
  }
}

// ---------------------------------------------------------------------------
// Send loop
// ---------------------------------------------------------------------------
async function sendContent(content) {
  const config = liveConfig || (await getConfig());
  if (!config.chatroomId || !content) return false;
  try {
    const ref = await sendChatMessage(config.chatroomId, content);
    pending.push({ content, ref, at: Date.now() });
    const rt = await getRuntime();
    await setRuntime({
      messagesSent: rt.messagesSent + 1,
      lastSent: content,
      lastSentAt: Date.now(),
      lastError: "",
    });
    return true;
  } catch (e) {
    await setRuntime({ lastError: String(e.message || e) });
    return false;
  }
}

async function doSend() {
  const config = liveConfig || (await getConfig());
  const content = pickMessage(config.messages);
  if (!content) {
    await setRuntime({ lastError: "No messages configured." });
    return;
  }
  await sendContent(content);
}

// ---------------------------------------------------------------------------
// Spam-along (mode 2): watch chat, join waves of short tokens / emotes.
// ---------------------------------------------------------------------------

// Kick emotes arrive as "[emote:12345:name]" tokens.
function isEmoteOnly(s) {
  return /^(\s*\[emote:\d+:[^\]]+\]\s*)+$/.test(s);
}
function isUnicodeEmojiOnly(s) {
  const stripped = (s || "").replace(/\s/g, "");
  if (!stripped) return false;
  return (
    stripped.replace(
      /[\p{Extended_Pictographic}‍️\u{1F1E6}-\u{1F1FF}]/gu,
      ""
    ) === ""
  );
}
function isShortWord(s, maxLen) {
  const t = (s || "").trim();
  return t.length > 0 && t.length <= maxLen && !/\s/.test(t);
}
// Only join emotes, unicode emoji, or short single words.
function qualifies(content, maxLen) {
  return (
    isEmoteOnly(content) ||
    isUnicodeEmojiOnly(content) ||
    isShortWord(content, maxLen)
  );
}

function pruneChatWindow(windowMs) {
  const cutoff = Date.now() - windowMs;
  if (chatWindow.length && chatWindow[0].at < cutoff) {
    chatWindow = chatWindow.filter((m) => m.at >= cutoff);
  }
}

// Find the most-spammed qualifying token meeting the thresholds, or null.
function detectSpam(config) {
  const map = new Map(); // content -> {count, senders:Set}
  for (const m of chatWindow) {
    if (selfUserId && m.senderId === selfUserId) continue;
    if (!qualifies(m.content, config.spamMaxWordLen)) continue;
    let e = map.get(m.content);
    if (!e) {
      e = { count: 0, senders: new Set() };
      map.set(m.content, e);
    }
    e.count++;
    if (m.senderId != null) e.senders.add(m.senderId);
  }
  let best = null;
  for (const [content, e] of map) {
    const senders = e.senders.size || e.count;
    if (e.count >= config.spamMinCount && senders >= config.spamMinSenders) {
      if (!best || e.count > best.count) best = { content, count: e.count };
    }
  }
  return best;
}

async function onChatMessage(content, senderId) {
  if (typeof content !== "string" || !content) return;

  // Always record to window — liveConfig may be loading after a worker restart.
  const now = Date.now();
  chatWindow.push({ content, senderId, at: now });
  const windowMs = liveConfig ? liveConfig.spamWindowSeconds * 1000 : 8000;
  pruneChatWindow(windowMs);
  if (chatWindow.length > 1000) chatWindow.shift();

  const config = liveConfig;
  if (!config || config.mode !== "spamalong") return;

  const rt = await getRuntime();
  if (!rt.active) return;
  if (now < (rt.spamCooldownUntil || 0)) return; // respect cooldown

  const best = detectSpam(config);
  if (!best) return;

  // set cooldown first so re-entrant messages during the await don't double-fire
  await setRuntime({
    spamCooldownUntil: now + config.spamCooldownSeconds * 1000,
    lastJoin: best.content,
  });
  await sendContent(best.content);
}

function clearSendTimer() {
  if (sendTimer) {
    clearTimeout(sendTimer);
    sendTimer = null;
  }
}

async function scheduleNext() {
  clearSendTimer();
  const config = await getConfig();
  const rt = await getRuntime();
  if (!rt.active) return;
  let delay = Math.max(1, config.intervalSeconds) * 1000;
  if (config.jitter) {
    delay += Math.round((Math.random() * 0.4 - 0.2) * delay); // +/-20%
  }
  sendTimer = setTimeout(async () => {
    await doSend();
    scheduleNext();
  }, delay);
}

// Re-establish the loop + websocket after a service-worker restart.
async function ensureRunning() {
  const rt = await getRuntime();
  if (!rt.active) return;
  const config = await getConfig();
  liveConfig = config;
  if (config.chatroomId) {
    if (!ws) connectPusher(config.chatroomId);
    if (config.mode === "random" && !sendTimer) scheduleNext();
    startKeepAlive();
    startStats();
  }
}

// ---------------------------------------------------------------------------
// Keep-alive: ping a trivial API every 20s so the worker idle timer resets.
// (The open websocket also helps, but this is a belt-and-braces backup.)
// ---------------------------------------------------------------------------
function startKeepAlive() {
  if (keepAliveTimer) return;
  keepAliveTimer = setInterval(() => {
    chrome.runtime.getPlatformInfo().catch(() => {});
  }, 20000);
}
function stopKeepAlive() {
  if (keepAliveTimer) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
  }
}

// Recompute messages/second (last 1s) once a second for the popup readout.
function startStats() {
  if (statsTimer) return;
  statsTimer = setInterval(async () => {
    const now = Date.now();
    const rate = chatWindow.filter((m) => now - m.at <= 1000).length;
    const windowMs = liveConfig ? liveConfig.spamWindowSeconds * 1000 : 8000;
    pruneChatWindow(windowMs);
    await setRuntime({ chatRate: rate });
  }, 1000);
}
function stopStats() {
  if (statsTimer) {
    clearInterval(statsTimer);
    statsTimer = null;
  }
}

// ---------------------------------------------------------------------------
// Toolbar icon / badge
// ---------------------------------------------------------------------------
async function updateIcon(active) {
  try {
    const size = 32;
    const canvas = new OffscreenCanvas(size, size);
    const ctx = canvas.getContext("2d");
    ctx.clearRect(0, 0, size, size);
    ctx.fillStyle = active ? "#53fc18" : "#5a5a5a";
    ctx.beginPath();
    ctx.arc(size / 2, size / 2, size / 2 - 1, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = active ? "#0b0b0b" : "#cccccc";
    ctx.font = "bold 20px sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("K", size / 2, size / 2 + 1);
    const imageData = ctx.getImageData(0, 0, size, size);
    await chrome.action.setIcon({ imageData });
  } catch (e) {
    console.warn("setIcon failed", e);
  }
  await chrome.action.setBadgeText({ text: active ? "ON" : "" });
  await chrome.action.setBadgeBackgroundColor({ color: "#53fc18" });
}

// ---------------------------------------------------------------------------
// Start / stop
// ---------------------------------------------------------------------------
function normalizeInput(input) {
  return {
    username: (input.username || "").trim(),
    mode: input.mode === "spamalong" ? "spamalong" : "random",
    messages: (input.messages || []).map((m) => m.trim()).filter(Boolean),
    intervalSeconds: Math.max(1, Number(input.intervalSeconds) || 30),
    jitter: !!input.jitter,
    spamWindowSeconds: Math.max(2, Number(input.spamWindowSeconds) || 8),
    spamMinCount: Math.max(2, Number(input.spamMinCount) || 5),
    spamMinSenders: Math.max(1, Number(input.spamMinSenders) || 3),
    spamMaxWordLen: Math.max(1, Number(input.spamMaxWordLen) || 5),
    spamCooldownSeconds: Math.max(1, Number(input.spamCooldownSeconds) || 20),
  };
}

async function start(input) {
  const cfg = normalizeInput(input);

  if (!cfg.username) return { ok: false, error: "Enter a channel name." };
  if (cfg.mode === "random" && !cfg.messages.length) {
    return { ok: false, error: "Add at least one message." };
  }

  let chatroomId;
  try {
    chatroomId = await resolveChatroom(cfg.username);
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }

  liveConfig = await setConfig({ ...cfg, chatroomId });
  await setRuntime({
    active: true,
    lastError: "",
    messagesSent: 0,
    confirmed: 0,
    chatRate: 0,
    lastJoin: "",
    spamCooldownUntil: 0,
  });
  pending = [];
  chatWindow = [];

  await setupHeaderRules(cfg.username);
  connectPusher(chatroomId);
  startKeepAlive();
  startStats();
  await updateIcon(true);
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });

  if (cfg.mode === "random") scheduleNext(); // spamalong is event-driven
  return { ok: true, chatroomId };
}

async function stop() {
  await setRuntime({ active: false });
  clearSendTimer();
  stopKeepAlive();
  stopStats();
  disconnectPusher();
  await clearHeaderRules();
  chrome.alarms.clear(KEEPALIVE_ALARM);
  chatWindow = [];
  await updateIcon(false);
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Messaging from popup
// ---------------------------------------------------------------------------
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    if (msg.action === "start") {
      sendResponse(await start(msg.config));
    } else if (msg.action === "saveConfig") {
      const cfg = normalizeInput(msg.config || {});
      const saved = await setConfig(cfg);
      const rt = await getRuntime();
      if (rt.active) liveConfig = saved;
      sendResponse({ ok: true });
    } else if (msg.action === "stop") {
      sendResponse(await stop());
    } else if (msg.action === "getStatus") {
      const config = await getConfig();
      const runtime = await getRuntime();
      sendResponse({
        config,
        runtime,
        hasToken: !!(await getAuthToken()),
      });
    } else if (msg.action === "sendOnce") {
      const config = await getConfig();
      if (!config.chatroomId && config.username) {
        try {
          config.chatroomId = await resolveChatroom(config.username);
          await setConfig({ chatroomId: config.chatroomId });
        } catch (e) {
          sendResponse({ ok: false, error: String(e.message || e) });
          return;
        }
      }
      await doSend();
      const runtime = await getRuntime();
      sendResponse({ ok: !runtime.lastError, error: runtime.lastError });
    }
  })();
  return true; // async response
});

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) ensureRunning();
});
chrome.runtime.onStartup.addListener(() => ensureRunning());
chrome.runtime.onInstalled.addListener(async () => {
  const rt = await getRuntime();
  await updateIcon(rt.active);
});

// Run on every worker wake-up.
ensureRunning();
(async () => {
  const rt = await getRuntime();
  updateIcon(rt.active);
})();
