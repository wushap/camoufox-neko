#!/usr/bin/env node
/**
 * bidi-client.mjs — Lightweight zero-dependency WebDriver BiDi client for camoufox-neko Tier-1 testing.
 * Connects to ws://127.0.0.1:<BIDI_HOST_PORT>/session (default 9223).
 */

import fs from "node:fs";
import path from "node:path";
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
const BIDI_PORT = process.env.BIDI_HOST_PORT || RUNTIME.BIDI_HOST_PORT || "9223";
const BIDI_URL = process.env.BIDI_URL || `ws://127.0.0.1:${BIDI_PORT}/session`;

class BidiClient {
  constructor(url) {
    this.url = url;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
  }

  async connect() {
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        reject(new Error(`BiDi connect timeout (${this.url})`));
      }, 8000);

      ws.addEventListener("open", () => {
        clearTimeout(timer);
        this.ws = ws;
        resolve();
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error(`BiDi connection failed (${this.url})`));
      });
      ws.addEventListener("message", (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.type === "error") {
            reject(new Error(`BiDi ${msg.error}: ${msg.message}`));
          } else {
            resolve(msg.result);
          }
        }
      });
    });
    await this.send("session.new", { capabilities: {} });
  }

  send(method, params = {}, timeoutMs = 30000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`BiDi RPC timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async getActiveContext() {
    const tree = await this.send("browsingContext.getTree", {});
    const first = tree?.contexts?.[0];
    if (!first) throw new Error("No browsingContext found");
    return first.context;
  }

  async evalJs(context, expression) {
    const res = await this.send("script.evaluate", {
      expression,
      target: { context },
      awaitPromise: true,
      resultOwnership: "none",
    });
    if (res.type === "exception") {
      throw new Error(`JS exception: ${res.exceptionDetails?.text || JSON.stringify(res.exceptionDetails)}`);
    }
    return unwrapBidiValue(res.result);
  }

  async close() {
    if (this.ws) {
      try { await this.send("session.end", {}, 2000); } catch {}
      try { this.ws.close(); } catch {}
    }
  }
}

function unwrapBidiValue(node) {
  if (!node || typeof node !== "object") return node;
  if (node.type === "null" || node.type === "undefined") return null;
  if (["string", "number", "boolean"].includes(node.type)) return node.value;
  if (node.type === "array") return (node.value || []).map(unwrapBidiValue);
  if (node.type === "object") {
    const o = {};
    for (const [k, v] of node.value || []) {
      o[typeof k === "string" ? k : String(unwrapBidiValue(k))] = unwrapBidiValue(v);
    }
    return o;
  }
  return node.value ?? node;
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd) {
    console.log(`Usage: bidi-client.mjs <goto|eval|tree|probe|screenshot> [args...]`);
    process.exit(0);
  }

  const client = new BidiClient(BIDI_URL);
  await client.connect();
  try {
    const ctx = await client.getActiveContext();
    if (cmd === "tree") {
      console.log(JSON.stringify(await client.send("browsingContext.getTree", {}), null, 2));
    } else if (cmd === "goto") {
      const url = rest[0];
      const wait = rest[1] || "complete";
      const nav = await client.send("browsingContext.navigate", { context: ctx, url, wait }, 45000);
      console.log(JSON.stringify(nav, null, 2));
    } else if (cmd === "eval") {
      const val = await client.evalJs(ctx, rest[0]);
      console.log(JSON.stringify(val, null, 2));
    } else if (cmd === "probe") {
      const val = await client.evalJs(ctx, `(() => {
        const gl = document.createElement('canvas').getContext('webgl');
        const dbg = gl && gl.getExtension('WEBGL_debug_renderer_info');
        return {
          url: location.href,
          title: document.title,
          webdriver: navigator.webdriver,
          userAgent: navigator.userAgent,
          platform: navigator.platform,
          languages: navigator.languages,
          hardwareConcurrency: navigator.hardwareConcurrency,
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          screen: { w: screen.width, h: screen.height, aw: screen.availWidth, ah: screen.availHeight, dpr: window.devicePixelRatio },
          inner: { w: window.innerWidth, h: window.innerHeight },
          webglVendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : null,
          webglRenderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : null
        };
      })()`);
      console.log(JSON.stringify(val, null, 2));
    } else if (cmd === "screenshot") {
      const outPath = rest[0] || "/tmp/bidi-shot.png";
      const res = await client.send("browsingContext.captureScreenshot", { context: ctx });
      fs.writeFileSync(outPath, Buffer.from(res.data, "base64"));
      console.log(JSON.stringify({ path: path.resolve(outPath) }, null, 2));
    } else {
      throw new Error(`Unknown command: ${cmd}`);
    }
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error("[bidi-client] ERROR:", err.message);
  process.exit(1);
});
