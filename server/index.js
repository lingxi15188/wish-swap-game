// 愿望互换局 - 后端服务
// 局状态机：lobby（集结许愿）→ executing（满员开池互换）→ revealed（互亮）→ finished
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const db = require('./db');

const app = express();
const PORT = process.env.PORT || 3000;

app.disable('x-powered-by');
app.use(express.json({ limit: '3mb' }));
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('X-Frame-Options', 'DENY');
  next();
});

// ---------- 工具 ----------
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // 去易混淆字符
function genCode() {
  let s = '';
  for (let i = 0; i < 6; i++) s += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return s;
}
function genManageKey() {
  return crypto.randomBytes(9).toString('base64url').toUpperCase();
}
function sha256(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}
function clean(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}
function len(text) {
  return Array.from(clean(text)).length; // 按字符计数（中文/emoji 各算一个）
}
function fail(res, code, message, http = 400) {
  return res.status(http).json({ ok: false, error: { code, message } });
}
function ok(res, data) {
  return res.json({ ok: true, data });
}

// ---------- 简单限流（内存，按 IP，10 秒窗口 120 次） ----------
const rateBuckets = new Map();
function rateLimit(req, res, next) {
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown';
  const key = String(ip).split(',')[0].trim();
  const now = Date.now();
  const bucket = rateBuckets.get(key) || { count: 0, resetAt: now + 10000 };
  if (now > bucket.resetAt) {
    bucket.count = 0;
    bucket.resetAt = now + 10000;
  }
  bucket.count += 1;
  rateBuckets.set(key, bucket);
  if (bucket.count > 120) return fail(res, 'TOO_MANY_REQUESTS', '请求太频繁，休息一下', 429);
  next();
}
app.use('/api/', rateLimit);

// ---------- 玩家身份校验 ----------
async function authPlayer(req, res) {
  const playerId = clean(req.query.playerId || req.body?.playerId);
  const token = clean(req.query.token || req.body?.token);
  if (!playerId || !token) {
    fail(res, 'AUTH_FAILED', '缺少身份信息');
    return null;
  }
  const p = await db.getPlayer(playerId);
  if (!p || p.token_hash !== sha256(token)) {
    fail(res, 'AUTH_FAILED', '身份校验失败，请重新加入');
    return null;
  }
  return p;
}

// ---------- 环式互换 ----------
async function startChain(room) {
  const players = await db.listPlayers(room.code);
  // Fisher-Yates 打乱
  for (let i = players.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [players[i], players[j]] = [players[j], players[i]];
  }
  const seqIds = players.map((p) => p.id);
  const taskIds = players.map((p, i) => players[(i + 1) % players.length].id);
  await db.applyChain(room.code, seqIds, taskIds);
  await db.setRoomStatus(room.code, 'executing', Date.now(), null);
}

// ---------- 房间公共视图 ----------
async function roomPublicView(room) {
  const base = {
    code: room.code,
    name: room.name,
    capacity: room.capacity,
    status: room.status,
    createdAt: room.created_at,
    startedAt: room.started_at,
    revealedAt: room.revealed_at,
  };
  if (room.status === 'lobby') {
    const count = await db.countPlayers(room.code);
    const joins = await db.latestJoins(room.code, 12);
    return {
      ...base,
      playerCount: count,
      joinTickets: joins.map((j) => Number(j.join_seq)).reverse(),
    };
  }
  const players = await db.listPlayersBySeq(room.code);
  const total = players.length;
  const completed = players.filter((p) => p.completed_at).length;
  const chain = players.map((p) => Number(p.join_seq)); // 环链票根编号，按环顺序
  const doneTickets = players.filter((p) => p.completed_at).map((p) => Number(p.join_seq));
  const view = {
    ...base,
    playerCount: total,
    completed,
    total,
    chain,
    doneTickets,
  };
  if (room.status === 'revealed' || room.status === 'finished') {
    view.reveals = players.map((p) => {
      const owner = players.find((x) => x.id === p.task_player_id);
      return {
        ticket: Number(p.join_seq),
        name: p.name,
        wish: p.wish,
        taskTicket: owner ? Number(owner.join_seq) : null,
        taskWish: owner ? owner.wish : null,
        taskName: owner ? owner.name : null,
        completeText: p.complete_text || null,
        hasImage: !!p.complete_image,
        satisfiedByOwner: !!p.satisfied_by_owner,
      };
    });
  }
  return view;
}

// ---------- API ----------
app.get('/api/health', async (_req, res) => {
  try {
    await db.get(`SELECT 1 AS one`);
    return ok(res, { alive: true, storage: db.USE_PG ? 'postgres' : 'sqlite' });
  } catch (e) {
    return fail(res, 'STORAGE_ERROR', '存储异常：' + e.message, 500);
  }
});

// 创建局
app.post('/api/rooms', async (req, res) => {
  try {
    const name = clean(req.body?.name);
    const capacity = Number(req.body?.capacity);
    if (!name || len(name) > 20) return fail(res, 'INVALID_INPUT', '局名需 1-20 个字');
    if (!Number.isInteger(capacity) || capacity < 2 || capacity > 100) {
      return fail(res, 'INVALID_INPUT', '人数需在 2-100 之间');
    }
    let code = genCode();
    for (let i = 0; i < 5 && (await db.getRoom(code)); i++) code = genCode();
    const manageKey = genManageKey();
    await db.createRoom({ code, name, capacity, manageKeyHash: sha256(manageKey) });
    return ok(res, { code, manageKey, room: await roomPublicView(await db.getRoom(code)) });
  } catch (e) {
    return fail(res, 'INTERNAL', '创建失败，请重试', 500);
  }
});

// 公共视图
app.get('/api/rooms/:code', async (req, res) => {
  try {
    const room = await db.getRoom(String(req.params.code).toUpperCase());
    if (!room) return fail(res, 'ROOM_NOT_FOUND', '找不到这个局', 404);
    return ok(res, { room: await roomPublicView(room) });
  } catch (e) {
    return fail(res, 'INTERNAL', '查询失败', 500);
  }
});

// 加入局（昵称+愿望）
app.post('/api/rooms/:code/join', async (req, res) => {
  try {
    const code = String(req.params.code).toUpperCase();
    const room = await db.getRoom(code);
    if (!room) return fail(res, 'ROOM_NOT_FOUND', '找不到这个局', 404);
    if (room.status !== 'lobby') return fail(res, 'ROOM_NOT_LOBBY', '本局已开池，无法加入');
    const count = await db.countPlayers(code);
    if (count >= room.capacity) return fail(res, 'ROOM_FULL', '本局已满员');

    const name = clean(req.body?.name);
    const wish = clean(req.body?.wish);
    if (!name || len(name) > 12) return fail(res, 'INVALID_INPUT', '昵称需 1-12 个字');
    if (!wish || len(wish) > 20) return fail(res, 'INVALID_INPUT', '愿望需 1-20 个字');

    const id = crypto.randomUUID();
    const token = crypto.randomBytes(24).toString('base64url');
    await db.addPlayer({ id, roomCode: code, name, wish, tokenHash: sha256(token) });

    const newCount = count + 1;
    if (newCount >= room.capacity) {
      await startChain(room);
    }
    const fresh = await db.getRoom(code);
    return ok(res, {
      playerId: id,
      token,
      ticket: newCount,
      autoStarted: newCount >= room.capacity,
      room: await roomPublicView(fresh),
    });
  } catch (e) {
    return fail(res, 'INTERNAL', '加入失败，请重试', 500);
  }
});

// 我的视图
app.get('/api/rooms/:code/me', async (req, res) => {
  try {
    const code = String(req.params.code).toUpperCase();
    const room = await db.getRoom(code);
    if (!room) return fail(res, 'ROOM_NOT_FOUND', '找不到这个局', 404);
    const me = await authPlayer(req, res);
    if (!me) return;

    const view = { room: await roomPublicView(room), me: { id: me.id, ticket: Number(me.join_seq), name: me.name, wish: me.wish } };
    if (room.status !== 'lobby') {
      const players = await db.listPlayersBySeq(code);
      const taskOwner = players.find((p) => p.id === me.task_player_id);
      const implementer = players.find((p) => p.task_player_id === me.id);
      const isRevealed = room.status === 'revealed' || room.status === 'finished';
      view.task = taskOwner
        ? {
            ticket: Number(taskOwner.join_seq),
            wish: taskOwner.wish,
            ownerName: isRevealed ? taskOwner.name : null,
            completed: !!me.completed_at,
            completeText: me.complete_text || null,
            satisfiedByOwner: !!me.satisfied_by_owner,
          }
        : null;
      view.implementer = implementer
        ? {
            id: implementer.id,
            ticket: Number(implementer.join_seq),
            name: isRevealed ? implementer.name : null,
            wish: isRevealed ? implementer.wish : null,
            completeText: isRevealed ? implementer.complete_text || null : null,
            hasImage: isRevealed ? !!implementer.complete_image : false,
            iSatisfied: !!implementer.satisfied_by_owner,
          }
        : null;
      view.canSatisfy = isRevealed && !!implementer && !implementer.satisfied_by_owner;
      view.canComplete = room.status === 'executing' && !me.completed_at;
      view.canUpdateComplete = room.status === 'executing';
    }
    return ok(res, view);
  } catch (e) {
    return fail(res, 'INTERNAL', '查询失败', 500);
  }
});

// 提交完成凭证
app.post('/api/rooms/:code/complete', async (req, res) => {
  try {
    const code = String(req.params.code).toUpperCase();
    const room = await db.getRoom(code);
    if (!room) return fail(res, 'ROOM_NOT_FOUND', '找不到这个局', 404);
    if (room.status !== 'executing') return fail(res, 'BAD_STATE', '当前阶段不能提交');
    const me = await authPlayer(req, res);
    if (!me) return;

    const text = clean(req.body?.text);
    if (!text || len(text) > 120) return fail(res, 'INVALID_INPUT', '完成凭证文字需 1-120 个字');
    let imageBuf = null;
    if (req.body?.image) {
      const m = /^data:image\/(jpeg|png|webp);base64,(.+)$/.exec(String(req.body.image));
      if (!m) return fail(res, 'INVALID_INPUT', '图片格式不支持');
      imageBuf = Buffer.from(m[2], 'base64');
      if (imageBuf.length > 1024 * 1024) return fail(res, 'INVALID_INPUT', '图片需压缩到 1MB 以内');
    }
    await db.completeTask(me.id, text, imageBuf);
    const fresh = await db.getRoom(code);
    return ok(res, { room: await roomPublicView(fresh), completed: true });
  } catch (e) {
    return fail(res, 'INTERNAL', '提交失败，请重试', 500);
  }
});

// 点满意（愿望主人给实现者点满意）
app.post('/api/rooms/:code/satisfy', async (req, res) => {
  try {
    const code = String(req.params.code).toUpperCase();
    const room = await db.getRoom(code);
    if (!room) return fail(res, 'ROOM_NOT_FOUND', '找不到这个局', 404);
    if (room.status !== 'revealed' && room.status !== 'finished') {
      return fail(res, 'BAD_STATE', '互亮开启后才能点满意');
    }
    const me = await authPlayer(req, res);
    if (!me) return;
    const players = await db.listPlayersBySeq(code);
    const implementer = players.find((p) => p.task_player_id === me.id);
    if (!implementer) return fail(res, 'BAD_STATE', '没有找到你的实现者');
    await db.setSatisfied(implementer.id);
    return ok(res, { satisfied: true });
  } catch (e) {
    return fail(res, 'INTERNAL', '操作失败', 500);
  }
});

// 房主：提前开池（满员自动，此接口用于未满员提前开）
app.post('/api/rooms/:code/start', async (req, res) => {
  try {
    const code = String(req.params.code).toUpperCase();
    const room = await db.getRoom(code);
    if (!room) return fail(res, 'ROOM_NOT_FOUND', '找不到这个局', 404);
    if (sha256(req.body?.manageKey || '') !== room.manage_key) {
      return fail(res, 'BAD_KEY', '管理口令不对');
    }
    if (room.status !== 'lobby') return fail(res, 'BAD_STATE', '本局已开池');
    const count = await db.countPlayers(code);
    if (count < 2) return fail(res, 'BAD_STATE', '至少 2 人才能开池');
    await startChain(room);
    return ok(res, { room: await roomPublicView(await db.getRoom(code)) });
  } catch (e) {
    return fail(res, 'INTERNAL', '操作失败', 500);
  }
});

// 房主：开启互亮
app.post('/api/rooms/:code/reveal', async (req, res) => {
  try {
    const code = String(req.params.code).toUpperCase();
    const room = await db.getRoom(code);
    if (!room) return fail(res, 'ROOM_NOT_FOUND', '找不到这个局', 404);
    if (sha256(req.body?.manageKey || '') !== room.manage_key) {
      return fail(res, 'BAD_KEY', '管理口令不对');
    }
    if (room.status !== 'executing') return fail(res, 'BAD_STATE', '当前阶段不能开启互亮');
    await db.setRoomStatus(code, 'revealed', null, Date.now());
    return ok(res, { room: await roomPublicView(await db.getRoom(code)) });
  } catch (e) {
    return fail(res, 'INTERNAL', '操作失败', 500);
  }
});

// 房主：结束本局（完成墙定格）
app.post('/api/rooms/:code/finish', async (req, res) => {
  try {
    const code = String(req.params.code).toUpperCase();
    const room = await db.getRoom(code);
    if (!room) return fail(res, 'ROOM_NOT_FOUND', '找不到这个局', 404);
    if (sha256(req.body?.manageKey || '') !== room.manage_key) {
      return fail(res, 'BAD_KEY', '管理口令不对');
    }
    await db.setRoomStatus(code, 'finished', null, null);
    return ok(res, { room: await roomPublicView(await db.getRoom(code)) });
  } catch (e) {
    return fail(res, 'INTERNAL', '操作失败', 500);
  }
});

// 房主：管理视图
app.get('/api/rooms/:code/manage', async (req, res) => {
  try {
    const code = String(req.params.code).toUpperCase();
    const room = await db.getRoom(code);
    if (!room) return fail(res, 'ROOM_NOT_FOUND', '找不到这个局', 404);
    if (sha256(req.query.manageKey || '') !== room.manage_key) {
      return fail(res, 'BAD_KEY', '管理口令不对', 403);
    }
    const players = await db.listPlayers(room.code);
    const ordered = await db.listPlayersBySeq(room.code);
    const view = await roomPublicView(room);
    view.players = players.map((p) => ({
      ticket: Number(p.join_seq),
      name: p.name,
      wish: p.wish,
      seq: p.seq,
      taskTicket: ordered.find((x) => x.id === p.task_player_id) ? Number(ordered.find((x) => x.id === p.task_player_id).join_seq) : null,
      completed: !!p.completed_at,
      completeText: p.complete_text || null,
      satisfiedByOwner: !!p.satisfied_by_owner,
    }));
    return ok(res, { room: view });
  } catch (e) {
    return fail(res, 'INTERNAL', '查询失败', 500);
  }
});

// 互亮后查看凭证图片
app.get('/api/rooms/:code/image/:playerId', async (req, res) => {
  try {
    const code = String(req.params.code).toUpperCase();
    const room = await db.getRoom(code);
    if (!room) return fail(res, 'ROOM_NOT_FOUND', '找不到这个局', 404);
    if (room.status !== 'revealed' && room.status !== 'finished') {
      return fail(res, 'BAD_STATE', '互亮开启后才能查看凭证');
    }
    const p = await db.getPlayer(String(req.params.playerId));
    if (!p || p.room_code !== code || !p.complete_image) {
      return fail(res, 'NOT_FOUND', '没有凭证图片', 404);
    }
    const buf = Buffer.from(p.complete_image);
    res.set('Content-Type', 'image/jpeg');
    res.set('Cache-Control', 'public, max-age=3600');
    return res.send(buf);
  } catch (e) {
    return fail(res, 'INTERNAL', '读取失败', 500);
  }
});

// ---------- 静态前端 ----------
app.use(express.static(path.join(__dirname, '..', 'public')));

app.use((err, _req, res, _next) => {
  console.error('[error]', err && err.message);
  if (res.headersSent) return;
  res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: '服务开小差了' } });
});

db.init()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`[wish-swap] listening on http://localhost:${PORT} storage=${db.USE_PG ? 'postgres' : 'sqlite'}`);
    });
  })
  .catch((e) => {
    console.error('[wish-swap] init failed:', e);
    process.exit(1);
  });
