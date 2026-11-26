const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const DB_PATH = path.join(__dirname, "licenses.json");
const AUDIT_LOG_PATH = path.join(__dirname, "audit_events.json");
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "change-this-admin-pass";
const KEY_PRICE = Number(process.env.KEY_PRICE || 500);
const CURRENCY = process.env.CURRENCY || "₱";
const DISCORD_INVITE = process.env.DISCORD_INVITE || "https://discord.gg/wakleaks";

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

function loadDb() {
  if (!fs.existsSync(DB_PATH)) {
    return { keys: {}, hwids: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(DB_PATH, "utf8"));
    return {
      keys: parsed && typeof parsed.keys === "object" ? parsed.keys : {},
      hwids: parsed && typeof parsed.hwids === "object" ? parsed.hwids : {},
    };
  } catch (_) {
    return { keys: {}, hwids: {} };
  }
}

function saveDb(db) {
  fs.writeFileSync(DB_PATH, JSON.stringify(db, null, 2), "utf8");
}

function loadAuditLog() {
  if (!fs.existsSync(AUDIT_LOG_PATH)) {
    return [];
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(AUDIT_LOG_PATH, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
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
  fs.writeFileSync(AUDIT_LOG_PATH, JSON.stringify(events.slice(0, 150), null, 2), "utf8");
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

function isAuthorizedAdmin(req) {
  const auth = req.headers.authorization || "";
  const token = auth.split(" ")[1] || "";
  const decoded = Buffer.from(token, "base64").toString("utf8");
  const pass = decoded.split(":")[1];
  return pass === ADMIN_PASSWORD;
}

function requireAdmin(req, res, next) {
  if (isAuthorizedAdmin(req)) return next();
  res.setHeader("WWW-Authenticate", 'Basic realm="WakLeaks Admin"');
  return res.status(401).send("Admin authentication required.");
}

// Public Storefront / Landing Page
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
      <title>wakleaksoptimizer — 100 System Optimizations</title>
      <style>
        :root {
          --bg: #05060a;
          --surface: rgba(13, 16, 26, 0.78);
          --card: rgba(18, 22, 35, 0.85);
          --border: rgba(255, 255, 255, 0.09);
          --border-hi: rgba(129, 140, 248, 0.42);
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
            radial-gradient(circle at 12% 12%, rgba(99, 102, 241, 0.18), transparent 42%),
            radial-gradient(circle at 88% 18%, rgba(34, 211, 238, 0.13), transparent 40%),
            var(--bg);
          color: var(--text);
          line-height: 1.5;
        }
        .wrap { max-width: 1180px; margin: 0 auto; padding: 24px; }

        .nav {
          display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 16px;
          padding: 14px 20px; border-radius: 16px;
          background: var(--surface); border: 1px solid var(--border); backdrop-filter: blur(14px);
          margin-bottom: 34px;
        }
        .nav-brand { display: flex; align-items: center; gap: 12px; text-decoration: none; color: var(--text); }
        .nav-logo {
          width: 40px; height: 40px; border-radius: 10px;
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
          display: grid; grid-template-columns: 1.35fr 0.95fr; gap: 24px; align-items: stretch;
          margin-bottom: 34px;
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
        .hero h1 { font-size: 36px; font-weight: 850; letter-spacing: -0.6px; line-height: 1.15; margin-bottom: 12px; }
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

        .grid-5 {
          display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 12px;
          margin-bottom: 34px;
        }
        .sec-card {
          padding: 16px; border-radius: 14px;
          background: var(--surface); border: 1px solid var(--border);
        }
        .sec-num { font-size: 11px; font-weight: 800; color: var(--cyan); text-transform: uppercase; letter-spacing: 0.8px; }
        .sec-title { font-size: 14px; font-weight: 800; margin: 5px 0; }
        .sec-desc { font-size: 12px; color: var(--muted); }

        .footer {
          display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px;
          padding: 16px 20px; border-radius: 14px;
          background: var(--surface); border: 1px solid var(--border); font-size: 12.5px; color: var(--muted);
        }
        .footer a { color: var(--text); text-decoration: none; font-weight: 700; }

        @media (max-width: 960px) {
          .hero { grid-template-columns: 1fr; }
          .grid-5 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
        }
        @media (max-width: 560px) {
          .grid-5 { grid-template-columns: 1fr; }
          .hero h1 { font-size: 28px; }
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
              <div style="font-size:11.5px;color:#94a3b8;">Release v2.3.6 • 100 Tweaks</div>
            </div>
          </a>
          <div class="nav-links">
            <a href="#sections" class="nav-btn">100 Tweaks</a>
            <a href="${escapeHtml(DISCORD_INVITE)}" target="_blank" rel="noopener" class="nav-btn">Discord Support</a>
            <a href="/admin" class="nav-btn primary">Admin Dashboard</a>
          </div>
        </nav>

        <section class="hero">
          <div class="hero-main">
            <div class="eyebrow">● HWID Bound • 1 Key = 1 PC • Instant JSON Rollback</div>
            <h1>Precision Windows Tuning Across 100 Optimizations</h1>
            <p>
              Built for low-latency gaming, responsive input, clean system caches, and tuned network stacks.
              Every run captures a rollback JSON backup so you can revert settings anytime.
            </p>
            <div class="hero-cta">
              <a href="${escapeHtml(DISCORD_INVITE)}" target="_blank" rel="noopener" class="cta-btn cta-primary">
                Get License Key (${escapeHtml(formatPeso(KEY_PRICE))})
              </a>
              <a href="/admin" class="cta-btn cta-ghost">Open Admin Portal</a>
              <span style="font-size:12.5px;color:#34d399;font-weight:700;">${availableCount} key(s) ready in stock</span>
            </div>
          </div>

          <div class="checker-card">
            <h2>License Key Status Checker</h2>
            <p>Check whether a <code>WAK-XXXX-XXXX</code> key is unused or bound to a PC HWID.</p>
            <form onsubmit="checkKeyPublic(event)" class="input-row">
              <input type="text" id="publicKeyInput" class="key-box" placeholder="WAK-XXXX-XXXX" maxlength="13" required />
              <button type="submit" class="check-btn">Check</button>
            </form>
            <div id="publicKeyResult" class="status-box">
              Enter a license key above to inspect its activation status.
            </div>
          </div>
        </section>

        <section id="sections" class="grid-5">
          <div class="sec-card">
            <div class="sec-num">Section 01 • 20 Tweaks</div>
            <div class="sec-title">CPU, GPU & System</div>
            <div class="sec-desc">Core unparking, boost states, HAGS, MPO tuning, and NTFS metadata tweaks.</div>
          </div>
          <div class="sec-card">
            <div class="sec-num">Section 02 • 20 Tweaks</div>
            <div class="sec-title">Input & Latency</div>
            <div class="sec-desc">1:1 raw mouse curves, queue depths, USB power management, and MMCSS priority.</div>
          </div>
          <div class="sec-card">
            <div class="sec-num">Section 03 • 20 Tweaks</div>
            <div class="sec-title">Privacy & Cleaners</div>
            <div class="sec-desc">Telemetry controls, temp/prefetch/shader cache purges, and UI smoothness.</div>
          </div>
          <div class="sec-card">
            <div class="sec-num">Section 04 • 20 Tweaks</div>
            <div class="sec-title">Network & Apps</div>
            <div class="sec-desc">TCP stack tuning, Nagle/P2P controls, and background app trimming.</div>
          </div>
          <div class="sec-card">
            <div class="sec-num">Section 05 • 20 Tweaks</div>
            <div class="sec-title">Aggressive Opt-Ins</div>
            <div class="sec-desc">Optional deeper overrides with full rollback snapshot support.</div>
          </div>
        </section>

        <footer class="footer">
          <div>wakleaksoptimizer License & Control Server</div>
          <div><a href="/admin">Admin Dashboard</a> • <a href="${escapeHtml(DISCORD_INVITE)}" target="_blank" rel="noopener">Discord</a></div>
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

// 1. CLIENT ENDPOINT (Called by Python Optimizer: check, bind, verify)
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

// CSV export for admin accounting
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

// 2. PROFITABLE ADMIN DASHBOARD UI (PHP / PESO)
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
        select, input[type="text"], input[type="number"] {
          background: #0b0d14;
          border: 1px solid var(--border);
          color: var(--text);
          padding: 9px 12px;
          border-radius: 8px;
          font-size: 13px;
          outline: none;
        }
        select:focus, input:focus { border-color: var(--border-hi); }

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
            <span class="pill">● Server Online</span>
            <a href="/" class="pill pill-muted pill-link">Storefront</a>
            <a href="/admin/export.csv" class="pill pill-muted pill-link">Export CSV</a>
            <span class="pill pill-muted">Default Price: ${escapeHtml(formatPeso(KEY_PRICE))}</span>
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
            <div class="stat-sub">Stored in licenses.json</div>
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

// 3. ADMIN ACTIONS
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
app.listen(port, () => console.log(`License server running on port ${port}`));