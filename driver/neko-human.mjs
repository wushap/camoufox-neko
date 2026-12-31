#!/usr/bin/env node
/**
 * neko-human.mjs — Zero-dependency humanized visual & OS-level Xorg controller for camoufox-neko (Neko v3).
 *
 * Features:
 *   - Authenticates against Neko v3 REST API + WebSocket (/api/ws)
 *   - Humanized mouse movement: cubic Bezier curve + Fitts's Law S-curve timing +
 *     subtle overshoot & micro-jitter + persistent cursor position across CLI calls
 *   - Humanized click / double-click / drag (sliders, Turnstile) with random dwell & hold
 *   - Humanized typing: Gaussian inter-key intervals for ASCII; clipboard+Ctrl+V for CJK/Unicode
 *   - Pure visual navigation (goto <url>) without needing BiDi or CDP
 *   - Screenshot via /api/room/screen/shot.jpg (or cast.jpg)
 *   - Control lock handoff (take / release) so Agent & Human never fight over mouse
 *   - Live container mode switching: bidi <-> pure (via docker exec camoufox-mode)
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_DIR = path.resolve(__dirname, "..");

function loadRuntimeEnv() {
  const envFile = path.join(PROJECT_DIR, ".env.runtime");
  const out = {};
  if (fs.existsSync(envFile)) {
    for (const line of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (m) out[m[1]] = m[2].trim();
    }
  }
  return out;
}

const RUNTIME = loadRuntimeEnv();
const NEKO_URL = (process.env.NEKO_URL || `http://127.0.0.1:${RUNTIME.NEKO_HTTP_PORT || 8080}`).replace(/\/+$/, "");
const NEKO_USER = process.env.NEKO_USER || "admin";
const NEKO_PASS = process.env.NEKO_PASS || RUNTIME.NEKO_ADMIN_PASSWORD || "admin";
const CONTAINER_NAME = process.env.CONTAINER_NAME || RUNTIME.CONTAINER_NAME || "camoufox-neko-local";
const CURSOR_STATE_FILE = process.env.NEKO_CURSOR_FILE || `/tmp/neko-cursor-${CONTAINER_NAME.replace(/[^a-zA-Z0-9._-]/g, "_")}.json`;

// X11 KeySym constants
const KEYSYMS = {
  BackSpace: 0xff08,
  Tab: 0xff09,
  Return: 0xff0d,
  Enter: 0xff0d,
  Escape: 0xff1b,
  Esc: 0xff1b,
  Delete: 0xffff,
  Home: 0xff50,
  Left: 0xff51,
  Up: 0xff52,
  Right: 0xff53,
  Down: 0xff54,
  PageUp: 0xff55,
  PageDown: 0xff56,
  End: 0xff57,
  Shift_L: 0xffe1,
  Control_L: 0xffe3,
  Ctrl: 0xffe3,
  Alt_L: 0xffe9,
  Alt: 0xffe9,
  Super_L: 0xffeb,
  Space: 0x0020,
  F1: 0xffbe,
  F2: 0xffbf,
  F3: 0xffc0,
  F4: 0xffc1,
  F5: 0xffc2,
  F6: 0xffc3,
  F7: 0xffc4,
  F8: 0xffc5,
  F9: 0xffc6,
  F10: 0xffc7,
  F11: 0xffc8,
  F12: 0xffc9,
};

const SHIFT_CHARS = new Set('~!@#$%^&*()_+{}|:"<>?ABCDEFGHIJKLMNOPQRSTUVWXYZ');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, Math.max(0, ms)));
}

function randRange(min, max) {
  return min + Math.random() * (max - min);
}

function randGauss(mean, std, min, max) {
  let u = 0;
  let v = 0;
  while (u === 0) u = Math.random();
  while (v === 0) v = Math.random();
  const z = Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
  return Math.min(max, Math.max(min, mean + z * std));
}

function readCursor(fallbackX = 640, fallbackY = 400) {
  try {
    const d = JSON.parse(fs.readFileSync(CURSOR_STATE_FILE, "utf8"));
    if (Number.isFinite(d.x) && Number.isFinite(d.y)) return { x: d.x, y: d.y };
  } catch {}
  return { x: fallbackX, y: fallbackY };
}

function saveCursor(x, y) {
  try {
    fs.writeFileSync(CURSOR_STATE_FILE, JSON.stringify({ x: Math.round(x), y: Math.round(y), ts: Date.now() }));
  } catch {}
}

class NekoClient {
  constructor(baseUrl, username, password) {
    this.baseUrl = baseUrl;
    this.username = username;
    this.password = password;
    this.token = null;
    this.cookie = null;
    this.sessionId = null;
    this.ws = null;
  }

  authHeaders(extra = {}) {
    const h = { ...extra };
    if (this.token) h["Authorization"] = `Bearer ${this.token}`;
    if (this.cookie) h["Cookie"] = this.cookie;
    return h;
  }

  async login() {
    const res = await fetch(`${this.baseUrl}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: this.username, password: this.password }),
    });
    if (!res.ok) {
      throw new Error(`Neko login failed (${res.status}): ${await res.text()}`);
    }
    const setCookie = res.headers.get("set-cookie");
    if (setCookie) {
      this.cookie = setCookie.split(";")[0];
    }
    const data = await res.json();
    this.sessionId = data.id;
    if (data.token) this.token = data.token;
    return data;
  }

  async logout() {
    try {
      await fetch(`${this.baseUrl}/api/logout`, {
        method: "POST",
        headers: this.authHeaders(),
      });
    } catch {}
  }

  async apiJson(method, endpoint, body = undefined) {
    const opts = {
      method,
      headers: this.authHeaders(body !== undefined ? { "Content-Type": "application/json" } : {}),
    };
    if (body !== undefined) opts.body = JSON.stringify(body);
    const res = await fetch(`${this.baseUrl}${endpoint}`, opts);
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`API ${method} ${endpoint} failed (${res.status}): ${text}`);
    }
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  async screenshot(outPath, quality = 90) {
    const res = await fetch(`${this.baseUrl}/api/room/screen/shot.jpg?quality=${quality}`, {
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw new Error(`Screenshot failed (${res.status}): ${await res.text()}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    fs.writeFileSync(outPath, buf);
    return { path: path.resolve(outPath), bytes: buf.length };
  }

  async connectWs() {
    const wsBase = this.baseUrl.replace(/^http/, "ws");
    const qs = this.token ? `?token=${encodeURIComponent(this.token)}` : "";
    const wsUrl = `${wsBase}/api/ws${qs}`;
    const headers = {};
    if (this.cookie) headers["Cookie"] = this.cookie;
    if (this.token) headers["Authorization"] = `Bearer ${this.token}`;

    return new Promise((resolve, reject) => {
      // Node 22+/26 built-in WebSocket supports headers via undici options or token query
      let ws;
      try {
        ws = Object.keys(headers).length ? new WebSocket(wsUrl, { headers }) : new WebSocket(wsUrl);
      } catch {
        ws = new WebSocket(wsUrl);
      }
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        reject(new Error("WebSocket connect timeout"));
      }, 8000);

      ws.addEventListener("open", () => {
        clearTimeout(timer);
        this.ws = ws;
        resolve();
      });
      ws.addEventListener("error", (ev) => {
        clearTimeout(timer);
        reject(new Error(`WebSocket error: ${ev?.message || "connection failed"}`));
      });
    });
  }

  sendEvent(event, payload = undefined) {
    if (!this.ws || this.ws.readyState !== 1) {
      throw new Error("WebSocket is not open");
    }
    const msg = payload === undefined ? { event } : { event, payload };
    this.ws.send(JSON.stringify(msg));
  }

  async close() {
    if (this.ws) {
      try { this.ws.close(); } catch {}
      this.ws = null;
    }
    await this.logout();
  }

  async takeControl() {
    try {
      await this.apiJson("POST", "/api/room/control/take");
    } catch {
      await this.apiJson("POST", "/api/room/control/request");
    }
  }

  async releaseControl() {
    try {
      await this.apiJson("POST", "/api/room/control/release");
    } catch {}
  }

  /**
   * Cubic Bezier curve + Fitts's Law S-curve velocity + subtle overshoot + micro-jitter
   */
  async humanMove(targetX, targetY, opts = {}) {
    const screen = await this.apiJson("GET", "/api/room/screen");
    const maxW = screen?.width || 1920;
    const maxH = screen?.height || 1080;

    const clampX = (v) => Math.max(0, Math.min(maxW - 1, Math.round(v)));
    const clampY = (v) => Math.max(0, Math.min(maxH - 1, Math.round(v)));

    const start = readCursor(Math.round(maxW * 0.5), Math.round(maxH * 0.5));
    const endX = clampX(targetX);
    const endY = clampY(targetY);

    const dx = endX - start.x;
    const dy = endY - start.y;
    const dist = Math.hypot(dx, dy);

    if (dist < 2) {
      this.sendEvent("control/move", { x: endX, y: endY });
      saveCursor(endX, endY);
      return { from: start, to: { x: endX, y: endY }, steps: 1 };
    }

    // Fitts-like duration: ~180ms for short moves up to ~750ms for across-screen
    const durationMs = opts.durationMs || Math.min(820, Math.max(160, 130 + Math.sqrt(dist) * 18 + randRange(-30, 50)));
    const steps = Math.max(14, Math.min(95, Math.round(durationMs / randRange(8, 13))));

    // Randomize optional slight overshoot on medium/long distances
    const doOvershoot = opts.overshoot !== false && dist > 140 && Math.random() < 0.45;
    const overshootDist = doOvershoot ? randRange(3, 9) : 0;
    const ux = dx / dist;
    const uy = dy / dist;
    const aimX = clampX(endX + ux * overshootDist);
    const aimY = clampY(endY + uy * overshootDist);

    // Perpendicular vector for cubic Bezier control points
    const px = -uy;
    const py = ux;
    const spread = Math.min(180, dist * randRange(0.12, 0.34));
    const sign1 = Math.random() < 0.5 ? 1 : -1;
    const sign2 = Math.random() < 0.7 ? sign1 : -sign1;

    const c1x = start.x + dx * randRange(0.22, 0.38) + px * spread * sign1 * randRange(0.4, 1.0);
    const c1y = start.y + dy * randRange(0.22, 0.38) + py * spread * sign1 * randRange(0.4, 1.0);
    const c2x = start.x + dx * randRange(0.62, 0.82) + px * spread * sign2 * randRange(0.2, 0.7);
    const c2y = start.y + dy * randRange(0.62, 0.82) + py * spread * sign2 * randRange(0.2, 0.7);

    // Smoothstep + subtle asymmetry easing (faster start, gentle landing)
    const ease = (t) => {
      const s = t * t * (3 - 2 * t);
      return Math.pow(s, 0.88);
    };

    const stepDelay = durationMs / steps;
    for (let i = 1; i <= steps; i++) {
      const t = ease(i / steps);
      const mt = 1 - t;
      const bx = mt * mt * mt * start.x + 3 * mt * mt * t * c1x + 3 * mt * t * t * c2x + t * t * t * aimX;
      const by = mt * mt * mt * start.y + 3 * mt * mt * t * c1y + 3 * mt * t * t * c2y + t * t * t * aimY;
      // Add tiny hand tremor during mid-flight, damping to 0 near target
      const tremorAmp = Math.sin(Math.PI * (i / steps)) * 1.3;
      const x = clampX(bx + randRange(-tremorAmp, tremorAmp));
      const y = clampY(by + randRange(-tremorAmp, tremorAmp));
      this.sendEvent("control/move", { x, y });
      await sleep(stepDelay * randRange(0.75, 1.25));
    }

    // Correct overshoot gently back onto the exact target
    if (doOvershoot) {
      await sleep(randRange(18, 45));
      const corrSteps = Math.floor(randRange(4, 7));
      for (let i = 1; i <= corrSteps; i++) {
        const f = i / corrSteps;
        const x = clampX(aimX + (endX - aimX) * f);
        const y = clampY(aimY + (endY - aimY) * f);
        this.sendEvent("control/move", { x, y });
        await sleep(randRange(10, 20));
      }
    }

    saveCursor(endX, endY);
    return { from: start, to: { x: endX, y: endY }, steps, durationMs: Math.round(durationMs), overshoot: doOvershoot };
  }

  async humanClick(x, y, { button = 1, doubleClick = false, jitter = 2 } = {}) {
    const tx = Math.round(x + randRange(-jitter, jitter));
    const ty = Math.round(y + randRange(-jitter, jitter));
    const moveRes = await this.humanMove(tx, ty);
    await sleep(randRange(55, 165)); // human hover pause before clicking

    const doOneClick = async () => {
      this.sendEvent("control/buttondown", { code: button, x: tx, y: ty });
      await sleep(randRange(48, 118)); // human finger press dwell
      this.sendEvent("control/buttonup", { code: button, x: tx, y: ty });
    };

    await doOneClick();
    if (doubleClick) {
      await sleep(randRange(75, 140));
      await doOneClick();
    }
    await sleep(randRange(40, 90));
    return { clicked: { x: tx, y: ty }, button, doubleClick, move: moveRes };
  }

  async humanDrag(x1, y1, x2, y2, { button = 1 } = {}) {
    await this.humanMove(x1, y1);
    await sleep(randRange(80, 180));
    this.sendEvent("control/buttondown", { code: button, x: Math.round(x1), y: Math.round(y1) });
    await sleep(randRange(70, 150));
    const moveRes = await this.humanMove(x2, y2, { durationMs: randRange(480, 920), overshoot: true });
    await sleep(randRange(70, 160));
    this.sendEvent("control/buttonup", { code: button, x: Math.round(x2), y: Math.round(y2) });
    await sleep(randRange(50, 110));
    return { dragged: { from: [x1, y1], to: [x2, y2] }, move: moveRes };
  }

  async humanScroll(deltaY, steps = 5) {
    // Neko/Xorg uses negative delta_y to scroll down, positive to scroll up;
    // expose intuitive positive=down, negative=up to callers.
    const perStep = -deltaY / steps;
    for (let i = 0; i < steps; i++) {
      // Bell-shaped scroll cadence
      const weight = 0.65 + 0.7 * Math.sin((Math.PI * (i + 0.5)) / steps);
      const dy = Math.round(perStep * weight) || (deltaY > 0 ? -1 : 1);
      this.sendEvent("control/scroll", { delta_x: 0, delta_y: dy, control_key: false });
      await sleep(randRange(45, 120));
    }
    return { scrolled: deltaY, steps };
  }

  async sendKeyCombo(spec) {
    const parts = spec.split("+").map((p) => p.trim()).filter(Boolean);
    const syms = parts.map((p) => {
      const lower = p.toLowerCase();
      if (lower === "ctrl" || lower === "control") return KEYSYMS.Control_L;
      if (lower === "shift") return KEYSYMS.Shift_L;
      if (lower === "alt") return KEYSYMS.Alt_L;
      if (lower === "super" || lower === "meta") return KEYSYMS.Super_L;
      if (KEYSYMS[p] !== undefined) return KEYSYMS[p];
      // Case-insensitive lookup in KEYSYMS
      const hit = Object.keys(KEYSYMS).find((k) => k.toLowerCase() === lower);
      if (hit) return KEYSYMS[hit];
      if (p.length === 1) return p.charCodeAt(0);
      throw new Error(`Unknown key name: ${p}`);
    });

    for (const s of syms) {
      this.sendEvent("control/keydown", { keysym: s });
      await sleep(randRange(18, 45));
    }
    await sleep(randRange(35, 85));
    for (const s of [...syms].reverse()) {
      this.sendEvent("control/keyup", { keysym: s });
      await sleep(randRange(15, 40));
    }
    await sleep(randRange(30, 70));
  }

  async humanType(text) {
    const isAscii = /^[\x20-\x7e\n\t]*$/.test(text);
    if (!isAscii) {
      // Unicode / CJK: set clipboard then paste via OS shortcut
      await this.apiJson("POST", "/api/room/clipboard", { text });
      await sleep(randRange(60, 140));
      this.sendEvent("control/paste", { text });
      await sleep(randRange(80, 160));
      return { method: "clipboard_paste", length: text.length };
    }

    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === "\n") {
        await this.sendKeyCombo("Return");
        continue;
      }
      if (ch === "\t") {
        await this.sendKeyCombo("Tab");
        continue;
      }
      const code = ch.charCodeAt(0);
      const needsShift = SHIFT_CHARS.has(ch);
      if (needsShift) {
        this.sendEvent("control/keydown", { keysym: KEYSYMS.Shift_L });
        await sleep(randRange(14, 34));
      }
      this.sendEvent("control/keydown", { keysym: code });
      await sleep(randGauss(52, 18, 22, 115));
      this.sendEvent("control/keyup", { keysym: code });
      if (needsShift) {
        await sleep(randRange(12, 30));
        this.sendEvent("control/keyup", { keysym: KEYSYMS.Shift_L });
      }
      // Inter-key flight time (slightly slower at spaces/punctuation)
      const pauseBoost = ch === " " || ch === "." || ch === "/" ? 1.35 : 1.0;
      await sleep(randGauss(82 * pauseBoost, 30, 28, 230));
    }
    return { method: "keystrokes", length: text.length };
  }
}

function runModeCmd(sub) {
  const out = execFileSync("docker", ["exec", CONTAINER_NAME, "camoufox-mode", sub], {
    encoding: "utf8",
  }).trim();
  try {
    return JSON.parse(out);
  } catch {
    return { raw: out };
  }
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (!cmd || cmd === "-h" || cmd === "--help") {
    console.log(`Usage: neko-human.mjs <command> [args...]
Commands:
  status                         Show Neko screen, control lock, and Camoufox mode (bidi/pure)
  mode <status|bidi|pure>        Switch live browser between BiDi and zero-protocol Pure mode
  screenshot <out.jpg> [quality] Capture live Xorg screenshot via Neko REST API
  move <x> <y>                   Humanized Bezier mouse move
  click <x> <y> [--button N] [--double]
                                 Humanized Bezier move + hover + click
  drag <x1> <y1> <x2> <y2>       Humanized drag (for sliders/Turnstile)
  scroll <deltaY> [steps]        Segmented inertial scroll (positive=down, negative=up)
  type "<text>"                  Humanized typing (ASCII keystrokes, CJK clipboard paste)
  key "<combo>"                  Press key or combo (e.g. Return, Escape, ctrl+l, ctrl+a)
  goto "<url>"                   Pure visual navigation via Ctrl+L + humanized typing + Enter
  control <take|release|status>  Manage Neko host control lock (Agent <-> Human handoff)
Env overrides: NEKO_URL, NEKO_USER, NEKO_PASS, CONTAINER_NAME`);
    process.exit(0);
  }

  if (cmd === "mode") {
    const sub = args[1] || "status";
    console.log(JSON.stringify(runModeCmd(sub), null, 2));
    return;
  }

  const client = new NekoClient(NEKO_URL, NEKO_USER, NEKO_PASS);
  await client.login();

  try {
    if (cmd === "status") {
      const [screen, control, stats] = await Promise.all([
        client.apiJson("GET", "/api/room/screen"),
        client.apiJson("GET", "/api/room/control"),
        client.apiJson("GET", "/api/stats"),
      ]);
      let camoufoxMode = null;
      try { camoufoxMode = runModeCmd("status"); } catch {}
      console.log(JSON.stringify({ container: CONTAINER_NAME, neko_url: NEKO_URL, screen, control, stats, camoufoxMode }, null, 2));
      return;
    }

    if (cmd === "screenshot") {
      const outPath = args[1] || "/tmp/neko-shot.jpg";
      const quality = Number(args[2] || 90);
      const res = await client.screenshot(outPath, quality);
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (cmd === "control") {
      const sub = args[1] || "status";
      if (sub === "take") {
        await client.takeControl();
      } else if (sub === "release") {
        await client.releaseControl();
      }
      const st = await client.apiJson("GET", "/api/room/control");
      console.log(JSON.stringify(st, null, 2));
      return;
    }

    // Commands below need WebSocket OS-level input
    await client.connectWs();
    await client.takeControl();
    await sleep(80);

    if (cmd === "move") {
      const res = await client.humanMove(Number(args[1]), Number(args[2]));
      console.log(JSON.stringify(res, null, 2));
    } else if (cmd === "click") {
      const x = Number(args[1]);
      const y = Number(args[2]);
      const doubleClick = args.includes("--double");
      const btnIdx = args.indexOf("--button");
      const button = btnIdx !== -1 ? Number(args[btnIdx + 1]) : 1;
      const res = await client.humanClick(x, y, { button, doubleClick });
      console.log(JSON.stringify(res, null, 2));
    } else if (cmd === "drag") {
      const res = await client.humanDrag(Number(args[1]), Number(args[2]), Number(args[3]), Number(args[4]));
      console.log(JSON.stringify(res, null, 2));
    } else if (cmd === "scroll") {
      const res = await client.humanScroll(Number(args[1]), Number(args[2] || 5));
      console.log(JSON.stringify(res, null, 2));
    } else if (cmd === "type") {
      const res = await client.humanType(args[1] ?? "");
      console.log(JSON.stringify(res, null, 2));
    } else if (cmd === "key") {
      await client.sendKeyCombo(args[1]);
      console.log(JSON.stringify({ pressed: args[1] }, null, 2));
    } else if (cmd === "goto") {
      const url = args[1];
      if (!url) throw new Error("Missing URL");
      // Focus browser window slightly away from edges, open address bar, paste/type URL, Enter
      await client.sendKeyCombo("ctrl+l");
      await sleep(randRange(120, 240));
      await client.sendKeyCombo("ctrl+a");
      await sleep(randRange(60, 120));
      const typed = await client.humanType(url);
      await sleep(randRange(100, 220));
      await client.sendKeyCombo("Return");
      console.log(JSON.stringify({ navigated: url, typed }, null, 2));
    } else {
      throw new Error(`Unknown command: ${cmd}`);
    }
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error("[neko-human] ERROR:", err.message);
  process.exit(1);
});
