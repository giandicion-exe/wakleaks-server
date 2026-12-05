const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: true }));

// =====================================================================
// PERSISTENT STORAGE CONFIGURATION (SURVIVES RENDER SLEEP / RESTART)
// =====================================================================
function resolveDataDir() {
  const candidates = [
    process.env.DATA_DIR,
    "/var/data",
    __dirname,
  ].filter(Boolean);

  for (const dir of candidates) {
    try {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.accessSync(dir, fs.constants.W_OK);
      return dir;
    } catch (_) {
      // try next candidate
    }
  }
  return __dirname;
}

const DATA_DIR = resolveDataDir();
const DB_PATH = path.join(DATA_DIR, "licenses.json");
const AUDIT_LOG_PATH = path.join(DATA_DIR, "audit_events.json");

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "change-this-admin-pass";
const KEY_PRICE = Number(process.env.KEY_PRICE || 300);
const CURRENCY = process.env.CURRENCY || "₱";
const DISCORD_INVITE = process.env.DISCORD_INVITE || "https://discord.gg/wakleaks";
const DEFAULT_DOWNLOAD_URL = (process.env.DOWNLOAD_URL || "").trim();
const DEFAULT_APP_VERSION = (process.env.APP_VERSION || "v3.0").trim();

// Optional external cloud persistence (for Render Free Tier without Persistent Disk)
const UPSTASH_URL = (process.env.UPSTASH_REDIS_REST_URL || "").trim().replace(/\/+$/, "");
const UPSTASH_TOKEN = (process.env.UPSTASH_REDIS_REST_TOKEN || "").trim();
const GIST_ID = (process.env.GITHUB_GIST_ID || "").trim();
const GITHUB_TOKEN = (process.env.GITHUB_TOKEN || "").trim();

const SESSION_COOKIE_NAME = "wak_admin_session";
const SESSION_SECRET = crypto
  .createHash("sha256")
  .update(`WAK-SESSION-${ADMIN_PASSWORD}`)
  .digest("hex");

let memoryDb = null;
let memoryAudit = null;
let lastSyncStatus = "Local Disk";

// Security & Anti-Leak Headers
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  if (req.path.startsWith("/admin") || req.path.startsWith("/api/")) {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
    res.setHeader("Pragma", "no-cache");
  }
  next();
});

function findLogoFile() {
  const candidates = [
    path.join(__dirname, "wak_logo.png"),
    path.join(__dirname, "..", "wak_logo.png"),
    path.join(process.cwd(), "wak_logo.png"),
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) {
        return p;
      }
    } catch (_) {
      // ignore
    }
  }
  return null;
}

app.get("/wak_logo.png", (req, res) => {
  const logoPath = findLogoFile();
  if (!logoPath) {
    return res.status(404).send("wak_logo.png not found");
  }
  res.type("png");
  return res.sendFile(logoPath);
});

// =====================================================================
// DATABASE & CLOUD MIRROR ENGINE
// =====================================================================
function normalizeDb(parsed) {
  const rawSettings = parsed && typeof parsed.settings === "object" && parsed.settings !== null ? parsed.settings : {};
  return {
    keys: parsed && typeof parsed.keys === "object" && parsed.keys !== null ? parsed.keys : {},
    hwids: parsed && typeof parsed.hwids === "object" && parsed.hwids !== null ? parsed.hwids : {},
    support_messages: Array.isArray(parsed && parsed.support_messages) ? parsed.support_messages : [],
    vouches: Array.isArray(parsed && parsed.vouches) && parsed.vouches.length > 0 ? parsed.vouches : [
      { id: "v-1", user: "@buyer_one", tag: "VALORANT", quote: "Zero stutters in ranked and input feels noticeably snappier. Key worked right away.", date: "2026-11-28" },
      { id: "v-2", user: "@buyer_two", tag: "FIVEM", quote: "Smooth FPS in heavy city zones, Discord stayed untouched, and rollback is super clean.", date: "2026-11-30" },
      { id: "v-3", user: "@buyer_three", tag: "₱300 LIFETIME", quote: "Fast GCash deal, no BSOD issues on v2.3.8, easily worth it for daily gaming.", date: "2026-12-02" }
    ],
    settings: {
      download_url: String(rawSettings.download_url || DEFAULT_DOWNLOAD_URL || "").trim(),
      app_version: String(rawSettings.app_version || DEFAULT_APP_VERSION || "v3.0").trim(),
      release_notes: String(rawSettings.release_notes || "Automatic PC Fit & Risk Detection + Smart Recommended Selection").trim(),
    },
    updated_at: (parsed && parsed.updated_at) || new Date().toISOString(),
  };
}

function readDiskDb() {
  if (!fs.existsSync(DB_PATH)) {
    return null;
  }
  try {
    return normalizeDb(JSON.parse(fs.readFileSync(DB_PATH, "utf8")));
  } catch (_) {
    return null;
  }
}

function writeDiskDb(db) {
  try {
    fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
    const tmpPath = `${DB_PATH}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(db, null, 2), "utf8");
    fs.renameSync(tmpPath, DB_PATH);
  } catch (err) {
    console.error("Failed writing licenses.json:", err.message);
  }
}

async function pullCloudDb() {
  if (UPSTASH_URL && UPSTASH_TOKEN) {
    try {
      const resp = await fetch(`${UPSTASH_URL}/get/wakleaks_licenses_db`, {
        headers: { Authorization: `Bearer ${UPSTASH_TOKEN}` },
      });
      if (resp.ok) {
        const json = await resp.json();
        if (json && json.result) {
          lastSyncStatus = "Upstash Cloud Sync Active";
          return normalizeDb(JSON.parse(json.result));
        }
      }
    } catch (err) {
      console.error("Upstash pull error:", err.message);
    }
  }

  if (GIST_ID && GITHUB_TOKEN) {
    try {
      const resp = await fetch(`https://api.github.com/gists/${GIST_ID}`, {
        headers: {
          Authorization: `Bearer ${GITHUB_TOKEN}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "WakLeaks-License-Server",
        },
      });
      if (resp.ok) {
        const gist = await resp.json();
        const fileObj = gist && gist.files && gist.files["licenses.json"];
        if (fileObj && fileObj.content) {
          lastSyncStatus = "GitHub Gist Cloud Sync Active";
          return normalizeDb(JSON.parse(fileObj.content));
        }
      }
    } catch (err) {
      console.error("Gist pull error:", err.message);
    }
  }

  return null;
}

async function pushCloudDb(db) {
  const serialized = JSON.stringify(db, null, 2);

  if (UPSTASH_URL && UPSTASH_TOKEN) {
    try {
      await fetch(`${UPSTASH_URL}/set/wakleaks_licenses_db`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${UPSTASH_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: serialized,
      });
      lastSyncStatus = "Upstash Cloud Sync Active";
    } catch (err) {
      console.error("Upstash push error:", err.message);
    }
  }

  if (GIST_ID && GITHUB_TOKEN) {
    try {
      await fetch(`https://api.github.com/gists/${GIST_ID}`, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${GITHUB_TOKEN}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
          "User-Agent": "WakLeaks-License-Server",
        },
        body: JSON.stringify({
          files: {
            "licenses.json": { content: serialized },
          },
        }),
      });
      lastSyncStatus = "GitHub Gist Cloud Sync Active";
    } catch (err) {
      console.error("Gist push error:", err.message);
    }
  }
}

async function initPersistence() {
  const localDb = readDiskDb();
  const cloudDb = await pullCloudDb();

  if (cloudDb && localDb) {
    const cloudCount = Object.keys(cloudDb.keys).length;
    const localCount = Object.keys(localDb.keys).length;
    const mergedKeys = { ...localDb.keys, ...cloudDb.keys };
    const mergedHwids = { ...localDb.hwids, ...cloudDb.hwids };
    const msgMap = new Map();
    [...(cloudDb.support_messages || []), ...(localDb.support_messages || [])].forEach((m) => {
      if (m && m.id) msgMap.set(m.id, m);
    });
    const mergedMessages = Array.from(msgMap.values())
      .sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")))
      .slice(0, 200);
    const vouchMap = new Map();
    [...(cloudDb.vouches || []), ...(localDb.vouches || [])].forEach((v) => {
      if (v && v.id) vouchMap.set(v.id, v);
    });
    const mergedVouches = Array.from(vouchMap.values()).slice(0, 60);
    const mergedSettings = {
      ...(localDb.settings || {}),
      ...(cloudDb.settings || {}),
    };
    memoryDb = normalizeDb({
      keys: mergedKeys,
      hwids: mergedHwids,
      support_messages: mergedMessages,
      vouches: mergedVouches,
      settings: mergedSettings,
    });
    writeDiskDb(memoryDb);
    if (Object.keys(mergedKeys).length !== cloudCount || localCount > 0) {
      await pushCloudDb(memoryDb);
    }
  } else if (cloudDb) {
    memoryDb = cloudDb;
    writeDiskDb(memoryDb);
  } else if (localDb) {
    memoryDb = localDb;
    if (DATA_DIR !== __dirname) {
      lastSyncStatus = `Persistent Disk (${DATA_DIR})`;
    }
    await pushCloudDb(memoryDb);
  } else {
    memoryDb = normalizeDb({ keys: {}, hwids: {} });
    writeDiskDb(memoryDb);
  }
}

function loadDb() {
  if (memoryDb) return memoryDb;
  const disk = readDiskDb();
  memoryDb = disk || normalizeDb({ keys: {}, hwids: {} });
  return memoryDb;
}

function saveDb(db) {
  db.updated_at = new Date().toISOString();
  memoryDb = normalizeDb(db);
  writeDiskDb(memoryDb);
  pushCloudDb(memoryDb).catch(() => { });
}

function loadAuditLog() {
  if (Array.isArray(memoryAudit)) return memoryAudit;
  if (!fs.existsSync(AUDIT_LOG_PATH)) {
    memoryAudit = [];
    return memoryAudit;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(AUDIT_LOG_PATH, "utf8"));
    memoryAudit = Array.isArray(parsed) ? parsed : [];
    return memoryAudit;
  } catch (_) {
    memoryAudit = [];
    return memoryAudit;
  }
}

function appendAuditEvent(eventType, detail, key = "", hwid = "") {
  const events = loadAuditLog();
  events.unshift({
    id: crypto.randomBytes(4).toString("hex"),
    timestamp: new Date().toISOString(),
    type: eventType,
    key: key || null,
    hwid: hwid || null,
    detail: String(detail || ""),
  });
  memoryAudit = events.slice(0, 150);
  try {
    fs.writeFileSync(AUDIT_LOG_PATH, JSON.stringify(memoryAudit, null, 2), "utf8");
  } catch (_) {
    // ignore
  }
}

function generateKeyCode() {
  const part1 = crypto.randomBytes(2).toString("hex").toUpperCase();
  const part2 = crypto.randomBytes(2).toString("hex").toUpperCase();
  return `WAK-${part1}-${part2}`;
}

function maskSecretCode(val, prefixLen = 4, suffixLen = 2) {
  const s = String(val || "").trim();
  if (!s) return "";
  if (s.length <= prefixLen + suffixLen + 2) return "••••";
  return `${s.slice(0, prefixLen)}••••${s.slice(-suffixLen)}`;
}

function escapeHtml(val) {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatDateShort(iso) {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().replace("T", " ").slice(0, 19);
}

function formatPeso(amount) {
  const num = Number(amount) || 0;
  return `${CURRENCY}${num.toLocaleString("en-PH", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

// =====================================================================
// SHARED WHITE NEON + BLACK DESIGN SYSTEM & NAVIGATION SHELL
// =====================================================================
function getWhiteNeonStyles() {
  return `
    :root {
      --bg: #050505;
      --surface: #0a0a0b;
      --card: #0e0e10;
      --card-hover: #141417;
      --border: rgba(255, 255, 255, 0.12);
      --border-neon: rgba(255, 255, 255, 0.28);
      --text: #ffffff;
      --muted: #9a9a9e;
      --neon-white: #ffffff;
      --neon-soft: #e4e4e7;
      --ok: #ffffff;
      --warn: #e4e4e7;
      --err: #fda4af;
      --neon-glow: none;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: Inter, 'Segoe UI', system-ui, -apple-system, sans-serif; }
    html { scroll-behavior: smooth; scrollbar-width: none; -ms-overflow-style: none; }
    html::-webkit-scrollbar, body::-webkit-scrollbar, *::-webkit-scrollbar { display: none !important; width: 0 !important; height: 0 !important; }
    body {
      min-height: 100vh;
      background: var(--bg);
      color: var(--text);
      line-height: 1.55;
      overflow-x: hidden;
      scrollbar-width: none;
      -ms-overflow-style: none;
      -webkit-font-smoothing: antialiased;
    }
    .wrap { max-width: 1140px; margin: 0 auto; padding: 18px 20px 56px; }

    .nav-shell {
      position: sticky; top: 12px; z-index: 40;
      display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 14px;
      padding: 10px 16px; border-radius: 12px;
      background: rgba(5, 5, 5, 0.88); border: 1px solid var(--border);
      backdrop-filter: blur(12px);
      margin-bottom: 36px;
    }
    .nav-brand { display: flex; align-items: center; gap: 10px; text-decoration: none; color: var(--text); }
    .nav-logo {
      width: 32px; height: 32px; border-radius: 8px;
      background: #111113; border: 1px solid var(--border-neon);
      display: flex; align-items: center; justify-content: center; overflow: hidden;
    }
    .nav-logo img { width: 100%; height: 100%; object-fit: cover; }
    .brand-title { font-weight: 800; font-size: 14px; letter-spacing: -0.2px; color: #ffffff; }
    .brand-sub { font-size: 11px; color: var(--muted); }
    .nav-links { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
    .nav-btn {
      text-decoration: none; color: var(--muted); font-size: 12.5px; font-weight: 600;
      padding: 7px 12px; border-radius: 8px; border: 1px solid transparent;
      transition: color 0.14s ease, background 0.14s ease, border-color 0.14s ease;
    }
    .nav-btn:hover, .nav-btn.active {
      color: #ffffff;
      background: rgba(255, 255, 255, 0.06);
      border-color: var(--border);
    }
    .nav-btn.primary {
      background: #ffffff;
      color: #050505;
      border-color: #ffffff;
      font-weight: 700;
    }
    .nav-btn.primary:hover { background: #e5e5e5; }

    .pill-badge {
      display: inline-flex; align-items: center; gap: 6px;
      padding: 4px 10px; border-radius: 6px; font-size: 10.5px; font-weight: 700;
      letter-spacing: 0.06em; text-transform: uppercase;
      color: #e4e4e7; background: rgba(255, 255, 255, 0.04);
      border: 1px solid var(--border);
    }
    .pill-shield {
      color: #ffffff; background: rgba(255, 255, 255, 0.07);
      border-color: var(--border-neon);
    }

    .btn-cta {
      text-decoration: none; padding: 11px 18px; border-radius: 9px;
      font-size: 13px; font-weight: 700; display: inline-flex; align-items: center; gap: 8px;
      border: 1px solid transparent; cursor: pointer; transition: all 0.14s ease;
    }
    .btn-cta-main {
      background: #ffffff; color: #050505;
      border-color: #ffffff;
    }
    .btn-cta-main:hover { background: #e5e5e5; }
    .btn-cta-sub {
      background: transparent; color: #ffffff;
      border-color: var(--border-neon);
    }
    .btn-cta-sub:hover {
      background: rgba(255, 255, 255, 0.06); border-color: #ffffff;
    }

    .footer {
      display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px;
      padding: 18px 20px; border-radius: 12px;
      background: var(--surface); border: 1px solid var(--border);
      font-size: 12px; color: var(--muted);
    }
    .footer a { color: var(--muted); text-decoration: none; font-weight: 600; margin-left: 16px; }
    .footer a:hover { color: #ffffff; }

    @media (max-width: 600px) {
      .wrap { padding: 14px 16px 40px; }
    }
  `;
}

function renderNavbar(activeTab = "home") {
  return `
    <nav class="nav-shell">
      <a href="/" class="nav-brand">
        <div class="nav-logo">
          <img src="/wak_logo.png" alt="WAK" onerror="this.style.display='none'" />
        </div>
        <div>
          <div class="brand-title">Wak Leaks</div>
          <div class="brand-sub">Optimizer • Dos &amp; Wak</div>
        </div>
      </a>
      <div class="nav-links">
        <a href="/" class="nav-btn ${activeTab === "home" ? "active" : ""}">Home</a>
        <a href="/#download" class="nav-btn">Download</a>
        <a href="/#tweaks" class="nav-btn">Tweaks</a>
        <a href="/#vouches" class="nav-btn">Vouches</a>
        <a href="/faq" class="nav-btn ${activeTab === "faq" ? "active" : ""}">FAQ</a>
        <a href="/contact" class="nav-btn ${activeTab === "contact" ? "active" : ""}">Contact</a>
        <a href="${escapeHtml(DISCORD_INVITE)}" target="_blank" rel="noopener" class="nav-btn">Discord</a>
        <a href="/admin" class="nav-btn primary">Admin Login</a>
      </div>
    </nav>
  `;
}

function renderFooter() {
  return `
    <footer class="footer">
      <div>Wak Leaks • EST &amp; 2026</div>
      <div>
        <a href="/">Home</a>
        <a href="/#download">Download</a>
        <a href="/#vouches">Vouches</a>
        <a href="/faq">FAQ</a>
        <a href="/contact">Contact</a>
        <a href="${escapeHtml(DISCORD_INVITE)}" target="_blank" rel="noopener">Discord</a>
      </div>
    </footer>
  `;
}

// =====================================================================
// ADMIN PASSWORD AUTHENTICATION (COOKIE SESSION + BASIC AUTH FALLBACK)
// =====================================================================
function parseCookies(req) {
  const raw = req.headers.cookie || "";
  const out = {};
  raw.split(";").forEach((pair) => {
    const idx = pair.indexOf("=");
    if (idx > -1) {
      const k = pair.slice(0, idx).trim();
      const v = pair.slice(idx + 1).trim();
      out[k] = decodeURIComponent(v);
    }
  });
  return out;
}

function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isAuthorizedAdmin(req) {
  const cookies = parseCookies(req);
  if (timingSafeEqualStr(cookies[SESSION_COOKIE_NAME], SESSION_SECRET)) {
    return true;
  }

  const auth = req.headers.authorization || "";
  if (auth.startsWith("Basic ")) {
    const token = auth.slice(6).trim();
    const decoded = Buffer.from(token, "base64").toString("utf8");
    const colonIdx = decoded.indexOf(":");
    const pass = colonIdx >= 0 ? decoded.slice(colonIdx + 1) : decoded;
    if (timingSafeEqualStr(pass, ADMIN_PASSWORD)) {
      return true;
    }
  }

  return false;
}

function renderAdminLoginPage(errorMsg = "") {
  return `
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1.0" />
      <title>Admin Login — Wak Leaks</title>
      <style>
        ${getWhiteNeonStyles()}
        body { display: flex; align-items: center; justify-content: center; padding: 20px; }
        .login-card {
          width: 100%; max-width: 410px; padding: 30px; border-radius: 20px;
          background: var(--card); border: 1px solid rgba(255, 255, 255, 0.34);
          backdrop-filter: blur(18px); text-align: center;
          box-shadow: 0 24px 60px rgba(0, 0, 0, 0.8), var(--neon-glow);
        }
        .logo {
          width: 54px; height: 54px; border-radius: 14px; margin: 0 auto 14px;
          background: rgba(255, 255, 255, 0.08); border: 1px solid rgba(255, 255, 255, 0.65);
          box-shadow: 0 0 16px rgba(255, 255, 255, 0.25);
          display: flex; align-items: center; justify-content: center; overflow: hidden;
        }
        .logo img { width: 100%; height: 100%; object-fit: cover; }
        h1 { font-size: 20px; font-weight: 850; margin-bottom: 6px; }
        p { font-size: 13px; color: var(--muted); margin-bottom: 20px; }
        input[type="password"] {
          width: 100%; padding: 12px 14px; border-radius: 10px;
          background: #060709; border: 1px solid rgba(255, 255, 255, 0.24);
          color: var(--text); font-size: 14px; margin-bottom: 12px; outline: none;
        }
        input[type="password"]:focus { border-color: #ffffff; box-shadow: 0 0 14px rgba(255, 255, 255, 0.22); }
        button {
          width: 100%; padding: 12px; border-radius: 10px; border: 1px solid #ffffff;
          background: #ffffff; color: #030304; font-size: 13.5px; font-weight: 850; cursor: pointer;
          box-shadow: 0 0 18px rgba(255, 255, 255, 0.35);
        }
        button:hover { background: #f4f4f5; }
        .err {
          margin-top: 12px; padding: 9px 12px; border-radius: 8px;
          background: rgba(253, 164, 175, 0.12); border: 1px solid rgba(253, 164, 175, 0.35);
          color: var(--err); font-size: 12.5px; font-weight: 600;
        }
        .back-link { display: inline-block; margin-top: 16px; font-size: 12.5px; color: var(--muted); text-decoration: none; }
        .back-link:hover { color: var(--text); }
      </style>
    </head>
    <body>
      <div class="login-card">
        <div class="logo">
          <img src="/wak_logo.png" alt="WAK" onerror="this.style.display='none'" />
        </div>
        <h1>Admin Panel Locked</h1>
        <p>Enter the administrator password to manage license keys, HWID bindings, and revenue.</p>
        <form method="POST" action="/admin/login">
          <input type="password" name="password" placeholder="Enter Admin Password" required autofocus />
          <button type="submit">Unlock Admin Dashboard</button>
        </form>
        ${errorMsg ? `<div class="err">${escapeHtml(errorMsg)}</div>` : ""}
        <a href="/" class="back-link">← Back to Storefront</a>
      </div>
    </body>
    </html>
  `;
}

function requireAdmin(req, res, next) {
  if (isAuthorizedAdmin(req)) return next();
  if (req.method === "GET") {
    return res.status(401).send(renderAdminLoginPage());
  }
  return res.status(401).send("Unauthorized: Admin password required.");
}

app.post("/admin/login", (req, res) => {
  const submitted = String((req.body && req.body.password) || "");
  if (timingSafeEqualStr(submitted, ADMIN_PASSWORD)) {
    res.setHeader(
      "Set-Cookie",
      `${SESSION_COOKIE_NAME}=${encodeURIComponent(SESSION_SECRET)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400`
    );
    return res.redirect("/admin");
  }
  appendAuditEvent("ADMIN_LOGIN_FAILED", "Invalid admin password attempt");
  return res.status(401).send(renderAdminLoginPage("Incorrect admin password. Please try again."));
});

app.get("/admin/logout", (req, res) => {
  res.setHeader(
    "Set-Cookie",
    `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`
  );
  return res.redirect("/");
});

// =====================================================================
// 1. PUBLIC STOREFRONT / LANDING PAGE (EXMTWEAKS-STYLE STRUCTURE — STRICTLY BLACK & WHITE + LIVE WAVES + ANIMATIONS + ANTI-INSPECT)
app.get(["/", "/en-us", "/en-us/"], (req, res) => {
  const db = loadDb();
  const keysList = Object.values(db.keys);
  const availableCount = keysList.filter((k) => k.status !== "used").length;
  const appVersion = (db.settings && db.settings.app_version) || DEFAULT_APP_VERSION || "v3.0";
  const releaseNotes = (db.settings && db.settings.release_notes) || "Automatic PC Fit & Risk Detection + Smart Recommended Selection";

  res.send(`
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <link rel="icon" type="image/png" href="/wak_logo.png" />
      <meta charset="UTF-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1.0" />
      <title>Wak Leaks Official</title>
      <style>
        :root {
          --bg: #000000;
          --surface: rgba(9, 9, 11, 0.84);
          --card: rgba(12, 12, 14, 0.88);
          --card-2: rgba(20, 20, 24, 0.94);
          --border: rgba(255, 255, 255, 0.12);
          --border-strong: rgba(255, 255, 255, 0.28);
          --text: #ffffff;
          --muted: #8e8e93;
          --subtext: #b4b4bb;
        }
        * {
          box-sizing: border-box;
          margin: 0;
          padding: 0;
          font-family: Inter, 'Segoe UI', system-ui, -apple-system, sans-serif;
          -webkit-user-select: none;
          -moz-user-select: none;
          -ms-user-select: none;
          user-select: none;
          -webkit-user-drag: none;
        }
        html {
          scroll-behavior: smooth;
          scrollbar-width: none;
          -ms-overflow-style: none;
        }
        html::-webkit-scrollbar,
        body::-webkit-scrollbar,
        *::-webkit-scrollbar {
          display: none !important;
          width: 0 !important;
          height: 0 !important;
          background: transparent !important;
        }
        body {
          background: var(--bg);
          color: var(--text);
          line-height: 1.55;
          -webkit-font-smoothing: antialiased;
          overflow-x: hidden;
          scrollbar-width: none;
          -ms-overflow-style: none;
        }
        a { color: inherit; text-decoration: none; }
        .container { max-width: 1120px; margin: 0 auto; padding: 0 22px; position: relative; z-index: 2; }

        /* LIVE ABSTRACT BLACK & WHITE WAVE CANVAS */
        #waveCanvas {
          position: fixed;
          inset: 0;
          width: 100vw;
          height: 100vh;
          z-index: 0;
          pointer-events: none;
          opacity: 0.72;
        }
        .bg-vignette {
          position: fixed;
          inset: 0;
          z-index: 1;
          pointer-events: none;
          background:
            radial-gradient(ellipse 75% 42% at 50% 0%, rgba(255, 255, 255, 0.09), transparent 72%),
            radial-gradient(circle at 50% 50%, transparent 45%, rgba(0, 0, 0, 0.78) 100%);
        }

        /* KEYFRAMES & SCROLL ANIMATIONS */
        @keyframes heroRise {
          0% { opacity: 0; transform: translateY(24px) scale(0.985); filter: blur(4px); }
          100% { opacity: 1; transform: translateY(0) scale(1); filter: blur(0); }
        }
        @keyframes floatSlow {
          0%, 100% { transform: translateY(0px); }
          50% { transform: translateY(-6px); }
        }
        @keyframes pulseDot {
          0%, 100% { transform: scale(1); opacity: 1; box-shadow: 0 0 0 0 rgba(255, 255, 255, 0.7); }
          50% { transform: scale(1.25); opacity: 0.75; box-shadow: 0 0 0 6px rgba(255, 255, 255, 0); }
        }
        @keyframes sheenSweep {
          0% { transform: translateX(-140%) skewX(-18deg); }
          100% { transform: translateX(260%) skewX(-18deg); }
        }
        @keyframes barWaveSlide {
          0% { transform: translateX(-120%); }
          100% { transform: translateX(220%); }
        }
        @keyframes marqueeScroll {
          0% { transform: translateX(0); }
          100% { transform: translateX(-50%); }
        }

        .anim-hero-1 { animation: heroRise 0.75s cubic-bezier(0.16, 1, 0.3, 1) both; }
        .anim-hero-2 { animation: heroRise 0.85s cubic-bezier(0.16, 1, 0.3, 1) 0.1s both; }
        .anim-hero-3 { animation: heroRise 0.92s cubic-bezier(0.16, 1, 0.3, 1) 0.18s both; }
        .anim-hero-4 { animation: heroRise 1s cubic-bezier(0.16, 1, 0.3, 1) 0.26s both, floatSlow 6.5s ease-in-out 1.2s infinite; }

        .reveal {
          opacity: 0;
          transform: translateY(24px);
          transition: opacity 0.68s cubic-bezier(0.16, 1, 0.3, 1), transform 0.68s cubic-bezier(0.16, 1, 0.3, 1);
          will-change: opacity, transform;
        }
        .reveal.in-view {
          opacity: 1;
          transform: translateY(0);
        }

        /* TOP STICKY MINIMAL NAVBAR */
        .header {
          position: sticky; top: 0; z-index: 50;
          background: rgba(0, 0, 0, 0.80);
          backdrop-filter: blur(14px);
          border-bottom: 1px solid var(--border);
          transition: background 0.2s ease;
        }
        .header-inner {
          max-width: 1120px; margin: 0 auto; padding: 14px 22px;
          display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; gap: 16px;
        }
        .brand { justify-self: start; display: flex; align-items: center; gap: 10px; font-weight: 800; font-size: 15px; letter-spacing: -0.02em; transition: transform 0.2s ease; }
        .brand:hover { transform: translateX(2px); }
        .brand-icon {
          width: 30px; height: 30px; border-radius: 8px;
          background: #111113; border: 1px solid var(--border-strong);
          display: flex; align-items: center; justify-content: center; overflow: hidden;
        }
        .brand-icon img { width: 100%; height: 100%; object-fit: cover; }
        .nav-center { justify-self: center; display: flex; align-items: center; gap: 22px; font-size: 13px; font-weight: 500; color: var(--muted); }
        .nav-center a { position: relative; transition: color 0.18s ease; }
        .nav-center a::after {
          content: ""; position: absolute; left: 0; bottom: -4px; width: 0%; height: 1px;
          background: #ffffff; transition: width 0.22s ease;
        }
        .nav-center a:hover { color: #ffffff; }
        .nav-center a:hover::after { width: 100%; }
        .nav-right { justify-self: end; display: flex; align-items: center; gap: 8px; }

        .btn {
          position: relative; overflow: hidden;
          display: inline-flex; align-items: center; justify-content: center; gap: 8px;
          padding: 9px 16px; border-radius: 8px; font-size: 13px; font-weight: 650;
          cursor: pointer; border: 1px solid transparent;
          transition: transform 0.18s cubic-bezier(0.16, 1, 0.3, 1), background 0.18s ease, border-color 0.18s ease, box-shadow 0.2s ease;
        }
        .btn:hover { transform: translateY(-2px); }
        .btn:active { transform: translateY(0) scale(0.98); }
        .btn-white { background: #ffffff; color: #000000; border-color: #ffffff; box-shadow: 0 0 0 rgba(255,255,255,0); }
        .btn-white::before {
          content: ""; position: absolute; top: 0; left: 0; width: 45%; height: 100%;
          background: linear-gradient(90deg, transparent, rgba(0,0,0,0.14), transparent);
          transform: translateX(-160%) skewX(-18deg);
        }
        .btn-white:hover { background: #f4f4f5; box-shadow: 0 8px 24px rgba(255, 255, 255, 0.16); }
        .btn-white:hover::before { animation: sheenSweep 0.75s ease forwards; }
        .btn-outline { background: rgba(255, 255, 255, 0.03); color: #ffffff; border-color: var(--border-strong); }
        .btn-outline:hover { background: rgba(255, 255, 255, 0.09); border-color: #ffffff; }
        .btn-lg { padding: 13px 24px; font-size: 14px; border-radius: 10px; }

        /* CENTERED HERO */
        .hero {
          padding: 76px 0 54px;
          text-align: center;
          position: relative;
        }
        .eyebrow {
          display: inline-flex; align-items: center; gap: 8px;
          padding: 5px 12px; border-radius: 999px;
          background: rgba(255, 255, 255, 0.04);
          border: 1px solid var(--border-strong);
          font-size: 11.5px; font-weight: 600; color: #e4e4e7;
          margin-bottom: 22px;
        }
        .eyebrow-dot { width: 6px; height: 6px; border-radius: 50%; background: #ffffff; animation: pulseDot 2.2s infinite; }
        .hero h1 {
          font-size: clamp(38px, 6vw, 66px);
          font-weight: 900;
          letter-spacing: -0.04em;
          line-height: 1.03;
          max-width: 16ch;
          margin: 0 auto 18px;
          background: linear-gradient(180deg, #ffffff 35%, #8e8e93 100%);
          -webkit-background-clip: text;
          -webkit-text-fill-color: transparent;
        }
        .hero p.lead {
          font-size: 16px;
          color: var(--muted);
          max-width: 54ch;
          margin: 0 auto 30px;
          line-height: 1.6;
        }
        .hero-ctas {
          display: flex; justify-content: center; align-items: center; gap: 12px; flex-wrap: wrap;
          margin-bottom: 48px;
        }

        /* APP WINDOW SHOWCASE MOCKUP */
        .app-showcase {
          max-width: 920px; margin: 0 auto;
          border-radius: 16px;
          background: var(--surface);
          backdrop-filter: blur(16px);
          border: 1px solid var(--border-strong);
          overflow: hidden;
          text-align: left;
          box-shadow: 0 30px 90px rgba(0, 0, 0, 0.9);
          transition: border-color 0.25s ease, box-shadow 0.25s ease;
        }
        .app-showcase:hover {
          border-color: rgba(255, 255, 255, 0.48);
          box-shadow: 0 36px 100px rgba(0, 0, 0, 0.95), 0 0 35px rgba(255, 255, 255, 0.07);
        }
        .app-titlebar {
          display: flex; align-items: center; justify-content: space-between;
          padding: 11px 16px;
          background: rgba(13, 13, 16, 0.92);
          border-bottom: 1px solid var(--border);
          font-size: 11.5px; color: var(--muted);
        }
        .dots { display: flex; gap: 6px; }
        .dots span { width: 9px; height: 9px; border-radius: 50%; background: rgba(255,255,255,0.22); }
        .app-body { display: grid; grid-template-columns: 210px 1fr; }
        .app-sidebar {
          padding: 16px; border-right: 1px solid var(--border);
          background: rgba(7, 7, 9, 0.85); display: flex; flex-direction: column; gap: 6px;
        }
        .side-item {
          padding: 8px 11px; border-radius: 7px; font-size: 12px; font-weight: 600; color: var(--muted);
          display: flex; justify-content: space-between; align-items: center;
          transition: background 0.18s ease, color 0.18s ease, transform 0.18s ease;
        }
        .side-item:hover { background: rgba(255,255,255,0.05); color: #ffffff; transform: translateX(3px); }
        .side-item.active { background: #ffffff; color: #000000; font-weight: 750; }
        .app-main { padding: 20px; display: flex; flex-direction: column; gap: 14px; }
        .app-stat-row { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; }
        .app-mini-card {
          padding: 13px; border-radius: 10px; background: var(--card); border: 1px solid var(--border);
          transition: transform 0.2s ease, border-color 0.2s ease;
        }
        .app-mini-card:hover { transform: translateY(-2px); border-color: var(--border-strong); }
        .app-mini-card .lbl { font-size: 10.5px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.05em; }
        .app-mini-card .val { font-size: 18px; font-weight: 850; margin-top: 4px; color: #ffffff; }
        .tweak-preview-list { display: flex; flex-direction: column; gap: 8px; }
        .tweak-row {
          display: flex; justify-content: space-between; align-items: center;
          padding: 10px 13px; border-radius: 9px; background: var(--card); border: 1px solid var(--border);
          font-size: 12.5px;
          transition: transform 0.2s ease, border-color 0.2s ease, background 0.2s ease;
        }
        .tweak-row:hover { transform: translateX(4px); border-color: var(--border-strong); background: var(--card-2); }
        .toggle-pill {
          padding: 2px 9px; border-radius: 999px; font-size: 10.5px; font-weight: 800;
          background: #ffffff; color: #000000;
        }

        /* SMOOTH INFINITE PLATFORM MARQUEE STRIP */
        .trust-strip {
          position: relative;
          border-top: 1px solid var(--border);
          border-bottom: 1px solid var(--border);
          padding: 18px 0;
          margin: 26px 0 64px;
          overflow: hidden;
          background: rgba(9, 9, 11, 0.72);
          backdrop-filter: blur(10px);
          -webkit-mask-image: linear-gradient(90deg, transparent 0%, #000 7%, #000 93%, transparent 100%);
          mask-image: linear-gradient(90deg, transparent 0%, #000 7%, #000 93%, transparent 100%);
        }
        .marquee-track {
          display: flex;
          width: max-content;
          will-change: transform;
          animation: marqueeScroll 22s linear infinite;
        }
        .trust-strip:hover .marquee-track { animation-duration: 36s; }
        .marquee-group {
          display: flex;
          align-items: center;
          gap: 44px;
          padding-right: 44px;
          font-size: 12px;
          font-weight: 700;
          letter-spacing: 0.14em;
          text-transform: uppercase;
          color: #e4e4e7;
        }
        .marquee-group span {
          display: inline-flex; align-items: center; gap: 44px;
          transition: color 0.2s ease, transform 0.2s ease;
        }
        .marquee-group span::after {
          content: "•";
          color: rgba(255, 255, 255, 0.35);
          font-size: 12px;
        }
        .marquee-group span:hover {
          color: #ffffff;
          transform: translateY(-1px);
        }

        /* SECTION HEADERS */
        .section { padding: 48px 0; }
        .sec-center { text-align: center; max-width: 58ch; margin: 0 auto 38px; }
        .sec-kicker {
          font-size: 11px; font-weight: 750; letter-spacing: 0.12em; text-transform: uppercase;
          color: var(--muted); margin-bottom: 8px; display: block;
        }
        .sec-center h2 {
          font-size: clamp(26px, 3.8vw, 38px); font-weight: 900; letter-spacing: -0.03em; line-height: 1.12;
          margin-bottom: 10px;
        }
        .sec-center p { font-size: 14.5px; color: var(--muted); }

        /* 3-COLUMN FEATURE GRID */
        .feat-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; }
        .feat-card {
          padding: 24px; border-radius: 14px;
          background: var(--surface); backdrop-filter: blur(12px);
          border: 1px solid var(--border);
          transition: transform 0.24s cubic-bezier(0.16, 1, 0.3, 1), border-color 0.24s ease, background 0.24s ease, box-shadow 0.24s ease;
        }
        .feat-card:hover {
          transform: translateY(-5px);
          border-color: var(--border-strong);
          background: var(--card-2);
          box-shadow: 0 18px 40px rgba(0, 0, 0, 0.65);
        }
        .feat-num {
          font-family: 'Consolas', monospace; font-size: 11px; font-weight: 700;
          color: var(--muted); margin-bottom: 12px; transition: color 0.2s ease;
        }
        .feat-card:hover .feat-num { color: #ffffff; }
        .feat-card h3 { font-size: 16px; font-weight: 800; margin-bottom: 7px; color: #ffffff; }
        .feat-card p { font-size: 13px; color: var(--muted); line-height: 1.55; }

        /* BENCHMARK / PERFORMANCE COMPARISON + ANIMATED GAIN BARS */
        .bench-box {
          border-radius: 16px; background: var(--surface); backdrop-filter: blur(14px);
          border: 1px solid var(--border-strong);
          padding: 32px; display: grid; grid-template-columns: 1fr 1.1fr; gap: 32px; align-items: center;
          transition: border-color 0.25s ease;
        }
        .bench-box:hover { border-color: rgba(255, 255, 255, 0.45); }
        .bench-bars { display: flex; flex-direction: column; gap: 20px; }
        .bar-group .bar-head {
          display: flex; justify-content: space-between; font-size: 12.5px; font-weight: 700; margin-bottom: 7px;
        }
        .gain-pill {
          font-family: 'Consolas', monospace;
          padding: 1px 7px; border-radius: 5px;
          background: rgba(255, 255, 255, 0.12); color: #ffffff;
        }
        .bar-track {
          position: relative;
          height: 10px; border-radius: 999px; background: rgba(255, 255, 255, 0.08); overflow: hidden; margin-bottom: 6px;
        }
        .bar-fill-white {
          position: relative;
          height: 100%; background: #ffffff; border-radius: 999px;
          width: 0%; overflow: hidden;
          transition: width 1.25s cubic-bezier(0.16, 1, 0.3, 1);
          box-shadow: 0 0 12px rgba(255, 255, 255, 0.35);
        }
        .bar-fill-white::after {
          content: "";
          position: absolute; top: 0; left: 0; width: 45%; height: 100%;
          background: linear-gradient(90deg, transparent, rgba(0, 0, 0, 0.28), rgba(255, 255, 255, 0.7), transparent);
          animation: barWaveSlide 2.2s cubic-bezier(0.4, 0, 0.2, 1) infinite;
        }
        .bar-fill-dim {
          position: relative;
          height: 100%; background: #52525b; border-radius: 999px;
          width: 0%; overflow: hidden;
          transition: width 1.05s cubic-bezier(0.16, 1, 0.3, 1) 0.12s;
        }
        .bar-fill-dim::after {
          content: "";
          position: absolute; top: 0; left: 0; width: 40%; height: 100%;
          background: linear-gradient(90deg, transparent, rgba(255, 255, 255, 0.16), transparent);
          animation: barWaveSlide 3s linear infinite;
        }

        /* PORTAL TOOLS: DOWNLOAD GATE + LICENSE LOOKUP */
        .portal-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 18px; }
        .portal-card {
          padding: 28px; border-radius: 14px;
          background: var(--surface); backdrop-filter: blur(12px);
          border: 1px solid var(--border-strong);
          display: flex; flex-direction: column; justify-content: space-between; gap: 16px;
          transition: transform 0.24s cubic-bezier(0.16, 1, 0.3, 1), border-color 0.24s ease;
        }
        .portal-card:hover { transform: translateY(-4px); border-color: #ffffff; }
        .portal-card h3 { font-size: 19px; font-weight: 850; letter-spacing: -0.02em; }
        .portal-card p { font-size: 13px; color: var(--muted); }
        .key-form { display: flex; gap: 8px; }
        .key-input {
          flex: 1; background: rgba(0, 0, 0, 0.75); border: 1px solid var(--border-strong);
          color: #ffffff; padding: 11px 13px; border-radius: 9px;
          font-family: 'Consolas', monospace; font-size: 13.5px; font-weight: 750;
          text-transform: uppercase; letter-spacing: 1.5px; outline: none;
          transition: border-color 0.2s ease, box-shadow 0.2s ease;
        }
        .key-input:focus { border-color: #ffffff; box-shadow: 0 0 0 3px rgba(255, 255, 255, 0.14); }
        .status-box {
          padding: 13px 14px; border-radius: 10px; font-size: 12.5px;
          background: rgba(5, 5, 7, 0.85); border: 1px solid var(--border); color: var(--muted);
          min-height: 54px; transition: border-color 0.2s ease, background 0.2s ease;
        }
        .status-ok { border-color: #ffffff; color: #ffffff; background: rgba(255, 255, 255, 0.08); }
        .status-warn { border-color: rgba(255, 255, 255, 0.35); color: #e4e4e7; }

        /* VOUCHES GRID */
        .vouch-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 14px; }
        .vouch-card {
          padding: 22px; border-radius: 14px;
          background: var(--surface); backdrop-filter: blur(12px);
          border: 1px solid var(--border);
          display: flex; flex-direction: column; justify-content: space-between; gap: 14px;
          transition: transform 0.24s cubic-bezier(0.16, 1, 0.3, 1), border-color 0.24s ease, background 0.24s ease;
        }
        .vouch-card:hover { transform: translateY(-4px); border-color: var(--border-strong); background: var(--card-2); }
        .vouch-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
        .vouch-user { font-family: 'Consolas', monospace; font-size: 12.5px; font-weight: 800; color: #ffffff; }
        .vouch-tag {
          font-size: 10px; font-weight: 750; letter-spacing: 0.06em;
          padding: 3px 8px; border-radius: 5px; border: 1px solid var(--border-strong); color: #d4d4d8;
        }
        .vouch-quote { font-size: 13px; color: #e4e4e7; line-height: 1.55; }
        .vouch-foot { font-size: 11px; color: var(--muted); display: flex; justify-content: space-between; }

        /* CENTERED PRICING SPOTLIGHT */
        .pricing-wrap { max-width: 520px; margin: 0 auto; }
        .price-card {
          padding: 34px; border-radius: 16px;
          background: var(--surface); backdrop-filter: blur(16px);
          border: 1px solid #ffffff;
          text-align: center;
          box-shadow: 0 20px 60px rgba(0, 0, 0, 0.75);
          transition: transform 0.25s cubic-bezier(0.16, 1, 0.3, 1), box-shadow 0.25s ease;
        }
        .price-card:hover {
          transform: translateY(-5px);
          box-shadow: 0 28px 75px rgba(0, 0, 0, 0.85), 0 0 36px rgba(255, 255, 255, 0.14);
        }
        .price-amount { font-size: 46px; font-weight: 950; letter-spacing: -0.04em; margin: 12px 0 4px; }
        .price-sub { font-size: 13px; color: var(--muted); margin-bottom: 22px; }
        .price-list {
          list-style: none; text-align: left; display: flex; flex-direction: column; gap: 10px;
          padding: 18px 0; border-top: 1px solid var(--border); border-bottom: 1px solid var(--border);
          margin-bottom: 22px; font-size: 13.5px; color: #e4e4e7;
        }

        /* INLINE FAQ ACCORDION */
        .faq-stack { max-width: 760px; margin: 0 auto; display: flex; flex-direction: column; gap: 10px; }
        details.faq-item {
          border-radius: 12px; background: var(--surface); backdrop-filter: blur(12px);
          border: 1px solid var(--border); padding: 16px 20px;
          transition: border-color 0.2s ease, transform 0.2s ease;
        }
        details.faq-item:hover { border-color: var(--border-strong); transform: translateX(3px); }
        details.faq-item[open] { border-color: #ffffff; }
        details.faq-item summary {
          font-size: 14px; font-weight: 750; cursor: pointer; list-style: none;
          display: flex; justify-content: space-between; align-items: center;
        }
        details.faq-item summary::-webkit-details-marker { display: none; }
        details.faq-item summary span { transition: transform 0.22s ease; display: inline-block; font-size: 16px; }
        details.faq-item[open] summary span { transform: rotate(45deg); }
        details.faq-item p { margin-top: 10px; font-size: 13px; color: var(--muted); line-height: 1.6; animation: heroRise 0.28s ease both; }

        /* FOOTER */
        .site-footer {
          border-top: 1px solid var(--border);
          margin-top: 64px;
          padding: 28px 0 42px;
          font-size: 12.5px; color: var(--muted);
          background: rgba(0, 0, 0, 0.72);
          backdrop-filter: blur(12px);
          position: relative; z-index: 2;
        }
        .footer-inner { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 14px; }
        .footer-links { display: flex; gap: 18px; flex-wrap: wrap; }
        .footer-links a:hover { color: #ffffff; }

        @media (max-width: 900px) {
          .header-inner { display: flex; justify-content: space-between; }
          .nav-center { display: none; }
          .app-body { grid-template-columns: 1fr; }
          .app-sidebar { display: none; }
          .feat-grid, .vouch-grid, .portal-grid, .bench-box { grid-template-columns: 1fr; }
        }
        @media (prefers-reduced-motion: reduce) {
          *, *::before, *::after { animation: none !important; transition: none !important; }
          .reveal, .bar-fill-white, .bar-fill-dim { opacity: 1 !important; transform: none !important; }
        }
      </style>
    </head>
    <body oncontextmenu="return false;" oncopy="return false;" oncut="return false;">
      <!-- LIVE ABSTRACT BLACK & WHITE WAVE BACKGROUND -->
      <canvas id="waveCanvas" aria-hidden="true"></canvas>
      <div class="bg-vignette" aria-hidden="true"></div>

      <!-- STICKY MINIMAL HEADER -->
      <header class="header">
        <div class="header-inner">
          <a href="/" class="brand">
            <div class="brand-icon">
              <img src="/wak_logo.png" alt="WAK" onerror="this.style.display='none'" />
            </div>
            <span>Wak Leaks</span>
          </a>

          <nav class="nav-center">
            <a href="#features">Features</a>
            <a href="#benchmarks">Performance</a>
            <a href="#download">Download</a>
            <a href="#vouches">Vouches</a>
            <a href="#pricing">Pricing</a>
            <a href="#faq">FAQ</a>
            <a href="/contact">Contact</a>
          </nav>

          <div class="nav-right">
            <a href="/admin" class="btn btn-white">Admin</a>
          </div>
        </div>
      </header>

      <main class="container">
        <!-- CENTERED HERO -->
        <section class="hero">
          <div class="eyebrow anim-hero-1">
            <span class="eyebrow-dot"></span>
            <span>${escapeHtml(appVersion)} • 185+ Windows &amp; Game Tweaks • ${availableCount} Keys Ready</span>
          </div>
          <h1 class="anim-hero-2">Unlock Maximum FPS &amp; Lowest Latency.</h1>
          <p class="lead anim-hero-3">
            Precision Windows optimization utility engineered for Valorant, Roblox, and FiveM.
            Smart PC fit detection, zero background bloat, and instant 1-click rollback.
          </p>
          <div class="hero-ctas anim-hero-3">
            <a href="#pricing" class="btn btn-white btn-lg">Get Lifetime Access — ${escapeHtml(formatPeso(KEY_PRICE))}</a>
            <a href="#download" class="btn btn-outline btn-lg">Download Client (${escapeHtml(appVersion)})</a>
          </div>

          <!-- SLEEK MONOCHROME APP PREVIEW -->
          <div class="app-showcase anim-hero-4">
            <div class="app-titlebar">
              <div class="dots"><span></span><span></span><span></span></div>
              <span>Wak Leaks Optimizer ${escapeHtml(appVersion)} dos amp; wak</span>
              <span>Strictly No Key Sharing</span>
            </div>
            <div class="app-body">
              <div class="app-sidebar">
                <div class="side-item active"><span>Smart Recommended</span><span>ON</span></div>
                <div class="side-item"><span>CPU &amp; GPU Core</span><span></span></div>
                <div class="side-item"><span>Input &amp; Peripherals</span><span></span></div>
                <div class="side-item"><span>Network &amp; Ping</span><span></span></div>
                <div class="side-item"><span>Valorant / Roblox / FiveM</span><span></span></div>
                <div class="side-item"><span>Rollback Snapshots</span><span>SAFE</span></div>
              </div>
              <div class="app-main">
                <div class="app-stat-row">
                  <div class="app-mini-card">
                    <div class="lbl">Curated Tweaks</div>
                    <div class="val">185+</div>
                  </div>
                  <div class="app-mini-card">
                    <div class="lbl">PC Fit Guard</div>
                    <div class="val">Active</div>
                  </div>
                  <div class="app-mini-card">
                    <div class="lbl">System Rollback</div>
                    <div class="val">1-Click</div>
                  </div>
                </div>
                <div class="tweak-preview-list">
                  <div class="tweak-row">
                    <span><strong>MMCSS &amp; Win32PrioritySeparation</strong> — Competitive frame pacing</span>
                    <span class="toggle-pill">APPLIED</span>
                  </div>
                  <div class="tweak-row">
                    <span><strong>1:1 Raw Input &amp; USB Selective Suspend</strong> — Zero pointer delay</span>
                    <span class="toggle-pill">APPLIED</span>
                  </div>
                  <div class="tweak-row">
                    <span><strong>TCP/IP ACK &amp; Nagle Optimization</strong> — Stabilized ping jitter</span>
                    <span class="toggle-pill">APPLIED</span>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        <!-- SUPPORTED PLATFORMS MARQUEE STRIP -->
        <div class="trust-strip reveal">
          <div class="marquee-track">
            <div class="marquee-group">
              <span>WINDOWS 10 &amp; 11</span>
              <span>VALORANT</span>
              <span>FIVEM</span>
              <span>ROBLOX</span>
              <span>1-CLICK ROLLBACK</span>
              <span>PC FIT GUARD</span>
              <span>ZERO BLOAT</span>
            </div>
            <div class="marquee-group" aria-hidden="true">
              <span>WINDOWS 10 &amp; 11</span>
              <span>VALORANT</span>
              <span>FIVEM</span>
              <span>ROBLOX</span>
              <span>1-CLICK ROLLBACK</span>
              <span>PC FIT GUARD</span>
              <span>ZERO BLOAT</span>
            </div>
          </div>
        </div>

        <!-- FEATURES SECTION -->
        <section id="features" class="section">
          <div class="sec-center reveal">
            <span class="sec-kicker">Features</span>
            <h2>Built for Competitive Consistency</h2>
            <p>Every tweak is categorized, hardware-checked, and reversible without touching stock Windows stability.</p>
          </div>
          <div class="feat-grid">
            <div class="feat-card reveal" style="transition-delay:0.02s;">
              <div class="feat-num">SYSTEM</div>
              <h3>CPU, GPU &amp; Power</h3>
              <p>Core unparking, boost policies, HAGS/MPO tuning, and clean scheduler priority.</p>
            </div>
            <div class="feat-card reveal" style="transition-delay:0.08s;">
              <div class="feat-num">LATENCY</div>
              <h3>Mouse &amp; Keyboard 1:1</h3>
              <p>Eliminates USB power saving, tightens input queues, and locks true 1:1 pointer response.</p>
            </div>
            <div class="feat-card reveal" style="transition-delay:0.14s;">
              <div class="feat-num">NETWORK</div>
              <h3>Ping &amp; Packet Flow</h3>
              <p>Optimizes NIC buffers, TCP ACK frequency, and background bandwidth throttling.</p>
            </div>
            <div class="feat-card reveal" style="transition-delay:0.20s;">
              <div class="feat-num">SMART FIT</div>
              <h3>PC Fit &amp; Risk Detection</h3>
              <p>Scans your RAM, CPU cores, and GPU before applying so low-end or high-end rigs stay safe.</p>
            </div>
            <div class="feat-card reveal" style="transition-delay:0.26s;">
              <div class="feat-num">GAMES</div>
              <h3>Valorant, Roblox &amp; FiveM</h3>
              <p>Dedicated anti-cheat-safe profiles for higher 1% lows and smoother frame times.</p>
            </div>
            <div class="feat-card reveal" style="transition-delay:0.32s;">
              <div class="feat-num">SAFETY</div>
              <h3>Instant Snapshot Rollback</h3>
              <p>Revert any individual tweak or restore your previous system state in a single click.</p>
            </div>
          </div>
        </section>

        <!-- BENCHMARK COMPARISON WITH ANIMATED GAINS -->
        <section id="benchmarks" class="section">
          <div class="bench-box reveal" id="benchSection">
            <div>
              <span class="sec-kicker">Maximize Performance</span>
              <h2 style="font-size:28px;font-weight:900;letter-spacing:-0.03em;margin-bottom:10px;">Higher 1% Lows. Lower Frame Time.</h2>
              <p style="font-size:13.5px;color:var(--muted);margin-bottom:18px;">
                Reducing background interrupts and DPC latency stabilizes frame pacing during heavy gunfights and crowded servers.
              </p>
              <a href="#pricing" class="btn btn-white">Get Started →</a>
            </div>
            <div class="bench-bars">
              <div class="bar-group">
                <div class="bar-head"><span>1% Low FPS Stability</span><span class="gain-pill" data-target="28" data-prefix="+" data-suffix="%">+0%</span></div>
                <div class="bar-track"><div class="bar-fill-white" data-width="92%"></div></div>
                <div class="bar-track"><div class="bar-fill-dim" data-width="64%"></div></div>
              </div>
              <div class="bar-group">
                <div class="bar-head"><span>Input Latency Reduction</span><span class="gain-pill" data-target="34" data-prefix="-" data-suffix="%">-0%</span></div>
                <div class="bar-track"><div class="bar-fill-white" data-width="88%"></div></div>
                <div class="bar-track"><div class="bar-fill-dim" data-width="56%"></div></div>
              </div>
              <div class="bar-group">
                <div class="bar-head"><span>Background Process Overhead</span><span class="gain-pill" data-target="45" data-prefix="-" data-suffix="%">-0%</span></div>
                <div class="bar-track"><div class="bar-fill-white" data-width="85%"></div></div>
                <div class="bar-track"><div class="bar-fill-dim" data-width="45%"></div></div>
              </div>
            </div>
          </div>
        </section>

        <!-- KEY-GATED DOWNLOAD & LICENSE VERIFIER -->
        <section id="download" class="section">
          <div class="sec-center reveal">
            <span class="sec-kicker">Download and Check License Status</span>
            <h2>Download &amp; Key Verification</h2>
            <p>Verify your license key status or unlock the latest ${escapeHtml(appVersion)} build.</p>
          </div>
          <div class="portal-grid">
            <div class="portal-card reveal" style="transition-delay:0.05s;">
              <div>
                <h3>Unlock ${escapeHtml(appVersion)} Download</h3>
                <p style="margin-top:6px;">Enter your generated <code style="color:#fff;">WAK-XXXX-XXXX</code> key to reveal the direct installer link. (${escapeHtml(releaseNotes)})</p>
              </div>
              <form onsubmit="unlockDownload(event)" class="key-form">
                <input type="text" id="downloadKeyInput" class="key-input" placeholder="WAK-XXXX-XXXX" maxlength="13" autocomplete="off" spellcheck="false" required />
                <button type="submit" class="btn btn-white" id="dlUnlockBtn">Unlock</button>
              </form>
              <div id="downloadGateResult" class="status-box">
                Download locked. Enter a valid key above to unlock.
              </div>
            </div>

            <div class="portal-card reveal" style="transition-delay:0.12s;">
              <div>
                <h3>License Status Lookup</h3>
                <p style="margin-top:6px;">Check whether a key is unused or bound to a PC (HWIDs remain masked for privacy).</p>
              </div>
              <form onsubmit="checkKeyPublic(event)" class="key-form">
                <input type="text" id="publicKeyInput" class="key-input" placeholder="WAK-XXXX-XXXX" maxlength="13" autocomplete="off" spellcheck="false" required />
                <button type="submit" class="btn btn-outline">Check</button>
              </form>
              <div id="publicKeyResult" class="status-box">
                Enter a license key to inspect its current status.
              </div>
            </div>
          </div>
        </section>

        <!-- VOUCHES SECTION -->
        <section id="vouches" class="section">
          <div class="sec-center reveal">
            <span class="sec-kicker">Verified Proof</span>
            <h2>Customer Vouches</h2>
            <p>Feedback from verified buyers. View more inside <a href="${escapeHtml(DISCORD_INVITE)}" target="_blank" rel="noopener" style="color:#fff;text-decoration:underline;">#vouches on Discord</a>.</p>
          </div>
          <div class="vouch-grid">
            ${(db.vouches || []).slice(0, 6).map((v, idx) => `
              <article class="vouch-card reveal" style="transition-delay:${(idx % 3) * 0.07}s;">
                <div class="vouch-top">
                  <span class="vouch-user">${escapeHtml(v.user)}</span>
                  <span class="vouch-tag">${escapeHtml(v.tag || "VERIFIED")}</span>
                </div>
                <p class="vouch-quote">"${escapeHtml(v.quote)}"</p>
                <div class="vouch-foot">
                  <span>Verified Buyer #${idx + 1}</span>
                  <span>${escapeHtml(v.date || "2026")}</span>
                </div>
              </article>
            `).join("")}
          </div>
        </section>

        <!-- PRICING SECTION -->
        <section id="pricing" class="section">
          <div class="sec-center reveal">
            <span class="sec-kicker">Pricing</span>
            <h2>One-Time Lifetime License</h2>
            <p>No monthly subscriptions. Pay once and keep full access to updates.</p>
          </div>
          <div class="pricing-wrap reveal">
            <div class="price-card">
              <span class="eyebrow" style="margin-bottom:6px;">SINGLE-PC LIFETIME KEY</span>
              <div class="price-amount">${escapeHtml(formatPeso(KEY_PRICE))}</div>
              <div class="price-sub">One-time payment via GCash • Instant Discord key delivery</div>
              <ul class="price-list">
                <li>✓ All 185+ Windows &amp; Game Tweaks</li>
                <li>✓ Smart Recommended &amp; PC Fit Guard</li>
                <li>✓ One-Click Snapshot Rollback</li>
                <li>✓ Free HWID Reset Support on PC Upgrade</li>
              </ul>
              <a href="${escapeHtml(DISCORD_INVITE)}" target="_blank" rel="noopener" class="btn btn-white btn-lg" style="width:100%;">
                Purchase on Discord →
              </a>
            </div>
          </div>
        </section>

        <!-- INLINE FAQ -->
        <section id="faq" class="section">
          <div class="sec-center reveal">
            <span class="sec-kicker">FAQ</span>
            <h2>Common Questions</h2>
          </div>
          <div class="faq-stack">
            <details class="faq-item reveal" style="transition-delay:0.04s;">
              <summary>How does the 1 Key = 1 PC work? <span>+</span></summary>
              <p>Your key binds to your PC hardware ID on first activation. If you upgrade hardware or switch PCs, open a ticket in Discord for a free HWID reset.</p>
            </details>
            <details class="faq-item reveal" style="transition-delay:0.09s;">
              <summary>Is Wak Leaks safe for Valorant Vanguard and FiveM? <span>+</span></summary>
              <p>Yes. All tweaks adjust documented Windows registry, power, scheduler, and network parameters—never game memory or anti-cheat drivers.</p>
            </details>
            <details class="faq-item reveal" style="transition-delay:0.14s;">
              <summary>Can I undo tweaks back to Windows defaults? <span>+</span></summary>
              <p>Yes. Built-in rollback lets you revert individual tweaks or restore your pre-optimization snapshot in one click.</p>
            </details>
            <details class="faq-item reveal" style="transition-delay:0.19s;">
              <summary>How do I get my key after paying? <span>+</span></summary>
              <p>Join our Discord server, open a purchase ticket (${escapeHtml(formatPeso(KEY_PRICE))} GCash), and receive your key immediately to unlock the download above.</p>
            </details>
          </div>
        </section>
      </main>

      <footer class="site-footer">
        <div class="container footer-inner">
          <div>© 2026 Wak Leaks • Coded by Dos &amp; Wak</div>
          <div class="footer-links">
            <a href="#features">Features</a>
            <a href="#download">Download</a>
            <a href="#vouches">Vouches</a>
            <a href="/faq">FAQ</a>
            <a href="/contact">Contact</a>
            <a href="${escapeHtml(DISCORD_INVITE)}" target="_blank" rel="noopener">Discord</a>
          </div>
        </div>
      </footer>

      <script>
        // 1. CLIENT-SIDE ANTI-INSPECT / ANTI-CTRL+U / ANTI-DEVTOOLS DETERRENT
        (function protectFrontEnd() {
          document.addEventListener("contextmenu", (e) => e.preventDefault(), { capture: true });
          document.addEventListener("selectstart", (e) => {
            if (e.target && (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA")) return;
            e.preventDefault();
          }, { capture: true });
          document.addEventListener("keydown", (e) => {
            const key = (e.key || "").toLowerCase();
            if (
              e.key === "F12" ||
              (e.ctrlKey && e.shiftKey && ["i", "j", "c", "k"].includes(key)) ||
              (e.metaKey && e.altKey && ["i", "j", "c"].includes(key)) ||
              ((e.ctrlKey || e.metaKey) && ["u", "s", "p", "c", "a"].includes(key))
            ) {
              e.preventDefault();
              e.stopPropagation();
              return false;
            }
            if ((e.ctrlKey || e.metaKey) && e.shiftKey && key === "a") {
              e.preventDefault();
              const adminBtn = document.getElementById("hiddenAdminBtn");
              if (adminBtn) {
                adminBtn.style.display = adminBtn.style.display === "none" ? "inline-flex" : "none";
              }
            }
          }, { capture: true });

          window.unlockAdminBtn = function () {
            const adminBtn = document.getElementById("hiddenAdminBtn");
            if (adminBtn) adminBtn.style.display = "inline-flex";
          };
        })();

        // 2. LIVE ABSTRACT BLACK & WHITE WAVE PATTERN CANVAS
        (function initAbstractWaves() {
          const canvas = document.getElementById("waveCanvas");
          if (!canvas) return;
          const ctx = canvas.getContext("2d");
          let w = 0, h = 0, t = 0;
          let mouseX = 0.5, mouseY = 0.5;

          function resize() {
            const dpr = Math.min(window.devicePixelRatio || 1, 2);
            w = window.innerWidth;
            h = window.innerHeight;
            canvas.width = Math.floor(w * dpr);
            canvas.height = Math.floor(h * dpr);
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          }
          resize();
          window.addEventListener("resize", resize, { passive: true });
          window.addEventListener("mousemove", (e) => {
            mouseX = e.clientX / Math.max(w, 1);
            mouseY = e.clientY / Math.max(h, 1);
          }, { passive: true });

          const ribbons = [
            { amp: 46, freq: 0.0042, speed: 0.011, phase: 0.0, yRatio: 0.24, alpha: 0.22, width: 1.5 },
            { amp: 64, freq: 0.0031, speed: -0.0085, phase: 1.4, yRatio: 0.42, alpha: 0.16, width: 1.2 },
            { amp: 52, freq: 0.0050, speed: 0.0135, phase: 2.7, yRatio: 0.60, alpha: 0.20, width: 1.4 },
            { amp: 74, freq: 0.0026, speed: -0.007, phase: 4.1, yRatio: 0.78, alpha: 0.14, width: 1.1 },
            { amp: 38, freq: 0.0062, speed: 0.016, phase: 5.2, yRatio: 0.50, alpha: 0.11, width: 1.0 }
          ];

          function draw() {
            ctx.clearRect(0, 0, w, h);
            const step = Math.max(8, Math.floor(w / 150));

            for (let r = 0; r < ribbons.length; r++) {
              const rb = ribbons[r];
              ctx.beginPath();
              const baseY = h * rb.yRatio + (mouseY - 0.5) * 28;
              const dynAmp = rb.amp + (mouseX - 0.5) * 22;

              for (let x = 0; x <= w + step; x += step) {
                const wave1 = Math.sin(x * rb.freq + t * (rb.speed * 60) + rb.phase) * dynAmp;
                const wave2 = Math.cos(x * (rb.freq * 1.85) - t * (rb.speed * 38) + rb.phase) * (dynAmp * 0.32);
                const y = baseY + wave1 + wave2;
                if (x === 0) ctx.moveTo(x, y);
                else ctx.lineTo(x, y);
              }
              ctx.strokeStyle = "rgba(255, 255, 255, " + rb.alpha + ")";
              ctx.lineWidth = rb.width;
              ctx.stroke();
            }

            t += 0.016;
            requestAnimationFrame(draw);
          }
          requestAnimationFrame(draw);
        })();

        // 3. SCROLL REVEAL + MEASURED GAINS BAR & COUNTER ANIMATION
        (function initScrollAnimations() {
          const reveals = document.querySelectorAll(".reveal");
          let gainsAnimated = false;

          function animateMeasuredGainsOnce() {
            document.querySelectorAll(".bar-fill-white, .bar-fill-dim").forEach((bar) => {
              bar.style.transition = "none";
              bar.style.width = "0%";
            });
            document.querySelectorAll(".gain-pill").forEach((pill) => {
              const prefix = pill.getAttribute("data-prefix") || "";
              const suffix = pill.getAttribute("data-suffix") || "";
              pill.textContent = prefix + "0" + suffix;
            });

            requestAnimationFrame(() => {
              requestAnimationFrame(() => {
                document.querySelectorAll(".bar-fill-white").forEach((bar, i) => {
                  const targetW = bar.getAttribute("data-width");
                  bar.style.transition = "width 1.15s cubic-bezier(0.16, 1, 0.3, 1) " + (i * 0.1) + "s";
                  if (targetW) bar.style.width = targetW;
                });
                document.querySelectorAll(".bar-fill-dim").forEach((bar, i) => {
                  const targetW = bar.getAttribute("data-width");
                  bar.style.transition = "width 0.95s cubic-bezier(0.16, 1, 0.3, 1) " + (i * 0.1 + 0.14) + "s";
                  if (targetW) bar.style.width = targetW;
                });

                document.querySelectorAll(".gain-pill").forEach((pill, i) => {
                  const target = parseInt(pill.getAttribute("data-target") || "0", 10);
                  const prefix = pill.getAttribute("data-prefix") || "";
                  const suffix = pill.getAttribute("data-suffix") || "";
                  const duration = 1100;
                  const delay = i * 100;
                  const startTime = performance.now() + delay;

                  function tick(now) {
                    if (now < startTime) {
                      requestAnimationFrame(tick);
                      return;
                    }
                    const elapsed = now - startTime;
                    const progress = Math.min(elapsed / duration, 1);
                    const eased = 1 - Math.pow(1 - progress, 3);
                    const current = Math.round(target * eased);
                    pill.textContent = prefix + current + suffix;
                    if (progress < 1) requestAnimationFrame(tick);
                  }
                  requestAnimationFrame(tick);
                });
              });
            });
          }

          function runMeasuredGains() {
            if (gainsAnimated) return;
            gainsAnimated = true;
            animateMeasuredGainsOnce();
            setInterval(() => {
              const benchEl = document.getElementById("benchSection");
              if (!benchEl) return;
              const r = benchEl.getBoundingClientRect();
              if (r.top < window.innerHeight && r.bottom > 0) {
                animateMeasuredGainsOnce();
              }
            }, 4200);
          }

          const observer = new IntersectionObserver((entries) => {
            entries.forEach((entry) => {
              if (entry.isIntersecting) {
                entry.target.classList.add("in-view");
                if (entry.target.id === "benchSection" || entry.target.closest("#benchmarks")) {
                  runMeasuredGains();
                }
                observer.unobserve(entry.target);
              }
            });
          }, { threshold: 0.12, rootMargin: "0px 0px -30px 0px" });

          reveals.forEach((el) => observer.observe(el));

          // Fallback check for already-visible elements or fast scroll
          function checkFallback() {
            const vh = window.innerHeight || 800;
            reveals.forEach((el) => {
              const rect = el.getBoundingClientRect();
              if (rect.top < vh * 0.92) {
                el.classList.add("in-view");
                if (el.id === "benchSection" || el.closest("#benchmarks")) {
                  runMeasuredGains();
                }
              }
            });
          }
          window.addEventListener("scroll", checkFallback, { passive: true });
          setTimeout(checkFallback, 120);
        })();

        // 4. PUBLIC KEY CHECK & UNLOCK DOWNLOAD
        async function checkKeyPublic(e) {
          e.preventDefault();
          const input = document.getElementById("publicKeyInput");
          const box = document.getElementById("publicKeyResult");
          const key = (input.value || "").trim().toUpperCase();
          if (!key) return;
          box.className = "status-box";
          box.textContent = "Checking key status...";
          try {
            const resp = await fetch("/api/key-status?key=" + encodeURIComponent(key), { cache: "no-store" });
            const data = await resp.json();
            if (!data.found) {
              box.className = "status-box status-warn";
              box.textContent = data.message || "Key not found.";
              return;
            }
            if (data.status === "unused") {
              box.className = "status-box status-ok";
              box.innerHTML = "<strong>UNUSED / AVAILABLE</strong> — Ready to bind to 1 PC on first activation.";
            } else {
              box.className = "status-box status-warn";
              box.innerHTML = "<strong>ACTIVE / BOUND</strong> — Bound to a single PC (" + (data.hwid_masked || "HWID Protected") + ").";
            }
          } catch (_) {
            box.className = "status-box status-warn";
            box.textContent = "Could not query key status.";
          }
        }

        async function unlockDownload(e) {
          e.preventDefault();
          const input = document.getElementById("downloadKeyInput");
          const box = document.getElementById("downloadGateResult");
          const btn = document.getElementById("dlUnlockBtn");
          const key = (input.value || "").trim().toUpperCase();
          if (!key) return;

          btn.disabled = true;
          btn.textContent = "Checking...";
          box.className = "status-box";
          box.textContent = "Verifying generated license key...";

          try {
            const resp = await fetch("/api/download", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ key })
            });
            const data = await resp.json();
            if (!data.allowed) {
              box.className = "status-box status-warn";
              box.textContent = data.message || "Invalid or ungenerated license key.";
            } else {
              box.className = "status-box status-ok";
              box.innerHTML =
                "<div style='margin-bottom:10px;'><strong>Key Verified (" + data.version + ")</strong> — Status: " + data.status.toUpperCase() + "</div>" +
                "<a href='" + data.download_url + "' target='_blank' rel='noopener' class='btn btn-white' style='width:100%;'>Download Wak Leaks " + data.version + "</a>";
            }
          } catch (_) {
            box.className = "status-box status-warn";
            box.textContent = "Error verifying license key. Please try again.";
          } finally {
            btn.disabled = false;
            btn.textContent = "Unlock";
          }
        }
      </script>
    </body>
    </html>
  `);
});

// =====================================================================
// DEDICATED /FAQ PAGE (WHITE NEON & BLACK UI)
// =====================================================================
app.get("/faq", (req, res) => {
  res.send(`
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1.0" />
      <title>FAQ — Wak Leaks</title>
      <style>
        ${getWhiteNeonStyles()}
        .page-hero {
          padding: 30px; border-radius: 14px;
          background: var(--card); border: 1px solid rgba(255, 255, 255, 0.35);
          box-shadow: none;
          margin-bottom: 26px;
        }
        .page-hero h1 { font-size: 34px; font-weight: 900; letter-spacing: -0.7px; margin: 10px 0 8px; }
        .page-hero p { color: var(--muted); font-size: 14.5px; max-width: 64ch; }

        .faq-list { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; margin-bottom: 34px; }
        .faq-card {
          padding: 22px; border-radius: 12px;
          background: var(--surface); border: 1px solid rgba(255, 255, 255, 0.2);
          transition: border-color 0.16s ease, box-shadow 0.16s ease, transform 0.16s ease;
        }
        .faq-card:hover {
          transform: translateY(-2px);
          border-color: rgba(255, 255, 255, 0.75);
          box-shadow: 0 0 18px rgba(255, 255, 255, 0.14);
        }
        .faq-q { font-size: 16px; font-weight: 850; color: #ffffff; margin-bottom: 8px; }
        .faq-a { font-size: 13px; color: var(--muted); }

        @media (max-width: 820px) {
          .faq-list { grid-template-columns: 1fr; }
          .page-hero h1 { font-size: 27px; }
        }
      </style>
    </head>
    <body>
      <div class="wrap">
        ${renderNavbar("faq")}

        <section class="page-hero">
          <span class="pill-badge">Knowledge Base</span>
          <h1>Frequently Asked Questions</h1>
          <p>Answers about license keys, single-PC HWID binding, anti-cheat safety, and instant rollback.</p>
        </section>

        <section class="faq-list">
          <div class="faq-card">
            <div class="faq-q">How does the 1 Key = 1 PC HWID license work?</div>
            <div class="faq-a">Your license key binds to your PC hardware ID on first activation. If you upgrade major hardware or switch PCs, request a free HWID reset through support or Discord.</div>
          </div>
          <div class="faq-card">
            <div class="faq-q">How do I download the latest update?</div>
            <div class="faq-a">Go to the Download section on the home page, paste your generated WAK-XXXX-XXXX license key, and click Unlock to access the latest build link.</div>
          </div>
          <div class="faq-card">
            <div class="faq-q">Can I revert tweaks if I want stock Windows behavior back?</div>
            <div class="faq-a">Yes. Every tweak is paired with snapshot/rollback support so you can restore previous values cleanly without reinstalling Windows.</div>
          </div>
          <div class="faq-card">
            <div class="faq-q">How do I purchase a license key?</div>
            <div class="faq-a">Lifetime keys are priced at ${escapeHtml(formatPeso(KEY_PRICE))} one-time via GCash. Join the official Discord server or use the Contact tab to reach support directly.</div>
          </div>
        </section>

        ${renderFooter()}
      </div>
    </body>
    </html>
  `);
});

// =====================================================================
// DEDICATED /CONTACT PAGE (WHITE NEON & BLACK UI)
// =====================================================================
app.get("/contact", (req, res) => {
  const sent = req.query.sent === "1";
  res.send(`
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1.0" />
      <title>Contact — Wak Leaks</title>
      <style>
        ${getWhiteNeonStyles()}
        .page-hero {
          padding: 30px; border-radius: 14px;
          background: var(--card); border: 1px solid rgba(255, 255, 255, 0.35);
          box-shadow: none;
          margin-bottom: 26px;
        }
        .page-hero h1 { font-size: 34px; font-weight: 900; letter-spacing: -0.7px; margin: 10px 0 8px; }
        .page-hero p { color: var(--muted); font-size: 14.5px; max-width: 64ch; }

        .contact-grid {
          display: grid; grid-template-columns: 1.15fr 0.85fr; gap: 20px;
          margin-bottom: 34px;
        }
        .form-card, .info-card {
          padding: 26px; border-radius: 20px;
          background: var(--card); border: 1px solid rgba(255, 255, 255, 0.24);
        }
        .field { margin-bottom: 14px; }
        .field label { display: block; font-size: 12px; font-weight: 750; color: #e4e4e7; margin-bottom: 6px; }
        .field input, .field select, .field textarea {
          width: 100%; background: #060709; border: 1px solid rgba(255, 255, 255, 0.22);
          color: #ffffff; padding: 11px 13px; border-radius: 10px; font-size: 13px; outline: none;
        }
        .field input:focus, .field select:focus, .field textarea:focus {
          border-color: #ffffff; box-shadow: 0 0 14px rgba(255, 255, 255, 0.22);
        }
        .field textarea { min-height: 110px; resize: vertical; }

        .sent-banner {
          padding: 13px 16px; border-radius: 12px; margin-bottom: 16px;
          background: rgba(255, 255, 255, 0.10); border: 1px solid rgba(255, 255, 255, 0.72);
          color: #ffffff; font-size: 13px; font-weight: 700;
          box-shadow: 0 0 16px rgba(255, 255, 255, 0.18);
        }
        .info-card h2 { font-size: 19px; font-weight: 850; margin-bottom: 10px; }
        .info-list { list-style: none; display: flex; flex-direction: column; gap: 12px; font-size: 13px; color: var(--muted); margin-bottom: 20px; }
        .info-list strong { color: #ffffff; }

        @media (max-width: 860px) {
          .contact-grid { grid-template-columns: 1fr; }
          .page-hero h1 { font-size: 27px; }
        }
      </style>
    </head>
    <body>
      <div class="wrap">
        ${renderNavbar("contact")}

        <section class="page-hero">
          <span class="pill-badge">Support &amp; Inquiries</span>
          <h1>Contact Wak Leaks</h1>
          <p>Need a free HWID reset, key help, or custom tuning feedback? Send a note or jump straight to Discord.</p>
        </section>

        <section class="contact-grid">
          <div class="form-card">
            ${sent ? `<div class="sent-banner">✓ Message logged to support audit trail. For fastest replies, open a ticket on Discord.</div>` : ""}
            <form method="POST" action="/contact">
              <div class="field">
                <label for="handle">Discord / Ticket NO.</label>
                <input type="text" id="handle" name="handle" placeholder="e.g. Ticket No. or Discord username" required />
              </div>
              <div class="field">
                <label for="topic">Topic</label>
                <select id="topic" name="topic">
                  <option value="HWID Reset">HWID Reset Request</option>
                  <option value="Key Activation">Suggestion / Feedback</option>
                  <option value="Purchase">Purchase Inquiry (${escapeHtml(formatPeso(KEY_PRICE))})</option>
                  <option value="Game Tweaks">Valorant / Roblox / FiveM Tweaks</option>
                </select>
              </div>
              <div class="field">
                <label for="message">Message</label>
                <textarea id="message" name="message" placeholder="Include your key prefix (e.g. WAK-XXXX) or PC details..." required></textarea>
              </div>
              <button type="submit" class="btn-cta btn-cta-main">Submit Support Note</button>
            </form>
          </div>

          <div class="info-card">
            <h2>Direct Channels</h2>
            <ul class="info-list">
              <li><strong>Community &amp; Tickets:</strong> Official Discord server for instant key delivery and free HWID resets.</li>
              <li><strong>License Model:</strong> Single-PC lifetime key (${escapeHtml(formatPeso(KEY_PRICE))} GCash only).</li>
              <li><strong>Supported Games:</strong> Competitive profiles tuned for Valorant, Roblox, and FiveM.</li>
            </ul>
            <a href="${escapeHtml(DISCORD_INVITE)}" target="_blank" rel="noopener" class="btn-cta btn-cta-sub">
              Open Discord Invite
            </a>
          </div>
        </section>

        ${renderFooter()}
      </div>
    </body>
    </html>
  `);
});

app.post("/contact", (req, res) => {
  const handle = String((req.body && req.body.handle) || "").trim().slice(0, 60);
  const topic = String((req.body && req.body.topic) || "General").trim().slice(0, 40);
  const msg = String((req.body && req.body.message) || "").trim().slice(0, 600);
  if (handle && msg) {
    const db = loadDb();
    const entry = {
      id: crypto.randomBytes(4).toString("hex"),
      handle,
      topic,
      message: msg,
      status: "open",
      created_at: new Date().toISOString(),
    };
    db.support_messages = [entry, ...(db.support_messages || [])].slice(0, 200);
    saveDb(db);
    appendAuditEvent("SUPPORT_INQUIRY", `[${topic}] from ${handle}: ${msg.slice(0, 140)}`);
  }
  return res.redirect("/contact?sent=1");
});

// Public key lookup endpoint (never echoes full key or raw HWID)
app.get("/api/key-status", (req, res) => {
  const cleanKey = String(req.query.key || "").trim().toUpperCase();
  if (!cleanKey) {
    return res.status(400).json({ found: false, message: "Please enter a key." });
  }
  const db = loadDb();
  const rec = db.keys[cleanKey];
  if (!rec) {
    return res.json({ found: false, message: "Key not found in registry." });
  }
  return res.json({
    found: true,
    status: rec.status,
    pc_name: rec.pc_name || null,
    hwid_masked: rec.hwid ? maskSecretCode(rec.hwid, 5, 4) : null,
    bound_at: rec.bound_at || null,
  });
});

function normalizeDownloadUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("/") || /^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  return `https://${trimmed}`;
}

function handleDownloadRequest(req, res) {
  const rawKey = req.method === "GET" ? req.query.key : (req.body && req.body.key);
  const cleanKey = String(rawKey || "").trim().toUpperCase();
  if (!cleanKey) {
    return res.status(400).json({ allowed: false, message: "Please enter your license key first." });
  }

  const db = loadDb();
  const record = db.keys[cleanKey];
  if (!record) {
    appendAuditEvent("DOWNLOAD_DENIED", "Rejected ungenerated/invalid key on download gate", cleanKey);
    return res.json({ allowed: false, message: "Invalid or ungenerated license key." });
  }

  const rawUrl = ((db.settings && db.settings.download_url) || DEFAULT_DOWNLOAD_URL || "").trim();
  const downloadUrl = normalizeDownloadUrl(rawUrl);
  const appVersion = ((db.settings && db.settings.app_version) || DEFAULT_APP_VERSION || "v3.0").trim();
  const releaseNotes = ((db.settings && db.settings.release_notes) || "").trim();

  if (!downloadUrl) {
    return res.json({
      allowed: false,
      message: "Key is valid, but the download file link is currently being updated. Please check back shortly or open a ticket in Discord.",
    });
  }

  appendAuditEvent("DOWNLOAD_UNLOCKED", `Unlocked ${appVersion} download`, cleanKey);
  return res.json({
    allowed: true,
    status: record.status,
    version: appVersion,
    release_notes: releaseNotes,
    download_url: downloadUrl,
  });
}

// KEY-GATED DOWNLOAD ENDPOINT (Checks if key exists in generated keys DB)
app.post("/api/download", handleDownloadRequest);
app.get("/api/download", handleDownloadRequest);

// Health endpoint for UptimeRobot / Render keep-alive pings
app.get("/health", (req, res) => {
  const db = loadDb();
  res.json({
    ok: true,
    keys_count: Object.keys(db.keys).length,
    version: (db.settings && db.settings.app_version) || DEFAULT_APP_VERSION,
    download_configured: Boolean((db.settings && db.settings.download_url) || DEFAULT_DOWNLOAD_URL),
    storage: lastSyncStatus,
    data_dir: DATA_DIR,
  });
});

// 2. CLIENT ENDPOINT (Called by Python Optimizer: check, bind, verify)
app.post("/api/license", (req, res) => {
  const { action, key, hwid, pc_name } = req.body || {};
  const cleanKey = String(key || "").trim().toUpperCase();
  const cleanHwid = String(hwid || "").trim().toUpperCase();

  if (!cleanKey || !cleanHwid) {
    return res.status(400).json({ allowed: false, message: "Missing key or HWID." });
  }

  const db = loadDb();
  const record = db.keys[cleanKey];

  if (!record) {
    appendAuditEvent("INVALID_KEY_ATTEMPT", `Rejected unknown key on ${pc_name || "PC"}`, cleanKey, cleanHwid);
    return res.json({ allowed: false, message: "Invalid or unrecognized license key." });
  }

  const existingHwidKey = db.hwids[cleanHwid];
  if (existingHwidKey && existingHwidKey !== cleanKey) {
    appendAuditEvent("MULTI_KEY_BLOCKED", `PC already bound to another key; tried ${cleanKey}`, cleanKey, cleanHwid);
    return res.json({
      allowed: false,
      message: "This PC is already bound to another license key.",
    });
  }

  if (record.status === "used" && record.hwid !== cleanHwid) {
    appendAuditEvent("KEY_SHARE_BLOCKED", `Key already bound to another PC; rejected ${cleanHwid}`, cleanKey, cleanHwid);
    return res.json({
      allowed: false,
      message: "Key already used on another PC.",
    });
  }

  if (action === "check") {
    return res.json({
      allowed: true,
      status: record.status,
      message: record.status === "unused" ? "Key is valid and unused." : "Key is valid for this PC.",
    });
  }

  if (action === "bind") {
    if (record.status === "unused") {
      record.status = "used";
      record.hwid = cleanHwid;
      record.pc_name = pc_name || "UNKNOWN-PC";
      record.bound_at = new Date().toISOString();
      db.hwids[cleanHwid] = cleanKey;
      appendAuditEvent("KEY_BOUND", `Bound to ${record.pc_name}`, cleanKey, cleanHwid);
    }
    record.last_seen = new Date().toISOString();
    saveDb(db);
    return res.json({ allowed: true, message: "License activated and bound." });
  }

  if (action === "verify") {
    if (record.status !== "used" || record.hwid !== cleanHwid) {
      return res.json({ allowed: false, message: "Key not bound to this PC." });
    }
    record.last_seen = new Date().toISOString();
    saveDb(db);
    const latestVersion = ((db.settings && db.settings.app_version) || DEFAULT_APP_VERSION || "v3.0").trim();
    const latestDownloadUrl = normalizeDownloadUrl((db.settings && db.settings.download_url) || DEFAULT_DOWNLOAD_URL || "");
    const latestNotes = ((db.settings && db.settings.release_notes) || "").trim();
    return res.json({
      allowed: true,
      message: "Verified.",
      latest_version: latestVersion,
      release_notes: latestNotes,
      download_url: latestDownloadUrl || null,
    });
  }

  return res.status(400).json({ allowed: false, message: "Invalid action." });
});

// CSV & JSON backup exports for admin
app.get("/admin/export.csv", requireAdmin, (req, res) => {
  const db = loadDb();
  const keysList = Object.values(db.keys);
  const header = ["key", "status", "price", "note", "pc_name", "hwid", "created_at", "bound_at", "last_seen"];
  const lines = [header.join(",")];
  for (const k of keysList) {
    const row = header.map((col) => {
      const val = col === "price" ? (Number(k.price) > 0 ? Number(k.price) : KEY_PRICE) : (k[col] ?? "");
      return `"${String(val).replace(/"/g, '""')}"`;
    });
    lines.push(row.join(","));
  }
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", 'attachment; filename="wakleaks_licenses.csv"');
  res.send(lines.join("\n"));
});

app.get("/admin/backup.json", requireAdmin, (req, res) => {
  const db = loadDb();
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Disposition", 'attachment; filename="wakleaks_licenses_backup.json"');
  res.send(JSON.stringify(db, null, 2));
});

app.post("/admin/restore", requireAdmin, (req, res) => {
  try {
    const raw = String((req.body && req.body.backup_json) || "").trim();
    const parsed = JSON.parse(raw);
    const incoming = normalizeDb(parsed);
    const db = loadDb();
    db.keys = { ...db.keys, ...incoming.keys };
    db.hwids = { ...db.hwids, ...incoming.hwids };
    if (incoming.settings && incoming.settings.download_url) {
      db.settings = { ...db.settings, ...incoming.settings };
    }
    const restMap = new Map();
    [...(db.support_messages || []), ...(incoming.support_messages || [])].forEach((m) => {
      if (m && m.id) restMap.set(m.id, m);
    });
    db.support_messages = Array.from(restMap.values())
      .sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")))
      .slice(0, 200);
    const vMap = new Map();
    [...(db.vouches || []), ...(incoming.vouches || [])].forEach((v) => {
      if (v && v.id) vMap.set(v.id, v);
    });
    db.vouches = Array.from(vMap.values()).slice(0, 60);
    saveDb(db);
    appendAuditEvent("DB_RESTORED", `Merged ${Object.keys(incoming.keys).length} key(s) from JSON backup`);
  } catch (err) {
    appendAuditEvent("DB_RESTORE_FAILED", `Invalid backup JSON: ${err.message}`);
  }
  res.redirect("/admin");
});

// ADMIN RELEASE / DOWNLOAD CONFIGURATOR
app.post("/admin/settings/download", requireAdmin, (req, res) => {
  const db = loadDb();
  const prevSettings = db.settings || {};
  const appVersion = String((req.body && req.body.app_version) || prevSettings.app_version || "v3.0").trim().slice(0, 32);
  const rawUrl = String((req.body && req.body.download_url) || "").trim().slice(0, 500);
  const downloadUrl = normalizeDownloadUrl(rawUrl) || String(prevSettings.download_url || "").trim();
  const releaseNotes = String((req.body && req.body.release_notes) || prevSettings.release_notes || "").trim().slice(0, 180);

  db.settings = {
    app_version: appVersion || "v3.0",
    download_url: downloadUrl,
    release_notes: releaseNotes || "Automatic PC Fit & Risk Detection + Smart Recommended Selection",
  };
  saveDb(db);
  appendAuditEvent("RELEASE_UPDATED", `Updated download release to ${db.settings.app_version}`);
  res.redirect("/admin?updated=1");
});

// 3. PASSWORD-PROTECTED ADMIN DASHBOARD UI
app.get("/admin", requireAdmin, (req, res) => {
  const db = loadDb();
  const currentSettings = db.settings || {
    app_version: DEFAULT_APP_VERSION,
    download_url: DEFAULT_DOWNLOAD_URL,
    release_notes: "Automatic PC Fit & Risk Detection + Smart Recommended Selection",
  };
  const supportMessages = (db.support_messages || []).slice(0, 30);
  const vouchesList = (db.vouches || []).slice(0, 40);
  const openTicketsCount = supportMessages.filter((m) => m.status !== "resolved").length;
  const auditEvents = loadAuditLog().slice(0, 15);
  const keysList = Object.values(db.keys).sort((a, b) =>
    String(b.created_at || "").localeCompare(String(a.created_at || ""))
  );

  const totalKeys = keysList.length;
  const usedKeys = keysList.filter((k) => k.status === "used").length;
  const unusedKeys = totalKeys - usedKeys;

  const realizedRevenue = keysList
    .filter((k) => k.status === "used")
    .reduce((sum, k) => sum + (Number(k.price) > 0 ? Number(k.price) : KEY_PRICE), 0);

  const pipelineRevenue = keysList
    .filter((k) => k.status !== "used")
    .reduce((sum, k) => sum + (Number(k.price) > 0 ? Number(k.price) : KEY_PRICE), 0);

  const conversionRate = totalKeys > 0 ? Math.round((usedKeys / totalKeys) * 100) : 0;

  const isCloudBacked =
    Boolean(UPSTASH_URL && UPSTASH_TOKEN) ||
    Boolean(GIST_ID && GITHUB_TOKEN) ||
    DATA_DIR !== __dirname;

  const storageNotice = isCloudBacked
    ? `<span class="pill">● Persistent Storage: ${escapeHtml(lastSyncStatus)}</span>`
    : `<span class="pill pill-warn" title="Set UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN or GITHUB_GIST_ID + GITHUB_TOKEN in Render Env Vars so Render free-tier restarts never wipe licenses.json">⚠ Ephemeral Disk — Set Cloud Env Vars</span>`;

  const rows = keysList
    .map((k) => {
      const isUsed = k.status === "used";
      const priceVal = Number(k.price) > 0 ? Number(k.price) : KEY_PRICE;
      const maskedKey = maskSecretCode(k.key, 4, 2);
      const maskedHwid = k.hwid ? maskSecretCode(k.hwid, 5, 4) : "-";
      return `
        <tr data-status="${escapeHtml(k.status)}" data-search="${escapeHtml(
        `${k.key} ${k.pc_name || ""} ${k.hwid || ""} ${k.note || ""}`.toLowerCase()
      )}">
          <td>
            <div class="key-cell">
              <span class="key-code secret-val" data-real="${escapeHtml(k.key)}" data-masked="${escapeHtml(maskedKey)}">${escapeHtml(maskedKey)}</span>
              <button type="button" class="btn-ghost" onclick="revealRowSecret(this)">Reveal</button>
              <button type="button" class="btn-ghost" onclick="copyKey('${escapeHtml(k.key)}', this)">Copy</button>
            </div>
            ${k.note ? `<div class="key-note">${escapeHtml(k.note)}</div>` : ""}
          </td>
          <td>
            <span class="badge ${isUsed ? "badge-used" : "badge-unused"}">
              ${isUsed ? "ACTIVE / BOUND" : "UNUSED"}
            </span>
          </td>
          <td class="mono">${escapeHtml(formatPeso(priceVal))}</td>
          <td>${escapeHtml(k.pc_name || "-")}</td>
          <td class="mono secret-val" data-real="${escapeHtml(k.hwid || "-")}" data-masked="${escapeHtml(maskedHwid)}">${escapeHtml(maskedHwid)}</td>
          <td class="mono">${escapeHtml(formatDateShort(k.bound_at))}</td>
          <td class="mono">${escapeHtml(formatDateShort(k.last_seen))}</td>
          <td>
            <div class="row-actions">
              <form method="POST" action="/admin/reset">
                <input type="hidden" name="key" value="${escapeHtml(k.key)}" />
                <button type="submit" class="btn-secondary">Reset HWID</button>
              </form>
              <form method="POST" action="/admin/delete" onsubmit="return confirm('Delete this key?');">
                <input type="hidden" name="key" value="${escapeHtml(k.key)}" />
                <button type="submit" class="btn-danger">Delete</button>
              </form>
            </div>
          </td>
        </tr>`;
    })
    .join("");

  const auditItemsHtml = auditEvents.length
    ? auditEvents
      .map(
        (ev) => `
          <div class="audit-item">
            <div>
              <span class="audit-type">${escapeHtml(ev.type)}</span>
              ${ev.key ? `<code class="audit-code secret-val" data-real="${escapeHtml(ev.key)}" data-masked="${escapeHtml(maskSecretCode(ev.key, 4, 2))}">${escapeHtml(maskSecretCode(ev.key, 4, 2))}</code>` : ""}
              <span class="audit-detail">${escapeHtml(ev.detail)}</span>
            </div>
            <span class="mono" style="font-size:11px;color:#a1a1aa;">${escapeHtml(formatDateShort(ev.timestamp))}</span>
          </div>`
      )
      .join("")
    : `<div style="color:#a1a1aa;font-size:12.5px;">No activation or security events recorded yet.</div>`;

  const supportInboxHtml = supportMessages.length
    ? supportMessages
      .map((m) => {
        const isResolved = m.status === "resolved";
        return `
          <div class="audit-item" style="align-items:flex-start;gap:14px;">
            <div style="flex:1;min-width:220px;">
              <div style="margin-bottom:4px;">
                <span class="audit-type">${escapeHtml(m.topic || "General")}</span>
                <strong style="color:#ffffff;font-size:13px;">${escapeHtml(m.handle || "Anonymous")}</strong>
                <span class="badge ${isResolved ? "badge-used" : "badge-unused"}" style="margin-left:8px;">
                  ${isResolved ? "RESOLVED" : "OPEN"}
                </span>
              </div>
              <div class="audit-detail" style="color:#e4e4e7;white-space:pre-wrap;word-break:break-word;">${escapeHtml(m.message || "")}</div>
            </div>
            <div style="display:flex;flex-direction:column;align-items:flex-end;gap:6px;">
              <span class="mono" style="font-size:11px;color:#a1a1aa;">${escapeHtml(formatDateShort(m.created_at))}</span>
              <div class="row-actions">
                <form method="POST" action="/admin/support/resolve">
                  <input type="hidden" name="id" value="${escapeHtml(m.id)}" />
                  <button type="submit" class="btn-secondary" style="padding:5px 10px;font-size:11px;">
                    ${isResolved ? "Reopen" : "Mark Resolved"}
                  </button>
                </form>
                <form method="POST" action="/admin/support/delete" onsubmit="return confirm('Delete this support message?');">
                  <input type="hidden" name="id" value="${escapeHtml(m.id)}" />
                  <button type="submit" class="btn-danger" style="padding:5px 10px;font-size:11px;">Delete</button>
                </form>
              </div>
            </div>
          </div>`;
      })
      .join("")
    : `<div style="color:#a1a1aa;font-size:12.5px;">No contact / support messages submitted yet.</div>`;

  res.send(`
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1.0" />
      <title>Wak Leaks - ADMIN</title>
      <style>
        ${getWhiteNeonStyles()}
        body { padding: 28px; }
        .container { max-width: 1320px; margin: 0 auto; }

        .topbar {
          display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 16px;
          padding: 18px 22px; border-radius: 12px;
          background: var(--surface); border: 1px solid rgba(255, 255, 255, 0.28);
          box-shadow: none;
          backdrop-filter: blur(14px); margin-bottom: 20px;
        }
        .brand { display: flex; align-items: center; gap: 14px; }
        .logo-wrap {
          width: 48px; height: 48px; border-radius: 12px;
          background: rgba(255, 255, 255, 0.08); border: 1px solid rgba(255, 255, 255, 0.65);
          box-shadow: 0 0 14px rgba(255, 255, 255, 0.22);
          display: flex; align-items: center; justify-content: center; overflow: hidden;
        }
        .logo-wrap img { width: 100%; height: 100%; object-fit: cover; display: block; }
        .logo-fallback { display: none; font-weight: 900; font-size: 14px; letter-spacing: 0.5px; color: #ffffff; }
        .brand h1 { font-size: 19px; font-weight: 850; letter-spacing: -0.2px; }
        .brand p { font-size: 12.5px; color: var(--muted); margin-top: 2px; }

        .pill-group { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
        .pill {
          padding: 7px 12px; border-radius: 999px; font-size: 12px; font-weight: 700;
          background: rgba(255, 255, 255, 0.12); color: #ffffff;
          border: 1px solid rgba(255, 255, 255, 0.55);
          box-shadow: 0 0 12px rgba(255, 255, 255, 0.14);
          text-decoration: none;
        }
        .pill-warn {
          background: rgba(255, 255, 255, 0.08); color: #f4f4f5;
          border: 1px solid rgba(255, 255, 255, 0.45);
        }
        .pill-muted {
          background: rgba(255, 255, 255, 0.04); color: #e4e4e7; border-color: rgba(255, 255, 255, 0.22);
          box-shadow: none;
        }
        .pill-link:hover { color: #ffffff; border-color: #ffffff; box-shadow: 0 0 12px rgba(255, 255, 255, 0.2); }

        .stats-grid {
          display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 14px;
          margin-bottom: 20px;
        }
        .stat-card {
          padding: 18px 20px; border-radius: 12px;
          background: var(--card); border: 1px solid rgba(255, 255, 255, 0.2);
        }
        .stat-label { font-size: 11.5px; text-transform: uppercase; letter-spacing: 0.8px; color: var(--muted); font-weight: 700; }
        .stat-value { font-size: 26px; font-weight: 850; margin-top: 6px; letter-spacing: -0.4px; color: #ffffff; }
        .stat-sub { font-size: 12px; color: var(--muted); margin-top: 4px; }

        .controls-bar {
          display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 14px;
          padding: 16px 20px; border-radius: 12px;
          background: var(--surface); border: 1px solid rgba(255, 255, 255, 0.2);
          margin-bottom: 18px;
        }
        .gen-form { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
        select, input[type="text"], input[type="url"], input[type="number"], textarea {
          background: #060709; border: 1px solid rgba(255, 255, 255, 0.22);
          color: #ffffff; padding: 9px 12px; border-radius: 9px; font-size: 13px; outline: none;
        }
        select:focus, input:focus, textarea:focus { border-color: #ffffff; box-shadow: 0 0 12px rgba(255, 255, 255, 0.2); }

        button {
          border: none; border-radius: 9px; padding: 9px 15px;
          font-size: 12.5px; font-weight: 750; cursor: pointer;
          transition: transform 0.1s ease, opacity 0.15s ease;
        }
        button:active { transform: scale(0.98); }
        .btn-primary {
          background: #ffffff; color: #030304; border: 1px solid #ffffff;
          box-shadow: 0 0 16px rgba(255, 255, 255, 0.32);
        }
        .btn-primary:hover { background: #f4f4f5; }
        .btn-secondary {
          background: rgba(255, 255, 255, 0.08); color: #ffffff; border: 1px solid rgba(255, 255, 255, 0.28);
        }
        .btn-secondary:hover { background: rgba(255, 255, 255, 0.16); border-color: #ffffff; }
        .btn-danger {
          background: rgba(253, 164, 175, 0.14); color: var(--err); border: 1px solid rgba(253, 164, 175, 0.35);
        }
        .btn-danger:hover { background: rgba(253, 164, 175, 0.24); }
        .btn-ghost {
          background: rgba(255, 255, 255, 0.08); color: #ffffff; padding: 4px 8px; font-size: 11px;
          border: 1px solid rgba(255, 255, 255, 0.18);
        }

        .filter-group { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }

        .table-wrap {
          border-radius: 12px; background: var(--surface);
          border: 1px solid rgba(255, 255, 255, 0.22); overflow-x: auto; margin-bottom: 20px;
        }
        table { width: 100%; border-collapse: collapse; }
        th, td {
          padding: 12px 14px; text-align: left; border-bottom: 1px solid rgba(255, 255, 255, 0.12);
          font-size: 12.5px; vertical-align: middle;
        }
        th {
          background: rgba(255, 255, 255, 0.04); color: var(--muted);
          font-size: 11px; text-transform: uppercase; letter-spacing: 0.7px; font-weight: 750;
        }
        tr:hover td { background: rgba(255, 255, 255, 0.03); }
        tr:last-child td { border-bottom: none; }

        .key-cell { display: flex; align-items: center; gap: 8px; }
        .key-code { font-family: 'Consolas', monospace; font-weight: 800; font-size: 13px; color: #ffffff; }
        .key-note { font-size: 11px; color: var(--muted); margin-top: 3px; }
        .mono { font-family: 'Consolas', monospace; font-size: 11.5px; color: #e4e4e7; }

        .badge {
          display: inline-block; padding: 4px 9px; border-radius: 999px;
          font-size: 10.5px; font-weight: 800; letter-spacing: 0.4px;
        }
        .badge-used { background: rgba(253, 164, 175, 0.14); color: var(--err); border: 1px solid rgba(253, 164, 175, 0.35); }
        .badge-unused {
          background: rgba(255, 255, 255, 0.12); color: #ffffff;
          border: 1px solid rgba(255, 255, 255, 0.65); box-shadow: 0 0 10px rgba(255, 255, 255, 0.18);
        }
        .row-actions { display: flex; gap: 6px; }

        .audit-card {
          padding: 18px 20px; border-radius: 12px;
          background: var(--surface); border: 1px solid rgba(255, 255, 255, 0.2); margin-bottom: 18px;
        }
        .audit-title { font-size: 14px; font-weight: 800; margin-bottom: 12px; color: #ffffff; }
        .audit-item {
          display: flex; justify-content: space-between; align-items: center; gap: 12px;
          padding: 9px 0; border-bottom: 1px solid rgba(255, 255, 255, 0.1); font-size: 12.5px;
        }
        .audit-item:last-child { border-bottom: none; }
        .audit-type {
          font-size: 10.5px; font-weight: 800; padding: 2px 8px; border-radius: 6px;
          background: rgba(255, 255, 255, 0.12); color: #ffffff; border: 1px solid rgba(255, 255, 255, 0.35); margin-right: 8px;
        }
        .audit-code { font-family: 'Consolas', monospace; color: #ffffff; margin-right: 8px; }
        .audit-detail { color: var(--muted); }

        @media (max-width: 980px) {
          .stats-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
        }
        @media (max-width: 600px) {
          body { padding: 14px; }
          .stats-grid { grid-template-columns: 1fr; }
        }
      </style>
    </head>
    <body>
      <div class="container">
        <header class="topbar">
          <div class="brand">
            <div class="logo-wrap">
              <img src="/wak_logo.png" alt="WakLeaks Logo" onerror="this.style.display='none'; document.getElementById('logoFallback').style.display='block';" />
              <span id="logoFallback" class="logo-fallback">WAK</span>
            </div>
            <div>
              <h1>Wak Leaks — &amp; Admin Panel</h1>
              <p>Coded by Wak</p>
            </div>
          </div>
          <div class="pill-group">
            ${storageNotice}
            <button type="button" id="toggleSecretsBtn" class="pill pill-muted pill-link" onclick="toggleAllSecrets()">Show Keys &amp; HWIDs</button>
            <a href="/admin/backup.json" class="pill pill-muted pill-link">Backup JSON</a>
            <a href="/admin/export.csv" class="pill pill-muted pill-link">Export CSV</a>
            <a href="/admin/logout" class="pill pill-muted pill-link">Log Out</a>
          </div>
        </header>

        <section class="stats-grid">
          <div class="stat-card">
            <div class="stat-label">Realized Revenue (Bound)</div>
            <div class="stat-value">${escapeHtml(formatPeso(realizedRevenue))}</div>
            <div class="stat-sub">${usedKeys} activated PC seat(s) • ${conversionRate}% claim rate</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Unsold / Ready Inventory</div>
            <div class="stat-value">${escapeHtml(formatPeso(pipelineRevenue))}</div>
            <div class="stat-sub">${unusedKeys} unused key(s) ready to sell</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Active Bound PCs</div>
            <div class="stat-value">${usedKeys}</div>
            <div class="stat-sub">Locked by hardware ID</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Total Keys Issued</div>
            <div class="stat-value">${totalKeys}</div>
            <div class="stat-sub">Storage: ${escapeHtml(lastSyncStatus)}</div>
          </div>
        </section>

        <!-- DOWNLOAD RELEASE MANAGER -->
        <section class="audit-card" style="border-color: rgba(255,255,255,0.45);">
          <div class="audit-title">Optimizer Release &amp; Key-Gated Download Link</div>
          ${req.query.updated === "1" ? `<div style="margin-bottom:12px;padding:10px 14px;border-radius:9px;background:rgba(255,255,255,0.12);border:1px solid #ffffff;color:#ffffff;font-size:12.5px;font-weight:700;">✓ Release settings saved (${escapeHtml(currentSettings.app_version || "v3.0")}) and synced to storefront &amp; download gate.</div>` : ""}
          <form method="POST" action="/admin/settings/download" style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;">
            <input type="text" name="app_version" value="${escapeHtml(currentSettings.app_version || "v3.0")}" placeholder="Version (e.g. v3.0)" style="width:130px;" required />
            <input type="text" name="download_url" value="${escapeHtml(currentSettings.download_url || "")}" placeholder="Direct Download URL (Google Drive, MediaFire, GitHub Release, etc.)" style="flex:1;min-width:280px;" />
            <input type="text" name="release_notes" value="${escapeHtml(currentSettings.release_notes || "")}" placeholder="Short changelog highlight..." style="flex:1;min-width:220px;" />
            <button type="submit" class="btn-primary">Save Release Link</button>
          </form>
        </section>

        <section class="controls-bar">
          <form method="POST" action="/admin/generate" class="gen-form">
            <select name="count" aria-label="Key quantity">
              <option value="1">+1 Key</option>
              <option value="5">+5 Keys (Bundle)</option>
              <option value="10">+10 Keys (Batch)</option>
            </select>
            <input type="number" name="price" step="0.01" min="0" placeholder="Price (${escapeHtml(CURRENCY)}${KEY_PRICE})" style="width:135px;" />
            <input type="text" name="note" placeholder="Buyer / batch tag (optional)" style="width:210px;" />
            <button type="submit" class="btn-primary">Generate Keys</button>
          </form>

          <div class="filter-group">
            <input type="text" id="searchInput" placeholder="Search key, PC, HWID, note..." oninput="filterRows()" style="width:220px;" />
            <select id="statusFilter" onchange="filterRows()">
              <option value="all">All Statuses</option>
              <option value="unused">Unused Only</option>
              <option value="used">Bound / Used Only</option>
            </select>
          </div>
        </section>

        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>License Key</th>
                <th>Status</th>
                <th>Value (₱)</th>
                <th>PC Name</th>
                <th>HWID</th>
                <th>Bound At</th>
                <th>Last Seen</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody id="keysTableBody">
              ${rows || `<tr><td colspan="8" style="text-align:center;color:#a1a1aa;padding:24px;">No license keys generated yet. Click <b>Generate Keys</b> above to create your first key.</td></tr>`}
            </tbody>
          </table>
        </div>

        <section class="audit-card" style="border-color: rgba(255,255,255,0.45);">
          <div class="audit-title">Storefront Vouches Manager (${vouchesList.length} Active)</div>
          <form method="POST" action="/admin/vouches/add" style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-bottom:14px;">
            <input type="text" name="user" placeholder="@username or buyer tag" style="width:180px;" required />
            <input type="text" name="tag" placeholder="Tag (e.g. VALORANT, ₱300)" style="width:160px;" />
            <input type="text" name="quote" placeholder="Short 1-2 line buyer vouch..." style="flex:1;min-width:240px;" required />
            <button type="submit" class="btn-primary">Add Vouch</button>
          </form>
          ${vouchesList.length ? vouchesList.map((v) => `
            <div class="audit-item">
              <div>
                <span class="audit-type">${escapeHtml(v.tag || "VERIFIED")}</span>
                <strong style="color:#ffffff;margin-right:8px;">${escapeHtml(v.user)}</strong>
                <span class="audit-detail">"${escapeHtml(v.quote)}"</span>
              </div>
              <form method="POST" action="/admin/vouches/delete" onsubmit="return confirm('Remove this vouch?');">
                <input type="hidden" name="id" value="${escapeHtml(v.id)}" />
                <button type="submit" class="btn-danger" style="padding:5px 10px;font-size:11px;">Delete</button>
              </form>
            </div>
          `).join("") : `<div style="color:#a1a1aa;font-size:12.5px;">No vouches added yet.</div>`}
        </section>

        <section class="audit-card">
          <div class="audit-title">Restore / Merge Keys from Backup JSON</div>
          <form method="POST" action="/admin/restore" style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;">
            <input type="text" name="backup_json" placeholder='Paste contents of wakleaks_licenses_backup.json here to restore keys...' style="flex:1;min-width:260px;" required />
            <button type="submit" class="btn-secondary">Restore &amp; Merge JSON</button>
          </form>
        </section>

        <section class="audit-card">
          <div class="audit-title">Contact &amp; Support Inbox (${openTicketsCount} Open / ${supportMessages.length} Saved — Persistent)</div>
          ${supportInboxHtml}
        </section>

        <section class="audit-card">
          <div class="audit-title">Recent Security &amp; Activation Audit Trail</div>
          ${auditItemsHtml}
        </section>
      </div>

      <script>
        let secretsShown = false;
        function revealRowSecret(btn) {
          const row = btn.closest("tr");
          if (!row) return;
          const els = row.querySelectorAll(".secret-val");
          const currentlyRevealed = btn.getAttribute("data-revealed") === "1";
          els.forEach((el) => {
            el.textContent = currentlyRevealed ? el.getAttribute("data-masked") : el.getAttribute("data-real");
          });
          btn.setAttribute("data-revealed", currentlyRevealed ? "0" : "1");
          btn.textContent = currentlyRevealed ? "Reveal" : "Hide";
        }
        function toggleAllSecrets() {
          secretsShown = !secretsShown;
          document.querySelectorAll(".secret-val").forEach((el) => {
            el.textContent = secretsShown ? el.getAttribute("data-real") : el.getAttribute("data-masked");
          });
          const mainBtn = document.getElementById("toggleSecretsBtn");
          if (mainBtn) mainBtn.textContent = secretsShown ? "Hide Keys & HWIDs" : "Show Keys & HWIDs";
        }
        function copyKey(key, btn) {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(key).then(() => {
              const prev = btn.textContent;
              btn.textContent = "Copied";
              setTimeout(() => { btn.textContent = prev; }, 1200);
            });
          }
        }

        function filterRows() {
          const q = (document.getElementById("searchInput").value || "").trim().toLowerCase();
          const st = document.getElementById("statusFilter").value;
          const trs = document.querySelectorAll("#keysTableBody tr[data-status]");
          trs.forEach((tr) => {
            const rowStatus = tr.getAttribute("data-status") || "";
            const rowSearch = tr.getAttribute("data-search") || "";
            const matchesStatus = st === "all" || rowStatus === st;
            const matchesQuery = !q || rowSearch.includes(q);
            tr.style.display = matchesStatus && matchesQuery ? "" : "none";
          });
        }
      </script>
    </body>
    </html>
  `);
});

// 4. ADMIN ACTIONS
app.post("/admin/generate", requireAdmin, (req, res) => {
  const db = loadDb();
  const rawCount = parseInt(req.body.count, 10);
  const count = Number.isFinite(rawCount) ? Math.min(Math.max(rawCount, 1), 50) : 1;
  const rawPrice = parseFloat(req.body.price);
  const price = Number.isFinite(rawPrice) && rawPrice >= 0 ? rawPrice : KEY_PRICE;
  const note = String(req.body.note || "").trim().slice(0, 80);

  const createdKeys = [];
  for (let i = 0; i < count; i++) {
    let newKey = generateKeyCode();
    while (db.keys[newKey]) {
      newKey = generateKeyCode();
    }
    createdKeys.push(newKey);
    db.keys[newKey] = {
      key: newKey,
      status: "unused",
      price,
      note,
      hwid: null,
      pc_name: null,
      created_at: new Date().toISOString(),
      bound_at: null,
      last_seen: null,
    };
  }
  saveDb(db);
  appendAuditEvent("KEYS_GENERATED", `Generated ${count} key(s)${note ? ` [${note}]` : ""}`);
  res.redirect("/admin");
});

app.post("/admin/reset", requireAdmin, (req, res) => {
  const db = loadDb();
  const cleanKey = String(req.body.key || "").trim().toUpperCase();
  const record = db.keys[cleanKey];
  if (record) {
    if (record.hwid) delete db.hwids[record.hwid];
    record.status = "unused";
    record.hwid = null;
    record.pc_name = null;
    record.bound_at = null;
    saveDb(db);
    appendAuditEvent("HWID_RESET", "Cleared hardware binding and set status to unused", cleanKey);
  }
  res.redirect("/admin");
});

app.post("/admin/delete", requireAdmin, (req, res) => {
  const db = loadDb();
  const cleanKey = String(req.body.key || "").trim().toUpperCase();
  const record = db.keys[cleanKey];
  if (record) {
    if (record.hwid && db.hwids[record.hwid] === cleanKey) {
      delete db.hwids[record.hwid];
    }
    delete db.keys[cleanKey];
    saveDb(db);
    appendAuditEvent("KEY_DELETED", "Removed key from database", cleanKey);
  }
  res.redirect("/admin");
});

app.post("/admin/support/resolve", requireAdmin, (req, res) => {
  const db = loadDb();
  const id = String((req.body && req.body.id) || "").trim();
  const item = (db.support_messages || []).find((m) => m.id === id);
  if (item) {
    item.status = item.status === "resolved" ? "open" : "resolved";
    saveDb(db);
    appendAuditEvent("SUPPORT_STATUS", `Marked ticket ${id} (${item.handle}) as ${item.status}`);
  }
  res.redirect("/admin");
});

app.post("/admin/support/delete", requireAdmin, (req, res) => {
  const db = loadDb();
  const id = String((req.body && req.body.id) || "").trim();
  const beforeLen = (db.support_messages || []).length;
  db.support_messages = (db.support_messages || []).filter((m) => m.id !== id);
  if (db.support_messages.length !== beforeLen) {
    saveDb(db);
    appendAuditEvent("SUPPORT_DELETED", `Deleted support ticket ${id}`);
  }
  res.redirect("/admin");
});

app.post("/admin/vouches/add", requireAdmin, (req, res) => {
  const user = String((req.body && req.body.user) || "").trim().slice(0, 50);
  const tag = String((req.body && req.body.tag) || "VERIFIED").trim().slice(0, 28).toUpperCase();
  const quote = String((req.body && req.body.quote) || "").trim().slice(0, 220);
  if (user && quote) {
    const db = loadDb();
    const entry = {
      id: "v-" + crypto.randomBytes(4).toString("hex"),
      user: user.startsWith("@") ? user : "@" + user,
      tag: tag || "VERIFIED",
      quote,
      date: new Date().toISOString().slice(0, 10),
    };
    db.vouches = [entry, ...(db.vouches || [])].slice(0, 60);
    saveDb(db);
    appendAuditEvent("VOUCH_ADDED", `Added vouch from ${entry.user} [${entry.tag}]`);
  }
  res.redirect("/admin");
});

app.post("/admin/vouches/delete", requireAdmin, (req, res) => {
  const id = String((req.body && req.body.id) || "").trim();
  if (id) {
    const db = loadDb();
    const beforeLen = (db.vouches || []).length;
    db.vouches = (db.vouches || []).filter((v) => v.id !== id);
    if (db.vouches.length !== beforeLen) {
      saveDb(db);
      appendAuditEvent("VOUCH_DELETED", `Removed vouch ${id}`);
    }
  }
  res.redirect("/admin");
});

const port = process.env.PORT || 3000;
initPersistence()
  .catch((err) => console.error("Persistence init warning:", err.message))
  .finally(() => {
    app.listen(port, () =>
      console.log(`License server running on port ${port} (${lastSyncStatus})`)
    );
  });
