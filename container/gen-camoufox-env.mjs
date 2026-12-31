#!/usr/bin/env node
// Dynamically generate a randomized, IP-aligned anti-detect Camoufox config on each container start.
// Supports optional upstream proxy (CAMOUFOX_PROXY env or /profile/proxy.conf; HTTP/HTTPS/SOCKS5/SOCKS4,
// with or without username:password auth) and probes GeoIP strictly through that proxy so timezone,
// geolocation, locale, Accept-Language, and WebRTC IP match the proxy's real exit IP.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { launchOptions } from "/app/node_modules/camoufox-js/dist/utils.js";
import { handleLocale } from "/app/node_modules/camoufox-js/dist/locale.js";
import { validIPv4, validIPv6 } from "/app/node_modules/camoufox-js/dist/ip.js";

const CAMOUFOX_DIR = process.env.CAMOUFOX_INSTALL_DIR || "/opt/camoufox-cache/camoufox";
const profileDir = process.argv[2] || process.env.CAMOFOX_PROFILE_DIR || "/profile";
const envOutPath = process.argv[3] || "/tmp/camoufox-runtime.env";
const PROXY_RELAY_PORT = Number(process.env.PROXY_RELAY_PORT || 18118);

const OS_DIR_MAP = {
  lin: "linux",
  linux: "linux",
  mac: "macos",
  macos: "macos",
  win: "windows",
  windows: "windows",
};

// Camoufox 159 fontconfig/linux/fonts.conf maps CJK to bundled Noto CJK + Droid Sans Fallback,
// which older camoufox-js FONTS.lin omits. Only appended when the active OS fingerprint is linux.
const LINUX_BUNDLED_CJK_FONTS = [
  "Noto Sans CJK SC",
  "Noto Sans CJK TC",
  "Noto Sans CJK HK",
  "Noto Sans CJK JP",
  "Noto Sans CJK KR",
  "Noto Serif CJK SC",
  "Noto Serif CJK TC",
  "Noto Serif CJK HK",
  "Noto Serif CJK JP",
  "Noto Serif CJK KR",
  "Noto Sans Mono CJK SC",
  "Noto Sans Mono CJK TC",
  "Noto Sans Mono CJK HK",
  "Noto Sans Mono CJK JP",
  "Noto Sans Mono CJK KR",
  "Droid Sans Fallback",
];

function ensureOsBundledFonts(fullConfig, mappedFontDir) {
  if (mappedFontDir !== "linux") return;
  const current = Array.isArray(fullConfig.fonts) ? fullConfig.fonts : [];
  fullConfig.fonts = Array.from(new Set([...current, ...LINUX_BUNDLED_CJK_FONTS]));
}

function loadPinnedFingerprint(fpPath) {
  try {
    if (!fs.existsSync(fpPath)) return null;
    const data = JSON.parse(fs.readFileSync(fpPath, "utf8"));
    if (
      !data ||
      data.version !== 1 ||
      !data.fullConfig ||
      typeof data.fullConfig !== "object" ||
      !["windows", "macos", "linux"].includes(data.os)
    ) {
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

function writeFileAtomic(filePath, content, mode = 0o600) {
  const tmpPath = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode });
  fs.chmodSync(tmpPath, mode);
  fs.renameSync(tmpPath, filePath);
}

function shQuote(val) {
  return `'${String(val).replaceAll("'", `'\\''`)}'`;
}

function readProxySetting(profileDirPath) {
  const fromEnv = (process.env.CAMOUFOX_PROXY || "").trim();
  if (fromEnv) {
    return fromEnv.toLowerCase() === "direct" || fromEnv.toLowerCase() === "none" ? "" : fromEnv;
  }
  const confPath = path.join(profileDirPath, "proxy.conf");
  try {
    if (fs.existsSync(confPath)) {
      const text = fs
        .readFileSync(confPath, "utf8")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l && !l.startsWith("#"));
      if (text && text.toLowerCase() !== "direct" && text.toLowerCase() !== "none") {
        return text;
      }
    }
  } catch {}
  return (process.env.ALL_PROXY || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || "").trim();
}

function normalizeProxy(raw) {
  if (!raw) return null;
  let candidate = raw.trim();
  if (!/^[a-z0-9+.-]+:\/\//i.test(candidate)) {
    candidate = `http://${candidate}`;
  }
  const u = new URL(candidate);
  const proto = u.protocol.replace(":", "").toLowerCase();
  if (!["http", "https", "socks5", "socks5h", "socks4", "socks4a", "socks"].includes(proto)) {
    throw new Error(`Unsupported proxy scheme: ${proto}`);
  }
  if (
    process.env.CAMOUFOX_PROXY_NO_REWRITE !== "1" &&
    (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1")
  ) {
    u.hostname = "host.docker.internal";
  }
  const port = Number(u.port) || (proto === "https" ? 443 : proto.startsWith("socks") ? 1080 : 80);
  u.port = String(port);

  // For curl, upgrade socks5:// -> socks5h:// and socks4:// -> socks4a:// so DNS resolves via proxy
  const curlUrl = new URL(u.toString());
  if (proto === "socks5" || proto === "socks") curlUrl.protocol = "socks5h:";
  if (proto === "socks4") curlUrl.protocol = "socks4a:";

  const hasAuth = Boolean(u.username || u.password);
  const masked = `${proto}://${hasAuth ? "***@" : ""}${u.hostname}:${port}`;
  const isSocks = proto.startsWith("socks");
  const socksVersion = proto.startsWith("socks4") ? 4 : 5;

  return {
    raw: u.toString(),
    curlUrl: curlUrl.toString(),
    proto,
    host: u.hostname,
    port,
    hasAuth,
    isSocks,
    socksVersion,
    masked,
  };
}

function curlJson(url, proxyInfo, timeoutSec = 8) {
  const args = ["-fsSL", "--max-time", String(timeoutSec), "-H", "Accept: application/json"];
  if (proxyInfo) {
    args.push("--noproxy", "", "--proxy", proxyInfo.curlUrl);
  }
  args.push(url);
  const out = execFileSync("curl", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(out);
}

function detectLiveGeoIP(proxyInfo) {
  const providers = [
    {
      name: "ipinfo.io",
      url: "https://ipinfo.io/json",
      parse(d) {
        if (!d || !d.ip) return null;
        const [latStr, lonStr] = String(d.loc || "").split(",");
        const lat = Number(latStr);
        const lon = Number(lonStr);
        return {
          ip: String(d.ip).trim(),
          country: d.country ? String(d.country).toUpperCase() : null,
          region: d.region || null,
          city: d.city || null,
          timezone: d.timezone || null,
          latitude: Number.isFinite(lat) ? lat : null,
          longitude: Number.isFinite(lon) ? lon : null,
        };
      },
    },
    {
      name: "ipwho.is",
      url: "https://ipwho.is/",
      parse(d) {
        if (!d || d.success === false || !d.ip) return null;
        return {
          ip: String(d.ip).trim(),
          country: d.country_code ? String(d.country_code).toUpperCase() : null,
          region: d.region || null,
          city: d.city || null,
          timezone: d.timezone?.id || null,
          latitude: Number.isFinite(Number(d.latitude)) ? Number(d.latitude) : null,
          longitude: Number.isFinite(Number(d.longitude)) ? Number(d.longitude) : null,
        };
      },
    },
    {
      name: "ipapi.co",
      url: "https://ipapi.co/json/",
      parse(d) {
        if (!d || d.error || !d.ip) return null;
        return {
          ip: String(d.ip).trim(),
          country: d.country_code ? String(d.country_code).toUpperCase() : null,
          region: d.region || null,
          city: d.city || null,
          timezone: d.timezone || null,
          latitude: Number.isFinite(Number(d.latitude)) ? Number(d.latitude) : null,
          longitude: Number.isFinite(Number(d.longitude)) ? Number(d.longitude) : null,
        };
      },
    },
    {
      name: "ifconfig.co",
      url: "https://ifconfig.co/json",
      parse(d) {
        if (!d || !d.ip) return null;
        return {
          ip: String(d.ip).trim(),
          country: d.country_iso ? String(d.country_iso).toUpperCase() : null,
          region: d.region_name || null,
          city: d.city || null,
          timezone: d.time_zone || null,
          latitude: Number.isFinite(Number(d.latitude)) ? Number(d.latitude) : null,
          longitude: Number.isFinite(Number(d.longitude)) ? Number(d.longitude) : null,
        };
      },
    },
    {
      name: "ip-api.com",
      url: "http://ip-api.com/json/",
      parse(d) {
        if (!d || d.status !== "success" || !d.query) return null;
        return {
          ip: String(d.query).trim(),
          country: d.countryCode ? String(d.countryCode).toUpperCase() : null,
          region: d.regionName || null,
          city: d.city || null,
          timezone: d.timezone || null,
          latitude: Number.isFinite(Number(d.lat)) ? Number(d.lat) : null,
          longitude: Number.isFinite(Number(d.lon)) ? Number(d.lon) : null,
        };
      },
    },
  ];

  for (const p of providers) {
    try {
      const raw = curlJson(p.url, proxyInfo);
      const parsed = p.parse(raw);
      if (parsed && parsed.ip && (validIPv4(parsed.ip) || validIPv6(parsed.ip))) {
        return { ...parsed, source: p.name };
      }
    } catch (err) {
      console.error(`[camoufox-fp] geoip ${p.name} failed: ${err.message}`);
    }
  }
  return null;
}

async function resolveLocaleForCountry(countryCode) {
  if (!countryCode) return { primary: "en-US", base: "en", config: { "locale:language": "en", "locale:region": "US" } };
  for (let i = 0; i < 60; i++) {
    try {
      const loc = handleLocale(countryCode);
      return {
        primary: loc.asString(),
        base: loc.language || "en",
        config: loc.asConfig(),
      };
    } catch (err) {
      if (String(err?.message || "").includes("territoryInfo")) {
        await new Promise((r) => setTimeout(r, 30));
        continue;
      }
      console.error(`[camoufox-fp] handleLocale(${countryCode}) fallback to en-US: ${err.message}`);
      break;
    }
  }
  return { primary: "en-US", base: "en", config: { "locale:language": "en", "locale:region": "US" } };
}

function buildLanguagePrefs(primary, base) {
  const list = [];
  const pushUnique = (v) => {
    if (v && !list.includes(v)) list.push(v);
  };
  pushUnique(primary);
  pushUnique(base);
  if (base !== "en") {
    pushUnique("en-US");
    pushUnique("en");
  }
  const acceptParts = list.map((tag, idx) => {
    if (idx === 0) return tag;
    const q = Math.max(0.5, 1.0 - idx * 0.1).toFixed(1);
    return `${tag};q=${q}`;
  });
  return {
    languages: list,
    localeAll: list.join(", "),
    acceptLanguage: acceptParts.join(","),
    intlPref: list.join(","),
  };
}

function jitterCoord(val, maxDelta = 0.004) {
  const delta = (Math.random() * 2 - 1) * maxDelta;
  return Number((val + delta).toFixed(5));
}

function parseOSList() {
  const raw = (process.env.CAMOUFOX_OS || "windows,macos,linux")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => ["windows", "macos", "linux"].includes(s));
  return raw.length > 0 ? raw : ["windows", "macos", "linux"];
}

function readInstalledMajorVersion() {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(CAMOUFOX_DIR, "version.json"), "utf8"));
    const major = String(v.version || "").split(".")[0];
    if (/^\d+$/.test(major)) return major;
  } catch {}
  return "159";
}

function resolveOsDirFromUA(ua) {
  const s = String(ua || "");
  if (s.includes("Windows")) return "windows";
  if (s.includes("Macintosh") || s.includes("Mac OS")) return "macos";
  return "linux";
}

function loadKnownPropertyNames() {
  try {
    const props = JSON.parse(fs.readFileSync(path.join(CAMOUFOX_DIR, "properties.json"), "utf8"));
    return new Set(props.map((p) => p.property));
  } catch {
    return null;
  }
}

function buildFirefoxProxyPrefs(proxyInfo) {
  if (!proxyInfo) {
    return {
      "network.proxy.type": 0,
      "network.proxy.http": "",
      "network.proxy.http_port": 0,
      "network.proxy.ssl": "",
      "network.proxy.ssl_port": 0,
      "network.proxy.socks": "",
      "network.proxy.socks_port": 0,
    };
  }
  const targetHost = proxyInfo.hasAuth ? "127.0.0.1" : proxyInfo.host;
  const targetPort = proxyInfo.hasAuth ? PROXY_RELAY_PORT : proxyInfo.port;
  if (proxyInfo.isSocks) {
    return {
      "network.proxy.type": 1,
      "network.proxy.http": "",
      "network.proxy.http_port": 0,
      "network.proxy.ssl": "",
      "network.proxy.ssl_port": 0,
      "network.proxy.socks": targetHost,
      "network.proxy.socks_port": targetPort,
      "network.proxy.socks_version": proxyInfo.socksVersion,
      "network.proxy.socks_remote_dns": true,
      "network.proxy.no_proxies_on": "localhost, 127.0.0.1",
    };
  }
  return {
    "network.proxy.type": 1,
    "network.proxy.http": targetHost,
    "network.proxy.http_port": targetPort,
    "network.proxy.ssl": targetHost,
    "network.proxy.ssl_port": targetPort,
    "network.proxy.share_proxy_settings": true,
    "network.proxy.socks": "",
    "network.proxy.socks_port": 0,
    "network.proxy.no_proxies_on": "localhost, 127.0.0.1",
  };
}

async function main() {
  const geoipEnabled = process.env.CAMOUFOX_GEOIP !== "0" && process.env.CAMOUFOX_GEOIP !== "false";
  const humanizeEnabled = process.env.CAMOUFOX_HUMANIZE !== "0" && process.env.CAMOUFOX_HUMANIZE !== "false";
  const osList = parseOSList();

  fs.mkdirSync(profileDir, { recursive: true });
  const fpPath = path.join(profileDir, "fingerprint.json");
  const refreshMarkerPath = path.join(profileDir, ".refresh-fingerprint");
  const forceRefresh = process.env.CAMOUFOX_REFRESH_FP === "1" || fs.existsSync(refreshMarkerPath);
  if (fs.existsSync(refreshMarkerPath)) {
    try {
      fs.rmSync(refreshMarkerPath, { force: true });
    } catch {}
  }

  const pinned = loadPinnedFingerprint(fpPath);
  const proxyRaw = readProxySetting(profileDir);
  const proxyInfo = proxyRaw ? normalizeProxy(proxyRaw) : null;

  const geo = geoipEnabled ? detectLiveGeoIP(proxyInfo) : null;
  const liveCountry = process.env.CAMOUFOX_COUNTRY || geo?.country || null;

  let canReuse = false;
  let regenReason = "";
  if (forceRefresh) {
    regenReason = "refresh";
  } else if (!pinned) {
    regenReason = "init";
  } else if (!osList.includes(pinned.os)) {
    regenReason = `os_override(${pinned.os}->${osList.join(",")})`;
  } else if (liveCountry && pinned.country && liveCountry !== pinned.country) {
    regenReason = `country_changed(${pinned.country}->${liveCountry})`;
  } else {
    canReuse = true;
  }

  const country = canReuse ? liveCountry || pinned.country || "US" : liveCountry || "US";
  const timezone =
    process.env.CAMOUFOX_TIMEZONE ||
    geo?.timezone ||
    (canReuse ? pinned.fullConfig["timezone"] : null) ||
    "America/Los_Angeles";

  const locResolved = process.env.CAMOUFOX_LOCALE
    ? { primary: process.env.CAMOUFOX_LOCALE, base: process.env.CAMOUFOX_LOCALE.split("-")[0], config: {} }
    : canReuse && pinned.locale?.primary
      ? pinned.locale
      : await resolveLocaleForCountry(country);
  const langPrefs = buildLanguagePrefs(locResolved.primary, locResolved.base);

  const extraPrefs = {};
  if (geo?.ip) {
    if (validIPv4(geo.ip)) {
      extraPrefs["network.dns.disableIPv6"] = true;
    }
  } else if (canReuse && pinned.fullConfig["webrtc:ipv4"]) {
    extraPrefs["network.dns.disableIPv6"] = true;
  }

  let fullConfig;
  let camouFirefoxUserPrefs = {};

  if (canReuse) {
    fullConfig = structuredClone(pinned.fullConfig);
    fullConfig["timezone"] = timezone;

    if (geo?.latitude != null && geo?.longitude != null) {
      const ipChanged = Boolean(geo.ip && pinned.lastIp && geo.ip !== pinned.lastIp);
      if (ipChanged || fullConfig["geolocation:latitude"] == null || fullConfig["geolocation:longitude"] == null) {
        fullConfig["geolocation:latitude"] = jitterCoord(geo.latitude, 0.004);
        fullConfig["geolocation:longitude"] = jitterCoord(geo.longitude, 0.004);
        fullConfig["geolocation:accuracy"] = Number((15 + Math.random() * 50).toFixed(2));
      }
    }

    if (geo?.ip) {
      if (validIPv4(geo.ip)) {
        fullConfig["webrtc:ipv4"] = geo.ip;
        delete fullConfig["webrtc:ipv6"];
      } else if (validIPv6(geo.ip)) {
        fullConfig["webrtc:ipv6"] = geo.ip;
        delete fullConfig["webrtc:ipv4"];
      }
    }

    camouFirefoxUserPrefs = { ...(pinned.firefoxUserPrefs || {}), ...extraPrefs };
  } else {
    const seedConfig = { timezone };
    if (geo?.latitude != null && geo?.longitude != null) {
      seedConfig["geolocation:latitude"] = jitterCoord(geo.latitude, 0.004);
      seedConfig["geolocation:longitude"] = jitterCoord(geo.longitude, 0.004);
      seedConfig["geolocation:accuracy"] = Number((15 + Math.random() * 50).toFixed(2));
    }
    if (geo?.ip) {
      if (validIPv4(geo.ip)) {
        seedConfig["webrtc:ipv4"] = geo.ip;
      } else if (validIPv6(geo.ip)) {
        seedConfig["webrtc:ipv6"] = geo.ip;
      }
    }

    const opts = await launchOptions({
      os: osList,
      headless: false,
      humanize: humanizeEnabled,
      locale: locResolved.primary,
      exclude_addons: ["UBO"],
      i_know_what_im_doing: true,
      config: seedConfig,
      firefox_user_prefs: extraPrefs,
    });

    // Reassemble CAMOU_CONFIG JSON produced by camoufox-js so we can ensure full header/locale coherence
    const configChunks = Object.keys(opts.env)
      .filter((k) => k.startsWith("CAMOU_CONFIG_"))
      .sort((a, b) => Number(a.split("_")[2]) - Number(b.split("_")[2]))
      .map((k) => opts.env[k]);
    fullConfig = JSON.parse(configChunks.join(""));
    camouFirefoxUserPrefs = { ...(opts.firefoxUserPrefs || {}), ...extraPrefs };
  }

  // Guarantee HTTP User-Agent header matches JS navigator.userAgent and never leaks "Camoufox"
  const ffMajor = readInstalledMajorVersion();
  if (typeof fullConfig["navigator.userAgent"] === "string") {
    fullConfig["navigator.userAgent"] = fullConfig["navigator.userAgent"]
      .replace(/Camoufox\/[^\s]+/gi, `Firefox/${ffMajor}.0`)
      .replace(/rv:\d+\.0/gi, `rv:${ffMajor}.0`)
      .replace(/Firefox\/\d+\.0/gi, `Firefox/${ffMajor}.0`);
    fullConfig["headers.User-Agent"] = fullConfig["navigator.userAgent"];
  }

  // Ensure JS navigator.languages, locale:all, and HTTP Accept-Language all align with GeoIP country
  fullConfig["locale:all"] = langPrefs.localeAll;
  fullConfig["headers.Accept-Language"] = langPrefs.acceptLanguage;
  fullConfig["navigator.language"] = langPrefs.languages[0];
  fullConfig["navigator.languages"] = langPrefs.languages;

  // Determine exact bundled fontconfig directory (camoufox-js outputs fontconfig/mac|win|lin which doesn't match macos|windows|linux)
  const uaOsDir = resolveOsDirFromUA(fullConfig["navigator.userAgent"]);
  const mappedFontDir = OS_DIR_MAP[uaOsDir] || "linux";
  const fontconfigPath = path.join(CAMOUFOX_DIR, "fontconfig", mappedFontDir);
  const validFontconfigPath = fs.existsSync(fontconfigPath)
    ? fontconfigPath
    : path.join(CAMOUFOX_DIR, "fontconfig", "linux");

  // Ensure Linux bundled CJK fonts match fontconfig/linux/fonts.conf (no-op for windows/macos)
  ensureOsBundledFonts(fullConfig, mappedFontDir);

  // Match Xvfb screen dimensions to generated screen fingerprint
  const screenW = Math.max(1024, Math.min(3840, Number(fullConfig["screen.width"]) || 1440));
  const screenH = Math.max(720, Math.min(2160, Number(fullConfig["screen.height"]) || 900));
  fullConfig["screen.width"] = screenW;
  fullConfig["screen.height"] = screenH;

  // Ensure realistic OS taskbar/dock inset so availHeight < height (avoids bare-Xvfb tell)
  const taskbarInset = mappedFontDir === "macos" ? 80 : mappedFontDir === "windows" ? 40 : 36;
  if (!fullConfig["screen.availHeight"] || fullConfig["screen.availHeight"] >= screenH) {
    fullConfig["screen.availHeight"] = screenH - taskbarInset;
  }
  if (!fullConfig["screen.availWidth"] || fullConfig["screen.availWidth"] > screenW) {
    fullConfig["screen.availWidth"] = screenW;
  }
  if (!fullConfig["window.outerHeight"] || fullConfig["window.outerHeight"] > fullConfig["screen.availHeight"]) {
    fullConfig["window.outerHeight"] = fullConfig["screen.availHeight"];
  }
  if (!fullConfig["window.outerWidth"] || fullConfig["window.outerWidth"] > fullConfig["screen.availWidth"]) {
    fullConfig["window.outerWidth"] = fullConfig["screen.availWidth"];
  }
  const outerW = Number(fullConfig["window.outerWidth"]);
  const outerH = Number(fullConfig["window.outerHeight"]);
  const maxScreenX = Math.max(0, screenW - outerW);
  const maxScreenY = Math.max(0, screenH - outerH);
  const curScreenX = Number(fullConfig["window.screenX"]);
  const curScreenY = Number(fullConfig["window.screenY"]);
  if (!Number.isFinite(curScreenX) || curScreenX < 0 || curScreenX > maxScreenX) {
    fullConfig["window.screenX"] = 0;
  }
  if (!Number.isFinite(curScreenY) || curScreenY < 0 || curScreenY > maxScreenY) {
    fullConfig["window.screenY"] = 0;
  }

  // Keep persisted xulstore.json window bounds on-screen so browser.load-xul-position never spawns off-screen on Xvfb
  const xulStorePath = path.join(profileDir, "xulstore.json");
  try {
    if (fs.existsSync(xulStorePath)) {
      const xul = JSON.parse(fs.readFileSync(xulStorePath, "utf8"));
      const mw = xul?.["chrome://browser/content/browser.xhtml"]?.["main-window"];
      if (mw && typeof mw === "object") {
        const sx = Number(mw.screenX);
        const sy = Number(mw.screenY);
        const sw = Number(mw.width);
        const sh = Number(mw.height);
        if (
          !Number.isFinite(sx) || sx < 0 || sx > maxScreenX ||
          !Number.isFinite(sy) || sy < 0 || sy > maxScreenY ||
          !Number.isFinite(sw) || sw > screenW ||
          !Number.isFinite(sh) || sh > screenH
        ) {
          mw.screenX = String(fullConfig["window.screenX"]);
          mw.screenY = String(fullConfig["window.screenY"]);
          mw.width = String(outerW);
          mw.height = String(outerH);
          writeFileAtomic(xulStorePath, JSON.stringify(xul), 0o644);
        }
      }
    }
  } catch {}

  // Filter keys against installed Camoufox properties.json so version upgrades never emit unknown keys
  const knownProps = loadKnownPropertyNames();
  if (knownProps) {
    for (const k of Object.keys(fullConfig)) {
      if (!knownProps.has(k)) delete fullConfig[k];
    }
  }

  // Persist pinned fingerprint for subsequent restarts in the same region
  const nowIso = new Date().toISOString();
  const persistedRecord = {
    version: 1,
    createdAt: canReuse && pinned.createdAt ? pinned.createdAt : nowIso,
    updatedAt: nowIso,
    os: mappedFontDir,
    country,
    lastIp: geo?.ip || (canReuse ? pinned.lastIp : null),
    locale: locResolved,
    ffMajor,
    fullConfig,
    firefoxUserPrefs: camouFirefoxUserPrefs,
  };
  writeFileAtomic(fpPath, JSON.stringify(persistedRecord, null, 2) + "\n", 0o600);

  // Chunk fullConfig into CAMOU_CONFIG_1..N (32767 bytes per chunk on Linux)
  const serialized = JSON.stringify(fullConfig);
  const chunkSize = 32767;
  const camouEnvExports = [];
  for (let i = 0; i < serialized.length; i += chunkSize) {
    const idx = Math.floor(i / chunkSize) + 1;
    camouEnvExports.push(`export CAMOU_CONFIG_${idx}=${shQuote(serialized.slice(i, i + chunkSize))}`);
  }

  const downloadDir = (process.env.CAMOUFOX_DOWNLOAD_DIR || "").trim();
  const downloadPrefs = {};
  if (downloadDir) {
    try {
      fs.mkdirSync(downloadDir, { recursive: true });
    } catch {}
    downloadPrefs["browser.download.folderList"] = 2;
    downloadPrefs["browser.download.dir"] = downloadDir;
    downloadPrefs["browser.download.useDownloadDir"] = true;
    downloadPrefs["browser.download.alwaysOpenPanel"] = false;
    downloadPrefs["browser.download.start_downloads_in_tmp_dir"] = false;
    downloadPrefs["browser.helperApps.neverAsk.saveToDisk"] =
      "application/octet-stream,application/pdf,application/zip,application/x-zip-compressed,application/gzip,application/x-gzip,application/x-tar,application/json,text/csv,text/plain,text/markdown,image/png,image/jpeg,image/webp,image/gif,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.openxmlformats-officedocument.presentationml.presentation";
  }

  // Merge user.js prefs (mode-aware BiDi/Pure + session restore + anti-detection + proxy + downloads + camoufox-js prefs)
  const isPureMode = (process.env.CAMOUFOX_MODE || "bidi").trim().toLowerCase() === "pure";
  const mergedPrefs = {
    "devtools.debugger.remote-enabled": !isPureMode,
    "devtools.chrome.enabled": !isPureMode,
    "devtools.debugger.prompt-connection": false,
    "dom.webdriver.enabled": false,
    // Preserve tabs & session across bidi <-> pure switches
    "browser.startup.page": 3,
    "browser.sessionstore.resume_from_crash": true,
    "browser.sessionstore.max_resumed_crashes": -1,
    "browser.sessionstore.interval": 5000,
    "browser.link.open_newwindow": 1,
    "browser.link.open_newwindow.restriction": 0,
    "browser.startup.homepage_override.mstone": "ignore",
    "browser.shell.checkDefaultBrowser": false,
    "datareporting.policy.dataSubmissionEnabled": false,
    "toolkit.telemetry.reportingpolicy.firstRun": false,
    "media.peerconnection.ice.default_address_only": true,
    "media.peerconnection.ice.obfuscate_host_addresses": true,
    "font.system.whitelist": "",
    // Allow cross-origin login iframes (e.g., passport.aliyun.com -> account.aliyun.com) to redirect parent after async verification
    "dom.security.framebusting_intervention.enabled": false,
    "intl.locale.requested": langPrefs.intlPref,
    "intl.accept_languages": langPrefs.intlPref,
    ...downloadPrefs,
    ...buildFirefoxProxyPrefs(proxyInfo),
    ...camouFirefoxUserPrefs,
  };

  const userJsLines = Object.entries(mergedPrefs).map(
    ([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`
  );
  fs.writeFileSync(path.join(profileDir, "user.js"), userJsLines.join("\n") + "\n", "utf8");

  const envLines = [
    ...camouEnvExports,
    `export FONTCONFIG_PATH=${shQuote(validFontconfigPath)}`,
    `export TZ=${shQuote(timezone)}`,
    `export LANG=${shQuote(`${locResolved.primary.replace("-", "_")}.UTF-8`)}`,
    `export SCREEN_W=${shQuote(screenW)}`,
    `export SCREEN_H=${shQuote(screenH)}`,
  ];
  if (proxyInfo?.hasAuth) {
    envLines.push(`export UPSTREAM_PROXY_URL=${shQuote(proxyInfo.raw)}`);
    envLines.push(`export PROXY_RELAY_PORT=${shQuote(PROXY_RELAY_PORT)}`);
  }
  fs.writeFileSync(envOutPath, envLines.join("\n") + "\n", "utf8");

  console.log(
    `[camoufox-fp] mode=${canReuse ? "pinned" : `generated(${regenReason})`} ver=${ffMajor} proxy=${proxyInfo ? proxyInfo.masked : "direct"} ip=${geo?.ip || "offline"} (${geo?.source || "fallback"}) country=${country} tz=${timezone} locale=${langPrefs.languages.join(",")} os=${mappedFontDir} screen=${screenW}x${screenH} hc=${fullConfig["navigator.hardwareConcurrency"]} webgl="${fullConfig["webGl:vendor"] || ""} / ${fullConfig["webGl:renderer"] || ""}" fonts=${fullConfig.fonts?.length || 0} seeds=(canvas:${fullConfig["canvas:seed"]},audio:${fullConfig["audio:seed"]},font:${fullConfig["fonts:spacing_seed"]},aa:${fullConfig["canvas:aaOffset"]}) ua="${fullConfig["navigator.userAgent"]}"`
  );
}

main().catch((err) => {
  console.error("[camoufox-fp] fatal error:", err);
  process.exit(1);
});
