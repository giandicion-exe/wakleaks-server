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
  return {
    keys: parsed && typeof parsed.keys === "object" && parsed.keys !== null ? parsed.keys : {},
    hwids: parsed && typeof parsed.hwids === "object" && parsed.hwids !== null ? parsed.hwids : {},
    support_messages: Array.isArray(parsed && parsed.support_messages) ? parsed.support_messages : [],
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
    memoryDb = normalizeDb({ keys: mergedKeys, hwids: mergedHwids, support_messages: mergedMessages });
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
  pushCloudDb(memoryDb).catch(() => {});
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
      --bg: #030304;
      --surface: rgba(10, 11, 14, 0.84);
      --card: rgba(15, 16, 20, 0.92);
      --card-hover: rgba(22, 24, 30, 0.98);
      --border: rgba(255, 255, 255, 0.14);
      --border-neon: rgba(255, 255, 255, 0.78);
      --text: #ffffff;
      --muted: #a1a1aa;
      --neon-white: #ffffff;
      --neon-soft: #e4e4e7;
      --ok: #ffffff;
      --warn: #e4e4e7;
      --err: #fda4af;
      --neon-glow: 0 0 18px rgba(255, 255, 255, 0.34), 0 0 42px rgba(255, 255, 255, 0.12);
      }
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: 'Segoe UI', Inter, system-ui, -apple-system, sans-serif; }
    html { scroll-behavior: smooth; }
    body {
      min-height: 100vh;
      background:
        radial-gradient(ellipse 80% 42% at 50% -6%, rgba(255, 255, 255, 0.14), transparent 64%),
        radial-gradient(circle at 86% 18%, rgba(255, 255, 255, 0.07), transparent 45%),
        radial-gradient(circle at 14% 76%, rgba(255, 255, 255, 0.06), transparent 50%),
        var(--bg);
      color: var(--text);
      line-height: 1.55;
      overflow-x: hidden;
    }
    .wrap { max-width: 1220px; margin: 0 auto; padding: 20px 24px 56px; }

    .nav-shell {
      position: sticky; top: 14px; z-index: 40;
      display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 16px;
      padding: 12px 18px; border-radius: 18px;
      background: rgba(6, 7, 9, 0.86); border: 1px solid rgba(255, 255, 255, 0.24);
      backdrop-filter: blur(18px);
      box-shadow: 0 12px 38px rgba(0, 0, 0, 0.72), 0 0 20px rgba(255, 255, 255, 0.08);
      margin-bottom: 40px;
    }
    .nav-brand { display: flex; align-items: center; gap: 12px; text-decoration: none; color: var(--text); }
    .nav-logo {
      width: 38px; height: 38px; border-radius: 11px;
      background: rgba(255, 255, 255, 0.08);
      border: 1px solid rgba(255, 255, 255, 0.55);
      box-shadow: 0 0 14px rgba(255, 255, 255, 0.22);
      display: flex; align-items: center; justify-content: center; overflow: hidden;
    }
    .nav-logo img { width: 100%; height: 100%; object-fit: cover; }
    .brand-title { font-weight: 900; font-size: 15px; letter-spacing: 0.4px; color: #ffffff;
          }
    .brand-sub { font-size: 11px; color: var(--muted); }
    .nav-links { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .nav-btn {
      text-decoration: none; color: #d4d4d8; font-size: 13px; font-weight: 700;
      padding: 8px 14px; border-radius: 10px; border: 1px solid transparent;
      transition: all 0.15s ease;
    }
    .nav-btn:hover, .nav-btn.active {
      color: #ffffff;
      background: rgba(255, 255, 255, 0.09);
      border-color: rgba(255, 255, 255, 0.45);
      box-shadow: 0 0 12px rgba(255, 255, 255, 0.14);
    }
    .nav-btn.primary {
      background: #ffffff;
      color: #030304;
      border-color: #ffffff;
      box-shadow: 0 0 18px rgba(255, 255, 255, 0.42);
    }
    .nav-btn.primary:hover { transform: translateY(-1px); background: #f4f4f5; }

    .pill-badge {
      display: inline-flex; align-items: center; gap: 6px;
      padding: 5px 12px; border-radius: 999px; font-size: 11px; font-weight: 800;
      letter-spacing: 0.5px; text-transform: uppercase;
      color: #ffffff; background: rgba(255, 255, 255, 0.08);
      border: 1px solid rgba(255, 255, 255, 0.42);
      box-shadow: 0 0 12px rgba(255, 255, 255, 0.12);
    }
    .pill-shield {
      color: #ffffff; background: rgba(255, 255, 255, 0.12);
      border-color: rgba(255, 255, 255, 0.72);
      box-shadow: 0 0 14px rgba(255, 255, 255, 0.24);
    }

    .btn-cta {
      text-decoration: none; padding: 12px 20px; border-radius: 12px;
      font-size: 13.5px; font-weight: 800; display: inline-flex; align-items: center; gap: 8px;
      border: none; cursor: pointer; transition: all 0.15s ease;
    }
    .btn-cta-main {
      background: #ffffff; color: #030304;
      border: 1px solid #ffffff;
      box-shadow: 0 0 22px rgba(255, 255, 255, 0.38);
    }
    .btn-cta-main:hover { transform: translateY(-1px); background: #f4f4f5; box-shadow: 0 0 28px rgba(255, 255, 255, 0.55); }
    .btn-cta-sub {
      background: rgba(255, 255, 255, 0.04); color: #ffffff;
      border: 1px solid rgba(255, 255, 255, 0.32);
    }
    .btn-cta-sub:hover {
      border-color: #ffffff; background: rgba(255, 255, 255, 0.1);
      box-shadow: 0 0 16px rgba(255, 255, 255, 0.18);
    }

    .footer {
      display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px;
      padding: 18px 22px; border-radius: 16px;
      background: var(--surface); border: 1px solid rgba(255, 255, 255, 0.22);
      box-shadow: 0 0 18px rgba(255, 255, 255, 0.06);
      font-size: 12.5px; color: var(--muted);
    }
    .footer a { color: #e4e4e7; text-decoration: none; font-weight: 700; margin-left: 14px; }
    .footer a:hover { color: #ffffff;
          }


    #bwWaveCanvas {
      position: fixed;
      inset: 0;
      width: 100%;
      height: 100%;
      z-index: 0;
      pointer-events: none;
      opacity: 0.52;
    }
    .wrap, .container, .login-card {
      position: relative;
      z-index: 1;
    }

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
          <div class="brand-sub">Optimizer • Coded &amp; By Wak</div>
        </div>
      </a>
      <div class="nav-links">
        <a href="/" class="nav-btn ${activeTab === "home" ? "active" : ""}">Home</a>
        <a href="/#tweaks" class="nav-btn">Tweaks</a>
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
      <link rel="icon" type="image/png" href="wak_icon.png">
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
        h1 { font-size: 20px; font-weight: 850; margin-bottom: 6px;
          }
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
      <canvas id="bwWaveCanvas" aria-hidden="true"></canvas>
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

      <script>
        (function initBwWaveBg() {
          const canvas = document.getElementById("bwWaveCanvas");
          if (!canvas) return;
          const ctx = canvas.getContext("2d");
          if (!ctx) return;

          const prefersReduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
          let width = 0;
          let height = 0;
          let dpr = Math.min(window.devicePixelRatio || 1, 2);
          let rafId = null;
          let t = 0;

          function resize() {
            dpr = Math.min(window.devicePixelRatio || 1, 2);
            width = window.innerWidth;
            height = window.innerHeight;
            canvas.width = Math.floor(width * dpr);
            canvas.height = Math.floor(height * dpr);
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          }

          function drawFrame(timeSec) {
            ctx.clearRect(0, 0, width, height);
            const bandCount = 9;
            const step = 10;

            for (let b = 0; b < bandCount; b++) {
              const ratio = b / (bandCount - 1);
              const baseY = height * (0.16 + ratio * 0.72);
              const amp1 = 22 + ratio * 28;
              const amp2 = 10 + (1 - ratio) * 18;
              const freq1 = 0.0032 + b * 0.00035;
              const freq2 = 0.0071 - b * 0.00025;
              const speed1 = (0.55 + b * 0.08) * (b % 2 === 0 ? 1 : -1);
              const speed2 = 0.92 + b * 0.05;

              ctx.beginPath();
              for (let x = -step; x <= width + step; x += step) {
                const y =
                  baseY +
                  Math.sin(x * freq1 + timeSec * speed1 + b * 0.75) * amp1 +
                  Math.cos(x * freq2 - timeSec * speed2 + b * 1.1) * amp2;
                if (x === -step) ctx.moveTo(x, y);
                else ctx.lineTo(x, y);
              }

              const alpha = (0.06 + (1 - Math.abs(ratio - 0.5) * 1.6) * 0.14).toFixed(3);
              ctx.strokeStyle = b % 3 === 0
                ? "rgba(255, 255, 255, " + alpha + ")"
                : "rgba(228, 228, 231, " + (Number(alpha) * 0.75) + ")";
              ctx.lineWidth = b % 2 === 0 ? 1.5 : 1.05;
              ctx.stroke();
            }
          }

          function tick(nowMs) {
            t = nowMs * 0.001;
            drawFrame(t);
            if (!prefersReduced) {
              rafId = requestAnimationFrame(tick);
            }
          }

          resize();
          window.addEventListener("resize", resize, { passive: true });
          if (prefersReduced) {
            drawFrame(0);
          } else {
            rafId = requestAnimationFrame(tick);
          }
        })();
      </script>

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
// 1. PUBLIC STOREFRONT / LANDING PAGE (WHITE NEON & BLACK + FAQ/CONTACT)
// =====================================================================
app.get(["/", "/en-us", "/en-us/"], (req, res) => {
  const db = loadDb();
  const keysList = Object.values(db.keys);
  const availableCount = keysList.filter((k) => k.status !== "used").length;

  res.send(`
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1.0" />
      <title>Official Wak Leaks</title>
      <link rel="icon" type="image/png" href="wak_icon.png">
      <style>
        ${getWhiteNeonStyles()}

        .hero {
          display: grid; grid-template-columns: 1.32fr 0.92fr; gap: 24px; align-items: stretch;
          margin-bottom: 44px;
        }
        .hero-panel, .checker-panel {
          padding: 32px; border-radius: 24px;
          background: var(--card); border: 1px solid rgba(255, 255, 255, 0.28);
          box-shadow: 0 18px 48px rgba(0, 0, 0, 0.72), 0 0 24px rgba(255, 255, 255, 0.08);
          backdrop-filter: blur(16px); position: relative;
        }
        .hero-panel::before {
          content: ""; position: absolute; inset: 0; border-radius: 24px; pointer-events: none;
          background: radial-gradient(circle at 18% 12%, rgba(255, 255, 255, 0.10), transparent 55%);
        }
        .badge-row { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 16px; }
        .hero h1 {
          font-size: 42px; font-weight: 900; letter-spacing: -1px; line-height: 1.08;
          margin-bottom: 14px;
        }
        .grad-text {
          color: #ffffff;
          }
        .hero p { color: var(--muted); font-size: 15px; max-width: 58ch; margin-bottom: 24px; }
        .hero-actions { display: flex; gap: 12px; flex-wrap: wrap; align-items: center; margin-bottom: 26px; }

        .hero-metrics {
          display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px;
          padding-top: 18px; border-top: 1px solid rgba(255, 255, 255, 0.16);
        }
        .metric-box .m-val {
          font-size: 19px; font-weight: 900; color: #ffffff;
          }
        .metric-box .m-lbl { font-size: 11.5px; color: var(--muted); }

        .checker-panel { display: flex; flex-direction: column; justify-content: space-between; }
        .checker-panel h2 { font-size: 19px; font-weight: 850; margin-bottom: 6px;
          }
        .checker-panel p { font-size: 13px; color: var(--muted); margin-bottom: 16px; }
        .input-group { display: flex; gap: 8px; margin-bottom: 14px; }
        .key-input {
          flex: 1; background: #060709; border: 1px solid rgba(255, 255, 255, 0.24);
          color: #ffffff; padding: 12px 14px; border-radius: 11px;
          font-family: 'Consolas', monospace; font-size: 14px; font-weight: 800;
          text-transform: uppercase; letter-spacing: 1.6px; outline: none;
        }
        .key-input:focus { border-color: #ffffff; box-shadow: 0 0 16px rgba(255, 255, 255, 0.26); }
        .btn-check {
          background: #ffffff; color: #030304; border: 1px solid #ffffff; border-radius: 11px;
          padding: 0 18px; font-weight: 900; font-size: 13px; cursor: pointer;
          box-shadow: 0 0 14px rgba(255, 255, 255, 0.3);
        }
        .btn-check:hover { background: #f4f4f5; }
        .result-box {
          padding: 14px; border-radius: 12px; font-size: 12.5px;
          background: rgba(255, 255, 255, 0.03); border: 1px solid rgba(255, 255, 255, 0.16);
          color: var(--muted); min-height: 68px;
        }
        .result-ok {
          color: #ffffff; border-color: rgba(255, 255, 255, 0.75);
          background: rgba(255, 255, 255, 0.10); box-shadow: 0 0 16px rgba(255, 255, 255, 0.18);
        }
        .result-warn {
          color: #f4f4f5; border-color: rgba(255, 255, 255, 0.45);
          background: rgba(255, 255, 255, 0.06);
        }
        .checker-foot {
          margin-top: 16px; padding-top: 12px; border-top: 1px solid rgba(255, 255, 255, 0.14);
          font-size: 11.5px; color: var(--muted); display: flex; justify-content: space-between;
        }

        .sec-head {
          display: flex; justify-content: space-between; align-items: flex-end; flex-wrap: wrap; gap: 10px;
          margin: 34px 0 18px;
        }
        .sec-head h2 { font-size: 24px; font-weight: 900; letter-spacing: -0.4px;
          }
        .sec-head p { font-size: 13px; color: var(--muted); }

        .bento-grid {
          display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 14px;
          margin-bottom: 36px;
        }
        .bento-card {
          padding: 20px; border-radius: 18px;
          background: var(--surface); border: 1px solid rgba(255, 255, 255, 0.18);
          transition: transform 0.16s ease, border-color 0.16s ease, background 0.16s ease, box-shadow 0.16s ease;
        }
        .bento-card:hover {
          transform: translateY(-3px);
          border-color: rgba(255, 255, 255, 0.75);
          background: var(--card-hover);
          box-shadow: 0 0 20px rgba(255, 255, 255, 0.14);
        }
        .bento-tag {
          font-size: 10.5px; font-weight: 800; letter-spacing: 0.8px; text-transform: uppercase;
          color: #ffffff;
          margin-bottom: 8px;
        }
        .bento-title { font-size: 16px; font-weight: 850; margin-bottom: 6px; color: #ffffff; }
        .bento-desc { font-size: 12.5px; color: var(--muted); }

        .tier-grid {
          display: grid; grid-template-columns: 1.25fr 0.75fr; gap: 20px; align-items: stretch;
          margin-bottom: 36px;
        }
        .tier-card, .safety-card {
          padding: 28px; border-radius: 22px;
          background: var(--card); border: 1px solid rgba(255, 255, 255, 0.24);
        }
        .tier-card {
          background: linear-gradient(150deg, rgba(255, 255, 255, 0.12), rgba(10, 11, 14, 0.96));
          border-color: rgba(255, 255, 255, 0.72);
          box-shadow: 0 0 26px rgba(255, 255, 255, 0.14);
        }
        .price-big {
          font-size: 36px; font-weight: 950; color: #ffffff; letter-spacing: -0.6px; margin: 8px 0 4px;
          }
        .feat-list {
          list-style: none; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px;
          margin: 18px 0 22px; font-size: 13px; color: #f4f4f5;
        }
        .safety-card h3 { font-size: 17px; font-weight: 850; margin-bottom: 10px; color: #ffffff; }
        .safety-list { list-style: none; display: flex; flex-direction: column; gap: 10px; font-size: 13px; color: var(--muted); }
        .safety-list strong { color: #ffffff; }

        @media (max-width: 980px) {
          .hero, .tier-grid { grid-template-columns: 1fr; }
          .bento-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
        }
        @media (max-width: 600px) {
          .hero h1 { font-size: 31px; }
          .bento-grid, .feat-list, .hero-metrics { grid-template-columns: 1fr; }
        }
      </style>
    </head>
    <body>
      <canvas id="bwWaveCanvas" aria-hidden="true"></canvas>
      <div class="wrap">
        ${renderNavbar("home")}

        <section class="hero">
          <div class="hero-panel">
            <div class="badge-row">
              <span class="pill-badge">v2.3.7 • 174 Tweaks</span>
              <span class="pill-badge pill-shield">Coded &amp; By wak</span>
            </div>
            <h1><span class="grad-text">Peak FPS.</span><br/>Zero Compromise.</h1>
            <p>
              Precision Windows system and competitive game tuning built for Valorant, Roblox, and FiveM.
              Every toggle includes instant JSON backup rollback and single-PC license protection.
            </p>
            <div class="hero-actions">
              <a href="${escapeHtml(DISCORD_INVITE)}" target="_blank" rel="noopener" class="btn-cta btn-cta-main">
                Get License (${escapeHtml(formatPeso(KEY_PRICE))})
              </a>
              <a href="#tweaks" class="btn-cta btn-cta-sub">View 8 Categories</a>
              <a href="/faq" class="btn-cta btn-cta-sub">FAQ &amp; Contact</a>
            </div>
            <div class="hero-metrics">
              <div class="metric-box">
                <div class="m-val">174</div>
                <div class="m-lbl">Curated Tweaks</div>
              </div>
              <div class="metric-box">
                <div class="m-val">1-Click</div>
                <div class="m-lbl">Restore to Default</div>
              </div>
              <div class="metric-box">
                <div class="m-val">${availableCount}</div>
                <div class="m-lbl">Keys Ready</div>
              </div>
            </div>
          </div>

          <div class="checker-panel">
            <div>
              <h2>License Lookup</h2>
              <p>Check key availability or PC binding without exposing raw HWIDs.</p>
              <form onsubmit="checkKeyPublic(event)" class="input-group">
                <input type="text" id="publicKeyInput" class="key-input" placeholder="WAK-XXXX-XXXX" maxlength="13" autocomplete="off" spellcheck="false" required />
                <button type="submit" class="btn-check">Verify</button>
              </form>
              <div id="publicKeyResult" class="result-box">
                Enter a license key to check whether it is unused or bound to a PC.
              </div>
            </div>
            <div class="checker-foot">
              <span>1 Key = 1 PC</span>
              <span>Strictly no sharing of keys</span>
            </div>
          </div>
        </section>

        <div id="tweaks" class="sec-head">
          <div>
            <h2>Optimization Categories</h2>
            <p>Organized into 8 modular sections — all defaults remain untouched until toggled.</p>
          </div>
        </div>

        <section class="bento-grid">
          <div class="bento-card">
            <div class="bento-tag">01 • 20 Tweaks</div>
            <div class="bento-title">CPU, GPU &amp; System</div>
            <div class="bento-desc">Core unparking, boost states, HAGS, MPO tuning, and NTFS metadata cleanup.</div>
          </div>
          <div class="bento-card">
            <div class="bento-tag">02 • 20 Tweaks</div>
            <div class="bento-title">Mouse, KBD &amp; Latency</div>
            <div class="bento-desc">1:1 pointer curves, input queue depths, USB suspend removal, and MMCSS priority.</div>
          </div>
          <div class="bento-card">
            <div class="bento-tag">03 • 20 Tweaks</div>
            <div class="bento-title">Privacy &amp; Cleaners</div>
            <div class="bento-desc">Telemetry suppression, temp/prefetch/shader purges, and snappy UI transitions.</div>
          </div>
          <div class="bento-card">
            <div class="bento-tag">04 • 20 Tweaks</div>
            <div class="bento-title">Networking &amp; Add-ons</div>
            <div class="bento-desc">TCP stack tuning, Nagle/P2P controls, and background launcher trimming.</div>
          </div>
          <div class="bento-card">
            <div class="bento-tag">05 • 20 Tweaks</div>
            <div class="bento-title">Aggressive Opt-Ins</div>
            <div class="bento-desc">Deeper overrides guarded by full pre-change JSON snapshot backups.</div>
          </div>
          <div class="bento-card">
            <div class="bento-tag">06 • 20 Tweaks</div>
            <div class="bento-title">Valorant</div>
            <div class="bento-desc">Vanguard-safe input, MMCSS scheduling, NIC ACK, and shader preservation.</div>
          </div>
          <div class="bento-card">
            <div class="bento-tag">07 • 16 Tweaks</div>
            <div class="bento-title">Roblox</div>
            <div class="bento-desc">Frame pacing, foreground priority, raw input, and clean cache tuning.</div>
          </div>
          <div class="bento-card">
            <div class="bento-tag">08 • 16 Tweaks</div>
            <div class="bento-title">FiveM</div>
            <div class="bento-desc">Executive paging, Core 0 isolation, TDR stability, and asset cache safety.</div>
          </div>
        </section>

        <section id="pricing" class="tier-grid">
          <div class="tier-card">
            <span class="pill-badge">Single-PC Lifetime License</span>
            <h2 style="font-size:24px;font-weight:900;margin-top:10px;color:#ffffff;">Wak Leaks</h2>
            <div class="price-big">${escapeHtml(formatPeso(KEY_PRICE))}</div>
            <div style="font-size:12.5px;color:#e4e4e7;">One-time payment • Instant Discord delivery</div>
            <ul class="feat-list">
              <li>✓ All 174 Tweaks Included</li>
              <li>✓ Live Game Focus Profile</li>
              <li>✓ One-Click Rollback</li>
              <li>✓ HWID Reset Support</li>
            </ul>
            <a href="${escapeHtml(DISCORD_INVITE)}" target="_blank" rel="noopener" class="btn-cta btn-cta-main">
              Purchase on Discord
            </a>
          </div>

          <div class="safety-card">
            <h3>Privacy &amp; Key Protection</h3>
            <ul class="safety-list">
              <li><strong>Masked Admin Views:</strong> Keys and HWIDs stay masked until explicitly revealed.</li>
              <li><strong>Clean Public API:</strong> Key lookup never echoes full keys or raw hardware IDs.</li>
              <li><strong>No-Store Headers:</strong> Sensitive routes block browser &amp; proxy caching.</li>
              <li><strong>Cloud &amp; Disk Sync:</strong> Backed by local disk plus optional Redis or Gist mirror.</li>
            </ul>
          </div>
        </section>

        ${renderFooter()}
      </div>

      <script>
        async function checkKeyPublic(e) {
          e.preventDefault();
          const input = document.getElementById("publicKeyInput");
          const box = document.getElementById("publicKeyResult");
          const key = (input.value || "").trim().toUpperCase();
          if (!key) return;
          box.className = "result-box";
          box.textContent = "Checking key status...";
          try {
            const resp = await fetch("/api/key-status?key=" + encodeURIComponent(key), { cache: "no-store" });
            const data = await resp.json();
            if (!data.found) {
              box.className = "result-box result-warn";
              box.textContent = data.message || "Key not found.";
              return;
            }
            if (data.status === "unused") {
              box.className = "result-box result-ok";
              box.innerHTML = "<strong>UNUSED / AVAILABLE</strong> — Ready to bind to 1 PC on first activation.";
            } else {
              box.className = "result-box result-warn";
              box.innerHTML = "<strong>ACTIVE / BOUND</strong> — Bound to a single PC (" + (data.hwid_masked || "HWID Protected") + ").";
            }
          } catch (_) {
            box.className = "result-box result-warn";
            box.textContent = "Could not query key status.";
          }
        }
      </script>

      <script>
        (function initBwWaveBg() {
          const canvas = document.getElementById("bwWaveCanvas");
          if (!canvas) return;
          const ctx = canvas.getContext("2d");
          if (!ctx) return;

          const prefersReduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
          let width = 0;
          let height = 0;
          let dpr = Math.min(window.devicePixelRatio || 1, 2);
          let rafId = null;
          let t = 0;

          function resize() {
            dpr = Math.min(window.devicePixelRatio || 1, 2);
            width = window.innerWidth;
            height = window.innerHeight;
            canvas.width = Math.floor(width * dpr);
            canvas.height = Math.floor(height * dpr);
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          }

          function drawFrame(timeSec) {
            ctx.clearRect(0, 0, width, height);
            const bandCount = 9;
            const step = 10;

            for (let b = 0; b < bandCount; b++) {
              const ratio = b / (bandCount - 1);
              const baseY = height * (0.16 + ratio * 0.72);
              const amp1 = 22 + ratio * 28;
              const amp2 = 10 + (1 - ratio) * 18;
              const freq1 = 0.0032 + b * 0.00035;
              const freq2 = 0.0071 - b * 0.00025;
              const speed1 = (0.55 + b * 0.08) * (b % 2 === 0 ? 1 : -1);
              const speed2 = 0.92 + b * 0.05;

              ctx.beginPath();
              for (let x = -step; x <= width + step; x += step) {
                const y =
                  baseY +
                  Math.sin(x * freq1 + timeSec * speed1 + b * 0.75) * amp1 +
                  Math.cos(x * freq2 - timeSec * speed2 + b * 1.1) * amp2;
                if (x === -step) ctx.moveTo(x, y);
                else ctx.lineTo(x, y);
              }

              const alpha = (0.06 + (1 - Math.abs(ratio - 0.5) * 1.6) * 0.14).toFixed(3);
              ctx.strokeStyle = b % 3 === 0
                ? "rgba(255, 255, 255, " + alpha + ")"
                : "rgba(228, 228, 231, " + (Number(alpha) * 0.75) + ")";
              ctx.lineWidth = b % 2 === 0 ? 1.5 : 1.05;
              ctx.stroke();
            }
          }

          function tick(nowMs) {
            t = nowMs * 0.001;
            drawFrame(t);
            if (!prefersReduced) {
              rafId = requestAnimationFrame(tick);
            }
          }

          resize();
          window.addEventListener("resize", resize, { passive: true });
          if (prefersReduced) {
            drawFrame(0);
          } else {
            rafId = requestAnimationFrame(tick);
          }
        })();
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
      <link rel="icon" type="image/png" href="wak_icon.png">
      <style>
        ${getWhiteNeonStyles()}
        .page-hero {
          padding: 30px; border-radius: 22px;
          background: var(--card); border: 1px solid rgba(255, 255, 255, 0.35);
          box-shadow: 0 0 24px rgba(255, 255, 255, 0.12);
          margin-bottom: 26px;
        }
        .page-hero h1 {
          font-size: 34px; font-weight: 900; letter-spacing: -0.7px; margin: 10px 0 8px;
          }
        .page-hero p { color: var(--muted); font-size: 14.5px; max-width: 64ch; }

        .faq-list { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; margin-bottom: 34px; }
        .faq-card {
          padding: 22px; border-radius: 18px;
          background: var(--surface); border: 1px solid rgba(255, 255, 255, 0.2);
          transition: border-color 0.16s ease, box-shadow 0.16s ease, transform 0.16s ease;
        }
        .faq-card:hover {
          transform: translateY(-2px);
          border-color: rgba(255, 255, 255, 0.75);
          box-shadow: 0 0 18px rgba(255, 255, 255, 0.14);
        }
        .faq-q {
          font-size: 16px; font-weight: 850; color: #ffffff; margin-bottom: 8px;
          }
        .faq-a { font-size: 13px; color: var(--muted); }

        @media (max-width: 820px) {
          .faq-list { grid-template-columns: 1fr; }
          .page-hero h1 { font-size: 27px; }
        }
      </style>
    </head>
    <body>
      <canvas id="bwWaveCanvas" aria-hidden="true"></canvas>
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
            <div class="faq-a">Your license key binds to your PC hardware ID on first activation. If you upgrade major hardware or switch PCs, request an HWID reset through support or Discord.</div>
          </div>
          <div class="faq-card">
            <div class="faq-q">Can I revert tweaks if I want stock Windows behavior back?</div>
            <div class="faq-a">Yes. Every tweak is paired with snapshot/rollback support so you can restore previous values cleanly without reinstalling Windows.</div>
          </div>
          <div class="faq-card">
            <div class="faq-q">Are Valorant, Roblox, and FiveM profiles included?</div>
            <div class="faq-a">Yes. Dedicated profiles target low-latency scheduling, input responsiveness, and frame stability across Valorant, Roblox, and FiveM.</div>
          </div>
          <div class="faq-card">
            <div class="faq-q">How do I purchase a license key?</div>
            <div class="faq-a">Keys are priced at ${escapeHtml(formatPeso(KEY_PRICE))} one-time. Join the official Discord server or use the Contact tab to reach support directly.</div>
          </div>
        </section>

        ${renderFooter()}
      </div>

      <script>
        (function initBwWaveBg() {
          const canvas = document.getElementById("bwWaveCanvas");
          if (!canvas) return;
          const ctx = canvas.getContext("2d");
          if (!ctx) return;

          const prefersReduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
          let width = 0;
          let height = 0;
          let dpr = Math.min(window.devicePixelRatio || 1, 2);
          let rafId = null;
          let t = 0;

          function resize() {
            dpr = Math.min(window.devicePixelRatio || 1, 2);
            width = window.innerWidth;
            height = window.innerHeight;
            canvas.width = Math.floor(width * dpr);
            canvas.height = Math.floor(height * dpr);
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          }

          function drawFrame(timeSec) {
            ctx.clearRect(0, 0, width, height);
            const bandCount = 9;
            const step = 10;

            for (let b = 0; b < bandCount; b++) {
              const ratio = b / (bandCount - 1);
              const baseY = height * (0.16 + ratio * 0.72);
              const amp1 = 22 + ratio * 28;
              const amp2 = 10 + (1 - ratio) * 18;
              const freq1 = 0.0032 + b * 0.00035;
              const freq2 = 0.0071 - b * 0.00025;
              const speed1 = (0.55 + b * 0.08) * (b % 2 === 0 ? 1 : -1);
              const speed2 = 0.92 + b * 0.05;

              ctx.beginPath();
              for (let x = -step; x <= width + step; x += step) {
                const y =
                  baseY +
                  Math.sin(x * freq1 + timeSec * speed1 + b * 0.75) * amp1 +
                  Math.cos(x * freq2 - timeSec * speed2 + b * 1.1) * amp2;
                if (x === -step) ctx.moveTo(x, y);
                else ctx.lineTo(x, y);
              }

              const alpha = (0.06 + (1 - Math.abs(ratio - 0.5) * 1.6) * 0.14).toFixed(3);
              ctx.strokeStyle = b % 3 === 0
                ? "rgba(255, 255, 255, " + alpha + ")"
                : "rgba(228, 228, 231, " + (Number(alpha) * 0.75) + ")";
              ctx.lineWidth = b % 2 === 0 ? 1.5 : 1.05;
              ctx.stroke();
            }
          }

          function tick(nowMs) {
            t = nowMs * 0.001;
            drawFrame(t);
            if (!prefersReduced) {
              rafId = requestAnimationFrame(tick);
            }
          }

          resize();
          window.addEventListener("resize", resize, { passive: true });
          if (prefersReduced) {
            drawFrame(0);
          } else {
            rafId = requestAnimationFrame(tick);
          }
        })();
      </script>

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
      <link rel="icon" type="image/png" href="wak_icon.png">
      <style>
        ${getWhiteNeonStyles()}
        .page-hero {
          padding: 30px; border-radius: 22px;
          background: var(--card); border: 1px solid rgba(255, 255, 255, 0.35);
          box-shadow: 0 0 24px rgba(255, 255, 255, 0.12);
          margin-bottom: 26px;
        }
        .page-hero h1 {
          font-size: 34px; font-weight: 900; letter-spacing: -0.7px; margin: 10px 0 8px;
          }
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
      <canvas id="bwWaveCanvas" aria-hidden="true"></canvas>
      <div class="wrap">
        ${renderNavbar("contact")}

        <section class="page-hero">
          <span class="pill-badge">Support &amp; Inquiries</span>
          <h1>Contact Wak Leaks</h1>
          <p>Need an HWID reset, key help, or custom tuning feedback? Send a note or jump straight to Discord.</p>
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
              <li><strong>Community &amp; Tickets:</strong> Official Discord server for instant key delivery and HWID resets.</li>
              <li><strong>License Model:</strong> Single-PC lifetime key (${escapeHtml(formatPeso(KEY_PRICE))}).</li>
              <li><strong>Supported Games:</strong> Competitive profiles tuned for Valorant, Roblox, and FiveM.</li>
            </ul>
            <a href="${escapeHtml(DISCORD_INVITE)}" target="_blank" rel="noopener" class="btn-cta btn-cta-sub">
              Open Discord Invite
            </a>
          </div>
        </section>

        ${renderFooter()}
      </div>

      <script>
        (function initBwWaveBg() {
          const canvas = document.getElementById("bwWaveCanvas");
          if (!canvas) return;
          const ctx = canvas.getContext("2d");
          if (!ctx) return;

          const prefersReduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
          let width = 0;
          let height = 0;
          let dpr = Math.min(window.devicePixelRatio || 1, 2);
          let rafId = null;
          let t = 0;

          function resize() {
            dpr = Math.min(window.devicePixelRatio || 1, 2);
            width = window.innerWidth;
            height = window.innerHeight;
            canvas.width = Math.floor(width * dpr);
            canvas.height = Math.floor(height * dpr);
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          }

          function drawFrame(timeSec) {
            ctx.clearRect(0, 0, width, height);
            const bandCount = 9;
            const step = 10;

            for (let b = 0; b < bandCount; b++) {
              const ratio = b / (bandCount - 1);
              const baseY = height * (0.16 + ratio * 0.72);
              const amp1 = 22 + ratio * 28;
              const amp2 = 10 + (1 - ratio) * 18;
              const freq1 = 0.0032 + b * 0.00035;
              const freq2 = 0.0071 - b * 0.00025;
              const speed1 = (0.55 + b * 0.08) * (b % 2 === 0 ? 1 : -1);
              const speed2 = 0.92 + b * 0.05;

              ctx.beginPath();
              for (let x = -step; x <= width + step; x += step) {
                const y =
                  baseY +
                  Math.sin(x * freq1 + timeSec * speed1 + b * 0.75) * amp1 +
                  Math.cos(x * freq2 - timeSec * speed2 + b * 1.1) * amp2;
                if (x === -step) ctx.moveTo(x, y);
                else ctx.lineTo(x, y);
              }

              const alpha = (0.06 + (1 - Math.abs(ratio - 0.5) * 1.6) * 0.14).toFixed(3);
              ctx.strokeStyle = b % 3 === 0
                ? "rgba(255, 255, 255, " + alpha + ")"
                : "rgba(228, 228, 231, " + (Number(alpha) * 0.75) + ")";
              ctx.lineWidth = b % 2 === 0 ? 1.5 : 1.05;
              ctx.stroke();
            }
          }

          function tick(nowMs) {
            t = nowMs * 0.001;
            drawFrame(t);
            if (!prefersReduced) {
              rafId = requestAnimationFrame(tick);
            }
          }

          resize();
          window.addEventListener("resize", resize, { passive: true });
          if (prefersReduced) {
            drawFrame(0);
          } else {
            rafId = requestAnimationFrame(tick);
          }
        })();
      </script>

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

// Health endpoint for UptimeRobot / Render keep-alive pings
app.get("/health", (req, res) => {
  const db = loadDb();
  res.json({
    ok: true,
    keys_count: Object.keys(db.keys).length,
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
    return res.json({ allowed: true, message: "Verified." });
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
    const restMap = new Map();
    [...(db.support_messages || []), ...(incoming.support_messages || [])].forEach((m) => {
      if (m && m.id) restMap.set(m.id, m);
    });
    db.support_messages = Array.from(restMap.values())
      .sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")))
      .slice(0, 200);
    saveDb(db);
    appendAuditEvent("DB_RESTORED", `Merged ${Object.keys(incoming.keys).length} key(s) from JSON backup`);
  } catch (err) {
    appendAuditEvent("DB_RESTORE_FAILED", `Invalid backup JSON: ${err.message}`);
  }
  res.redirect("/admin");
});

// 3. PASSWORD-PROTECTED ADMIN DASHBOARD UI (MASKED BY DEFAULT + REVEAL TOGGLE)
app.get("/admin", requireAdmin, (req, res) => {
  const db = loadDb();
  const supportMessages = (db.support_messages || []).slice(0, 30);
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
    <link rel="icon" type="image/png" href="wak_icon.png">
      <meta charset="UTF-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1.0" />
      <title>Wak Leaks - ADMIN</title>
      <style>
        ${getWhiteNeonStyles()}
        body { padding: 28px; }
        .container { max-width: 1320px; margin: 0 auto; }

        .topbar {
          display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 16px;
          padding: 18px 22px; border-radius: 18px;
          background: var(--surface); border: 1px solid rgba(255, 255, 255, 0.28);
          box-shadow: 0 0 22px rgba(255, 255, 255, 0.08);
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
        .brand h1 { font-size: 19px; font-weight: 850; letter-spacing: -0.2px;
          }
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
          padding: 18px 20px; border-radius: 16px;
          background: var(--card); border: 1px solid rgba(255, 255, 255, 0.2);
        }
        .stat-label { font-size: 11.5px; text-transform: uppercase; letter-spacing: 0.8px; color: var(--muted); font-weight: 700; }
        .stat-value {
          font-size: 26px; font-weight: 850; margin-top: 6px; letter-spacing: -0.4px; color: #ffffff;
          }
        .stat-sub { font-size: 12px; color: var(--muted); margin-top: 4px; }

        .controls-bar {
          display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 14px;
          padding: 16px 20px; border-radius: 16px;
          background: var(--surface); border: 1px solid rgba(255, 255, 255, 0.2);
          margin-bottom: 18px;
        }
        .gen-form { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
        select, input[type="text"], input[type="number"], textarea {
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
          border-radius: 16px; background: var(--surface);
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
          padding: 18px 20px; border-radius: 16px;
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
      <canvas id="bwWaveCanvas" aria-hidden="true"></canvas>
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

      <script>
        (function initBwWaveBg() {
          const canvas = document.getElementById("bwWaveCanvas");
          if (!canvas) return;
          const ctx = canvas.getContext("2d");
          if (!ctx) return;

          const prefersReduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
          let width = 0;
          let height = 0;
          let dpr = Math.min(window.devicePixelRatio || 1, 2);
          let rafId = null;
          let t = 0;

          function resize() {
            dpr = Math.min(window.devicePixelRatio || 1, 2);
            width = window.innerWidth;
            height = window.innerHeight;
            canvas.width = Math.floor(width * dpr);
            canvas.height = Math.floor(height * dpr);
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          }

          function drawFrame(timeSec) {
            ctx.clearRect(0, 0, width, height);
            const bandCount = 9;
            const step = 10;

            for (let b = 0; b < bandCount; b++) {
              const ratio = b / (bandCount - 1);
              const baseY = height * (0.16 + ratio * 0.72);
              const amp1 = 22 + ratio * 28;
              const amp2 = 10 + (1 - ratio) * 18;
              const freq1 = 0.0032 + b * 0.00035;
              const freq2 = 0.0071 - b * 0.00025;
              const speed1 = (0.55 + b * 0.08) * (b % 2 === 0 ? 1 : -1);
              const speed2 = 0.92 + b * 0.05;

              ctx.beginPath();
              for (let x = -step; x <= width + step; x += step) {
                const y =
                  baseY +
                  Math.sin(x * freq1 + timeSec * speed1 + b * 0.75) * amp1 +
                  Math.cos(x * freq2 - timeSec * speed2 + b * 1.1) * amp2;
                if (x === -step) ctx.moveTo(x, y);
                else ctx.lineTo(x, y);
              }

              const alpha = (0.06 + (1 - Math.abs(ratio - 0.5) * 1.6) * 0.14).toFixed(3);
              ctx.strokeStyle = b % 3 === 0
                ? "rgba(255, 255, 255, " + alpha + ")"
                : "rgba(228, 228, 231, " + (Number(alpha) * 0.75) + ")";
              ctx.lineWidth = b % 2 === 0 ? 1.5 : 1.05;
              ctx.stroke();
            }
          }

          function tick(nowMs) {
            t = nowMs * 0.001;
            drawFrame(t);
            if (!prefersReduced) {
              rafId = requestAnimationFrame(tick);
            }
          }

          resize();
          window.addEventListener("resize", resize, { passive: true });
          if (prefersReduced) {
            drawFrame(0);
          } else {
            rafId = requestAnimationFrame(tick);
          }
        })();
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

const port = process.env.PORT || 3000;
initPersistence()
  .catch((err) => console.error("Persistence init warning:", err.message))
  .finally(() => {
    app.listen(port, () =>
      console.log(`License server running on port ${port} (${lastSyncStatus})`)
    );
  });
