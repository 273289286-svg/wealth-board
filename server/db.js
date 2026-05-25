const path = require('path');
const Database = require('better-sqlite3');
const { v4: uuidv4 } = require('uuid');

const dbPath = path.join(__dirname, '..', 'data.sqlite');
const db = new Database(dbPath);

db.pragma('journal_mode = WAL');

// Disable foreign keys temporarily for table recreation
db.pragma('foreign_keys = OFF');

// Drop existing tables for clean start
db.exec(`
DROP TABLE IF EXISTS positions_snapshot;
DROP TABLE IF EXISTS ocr_jobs;
DROP TABLE IF EXISTS repo_positions;
DROP TABLE IF EXISTS money_fund_positions;
DROP TABLE IF EXISTS positions;
DROP TABLE IF EXISTS assets;
DROP TABLE IF EXISTS accounts;
DROP TABLE IF EXISTS family_access;
DROP TABLE IF EXISTS users;
`);

db.pragma('foreign_keys = ON');

// Create tables
db.exec(`
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('owner','family_readonly')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE family_access (
  id TEXT PRIMARY KEY,
  access_code TEXT NOT NULL UNIQUE,
  owner_user_id TEXT NOT NULL,
  label TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_access_at TEXT
);

CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(platform, owner_user_id)
);

CREATE TABLE assets (
  id TEXT PRIMARY KEY,
  code TEXT,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK(type IN ('fund','stock','repo','money_fund')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(code, type)
);

CREATE TABLE positions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  asset_id TEXT NOT NULL,
  quantity REAL NOT NULL DEFAULT 0,
  cost_value REAL NOT NULL DEFAULT 0,
  last_updated TEXT NOT NULL DEFAULT (datetime('now')),
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE repo_positions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  term TEXT NOT NULL,
  rate REAL NOT NULL,
  amount REAL NOT NULL,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  expected_profit REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','matured'))
);

CREATE TABLE money_fund_positions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  asset_id TEXT NOT NULL,
  amount REAL NOT NULL DEFAULT 0,
  yesterday_profit REAL NOT NULL DEFAULT 0,
  annual_rate REAL NOT NULL DEFAULT 0,
  last_updated TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE ocr_jobs (
  id TEXT PRIMARY KEY,
  source_app TEXT NOT NULL,
  raw_text TEXT NOT NULL,
  parsed_json TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','parsed','confirmed','rejected')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE positions_snapshot (
  id TEXT PRIMARY KEY,
  snapshot_date TEXT NOT NULL,
  platform TEXT NOT NULL,
  asset_type TEXT NOT NULL,
  asset_name TEXT NOT NULL,
  asset_code TEXT,
  quantity REAL,
  cost_value REAL,
  market_value REAL,
  pnl REAL,
  extra_data TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

// Seed data
db.prepare('INSERT INTO users (id, name, role) VALUES (?, ?, ?)').run('owner-1', '你', 'owner');

// Create accounts
db.prepare('INSERT INTO accounts (id, platform, owner_user_id) VALUES (?, ?, ?)').run('acc-xueqiu', '雪球基金', 'owner-1');
db.prepare('INSERT INTO accounts (id, platform, owner_user_id) VALUES (?, ?, ?)').run('acc-citics', '中信证券', 'owner-1');

// Generate family access code
const familyCode = String(Math.floor(100000 + Math.random() * 900000));
db.prepare('INSERT INTO family_access (id, access_code, owner_user_id, label) VALUES (?, ?, ?, ?)').run(uuidv4(), familyCode, 'owner-1', '家庭查看码');

module.exports = {
  db,
  familyCode,
  getAccount: (platform) => db.prepare('SELECT * FROM accounts WHERE platform = ? AND owner_user_id = ?').get(platform, 'owner-1'),
  ensureAsset: (code, name, type) => {
    let asset = code ? db.prepare('SELECT * FROM assets WHERE code = ? AND type = ?').get(code, type) : null;
    if (!asset && name) asset = db.prepare('SELECT * FROM assets WHERE name = ? AND type = ?').get(name, type);
    if (!asset) {
      const id = uuidv4();
      db.prepare('INSERT INTO assets (id, code, name, type) VALUES (?, ?, ?, ?)').run(id, code || null, name, type);
      asset = db.prepare('SELECT * FROM assets WHERE id = ?').get(id);
    }
    return asset;
  }
};
