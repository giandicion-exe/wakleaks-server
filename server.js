const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const app = express();
app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: true }));

// =====================================================================
// PERSISTENT STORAGE CONFIGURATION (SURVIVES RENDER SLEEP / RESTART)
// =====================================================================
// 1) If Render Persistent Disk is mounted (e.g. /var/data) or DATA_DIR is set, use it.
// 2) If UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN or GITHUB_GIST_ID + GITHUB_TOKEN
//    are set in Render Environment Variables, keys & audit logs automatically mirror
//    to external cloud storage so even Render Free Tier spin-downs NEVER wipe keys!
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
  // 1. Upstash Redis REST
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

  // 2. GitHub Private Gist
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
    // Merge both so no keys from either source are ever lost
    const mergedKeys = { ...localDb.keys, ...cloudDb.keys };
    const mergedHwids = { ...localDb.hwids, ...cloudDb.hwids };
    memoryDb = normalizeDb({ keys: mergedKeys, hwids: mergedHwids });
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

function isAuthorizedAdmin(req) {
  // 1. Check signed session cookie from /admin/login
  const cookies = parseCookies(req);
  if (cookies[SESSION_COOKIE_NAME] === SESSION_SECRET) {
    return true;
  }

  // 2. Also allow HTTP Basic Auth header for automated scripts
  const auth = req.headers.authorization || "";
  if (auth.startsWith("Basic ")) {
    const token = auth.slice(6).trim();
    const decoded = Buffer.from(token, "base64").toString("utf8");
    const colonIdx = decoded.indexOf(":");
    const pass = colonIdx >= 0 ? decoded.slice(colonIdx + 1) : decoded;
    if (pass === ADMIN_PASSWORD) {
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
      <title>Admin Login — wakleaksoptimizer</title>
      <style>
        :root {
          --bg: #05060a;
          --card: rgba(16, 19, 28, 0.92);
          --border: rgba(255, 255, 255, 0.1);
          --border-hi: rgba(129, 140, 248, 0.45);
          --text: #f8fafc;
          --muted: #94a3b8;
          --accent: #6366f1;
          --err: #f87171;
        }
        * { box-sizing: border-box; margin: 0; padding: 0; font-family: 'Segoe UI', Inter, system-ui, sans-serif; }
        body {
          min-height: 100vh;
          display: flex;
          align-items: center;
          justify-content: center;
          padding: 20px;
          background:
            radial-gradient(circle at 20% 20%, rgba(99, 102, 241, 0.18), transparent 45%),
            radial-gradient(circle at 80% 80%, rgba(34, 211, 238, 0.12), transparent 45%),
            var(--bg);
          color: var(--text);
        }
        .login-card {
          width: 100%;
          max-width: 410px;
          padding: 30px;
          border-radius: 18px;
          background: var(--card);
          border: 1px solid var(--border);
          backdrop-filter: blur(14px);
          text-align: center;
        }
        .logo {
          width: 52px; height: 52px; border-radius: 12px; margin: 0 auto 14px;
          background: rgba(99, 102, 241, 0.16); border: 1px solid var(--border-hi);
          display: flex; align-items: center; justify-content: center; overflow: hidden;
        }
        .logo img { width: 100%; height: 100%; object-fit: cover; }
        h1 { font-size: 20px; font-weight: 850; margin-bottom: 6px; }
        p { font-size: 13px; color: var(--muted); margin-bottom: 20px; }
        input[type="password"] {
          width: 100%;
          padding: 12px 14px;
          border-radius: 10px;
          background: #080a10;
          border: 1px solid var(--border);
          color: var(--text);
          font-size: 14px;
          margin-bottom: 12px;
          outline: none;
        }
        input[type="password"]:focus { border-color: var(--border-hi); }
        button {
          width: 100%;
          padding: 12px;
          border-radius: 10px;
          border: none;
          background: linear-gradient(135deg, var(--accent), #4f46e5);
          color: #fff;
          font-size: 13.5px;
          font-weight: 800;
          cursor: pointer;
        }
        button:hover { opacity: 0.94; }
        .err {
          margin-top: 12px;
          padding: 9px 12px;
          border-radius: 8px;
          background: rgba(248, 113, 113, 0.12);
          border: 1px solid rgba(248, 113, 113, 0.32);
          color: var(--err);
          font-size: 12.5px;
          font-weight: 600;
        }
        .back-link {
          display: inline-block;
          margin-top: 16px;
          font-size: 12.5px;
          color: var(--muted);
          text-decoration: none;
        }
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
  if (submitted === ADMIN_PASSWORD) {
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
// 1. PUBLIC STOREFRONT / LANDING PAGE (NO PASSWORD NEEDED)
// =====================================================================
app.get("/", (req, res) => {
  const db = loadDb();
  const keysList = Object.values(db.keys);
  const availableCount = keysList.filter((k) => k.status !== "used").length;

  res.send(`
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1.0" />
      <title>wakleaksoptimizer — Storefront & 152 System Optimizations</title>
      <style>
        :root {
          --bg: #05060a;
          --surface: rgba(13, 16, 26, 0.82);
          --card: rgba(18, 22, 35, 0.88);
          --border: rgba(255, 255, 255, 0.09);
          --border-hi: rgba(129, 140, 248, 0.45);
          --text: #f8fafc;
          --muted: #94a3b8;
          --accent: #6366f1;
          --cyan: #22d3ee;
          --ok: #34d399;
          --warn: #fbbf24;
        }
        * { box-sizing: border-box; margin: 0; padding: 0; font-family: 'Segoe UI', Inter, system-ui, sans-serif; }
        body {
          min-height: 100vh;
          background:
            radial-gradient(circle at 12% 10%, rgba(99, 102, 241, 0.18), transparent 42%),
            radial-gradient(circle at 88% 15%, rgba(34, 211, 238, 0.14), transparent 40%),
            var(--bg);
          color: var(--text);
          line-height: 1.5;
        }
        .wrap { max-width: 1200px; margin: 0 auto; padding: 24px; }

        .nav {
          display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 16px;
          padding: 14px 20px; border-radius: 16px;
          background: var(--surface); border: 1px solid var(--border); backdrop-filter: blur(14px);
          margin-bottom: 30px;
        }
        .nav-brand { display: flex; align-items: center; gap: 12px; text-decoration: none; color: var(--text); }
        .nav-logo {
          width: 42px; height: 42px; border-radius: 10px;
          background: rgba(99, 102, 241, 0.16); border: 1px solid var(--border-hi);
          display: flex; align-items: center; justify-content: center; overflow: hidden;
        }
        .nav-logo img { width: 100%; height: 100%; object-fit: cover; }
        .nav-links { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
        .nav-btn {
          text-decoration: none; color: var(--text); font-size: 13px; font-weight: 700;
          padding: 8px 14px; border-radius: 9px; border: 1px solid var(--border);
          background: rgba(255, 255, 255, 0.04); transition: all 0.15s ease;
        }
        .nav-btn:hover { border-color: var(--border-hi); background: rgba(255, 255, 255, 0.08); }
        .nav-btn.primary {
          background: linear-gradient(135deg, var(--accent), #4f46e5); border-color: transparent; color: #fff;
        }

        .hero {
          display: grid; grid-template-columns: 1.35fr 0.95fr; gap: 22px; align-items: stretch;
          margin-bottom: 28px;
        }
        .hero-main, .checker-card {
          padding: 28px; border-radius: 20px;
          background: var(--card); border: 1px solid var(--border); backdrop-filter: blur(14px);
        }
        .eyebrow {
          display: inline-flex; align-items: center; gap: 8px;
          padding: 5px 12px; border-radius: 999px; font-size: 11.5px; font-weight: 700;
          color: var(--cyan); background: rgba(34, 211, 238, 0.1); border: 1px solid rgba(34, 211, 238, 0.25);
          margin-bottom: 14px;
        }
        .hero h1 { font-size: 35px; font-weight: 850; letter-spacing: -0.6px; line-height: 1.15; margin-bottom: 12px; }
        .hero p { color: var(--muted); font-size: 14.5px; margin-bottom: 22px; }
        .hero-cta { display: flex; gap: 12px; flex-wrap: wrap; align-items: center; }
        .cta-btn {
          text-decoration: none; padding: 12px 18px; border-radius: 10px;
          font-size: 13.5px; font-weight: 800; display: inline-flex; align-items: center; gap: 8px;
          border: none; cursor: pointer;
        }
        .cta-primary { background: linear-gradient(135deg, var(--accent), #4f46e5); color: #fff; }
        .cta-ghost { background: rgba(255, 255, 255, 0.06); color: var(--text); border: 1px solid var(--border); }

        .checker-card h2 { font-size: 18px; font-weight: 800; margin-bottom: 6px; }
        .checker-card p { font-size: 13px; color: var(--muted); margin-bottom: 14px; }
        .input-row { display: flex; gap: 8px; margin-bottom: 12px; }
        .key-box {
          flex: 1; background: #07090f; border: 1px solid var(--border);
          color: var(--text); padding: 11px 13px; border-radius: 10px;
          font-family: 'Consolas', monospace; font-size: 14px; font-weight: 700;
          text-transform: uppercase; letter-spacing: 1.5px; outline: none;
        }
        .key-box:focus { border-color: var(--border-hi); }
        .check-btn {
          background: var(--text); color: #05060a; border: none; border-radius: 10px;
          padding: 0 16px; font-weight: 850; font-size: 13px; cursor: pointer;
        }
        .status-box {
          padding: 12px 14px; border-radius: 10px; font-size: 12.5px;
          background: rgba(255, 255, 255, 0.03); border: 1px solid var(--border);
          color: var(--muted); min-height: 54px;
        }
        .status-ok { color: var(--ok); border-color: rgba(52, 211, 153, 0.35); background: rgba(52, 211, 153, 0.08); }
        .status-warn { color: var(--warn); border-color: rgba(251, 191, 36, 0.35); background: rgba(251, 191, 36, 0.08); }

        .section-heading {
          display: flex; justify-content: space-between; align-items: center;
          margin: 26px 0 14px;
        }
        .section-heading h2 { font-size: 18px; font-weight: 850; }
        .section-heading span { font-size: 12.5px; color: var(--muted); }

        .grid-4 {
          display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px;
          margin-bottom: 28px;
        }
        .sec-card {
          padding: 16px; border-radius: 14px;
          background: var(--surface); border: 1px solid var(--border);
          transition: border-color 0.15s ease, transform 0.15s ease;
        }
        .sec-card:hover { border-color: var(--border-hi); transform: translateY(-2px); }
        .sec-num { font-size: 11px; font-weight: 800; color: var(--cyan); text-transform: uppercase; letter-spacing: 0.8px; }
        .sec-title { font-size: 14.5px; font-weight: 800; margin: 5px 0; }
        .sec-desc { font-size: 12px; color: var(--muted); }

        .pricing-box {
          display: grid; grid-template-columns: 1.2fr 0.8fr; gap: 20px; align-items: center;
          padding: 24px 28px; border-radius: 18px;
          background: linear-gradient(135deg, rgba(99, 102, 241, 0.14), rgba(15, 19, 32, 0.92));
          border: 1px solid var(--border-hi);
          margin-bottom: 28px;
        }
        .price-tag { font-size: 32px; font-weight: 900; color: var(--ok); }
        .perk-list { list-style: none; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; margin-top: 12px; font-size: 13px; color: #cbd5e1; }

        .footer {
          display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px;
          padding: 16px 20px; border-radius: 14px;
          background: var(--surface); border: 1px solid var(--border); font-size: 12.5px; color: var(--muted);
        }
        .footer a { color: var(--text); text-decoration: none; font-weight: 700; }

        @media (max-width: 960px) {
          .hero, .pricing-box { grid-template-columns: 1fr; }
          .grid-4 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
        }
        @media (max-width: 560px) {
          .grid-4, .perk-list { grid-template-columns: 1fr; }
          .hero h1 { font-size: 27px; }
        }
      </style>
    </head>
    <body>
      <div class="wrap">
        <nav class="nav">
          <a href="/" class="nav-brand">
            <div class="nav-logo">
              <img src="/wak_logo.png" alt="WAK" onerror="this.style.display='none'" />
            </div>
            <div>
              <div style="font-weight:850;font-size:15px;">wakleaksoptimizer</div>
              <div style="font-size:11.5px;color:#94a3b8;">Release v2.3.7</div>
            </div>
          </a>
          <div class="nav-links">
            <a href="#catalog" class="nav-btn">152 Tweaks</a>
            <a href="#pricing" class="nav-btn">Storefront</a>
            <a href="${escapeHtml(DISCORD_INVITE)}" target="_blank" rel="noopener" class="nav-btn">Discord Support</a>
            <a href="/admin" class="nav-btn primary">Admin Login</a>
          </div>
        </nav>

        <section class="hero">
          <div class="hero-main">
            <div class="eyebrow">Fast Delivery ● Coded By WAK</div>
            <h1>Competitive Windows Tuning Across 152 Optimizations</h1>
            <p>
              Engineered for Valorant, Roblox, and FiveM with anti-cheat-safe profiles, live game auto-focus,
              1:1 raw input curves, and full one-click JSON rollback snapshots.
            </p>
            <div class="hero-cta">
              <a href="${escapeHtml(DISCORD_INVITE)}" target="_blank" rel="noopener" class="cta-btn cta-primary">
                Purchase Key (${escapeHtml(formatPeso(KEY_PRICE))})
              </a>
              <a href="#catalog" class="cta-btn cta-ghost">Explore 8 Sections</a>
              <span style="font-size:12.5px;color:#34d399;font-weight:700;">● ${availableCount} key(s) in stock</span>
            </div>
          </div>

          <div class="checker-card">
            <h2>License Key Status Checker</h2>
            <p>Verify whether a <code>WAK-XXXX-XXXX</code> key is available or already bound to a PC.</p>
            <form onsubmit="checkKeyPublic(event)" class="input-row">
              <input type="text" id="publicKeyInput" class="key-box" placeholder="WAK-XXXX-XXXX" maxlength="13" required />
              <button type="submit" class="check-btn">Check</button>
            </form>
            <div id="publicKeyResult" class="status-box">
              Enter a license key above to inspect its activation status.
            </div>
          </div>
        </section>

        <div id="catalog" class="section-heading">
          <h2>Included Optimization Modules (152 Total Tweaks)</h2>
          <span>All tweaks default to OFF until you enable them</span>
        </div>

        <section class="grid-4">
          <div class="sec-card">
            <div class="sec-num">Section 01 • 20 Tweaks</div>
            <div class="sec-title">CPU, GPU & System</div>
            <div class="sec-desc">Core unparking, boost states, HAGS, MPO tuning, and NTFS metadata tweaks.</div>
          </div>
          <div class="sec-card">
            <div class="sec-num">Section 02 • 20 Tweaks</div>
            <div class="sec-title">Mouse, KBD & Latency</div>
            <div class="sec-desc">1:1 raw pointer curves, queue depths, USB suspend removal, and MMCSS priority.</div>
          </div>
          <div class="sec-card">
            <div class="sec-num">Section 03 • 20 Tweaks</div>
            <div class="sec-title">Privacy & Cleaners</div>
            <div class="sec-desc">Telemetry controls, temp/prefetch/shader cache purges, and smooth UI transitions.</div>
          </div>
          <div class="sec-card">
            <div class="sec-num">Section 04 • 20 Tweaks</div>
            <div class="sec-title">Networking & Add-ons</div>
            <div class="sec-desc">TCP stack tuning, Nagle/P2P controls, and background launcher trimming.</div>
          </div>
          <div class="sec-card">
            <div class="sec-num">Section 05 • 20 Tweaks</div>
            <div class="sec-title">Aggressive Opt-Ins</div>
            <div class="sec-desc">Optional deeper overrides backed by full JSON rollback snapshots.</div>
          </div>
          <div class="sec-card">
            <div class="sec-num">Section 06 • 20 Tweaks</div>
            <div class="sec-title">Valorant</div>
            <div class="sec-desc">Vanguard-safe input, MMCSS, NIC ACK, and shader preservation tweaks.</div>
          </div>
          <div class="sec-card">
            <div class="sec-num">Section 07 • 16 Tweaks</div>
            <div class="sec-title">Roblox</div>
            <div class="sec-desc">Frame pacing, foreground priority, raw input, and clean cache tuning.</div>
          </div>
          <div class="sec-card">
            <div class="sec-num">Section 08 • 16 Tweaks</div>
            <div class="sec-title">FiveM</div>
            <div class="sec-desc">Executive paging, Core 0 isolation, TDR stability, and asset cache protection.</div>
          </div>
        </section>

        <section id="pricing" class="pricing-box">
          <div>
            <div class="eyebrow" style="margin-bottom:8px;">Lifetime Single-PC License</div>
            <h2 style="font-size:22px;font-weight:850;margin-bottom:6px;">wakleaksoptimizer Pro Access</h2>
            <p style="font-size:13.5px;color:#cbd5e1;">
              One-time payment per PC. Includes all 152 optimizations, live game auto-focus, one-click JSON rollback,
              and lifetime updates via Discord.
            </p>
            <ul class="perk-list">
              <li>✓ 152 System & Game Tweaks</li>
              <li>✓ Live Game Focus (VAL / RBX / FiveM)</li>
              <li>✓ One-Click JSON Rollback</li>
              <li>✓ Dedicated Discord Ticket Delivery</li>
            </ul>
          </div>
          <div style="text-align:right;">
            <div style="font-size:12px;color:#94a3b8;text-transform:uppercase;font-weight:700;">Lifetime License</div>
            <div class="price-tag">${escapeHtml(formatPeso(KEY_PRICE))}</div>
            <div style="font-size:12px;color:#94a3b8;margin-bottom:14px;">Instant activation after purchase</div>
            <a href="${escapeHtml(DISCORD_INVITE)}" target="_blank" rel="noopener" class="cta-btn cta-primary" style="width:100%;justify-content:center;">
              Buy Key on Discord
            </a>
          </div>
        </section>

        <footer class="footer">
          <div>wakleaksoptimizer Storefront & License Portal</div>
          <div><a href="/admin"></a><a href="${escapeHtml(DISCORD_INVITE)}" target="_blank" rel="noopener">Discord</a></div>
        </footer>
      </div>

      <script>
        async function checkKeyPublic(e) {
          e.preventDefault();
          const input = document.getElementById("publicKeyInput");
          const box = document.getElementById("publicKeyResult");
          const key = (input.value || "").trim().toUpperCase();
          if (!key) return;
          box.className = "status-box";
          box.textContent = "Checking key status...";
          try {
            const resp = await fetch("/api/key-status?key=" + encodeURIComponent(key));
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
              box.innerHTML = "<strong>ACTIVE / BOUND</strong> — Locked to PC <code>" + (data.pc_name || "UNKNOWN") + "</code> (" + (data.hwid || "HWID") + ").";
            }
          } catch (_) {
            box.className = "status-box status-warn";
            box.textContent = "Could not query key status.";
          }
        }
      </script>
    </body>
    </html>
  `);
});

// Public key lookup endpoint for storefront status checker
app.get("/api/key-status", (req, res) => {
  const cleanKey = String(req.query.key || "").trim().toUpperCase();
  if (!cleanKey) {
    return res.status(400).json({ found: false, message: "Please enter a key." });
  }
  const db = loadDb();
  const rec = db.keys[cleanKey];
  if (!rec) {
    return res.json({ found: false, message: `Key ${cleanKey} was not found.` });
  }
  return res.json({
    found: true,
    key: rec.key,
    status: rec.status,
    pc_name: rec.pc_name || null,
    hwid: rec.hwid || null,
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
    appendAuditEvent("MULTI_KEY_BLOCKED", `PC already bound to ${existingHwidKey}; tried ${cleanKey}`, cleanKey, cleanHwid);
    return res.json({
      allowed: false,
      message: `This PC is already bound to ${existingHwidKey}.`,
    });
  }

  if (record.status === "used" && record.hwid !== cleanHwid) {
    appendAuditEvent("KEY_SHARE_BLOCKED", `Key already bound to ${record.hwid}; rejected ${cleanHwid}`, cleanKey, cleanHwid);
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
    saveDb(db);
    appendAuditEvent("DB_RESTORED", `Merged ${Object.keys(incoming.keys).length} key(s) from JSON backup`);
  } catch (err) {
    appendAuditEvent("DB_RESTORE_FAILED", `Invalid backup JSON: ${err.message}`);
  }
  res.redirect("/admin");
});

// 3. PASSWORD-PROTECTED ADMIN DASHBOARD UI (PHP / PESO)
app.get("/admin", requireAdmin, (req, res) => {
  const db = loadDb();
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
      return `
        <tr data-status="${escapeHtml(k.status)}" data-search="${escapeHtml(
          `${k.key} ${k.pc_name || ""} ${k.hwid || ""} ${k.note || ""}`.toLowerCase()
        )}">
          <td>
            <div class="key-cell">
              <span class="key-code">${escapeHtml(k.key)}</span>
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
          <td class="mono">${escapeHtml(k.hwid || "-")}</td>
          <td class="mono">${escapeHtml(formatDateShort(k.bound_at))}</td>
          <td class="mono">${escapeHtml(formatDateShort(k.last_seen))}</td>
          <td>
            <div class="row-actions">
              <form method="POST" action="/admin/reset">
                <input type="hidden" name="key" value="${escapeHtml(k.key)}" />
                <button type="submit" class="btn-secondary">Reset HWID</button>
              </form>
              <form method="POST" action="/admin/delete" onsubmit="return confirm('Delete key ${escapeHtml(k.key)}?');">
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
              ${ev.key ? `<code class="audit-code">${escapeHtml(ev.key)}</code>` : ""}
              <span class="audit-detail">${escapeHtml(ev.detail)}</span>
            </div>
            <span class="mono" style="font-size:11px;color:#94a3b8;">${escapeHtml(formatDateShort(ev.timestamp))}</span>
          </div>`
        )
        .join("")
    : `<div style="color:#94a3b8;font-size:12.5px;">No activation or security events recorded yet.</div>`;

  res.send(`
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1.0" />
      <title>WakLeaks — License & Revenue Control (₱)</title>
      <style>
        :root {
          --bg: #06070b;
          --panel: rgba(16, 19, 28, 0.88);
          --card: rgba(22, 26, 38, 0.9);
          --border: rgba(255, 255, 255, 0.09);
          --border-hi: rgba(129, 140, 248, 0.45);
          --text: #f8fafc;
          --muted: #94a3b8;
          --accent: #6366f1;
          --accent-2: #22d3ee;
          --ok: #34d399;
          --warn: #fbbf24;
          --err: #f87171;
        }
        * { box-sizing: border-box; margin: 0; padding: 0; font-family: 'Segoe UI', Inter, system-ui, sans-serif; }
        body {
          min-height: 100vh;
          background:
            radial-gradient(circle at 15% 10%, rgba(99, 102, 241, 0.16), transparent 40%),
            radial-gradient(circle at 85% 15%, rgba(34, 211, 238, 0.12), transparent 38%),
            var(--bg);
          color: var(--text);
          padding: 28px;
        }
        .container { max-width: 1320px; margin: 0 auto; }

        .topbar {
          display: flex;
          flex-wrap: wrap;
          justify-content: space-between;
          align-items: center;
          gap: 16px;
          padding: 18px 22px;
          border-radius: 16px;
          background: var(--panel);
          border: 1px solid var(--border);
          backdrop-filter: blur(12px);
          margin-bottom: 20px;
        }
        .brand { display: flex; align-items: center; gap: 14px; }
        .logo-wrap {
          width: 48px; height: 48px; border-radius: 12px;
          background: rgba(99, 102, 241, 0.14);
          border: 1px solid var(--border-hi);
          display: flex; align-items: center; justify-content: center;
          overflow: hidden;
        }
        .logo-wrap img { width: 100%; height: 100%; object-fit: cover; display: block; }
        .logo-fallback {
          display: none; font-weight: 900; font-size: 14px; letter-spacing: 0.5px; color: #a5b4fc;
        }
        .brand h1 { font-size: 19px; font-weight: 800; letter-spacing: -0.2px; }
        .brand p { font-size: 12.5px; color: var(--muted); margin-top: 2px; }

        .pill-group { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
        .pill {
          padding: 7px 12px; border-radius: 999px; font-size: 12px; font-weight: 700;
          background: rgba(52, 211, 153, 0.12); color: var(--ok);
          border: 1px solid rgba(52, 211, 153, 0.28);
          text-decoration: none;
        }
        .pill-warn {
          background: rgba(251, 191, 36, 0.14); color: var(--warn);
          border: 1px solid rgba(251, 191, 36, 0.35);
        }
        .pill-muted {
          background: rgba(255, 255, 255, 0.05); color: var(--muted); border-color: var(--border);
        }
        .pill-link:hover { color: var(--text); border-color: var(--border-hi); }

        .stats-grid {
          display: grid;
          grid-template-columns: repeat(4, minmax(0, 1fr));
          gap: 14px;
          margin-bottom: 20px;
        }
        .stat-card {
          padding: 18px 20px;
          border-radius: 14px;
          background: var(--card);
          border: 1px solid var(--border);
        }
        .stat-label { font-size: 11.5px; text-transform: uppercase; letter-spacing: 0.8px; color: var(--muted); font-weight: 700; }
        .stat-value { font-size: 26px; font-weight: 850; margin-top: 6px; letter-spacing: -0.4px; }
        .stat-sub { font-size: 12px; color: var(--muted); margin-top: 4px; }
        .val-green { color: var(--ok); }
        .val-cyan { color: var(--accent-2); }
        .val-amber { color: var(--warn); }

        .controls-bar {
          display: flex;
          flex-wrap: wrap;
          justify-content: space-between;
          align-items: center;
          gap: 14px;
          padding: 16px 20px;
          border-radius: 14px;
          background: var(--panel);
          border: 1px solid var(--border);
          margin-bottom: 18px;
        }
        .gen-form { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
        select, input[type="text"], input[type="number"], textarea {
          background: #0b0d14;
          border: 1px solid var(--border);
          color: var(--text);
          padding: 9px 12px;
          border-radius: 8px;
          font-size: 13px;
          outline: none;
        }
        select:focus, input:focus, textarea:focus { border-color: var(--border-hi); }

        button {
          border: none; border-radius: 8px; padding: 9px 15px;
          font-size: 12.5px; font-weight: 750; cursor: pointer;
          transition: transform 0.1s ease, opacity 0.15s ease;
        }
        button:active { transform: scale(0.98); }
        .btn-primary {
          background: linear-gradient(135deg, var(--accent), #4f46e5);
          color: #fff;
        }
        .btn-primary:hover { opacity: 0.92; }
        .btn-secondary {
          background: rgba(255, 255, 255, 0.08); color: var(--text); border: 1px solid var(--border);
        }
        .btn-secondary:hover { background: rgba(255, 255, 255, 0.14); }
        .btn-danger {
          background: rgba(248, 113, 113, 0.14); color: var(--err); border: 1px solid rgba(248, 113, 113, 0.3);
        }
        .btn-danger:hover { background: rgba(248, 113, 113, 0.24); }
        .btn-ghost {
          background: rgba(255, 255, 255, 0.06); color: #cbd5e1; padding: 4px 8px; font-size: 11px;
        }

        .filter-group { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }

        .table-wrap {
          border-radius: 14px;
          background: var(--panel);
          border: 1px solid var(--border);
          overflow-x: auto;
          margin-bottom: 20px;
        }
        table { width: 100%; border-collapse: collapse; }
        th, td {
          padding: 12px 14px;
          text-align: left;
          border-bottom: 1px solid var(--border);
          font-size: 12.5px;
          vertical-align: middle;
        }
        th {
          background: rgba(255, 255, 255, 0.03);
          color: var(--muted);
          font-size: 11px;
          text-transform: uppercase;
          letter-spacing: 0.7px;
          font-weight: 750;
        }
        tr:hover td { background: rgba(255, 255, 255, 0.025); }
        tr:last-child td { border-bottom: none; }

        .key-cell { display: flex; align-items: center; gap: 8px; }
        .key-code { font-family: 'Consolas', monospace; font-weight: 800; font-size: 13px; color: #e0e7ff; }
        .key-note { font-size: 11px; color: var(--muted); margin-top: 3px; }
        .mono { font-family: 'Consolas', monospace; font-size: 11.5px; color: #cbd5e1; }

        .badge {
          display: inline-block; padding: 4px 9px; border-radius: 999px;
          font-size: 10.5px; font-weight: 800; letter-spacing: 0.4px;
        }
        .badge-used { background: rgba(248, 113, 113, 0.14); color: var(--err); border: 1px solid rgba(248, 113, 113, 0.3); }
        .badge-unused { background: rgba(52, 211, 153, 0.14); color: var(--ok); border: 1px solid rgba(52, 211, 153, 0.3); }
        .row-actions { display: flex; gap: 6px; }

        .audit-card {
          padding: 18px 20px;
          border-radius: 14px;
          background: var(--panel);
          border: 1px solid var(--border);
          margin-bottom: 18px;
        }
        .audit-title { font-size: 14px; font-weight: 800; margin-bottom: 12px; }
        .audit-item {
          display: flex; justify-content: space-between; align-items: center; gap: 12px;
          padding: 9px 0; border-bottom: 1px solid var(--border); font-size: 12.5px;
        }
        .audit-item:last-child { border-bottom: none; }
        .audit-type {
          font-size: 10.5px; font-weight: 800; padding: 2px 8px; border-radius: 6px;
          background: rgba(99, 102, 241, 0.16); color: #c7d2fe; margin-right: 8px;
        }
        .audit-code { font-family: 'Consolas', monospace; color: var(--accent-2); margin-right: 8px; }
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
              <h1>WakLeaks Optimizer — License & Revenue Admin</h1>
              <p>1 Key = 1 PC HWID enforcement • Live activation & seat management (PHP ₱)</p>
            </div>
          </div>
          <div class="pill-group">
            ${storageNotice}
            <a href="/" class="pill pill-muted pill-link">Storefront</a>
            <a href="/admin/backup.json" class="pill pill-muted pill-link">Backup JSON</a>
            <a href="/admin/export.csv" class="pill pill-muted pill-link">Export CSV</a>
            <a href="/admin/logout" class="pill pill-muted pill-link">Log Out</a>
          </div>
        </header>

        <section class="stats-grid">
          <div class="stat-card">
            <div class="stat-label">Realized Revenue (Bound)</div>
            <div class="stat-value val-green">${escapeHtml(formatPeso(realizedRevenue))}</div>
            <div class="stat-sub">${usedKeys} activated PC seat(s) • ${conversionRate}% claim rate</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Unsold / Ready Inventory</div>
            <div class="stat-value val-cyan">${escapeHtml(formatPeso(pipelineRevenue))}</div>
            <div class="stat-sub">${unusedKeys} unused key(s) ready to sell</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Active Bound PCs</div>
            <div class="stat-value">${usedKeys}</div>
            <div class="stat-sub">Locked by hardware ID</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Total Keys Issued</div>
            <div class="stat-value val-amber">${totalKeys}</div>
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
              ${rows || `<tr><td colspan="8" style="text-align:center;color:#94a3b8;padding:24px;">No license keys generated yet. Click <b>Generate Keys</b> above to create your first key.</td></tr>`}
            </tbody>
          </table>
        </div>

        <section class="audit-card">
          <div class="audit-title">Restore / Merge Keys from Backup JSON</div>
          <form method="POST" action="/admin/restore" style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;">
            <input type="text" name="backup_json" placeholder='Paste contents of wakleaks_licenses_backup.json here to restore keys...' style="flex:1;min-width:260px;" required />
            <button type="submit" class="btn-secondary">Restore & Merge JSON</button>
          </form>
        </section>

        <section class="audit-card">
          <div class="audit-title">Recent Security & Activation Audit Trail</div>
          ${auditItemsHtml}
        </section>
      </div>

      <script>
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
  appendAuditEvent("KEYS_GENERATED", `Generated ${count} key(s)${note ? ` [${note}]` : ""}: ${createdKeys.join(", ")}`);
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

const port = process.env.PORT || 3000;
initPersistence()
  .catch((err) => console.error("Persistence init warning:", err.message))
  .finally(() => {
    app.listen(port, () =>
      console.log(`License server running on port ${port} (${lastSyncStatus})`)
    );
  });
