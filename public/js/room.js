// 局大厅核心逻辑
(() => {
  const params = new URLSearchParams(location.search);
  const CODE = (params.get('code') || '').toUpperCase();
  const app = document.getElementById('app');
  const roomNameEl = document.getElementById('room-name');
  const roomStatusEl = document.getElementById('room-status');
  const footLink = document.getElementById('foot-link');

  let lastStatus = null;
  let flipPlayed = false;
  let busy = false;

  if (!/^[A-Z0-9]{6}$/.test(CODE)) {
    app.innerHTML = '<div class="empty">局号不对，回<a href="index.html" style="color:var(--gold)">首页</a>重新输入</div>';
    return;
  }

  startCountdown(document.getElementById('countdown'));
  footLink.innerHTML = '局号 <span class="ticket-tag">' + escapeHtml(CODE) + '</span> · 分享本页链接即可拉人';

  let idn = STORE.player(CODE);

  async function getRoom() {
    return (await api('/api/rooms/' + CODE)).room;
  }
  async function getMe() {
    if (!idn) return null;
    try {
      return await api('/api/rooms/' + CODE + '/me?playerId=' + encodeURIComponent(idn.playerId) + '&token=' + encodeURIComponent(idn.token));
    } catch (e) {
      if (e.code === 'AUTH_FAILED') {
        STORE.clearPlayer(CODE);
        location.reload();
      }
      return null;
    }
  }

  // ---------- 渲染 ----------
  function header(room) {
    roomNameEl.textContent = room.name || '愿望互换局';
    const badgeCls = STATUS_BADGE[room.status] || '';
    roomStatusEl.innerHTML = '<span class="badge ' + badgeCls + '">' + (STATUS_TEXT[room.status] || room.status) + '</span>';
  }

  function progressCard(room) {
    const pct = Math.min(100, Math.round((room.playerCount / room.capacity) * 100));
    return `
      <section class="card">
        <h2>集结进度</h2>
        <div class="progress-wrap">
          <div class="progress-bar"><i style="width:${pct}%"></i></div>
          <div class="progress-nums"><span>已入池 <b>${room.playerCount}</b> / ${room.capacity} 人</span><span>满员自动开池</span></div>
        </div>
        ${room.joinTickets && room.joinTickets.length ? `
          <div class="chain-grid">
            ${room.joinTickets.map((t) => `<span class="chain-bead">#${String(t).padStart(2, '0')}</span>`).join('')}
          </div>` : ''}
      </section>`;
  }

  // --- lobby：未加入 ---
  function joinView(room) {
    return `
      ${progressCard(room)}
      <section class="card">
        <h2>写下你的跨年愿望</h2>
        <p class="sub">匿名入池，开池后随机互换，由一位陌生人替你实现</p>
        <div class="field">
          <label>你的昵称 <span class="counter" id="name-c"></span></label>
          <input id="join-name" maxlength="12" placeholder="例：小狮子" autocomplete="off">
        </div>
        <div class="field">
          <label>跨年最想做的一件事 <span class="counter" id="wish-c"></span></label>
          <textarea id="join-wish" rows="2" maxlength="20" placeholder="20 字内，例：录一段 2027 年的早安语音"></textarea>
          <div class="hint">不含转账、线下见面等出格内容，房主会盯着的</div>
        </div>
        <div class="error-tip" id="join-err"></div>
        <button class="btn primary" id="join-submit">放入愿望池</button>
      </section>`;
  }

  // --- lobby：已加入等待 ---
  function waitingView(room, me) {
    return `
      ${progressCard(room)}
      <section class="card">
        <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:8px;">
          <h2 style="margin:0;">我的愿望已入池</h2>
          <span class="ticket-tag">#${String(me.me.ticket).padStart(2, '0')}</span>
        </div>
        <div class="note pulse-note">
          <div class="ticket">ANONYMOUS WISH</div>
          <div class="wish-text">${escapeHtml(me.me.wish)}</div>
        </div>
        <p class="sub" style="margin-top:12px; margin-bottom:0;">满员自动开池；也可以让房主提前开。开池后你会随机拿到一个陌生人的愿望。</p>
      </section>`;
  }

  // --- executing ---
  function chainCard(room) {
    const beads = room.chain.map((t) => {
      const isMe = idn && me && Number(me.me.ticket) === Number(t);
      const done = (room.doneTickets || []).includes(Number(t));
      return `<span class="chain-bead${isMe ? ' me' : ''}${done ? ' done' : ''}">#${String(t).padStart(2, '0')}${done ? ' ✓' : ''}</span>`;
    }).join('<span class="chain-bead"><span class="arr">→</span></span>');
    return `
      <section class="card">
        <h2>愿望环链</h2>
        <p class="sub">打乱后的互换链：每个人实现下家的愿望，断一环就断全链</p>
        <div class="chain-grid">${beads}</div>
        <div class="progress-nums"><span>已完成 <b>${room.completed}</b> / ${room.total}</span><span>等房主在零点开启互亮</span></div>
      </section>`;
  }

  function taskCard(me) {
    const t = me.task;
    if (!t) return '';
    return `
      <section class="card shake-card">
        <h2>你抽到的愿望</h2>
        <p class="sub">来自一位匿名陌生人 · 票根 <span class="ticket-tag">#${String(t.ticket).padStart(2, '0')}</span></p>
        <div class="note stamp-in" style="margin-top:6px;">
          <div class="ticket">MISSION</div>
          <div class="wish-text">${escapeHtml(t.wish)}</div>
        </div>
        ${t.completed
          ? `<div class="tip" style="margin-top:12px;"><strong>已完成 ✓</strong> 凭证已提交${t.satisfiedByOwner ? '，对方还给你点了满意 🌟' : ''}，等零点互亮</div>`
          : completeForm()}
      </section>`;
  }

  function completeForm() {
    return `
      <div id="complete-zone" style="margin-top:14px;">
        <div class="field">
          <label>完成凭证 <span class="counter" id="proof-c"></span></label>
          <textarea id="proof-text" rows="3" maxlength="120" placeholder="说说你是怎么替 TA 完成的，120 字内"></textarea>
        </div>
        <div class="uploader" id="proof-upload">
          点这里上传凭证图片（可选）
          <input type="file" accept="image/*" hidden id="proof-file">
          <img class="preview" id="proof-preview" hidden alt="凭证预览">
        </div>
        <div class="error-tip" id="proof-err"></div>
        <button class="btn primary" id="proof-submit" style="margin-top:8px;">提交凭证</button>
      </div>`;
  }

  function wallCard(room) {
    const cells = room.chain.map((t) => {
      const done = (room.doneTickets || []).includes(Number(t));
      const isMe = idn && me && Number(me.me.ticket) === Number(t);
      return `<div class="cell${done ? ' done' : ''}${isMe ? ' me' : ''}">${done ? '✓' : String(t).padStart(2, '0')}</div>`;
    }).join('');
    return `
      <section class="card">
        <h2>完成墙</h2>
        <p class="sub">一格一格亮起来</p>
        <div class="wall">${cells}</div>
      </section>`;
  }

  // --- revealed / finished ---
  function revealView(room, me) {
    const t = me.task;
    const im = me.implementer;
    const pairDone = t && t.satisfiedByOwner && im && im.iSatisfied;
    return `
      ${chainCard(room)}
      <div class="reveal-card">
        <div class="reveal-inner${pairDone ? ' gold' : ''}">
          <div class="pair">我替 TA 实现了愿望</div>
          <div class="who">${escapeHtml(t.ownerName || '神秘人')} <span class="ticket-tag">#${String(t.ticket).padStart(2, '0')}</span></div>
          <div class="note"><div class="ticket">TA 的愿望</div><div class="wish-text">${escapeHtml(t.wish)}</div></div>
          ${t.completeText ? `<div class="note" style="margin-top:8px;"><div class="ticket">我的凭证</div><div class="wish-text" style="font-size:14px;">${escapeHtml(t.completeText)}</div></div>` : ''}
          ${t.satisfiedByOwner ? '<span class="gold-flag">TA 给你点了满意 🌟</span>' : '<span class="gold-flag" style="color:var(--ink-soft);background:rgba(26,31,46,.06);border-color:rgba(26,31,46,.15);">等待 TA 点满意…</span>'}
        </div>
      </div>
      ${im ? `
      <div class="reveal-card">
        <div class="reveal-inner delay${pairDone ? ' gold' : ''}">
          <div class="pair">我的愿望被 TA 实现了</div>
          <div class="who">${escapeHtml(im.name || '神秘人')} <span class="ticket-tag">#${String(im.ticket).padStart(2, '0')}</span></div>
          ${me.me.wish ? `<div class="note"><div class="ticket">我的愿望</div><div class="wish-text">${escapeHtml(me.me.wish)}</div></div>` : ''}
          ${im.completeText ? `<div class="note" style="margin-top:8px;"><div class="ticket">TA 的凭证</div><div class="wish-text" style="font-size:14px;">${escapeHtml(im.completeText)}</div></div>` : ''}
          ${im.hasImage ? `<div class="img-proof-wrap"><img class="img-proof" src="/api/rooms/${CODE}/image/${im.id}" alt="凭证图"></div>` : ''}
          <div style="margin-top:12px;">
            ${me.canSatisfy
              ? `<button class="btn primary sm" id="satisfy-btn">满意，点个赞 🌟</button>`
              : (im.iSatisfied ? '<span class="gold-flag">你已点满意 🌟</span>' : '<span class="gold-flag" style="color:var(--ink-soft);background:rgba(26,31,46,.06);border-color:rgba(26,31,46,.15);">对方还没提交凭证</span>')}
          </div>
        </div>
      </div>` : ''}
      ${pairDone ? `<section class="card" style="background:linear-gradient(135deg, #2b1a05 0%, #4a3308 100%); border:1px solid var(--gold);">
        <h2 style="color:var(--gold); text-align:center;">🎉 灵魂搭子达成</h2>
        <p class="sub" style="color:var(--gold-pale); text-align:center; margin-bottom:0;">你们互相点了满意，2027 的第一个搭子成了</p>
      </section>` : ''}
      ${allReveals(room)}
      ${room.status === 'finished' ? finishBanner(room) : ''}`;
  }

  function allReveals(room) {
    if (!room.reveals) return '';
    const items = room.reveals.map((r) => `
      <div class="row">
        <span class="ticket-tag">#${String(r.ticket).padStart(2, '0')}</span>
        <span style="font-weight:700;">${escapeHtml(r.name)}</span>
        <span style="color:var(--ink-soft);">⟶ ${escapeHtml(r.taskName || '?')}</span>
        ${r.completeText ? '<span class="st ok">✓</span>' : '<span class="st">待</span>'}
      </div>`).join('');
    return `
      <section class="card">
        <h2>全房配对墙</h2>
        <p class="sub">${room.completed}/${room.total} 已完成</p>
        <div class="player-list">${items}</div>
      </section>`;
  }

  function finishBanner(room) {
    return `
      <section class="card" style="background:linear-gradient(135deg, #0e1a3d 0%, #16294f 100%); border:1px solid var(--line);">
        <h2 style="color:var(--gold); text-align:center;">🎊 本局收官</h2>
        <p class="sub" style="color:var(--muted); text-align:center; margin-bottom:0;">${room.completed}/${room.total} 个愿望被实现，完成墙已定格</p>
      </section>`;
  }

  let me = null;

  // 用户正在输入时不重渲染，避免轮询打断填写
  function userTyping() {
    const ae = document.activeElement;
    return !!ae && app.contains(ae) && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA');
  }

  function render(room, meData) {
    if (userTyping()) return;
    me = meData;
    header(room);
    if (room.status === 'lobby') {
      if (!idn) {
        app.innerHTML = joinView(room);
        bindJoin();
      } else if (me) {
        app.innerHTML = waitingView(room, me);
      } else {
        app.innerHTML = joinView(room);
        bindJoin();
      }
    } else if (room.status === 'executing') {
      if (!idn) {
        app.innerHTML = `<div class="empty">本局已开池，你来晚啦。<br><a href="index.html" style="color:var(--gold)">回首页</a>看看别的局</div>`;
        return;
      }
      if (!me) return;
      app.innerHTML = chainCard(room) + taskCard(me) + wallCard(room);
      bindComplete();
    } else if (room.status === 'revealed' || room.status === 'finished') {
      if (!idn) {
        app.innerHTML = `<div class="empty">本局已互亮。<br><a href="index.html" style="color:var(--gold)">回首页</a>看看别的局</div>`;
        return;
      }
      if (!me || !me.task) return;
      app.innerHTML = revealView(room, me);
      bindSatisfy();
      if (!flipPlayed) {
        fireConfetti(app.querySelector('.reveal-card'));
        flipPlayed = true;
      }
    } else {
      app.innerHTML = '<div class="empty">加载中…</div>';
    }
  }

  // ---------- 交互绑定 ----------
  function bindJoin() {
    const nameInput = document.getElementById('join-name');
    const wishInput = document.getElementById('join-wish');
    const errEl = document.getElementById('join-err');
    const btn = document.getElementById('join-submit');
    if (!btn) return;
    const nameC = document.getElementById('name-c');
    const wishC = document.getElementById('wish-c');
    const count = () => {
      if (nameC) nameC.textContent = nameInput.value.length + '/12';
      if (wishC) wishC.textContent = wishInput.value.length + '/20';
    };
    nameInput.addEventListener('input', count);
    wishInput.addEventListener('input', count);
    count();
    btn.addEventListener('click', async () => {
      errEl.textContent = '';
      const name = nameInput.value.trim();
      const wish = wishInput.value.trim();
      if (!name) { errEl.textContent = '先写个昵称'; return; }
      if (!wish) { errEl.textContent = '写下你的跨年愿望'; return; }
      btn.disabled = true;
      btn.textContent = '放入愿望池…';
      try {
        const data = await api('/api/rooms/' + CODE + '/join', {
          method: 'POST',
          body: JSON.stringify({ name, wish }),
        });
        STORE.savePlayer(CODE, { playerId: data.playerId, token: data.token });
        idn = { playerId: data.playerId, token: data.token };
        await refresh(true);
      } catch (e) {
        errEl.textContent = e.message;
        btn.disabled = false;
        btn.textContent = '放入愿望池';
      }
    });
  }

  function compressImage(file) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        const MAX = 1080;
        let { width, height } = img;
        if (width > MAX || height > MAX) {
          const r = MAX / Math.max(width, height);
          width = Math.round(width * r);
          height = Math.round(height * r);
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        canvas.getContext('2d').drawImage(img, 0, 0, width, height);
        URL.revokeObjectURL(url);
        resolve(canvas.toDataURL('image/jpeg', 0.72));
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('图片读取失败')); };
      img.src = url;
    });
  }

  function bindComplete() {
    const btn = document.getElementById('proof-submit');
    if (!btn) return;
    const textEl = document.getElementById('proof-text');
    const fileEl = document.getElementById('proof-file');
    const uploader = document.getElementById('proof-upload');
    const preview = document.getElementById('proof-preview');
    const errEl = document.getElementById('proof-err');
    const counter = document.getElementById('proof-c');
    let imageData = null;

    textEl.addEventListener('input', () => { counter.textContent = textEl.value.length + '/120'; });
    uploader.addEventListener('click', () => fileEl.click());
    fileEl.addEventListener('change', async () => {
      const f = fileEl.files && fileEl.files[0];
      if (!f) return;
      try {
        imageData = await compressImage(f);
        preview.src = imageData;
        preview.hidden = false;
      } catch (e) {
        errEl.textContent = e.message;
      }
    });

    btn.addEventListener('click', async () => {
      errEl.textContent = '';
      const text = textEl.value.trim();
      if (!text) { errEl.textContent = '写两句完成凭证再提交'; return; }
      btn.disabled = true;
      btn.textContent = '提交中…';
      try {
        await api('/api/rooms/' + CODE + '/complete', {
          method: 'POST',
          body: JSON.stringify({ playerId: idn.playerId, token: idn.token, text, image: imageData }),
        });
        await refresh(true);
      } catch (e) {
        errEl.textContent = e.message;
        btn.disabled = false;
        btn.textContent = '提交凭证';
      }
    });
  }

  function bindSatisfy() {
    const btn = document.getElementById('satisfy-btn');
    if (!btn) return;
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      btn.textContent = '已送出 ✓';
      try {
        await api('/api/rooms/' + CODE + '/satisfy', {
          method: 'POST',
          body: JSON.stringify({ playerId: idn.playerId, token: idn.token }),
        });
        await refresh(true);
      } catch (e) {
        btn.disabled = false;
        btn.textContent = '满意，点个赞 🌟';
      }
    });
  }

  // ---------- 主循环 ----------
  async function refresh(force) {
    if (busy && !force) return;
    busy = true;
    try {
      const room = await getRoom();
      const statusChanged = lastStatus !== room.status;
      if (statusChanged) {
        flipPlayed = false;
        lastStatus = room.status;
        fireConfetti(app);
      }
      const meData = idn ? await getMe() : null;
      render(room, meData);
    } catch (e) {
      if (e.code === 'ROOM_NOT_FOUND') {
        app.innerHTML = `<div class="empty">找不到这个局（局号：${escapeHtml(CODE)}）<br><a href="index.html" style="color:var(--gold)">回首页</a></div>`;
      } else {
        app.innerHTML = `<div class="empty">${escapeHtml(e.message)}<br><a href="javascript:location.reload()" style="color:var(--gold)">重试</a></div>`;
      }
    } finally {
      busy = false;
    }
  }

  refresh(true);
  setInterval(() => refresh(false), 5000);
})();
