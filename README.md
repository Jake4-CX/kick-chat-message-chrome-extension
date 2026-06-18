# Kick Auto Chatter

A Chrome extension (Manifest V3) that automates chat messages on [Kick.com](https://kick.com) using your own logged-in session. Built for personal fun — not for spam, botting, or evading moderation.

> **Note to Kick:** This extension uses a single user's own session and is not intended to cause spam or disrupt chat. It's a personal tool, no different from a user typing quickly. Please don't be mad 🙏

---

## Features

- **Random mode** — posts a random message from your list every N seconds
- **Spam-along mode** — watches live chat and joins in when users are spamming the same emote or short word
- Uses your real session (bearer token, cookies, XSRF) — no credentials are stored beyond your own browser
- Live chat rate display (messages/sec)
- Configurable interval, jitter, cooldowns, and thresholds
- Green icon + `ON` badge while active

---

## Install

1. Go to `chrome://extensions`
2. Enable **Developer mode** (top-right toggle)
3. Click **Load unpacked** and select this folder
4. Open [kick.com](https://kick.com) while logged in — the extension captures your auth token from normal API traffic
5. Click the extension icon, configure, and hit **Start**

> The popup shows `Auth token: captured ✓` once it's ready. You only need to visit kick.com once per session.

---

## Modes

### Random

Pick a channel, write one message per line, set an interval. Every tick it picks one at random and sends it. With N messages, each has a `100/N%` chance of being picked.

Optional **±20% jitter** randomises the timing so it doesn't look mechanical.

### Spam-along

Watches the live chat via Kick's Pusher websocket. When enough people spam the same token, it joins in — but only if that token is:

- A **Kick emote** (e.g. `[emote:12345:name]`)
- A **unicode emoji**
- A **short word** (≤ max length, default 5 characters)

Longer phrases are never joined. A configurable **cooldown** (default 20s) prevents it from looping. The extension excludes its own messages from the counts.

**Tunable settings:**

| Setting | Default | Description |
| --- | --- | --- |
| Join after copies | 5 | How many repeats of a token trigger a join |
| From users | 3 | Minimum distinct senders required |
| Window (s) | 8 | Sliding analysis window in seconds |
| Max word len | 5 | Plain words only qualify if this short |
| Cooldown (s) | 20 | Wait after joining before joining again |

---

## How the auth token is captured

A `webRequest` listener watches outgoing requests to `kick.com/api/*` and stores the `Authorization: Bearer …` header it sees. Nothing is sent anywhere — it stays in your browser's local extension storage and is only replayed back to Kick's own API.

---

## Caveats

- Kick's slow-mode, rate limits, and spam filters still apply. Any errors (rate limited, banned, slow mode active) surface in the popup.
- This automates **your own** account. Don't use it to harass, flood, or evade bans.
- The extension has no backend — everything runs locally in your browser.
