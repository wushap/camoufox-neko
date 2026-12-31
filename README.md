# camoufox-neko

> Dual-mode anti-detect Docker browser for AI Agents — fusing **[Camoufox / Camoucat](https://github.com/daijro/camoucat)** (C++-level Firefox anti-detection & GeoIP-aligned fingerprinting) with **[m1k1o/neko v3](https://github.com/m1k1o/neko)** (60fps WebRTC streaming, Xorg OS-level `isTrusted` input, and human-in-the-loop control locks).
>
> 面向 AI Agent 的双模反检测 Docker 浏览器：将 **Camoufox / Camoucat** 的引擎级指纹反风控与 **`m1k1o/neko` v3** 的低延迟 WebRTC 推流、系统级 Xorg 拟人输入及控制权锁合二为一。

---

## Why Combine Both? / 为什么融合这两个项目？

| Capability | Stock `m1k1o/neko` | Stock `camoufox-bidi` + noVNC | **`camoufox-neko`** |
| :--- | :--- | :--- | :--- |
| **Fast DOM / JS / A11y Control** | None by default (no CDP/BiDi) | WebDriver BiDi (`9222`) | **Default WebDriver BiDi** (fast, zero vision tokens) |
| **Anti-Detect Fingerprinting** | None (`--disable-gpu`, `--bwsi`, Linux fonts) | C++ Camoufox + GeoIP full-stack alignment | **C++ Camoufox/Camoucat + GeoIP alignment + Xorg 1:1 resolution sync** |
| **Behavior / `isTrusted` Fallback** | X11 teleport clicks unless custom driver | noVNC only, no scripted Bezier API | **Built-in cubic Bezier + Fitts's Law Xorg driver (`allTrusted: true`)** |
| **Zero-Protocol Stealth Mode** | Always 0 debug ports | Always runs `--remote-debugging-port` | **Live 2–3s hot-switch `bidi ↔ pure` (0 debug ports, keeps tabs & cookies)** |
| **Human-in-the-Loop (HITL)** | 60fps WebRTC + audio + control lock | noVNC (no audio, low FPS, no lock) | **60fps WebRTC + single-port MUX (`59000`) + Agent/Human control lock** |
| **Persistent Identity per Exit IP** | Cleans cookies on shutdown by default | Manual single volume | **Auto-named `camoufox-neko-<EXIT_IP>` + pinned `fingerprint.json` per IP** |

---

## Architecture: Three-Tier Progressive Escalation / 三档渐进降级架构

```text
Host / AI Agent
├── Tier 1 (Default) : driver/bidi-client.mjs (or Playwright) ─▶ ws://127.0.0.1:9223 (WebDriver BiDi)
├── Tier 2 (Fallback): driver/neko-human.mjs (Bezier Xorg)    ─▶ http://127.0.0.1:8080 (Neko REST + WS)
├── Tier 3 (Stealth) : driver/neko-human.mjs mode pure        ─▶ supervisorctl swaps to 0-debug-port process
└── Human Takeover   : Browser at http://127.0.0.1:8080       ─▶ 60fps WebRTC (single-port 59000 UDP/TCP MUX)
                                │
                                ▼
┌────────────────── Container: camoufox-neko-<EXIT_IP> ──────────────────┐
│  m1k1o/neko v3 (Go + Pion WebRTC + GStreamer + PulseAudio)             │
│  Xorg :99 (auto-synced via xrandr to fingerprint SCREEN_W×SCREEN_H)    │
│  Openbox (frameless maximized) + proxy-relay + tcp-forward             │
│  supervisord mutually-exclusive browser processes (shared /profile):   │
│    ├─ [default] camoufox-bidi (--remote-debugging-port + RDP)          │
│    └─ [on-call] camoufox-pure (0 debugging ports, 0 RemoteAgent)       │
└────────────────────────────────────────────────────────────────────────┘
```

1. **Tier 1 — Default Fast Mode (`bidi`)**: 90% of tasks use WebDriver BiDi (`9223`) directly for structured DOM access, JS evaluation, and downloads.
2. **Tier 2 — Same-Window Visual + Bezier Fallback**: Without restarting the browser, switch to `driver/neko-human.mjs` to capture screenshots (`/api/room/screen/shot.jpg`) and send humanized cubic-Bezier mouse trajectories, overshoot corrections, random press dwells, and Gaussian keystrokes (`event.isTrusted === true`).
3. **Tier 3 — Zero-Protocol Pure Mode (`pure`)**: Run `node driver/neko-human.mjs mode pure`. `supervisord` stops `camoufox-bidi` & `tcp-forward`, cleans `WebDriverBiDiServer.json`, disables `devtools.debugger.remote-enabled`, and starts `camoufox-pure` with **zero debugging ports** in ~2–3s while preserving open tabs, cookies, pinned fingerprint, and the live WebRTC stream.

---

## Verified Anti-Bot Benchmark Results / 实测风控检测成绩

Tested across both **Tier 1 (`bidi`)** and **Tier 3 (`pure` zero-protocol + Bezier visual)** modes:

| Detection Suite | Mode | Result |
| :--- | :--- | :--- |
| **`iphey.com`** | Tier 1 (`bidi`) | **Trustworthy — MX SCORE `100/100`** (Browser / Location / IP / Hardware / Software all green) |
| **`creepjs`** | Tier 1 (`bidi`) | **`0% headless`**, **`0% stealth`**, ServiceWorker & main thread 100% consistent, Fonts `Like Windows 11` |
| **`browserleaks.com/webrtc`** | Tier 1 (`bidi`) | Proxy exit IP only, **0 local/public WebRTC leak** (mDNS `.local` obfuscated) |
| **`bot.sannysoft.com`** | Tier 1 & Tier 3 | All Firefox-applicable checks & Fingerprint Scanner checks (`PHANTOM_*`, `SELENIUM_DRIVER`, `WebGL`, `Canvas1..5`) **passed** |
| **`browserscan.net/bot-detection`** | **Tier 3 (`pure` visual)** | **`Test Results: Normal`** (Webdriver / User-Agent / CDP / Navigator all clean; Firefox robot bar gone) |
| **In-Page Event Telemetry** | Tier 2 (`neko-human.mjs`) | 34 curved `mousemove` events + 1 `click`, **`100% event.isTrusted === true`** |

---

## Quick Start / 快速上手

### 1. Launch with Exit-IP Auto-Naming

```bash
git clone https://github.com/wushap/camoufox-neko.git
cd camoufox-neko

# Probes live exit IP via your proxy, names container `camoufox-neko-<EXIT_IP>`,
# binds isolated profile volume `camoufox-neko-profile-<EXIT_IP>`, builds & starts:
./up.sh http://127.0.0.1:7897
```

> **Multi-IP Parallel Instances**: Run multiple exit IPs simultaneously with distinct port sets:
> ```bash
> NEKO_HTTP_PORT=8081 NEKO_MUX_PORT=59001 BIDI_HOST_PORT=9224 RDP_HOST_PORT=16002 \
>   ./up.sh http://127.0.0.1:7898
> ```
> **Fast Local Build**: If you already have a local Camoufox image (`camoufox-bidi`), set `DOCKERFILE=Dockerfile.local BUILD_FLAG=1 ./up.sh`.

### 2. Operate via Tier 1 / Tier 2 / Tier 3 Drivers (Zero npm dependencies, Node 22+)

```bash
# Check Neko screen alignment, control lock, and active mode
node driver/neko-human.mjs status

# Tier 1: BiDi fast control
node driver/bidi-client.mjs goto "https://bot.sannysoft.com/"
node driver/bidi-client.mjs probe
node driver/bidi-client.mjs eval "document.title"

# Tier 2: Same-window visual + humanized Bezier OS input
node driver/neko-human.mjs screenshot /tmp/shot.jpg
node driver/neko-human.mjs move 780 420
node driver/neko-human.mjs click 520 350
node driver/neko-human.mjs drag 300 400 580 402
node driver/neko-human.mjs scroll 6 4        # positive=down, negative=up
node driver/neko-human.mjs type "hello"      # ASCII keystrokes; CJK auto-uses clipboard+Ctrl+V

# Tier 3: Hot-switch to zero-protocol Pure mode & back (preserves tabs & cookies)
node driver/neko-human.mjs mode pure
node driver/neko-human.mjs goto "https://www.browserscan.net/bot-detection"
node driver/neko-human.mjs mode bidi

# Human-in-the-Loop takeover: open http://127.0.0.1:8080 (admin / admin)
node driver/neko-human.mjs control release
node driver/neko-human.mjs control take
```

---

## Keeping Up With Upstream Releases / 如何自动跟进双上游更新

This repository tracks **three upstreams** declaratively in [`versions.json`](./versions.json):
- **`m1k1o/neko`** (`ghcr.io/m1k1o/neko/base`)
- **`daijro/camoucat`** (formerly `daijro/camoufox`)
- **`apify/camoufox-js`** (npm `camoufox-js`)

### Automated GitHub Actions Pipeline
1. **Daily Upstream Watcher ([`.github/workflows/track-upstreams.yml`](./.github/workflows/track-upstreams.yml))**:
   - Checks GitHub Releases (`m1k1o/neko`, `daijro/camoucat`) and npm (`camoufox-js`) every day at `02:00 UTC` (or manually via *Run workflow*).
   - When any upstream publishes a new version, it automatically updates `versions.json` + `Dockerfile` default `ARG`s and opens a **`chore/upstream-sync` Pull Request** with direct release note links.
2. **Automated Build, Smoke-Test & GHCR Publish ([`.github/workflows/ci-build.yml`](./.github/workflows/ci-build.yml))**:
   - Every PR and push to `main` builds the full image and boots a live container in CI to verify:
     - Neko `/health` responds `200 OK`
     - `camoufox-bidi` runs with BiDi listening
     - `camoufox-mode pure` cleanly shuts down BiDi & RDP ports (`bidi_port_listening == "no"`)
     - `camoufox-mode bidi` cleanly restores BiDi
   - Merging to `main` (or tagging `v*`) publishes the verified image to **`ghcr.io/wushap/camoufox-neko:latest`** (and version-pinned tags).
3. **Local Manual Check**:
   ```bash
   ./scripts/check-updates.sh          # inspect version drift
   ./scripts/check-updates.sh --apply  # bump versions.json & Dockerfile locally
   BUILD_FLAG=1 ./up.sh                # rebuild and recreate with new upstream versions
   ```

---

## Persistence Guarantee / 重启持久化说明

- Cookies, LocalStorage, history, and open tabs live in the named volume `camoufox-neko-profile-<EXIT_IP>` (`/profile`).
- Generated fingerprints are pinned in `/profile/fingerprint.json`. Restarting the container under the same proxy exit IP reuses the exact pinned fingerprint (UA, OS, WebGL, fonts, Canvas/Audio seeds, screen, timezone, locale, and coordinates) with zero drift.
- Avoid `docker compose down -v` (the `-v` flag deletes named volumes).

---

## Credits & License

- Built on [m1k1o/neko](https://github.com/m1k1o/neko) and [daijro/camoucat](https://github.com/daijro/camoucat) / [apify/camoufox-js](https://github.com/apify/camoufox-js).
- Licensed under [MIT](./LICENSE).
