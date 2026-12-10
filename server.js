/**
 * ICENT CRESTE™ — V44 Backend Foundation
 * Node.js + Express + SQLite3
 *
 * IMPORTANT:
 * - This backend does not claim Gmail is connected.
 * - Gmail OAuth and message routing are intentionally disabled until Google
 *   Cloud OAuth credentials and the approved workflow are configured.
 * - The current uploaded HTML still uses its LocalStorage demo adapter.
 *   Frontend-to-API integration is a separate next step.
 */

require("dotenv").config();

const path = require("path");
const fs = require("fs");
const express = require("express");
const helmet = require("helmet");
const cors = require("cors");
const rateLimit = require("express-rate-limit");
const sqlite3 = require("sqlite3").verbose();

const app = express();
const PORT = Number(process.env.PORT || 3000);
const API_PREFIX = "/api/v1";

const dbPath = path.resolve(
  __dirname,
  process.env.DB_PATH || "./data/app.sqlite"
);
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

const db = new sqlite3.Database(dbPath, (err) => {
  if (err) {
    console.error("❌ SQLite connection error:", err.message);
  } else {
    console.log("✅ Connected to SQLite database:", dbPath);
  }
});

// Helper functions so SQLite works cleanly with async/await
function dbRun(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      if (err) reject(err);
      else resolve({ lastID: this.lastID, changes: this.changes });
    });
  });
}

function dbGet(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => {
      if (err) reject(err);
      else resolve(row);
    });
  });
}

function dbAll(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      if (err) reject(err);
      else resolve(rows);
    });
  });
}

const allowedOrigins = (process.env.CORS_ORIGIN || "")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);

app.disable("x-powered-by");
app.use(
  helmet({
    // The existing HTML uses inline scripts and Tailwind CDN.
    // Tighten CSP after moving inline JS/CSS into separate files.
    contentSecurityPolicy: false,
  })
);
app.use(
  cors({
    origin(origin, callback) {
      if (
        !origin ||
        allowedOrigins.length === 0 ||
        allowedOrigins.includes(origin)
      ) {
        return callback(null, true);
      }
      return callback(new Error("Origin is not allowed by CORS."));
    },
  })
);
app.use(express.json({ limit: "1mb" }));
app.use(
  `${API_PREFIX}/`,
  rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 300,
    standardHeaders: "draft-7",
    legacyHeaders: false,
  })
);

function requireDatabase(req, res, next) {
  if (!db) {
    return res.status(503).json({
      ok: false,
      code: "DATABASE_NOT_CONFIGURED",
      message: "SQLite database is not initialized.",
    });
  }
  next();
}

function requireAdminApiKey(req, res, next) {
  const configuredKey = process.env.ADMIN_API_KEY;
  const suppliedKey = req.get("x-icent-admin-key");

  if (!configuredKey || configuredKey === "CHANGE_THIS_TO_A_LONG_RANDOM_SECRET") {
    return res.status(503).json({
      ok: false,
      code: "ADMIN_API_KEY_NOT_CONFIGURED",
      message:
        "Set a private ADMIN_API_KEY in .env before enabling admin API writes.",
    });
  }

  if (!suppliedKey || suppliedKey !== configuredKey) {
    return res.status(401).json({
      ok: false,
      code: "UNAUTHORIZED",
      message: "Valid administrator API authentication is required.",
    });
  }

  next();
}

async function initializeDatabase() {
  await dbRun(`
    CREATE TABLE IF NOT EXISTS icent_creste_44 (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      description TEXT,
      status TEXT DEFAULT 'pending',
      created_at TEXT NOT NULL
    );
  `);

  await dbRun(`
    CREATE TABLE IF NOT EXISTS icent_tsk_ic_emp_mappings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      mapping_code TEXT UNIQUE,
      tsk_id TEXT NOT NULL,
      ic_code TEXT NOT NULL CHECK (ic_code IN ('IC1', 'IC2', 'IC3')),
      emp_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'Active'
        CHECK (status IN ('Active', 'Disabled')),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (tsk_id, ic_code)
    );
  `);

  await dbRun(`
    CREATE INDEX IF NOT EXISTS idx_icent_mapping_emp
    ON icent_tsk_ic_emp_mappings (emp_id);
  `);

  console.log("[DB] SQLite schema ready.");
}

// Basic status endpoint — safe to expose; does not reveal secrets.
app.get(`${API_PREFIX}/health`, async (req, res) => {
  let database = "error";

  try {
    await dbGet("SELECT 1 AS ok");
    database = "connected";
  } catch {
    database = "error";
  }

  res.json({
    ok: true,
    application: "ICENT CRESTE V44",
    backend: "Node.js + Express + SQLite3",
    database,
    gmail: "not_connected",
    timestamp: new Date().toISOString(),
  });
});

// Only non-secret public configuration belongs here.
app.get(`${API_PREFIX}/config/public`, (req, res) => {
  res.json({
    ok: true,
    centralEmail: process.env.CENTRAL_GMAIL || "icentcreste@gmail.com",
    assistantEmail: process.env.ASSISTANT_GMAIL || "srameesone@gmail.com",
    icMailboxes: {
      IC1: process.env.IC1_GMAIL || "ictask1@gmail.com",
      IC2: process.env.IC2_GMAIL || "ictask2@gmail.com",
      IC3: process.env.IC3_GMAIL || "ictask3@gmail.com",
    },
    integrations: {
      gmail: "not_connected",
      database: db ? "configured" : "not_configured",
    },
  });
});

// Read all items from icent_creste_44
app.get(`${API_PREFIX}/items`, requireDatabase, async (req, res, next) => {
  try {
    const rows = await dbAll(
      "SELECT id, title, description, status, created_at FROM icent_creste_44 ORDER BY id DESC"
    );
    res.json({ ok: true, items: rows });
  } catch (error) {
    next(error);
  }
});

// Create a new item in icent_creste_44
app.post(`${API_PREFIX}/items`, requireDatabase, async (req, res, next) => {
  try {
    const { title, description, status } = req.body || {};
    if (!title || typeof title !== "string" || !title.trim()) {
      return res.status(400).json({ ok: false, message: "Title is required." });
    }

    const cleanTitle = title.trim();
    const cleanDescription = typeof description === "string" ? description.trim() : "";
    const cleanStatus = typeof status === "string" && status.trim() ? status.trim() : "pending";
    const createdAt = new Date().toISOString();

    const result = await dbRun(
      `INSERT INTO icent_creste_44 (title, description, status, created_at)
       VALUES (?, ?, ?, ?)`,
      [cleanTitle, cleanDescription, cleanStatus, createdAt]
    );

    res.status(201).json({
      ok: true,
      item: {
        id: result.lastID,
        title: cleanTitle,
        description: cleanDescription,
        status: cleanStatus,
        created_at: createdAt,
      },
    });
  } catch (error) {
    next(error);
  }
});

// Read-only mapping list.
app.get(`${API_PREFIX}/mappings`, requireDatabase, async (req, res, next) => {
  try {
    const rows = await dbAll(
      `SELECT id, mapping_code, tsk_id, ic_code, emp_id, status,
              created_at, updated_at
       FROM icent_tsk_ic_emp_mappings
       ORDER BY tsk_id, ic_code`
    );
    res.json({ ok: true, mappings: rows });
  } catch (error) {
    next(error);
  }
});

// Admin-only create or reassign. UNIQUE(tsk_id, ic_code) prevents duplicates.
app.post(
  `${API_PREFIX}/mappings`,
  requireDatabase,
  requireAdminApiKey,
  async (req, res, next) => {
    try {
      const { tskId, ic, empId, replaceExisting = true } = req.body || {};

      if (
        typeof tskId !== "string" ||
        !/^TSK\s?[A-Z0-9-]+$/i.test(tskId.trim()) ||
        !["IC1", "IC2", "IC3"].includes(ic) ||
        typeof empId !== "string" ||
        !/^EMP\s?[A-Z0-9-]+$/i.test(empId.trim())
      ) {
        return res.status(400).json({
          ok: false,
          code: "INVALID_MAPPING",
          message: "Provide valid tskId, ic (IC1/IC2/IC3), and empId.",
        });
      }

      const normalizedTsk = tskId.trim().toUpperCase();
      const normalizedEmp = empId.trim().toUpperCase();
      const nowIso = new Date().toISOString();

      const existing = await dbGet(
        `SELECT id, emp_id, created_at FROM icent_tsk_ic_emp_mappings
         WHERE tsk_id = ? AND ic_code = ?`,
        [normalizedTsk, ic]
      );

      if (existing && !replaceExisting) {
        return res.status(409).json({
          ok: false,
          code: "DUPLICATE_MAPPING",
          message: "This TSK + IC mapping already exists.",
        });
      }

      if (existing) {
        await dbRun(
          `UPDATE icent_tsk_ic_emp_mappings
           SET emp_id = ?, status = 'Active', updated_at = ?
           WHERE id = ?`,
          [normalizedEmp, nowIso, existing.id]
        );

        const updated = await dbGet(
          `SELECT id, mapping_code, tsk_id, ic_code, emp_id, status,
                  created_at, updated_at
           FROM icent_tsk_ic_emp_mappings WHERE id = ?`,
          [existing.id]
        );

        return res.status(200).json({
          ok: true,
          action: "reassigned",
          mapping: updated,
        });
      }

      const mappingCode = `MAP-${Date.now()}`;
      const inserted = await dbRun(
        `INSERT INTO icent_tsk_ic_emp_mappings
           (mapping_code, tsk_id, ic_code, emp_id, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'Active', ?, ?)`,
        [mappingCode, normalizedTsk, ic, normalizedEmp, nowIso, nowIso]
      );

      const created = await dbGet(
        `SELECT id, mapping_code, tsk_id, ic_code, emp_id, status,
                created_at, updated_at
         FROM icent_tsk_ic_emp_mappings WHERE id = ?`,
        [inserted.lastID]
      );

      res.status(201).json({
        ok: true,
        action: "created",
        mapping: created,
      });
    } catch (error) {
      next(error);
    }
  }
);

// Admin-only enable/disable mapping.
app.patch(
  `${API_PREFIX}/mappings/:id/status`,
  requireDatabase,
  requireAdminApiKey,
  async (req, res, next) => {
    try {
      const { status } = req.body || {};
      if (!["Active", "Disabled"].includes(status)) {
        return res
          .status(400)
          .json({ ok: false, message: "Status must be Active or Disabled." });
      }

      const nowIso = new Date().toISOString();
      const updatedResult = await dbRun(
        `UPDATE icent_tsk_ic_emp_mappings
         SET status = ?, updated_at = ?
         WHERE id = ?`,
        [status, nowIso, req.params.id]
      );

      if (!updatedResult.changes) {
        return res.status(404).json({ ok: false, message: "Mapping not found." });
      }

      const row = await dbGet(
        `SELECT id, mapping_code, tsk_id, ic_code, emp_id, status,
                created_at, updated_at
         FROM icent_tsk_ic_emp_mappings WHERE id = ?`,
        [req.params.id]
      );

      res.json({ ok: true, mapping: row });
    } catch (error) {
      next(error);
    }
  }
);

// Serve the existing frontend from /public.
const publicDirectory = path.join(__dirname, "public");
app.use(express.static(publicDirectory));

app.get("/", (req, res) => {
  res.sendFile(path.join(publicDirectory, "data", "index.html"), (error) => {
    if (error && !res.headersSent) {
      res
        .status(404)
        .send(
          "ICENT CRESTE V44 backend is running. Place the existing HTML file at public/data/index.html."
        );
    }
  });
});

app.use((req, res) => {
  res.status(404).json({ ok: false, code: "NOT_FOUND", message: "Route not found." });
});

app.use((error, req, res, next) => {
  console.error("[API]", error.message);
  if (res.headersSent) return next(error);
  res.status(500).json({
    ok: false,
    code: "INTERNAL_SERVER_ERROR",
    message: "An unexpected server error occurred.",
  });
});

async function start() {
  try {
    await initializeDatabase();
    app.listen(PORT, () => {
      console.log(`ICENT CRESTE V44 backend listening on http://localhost:${PORT}`);
      console.log(`Health check: http://localhost:${PORT}${API_PREFIX}/health`);
    });
  } catch (error) {
    console.error("[STARTUP] Could not initialize backend:", error.message);
    process.exit(1);
  }
}

function shutdown() {
  db.close(() => {
    process.exit(0);
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

start();