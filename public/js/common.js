// 公共工具：API 封装、倒计时、存储、转义
async function api(path, opts) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
  });
  let body = null;
  try { body = await res.json(); } catch (e) { /* ignore */ }
  if (!res.ok || !body || body.ok === false) {
    const msg = body && body.error ? body.error.message : '网络异常，请重试';
    const err = new Error(msg);
    err.code = body && body.error ? body.error.code : 'NETWORK';
    throw err;
  }
  return body.data;
}

// 局内身份存取
const STORE = {
  player(code) {
    try {
      const raw = localStorage.getItem('wishswap:' + code);
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  },
  savePlayer(code, data) {
    localStorage.setItem('wishswap:' + code, JSON.stringify(data));
  },
  clearPlayer(code) {
    localStorage.removeItem('wishswap:' + code);
  },
  manageKey(code) {
    return localStorage.getItem('wishswap-manage:' + code) || '';
  },
  saveManageKey(code, key) {
    localStorage.setItem('wishswap-manage:' + code, key);
  },
};

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// 北京时间 2027 零点倒计时
const MIDNIGHT = Date.UTC(2026, 11, 31, 16, 0, 0); // 2027-01-01 00:00 +08:00
function fmtCountdown(now) {
  let ms = MIDNIGHT - now;
  if (ms <= 0) return '新年已到 🎉';
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `距零点 ${pad(h)}:${pad(m)}:${pad(s)}`;
}
function startCountdown(el) {
  if (!el) return;
  const tick = () => { el.textContent = fmtCountdown(Date.now()); };
  tick();
  setInterval(tick, 1000);
}

// 状态文案
const STATUS_TEXT = {
  lobby: '集结许愿中',
  executing: '互换执行中',
  revealed: '互亮进行时',
  finished: '本局收官',
};
const STATUS_BADGE = {
  lobby: 'live',
  executing: 'live',
  revealed: '',
  finished: 'done',
};

// 复制文本
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (e) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (e2) { /* ignore */ }
    document.body.removeChild(ta);
    return true;
  }
}

// 满员开池洗牌动画（首页卡片感）
function fireConfetti(box) {
  if (!box) return;
  for (let i = 0; i < 28; i++) {
    const dot = document.createElement('i');
    dot.className = 'spark';
    dot.style.left = (Math.random() * 100) + '%';
    dot.style.top = (Math.random() * 100) + '%';
    dot.style.animationDelay = (Math.random() * 0.5) + 's';
    box.appendChild(dot);
    setTimeout(() => dot.remove(), 2200);
  }
}
