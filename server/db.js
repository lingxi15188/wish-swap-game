// 存储层：本地开发用 node:sqlite，生产用 pg（Render Postgres，DATABASE_URL 注入）
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');

const USE_PG = !!process.env.DATABASE_URL;

let sqliteDb = null;
let pgPool = null;

function toSqlite(sql, params) {
  // pg 风格 $1/$2 占位符转 sqlite ?
  const converted = sql.replace(/\$\d+/g, () => '?');
  return { sql: converted, params: params || [] };
}

async function init() {
  if (USE_PG) {
    const { Pool } = require('pg');
    const conn = process.env.DATABASE_URL;
    pgPool = new Pool({
      connectionString: conn,
      ssl: conn.includes('sslmode=require') ? { rejectUnauthorized: false } : false,
      max: 5,
    });
    await pgPool.query('SELECT 1');
    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS rooms (
        code TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        capacity INTEGER NOT NULL,
        manage_key TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'lobby',
        created_at BIGINT NOT NULL,
        started_at BIGINT,
        revealed_at BIGINT,
        next_seq INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS players (
        id TEXT PRIMARY KEY,
        room_code TEXT NOT NULL,
        name TEXT NOT NULL,
        wish TEXT NOT NULL,
        join_seq INTEGER,
        seq INTEGER,
        task_player_id TEXT,
        complete_text TEXT,
        complete_image BYTEA,
        completed_at BIGINT,
        satisfied_by_owner INTEGER NOT NULL DEFAULT 0,
        token_hash TEXT NOT NULL,
        created_at BIGINT NOT NULL
      );
    `);
  } else {
    const { DatabaseSync } = require('node:sqlite');
    const dir = path.join(__dirname, '..', 'data');
    fs.mkdirSync(dir, { recursive: true });
    sqliteDb = new DatabaseSync(path.join(dir, 'wish.db'));
    sqliteDb.exec(`
      CREATE TABLE IF NOT EXISTS rooms (
        code TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        capacity INTEGER NOT NULL,
        manage_key TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'lobby',
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        revealed_at INTEGER,
        next_seq INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS players (
        id TEXT PRIMARY KEY,
        room_code TEXT NOT NULL,
        name TEXT NOT NULL,
        wish TEXT NOT NULL,
        join_seq INTEGER,
        seq INTEGER,
        task_player_id TEXT,
        complete_text TEXT,
        complete_image BLOB,
        completed_at INTEGER,
        satisfied_by_owner INTEGER NOT NULL DEFAULT 0,
        token_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
  }
}

async function exec(sql, params) {
  if (USE_PG) {
    await pgPool.query(sql, params || []);
  } else {
    const { sql: s, params: p } = toSqlite(sql, params);
    sqliteDb.prepare(s).run(...p);
  }
}

async function query(sql, params) {
  if (USE_PG) {
    const res = await pgPool.query(sql, params || []);
    return res.rows;
  }
  const { sql: s, params: p } = toSqlite(sql, params);
  const rows = sqliteDb.prepare(s).all(...p);
  return rows.map((r) => ({ ...r }));
}

async function get(sql, params) {
  const rows = await query(sql, params);
  return rows[0] || null;
}

// ---------- rooms ----------
async function createRoom({ code, name, capacity, manageKeyHash }) {
  await exec(
    `INSERT INTO rooms (code, name, capacity, manage_key, status, created_at) VALUES ($1, $2, $3, $4, 'lobby', $5)`,
    [code, name, capacity, manageKeyHash, Date.now()]
  );
}

async function getRoom(code) {
  return get(`SELECT * FROM rooms WHERE code = $1`, [code]);
}

async function setRoomStatus(code, status, startedAt, revealedAt) {
  if (status === 'executing') {
    await exec(
      `UPDATE rooms SET status = $1, started_at = $2 WHERE code = $3`,
      [status, startedAt || Date.now(), code]
    );
  } else if (status === 'revealed') {
    await exec(
      `UPDATE rooms SET status = $1, revealed_at = $2 WHERE code = $3`,
      [status, revealedAt || Date.now(), code]
    );
  } else {
    await exec(`UPDATE rooms SET status = $1 WHERE code = $2`, [status, code]);
  }
}

// ---------- players ----------
async function addPlayer({ id, roomCode, name, wish, tokenHash }) {
  const seqRows = await query(
    `UPDATE rooms SET next_seq = next_seq + 1 WHERE code = $1 RETURNING next_seq`,
    [roomCode]
  );
  const joinSeq = Number(seqRows[0].next_seq) - 1; // next_seq 初始 1，第一次自增后为 2，票根从 1 开始
  await exec(
    `INSERT INTO players (id, room_code, name, wish, join_seq, seq, task_player_id, complete_text, complete_image, completed_at, satisfied_by_owner, token_hash, created_at)
     VALUES ($1, $2, $3, $4, $5, NULL, NULL, NULL, NULL, NULL, 0, $6, $7)`,
    [id, roomCode, name, wish, joinSeq, tokenHash, Date.now()]
  );
}

async function getPlayer(id) {
  return get(`SELECT * FROM players WHERE id = $1`, [id]);
}

async function countPlayers(roomCode) {
  const row = await get(`SELECT COUNT(*) AS c FROM players WHERE room_code = $1`, [roomCode]);
  return Number(row.c);
}

async function listPlayers(roomCode) {
  return query(
    `SELECT * FROM players WHERE room_code = $1 ORDER BY join_seq ASC`,
    [roomCode]
  );
}

async function listPlayersBySeq(roomCode) {
  return query(
    `SELECT * FROM players WHERE room_code = $1 AND seq IS NOT NULL ORDER BY seq ASC`,
    [roomCode]
  );
}

// 环式互换：seqPlayers 已按环顺序排列，第 i 人实现第 (i+1)%n 人的愿望
async function applyChain(roomCode, seqPlayerIds, taskPlayerIds) {
  for (let i = 0; i < seqPlayerIds.length; i++) {
    await exec(
      `UPDATE players SET seq = $1, task_player_id = $2 WHERE id = $3 AND room_code = $4`,
      [i, taskPlayerIds[i], seqPlayerIds[i], roomCode]
    );
  }
}

async function completeTask(playerId, text, imageBuf) {
  await exec(
    `UPDATE players SET complete_text = $1, complete_image = $2, completed_at = $3 WHERE id = $4`,
    [text, imageBuf || null, Date.now(), playerId]
  );
}

async function setSatisfied(implementerId) {
  await exec(
    `UPDATE players SET satisfied_by_owner = 1 WHERE id = $1`,
    [implementerId]
  );
}

async function countCompleted(roomCode) {
  const row = await get(
    `SELECT COUNT(*) AS c FROM players WHERE room_code = $1 AND completed_at IS NOT NULL`,
    [roomCode]
  );
  return Number(row.c);
}

async function latestJoins(roomCode, limit) {
  return query(
    `SELECT join_seq, wish FROM players WHERE room_code = $1 ORDER BY join_seq DESC LIMIT $2`,
    [roomCode, limit]
  );
}

module.exports = {
  USE_PG,
  init,
  exec,
  query,
  get,
  createRoom,
  getRoom,
  setRoomStatus,
  addPlayer,
  getPlayer,
  countPlayers,
  listPlayers,
  listPlayersBySeq,
  applyChain,
  completeTask,
  setSatisfied,
  countCompleted,
  latestJoins,
};
