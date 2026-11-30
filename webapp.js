const express = require('express');
const axios = require('axios');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const IS_VERCEL = Boolean(process.env.VERCEL);

function verifyTelegramInitData(initData, botToken) {
  if (!initData || !botToken) return null;

  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;

  params.delete('hash');
  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');

  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const calcHash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');

  const hashBuf = Buffer.from(hash, 'hex');
  const calcBuf = Buffer.from(calcHash, 'hex');
  if (hashBuf.length !== calcBuf.length || !crypto.timingSafeEqual(hashBuf, calcBuf)) {
    return null;
  }

  const authDate = parseInt(params.get('auth_date') || '0', 10);
  if (Math.floor(Date.now() / 1000) - authDate > 86400) {
    return null;
  }

  const userRaw = params.get('user');
  if (!userRaw) return null;

  try {
    return JSON.parse(userRaw);
  } catch {
    return null;
  }
}

function saveEnvVars(updates) {
  for (const [key, val] of Object.entries(updates)) {
    if (val === undefined || val === null) continue;
    process.env[key] = String(val).trim().replace(/\r?\n/g, '');
  }

  if (IS_VERCEL) {
    return { persistedToFile: false, note: 'Di Vercel filesystem read-only. Simpan permanen lewat Vercel Environment Variables.' };
  }

  const envPath = path.join(__dirname, '.env');
  let content = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
  for (const [key, val] of Object.entries(updates)) {
    if (val === undefined || val === null) continue;
    const safeVal = String(val).trim().replace(/\r?\n/g, '');
    const regex = new RegExp(`^${key}=.*$`, 'm');
    if (regex.test(content)) {
      content = content.replace(regex, `${key}=${safeVal}`);
    } else {
      content += (content && !content.endsWith('\n') ? '\n' : '') + `${key}=${safeVal}\n`;
    }
  }
  fs.writeFileSync(envPath, content, 'utf8');
  return { persistedToFile: true };
}

function maskKey(key) {
  if (!key) return '';
  if (key.length <= 12) return '••••••••';
  return `${key.slice(0, 8)}••••••••${key.slice(-4)}`;
}

function createCookieJar() {
  const cookies = new Map();
  return {
    absorb(setCookieHeaders) {
      if (!Array.isArray(setCookieHeaders)) return;
      for (const line of setCookieHeaders) {
        const pair = line.split(';')[0];
        const eqIdx = pair.indexOf('=');
        if (eqIdx > 0) {
          cookies.set(pair.slice(0, eqIdx).trim(), pair.slice(eqIdx + 1).trim());
        }
      }
    },
    header() {
      return [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    },
    xsrf() {
      const val = cookies.get('XSRF-TOKEN');
      return val ? decodeURIComponent(val) : '';
    },
  };
}

async function loginPteroSession(panelUrl, panelUser, panelPassword) {
  const baseUrl = panelUrl.replace(/\/+$/, '');
  const jar = createCookieJar();

  const csrfRes = await axios.get(`${baseUrl}/sanctum/csrf-cookie`, { validateStatus: () => true });
  jar.absorb(csrfRes.headers['set-cookie']);

  const loginRes = await axios.post(
    `${baseUrl}/auth/login`,
    { user: panelUser, password: panelPassword },
    {
      headers: {
        Cookie: jar.header(),
        'X-XSRF-TOKEN': jar.xsrf(),
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Origin: baseUrl,
        Referer: `${baseUrl}/auth/login`,
      },
      validateStatus: () => true,
    }
  );
  jar.absorb(loginRes.headers['set-cookie']);

  if (loginRes.status >= 400) {
    throw new Error(loginRes.data?.errors?.[0]?.detail || `Login panel gagal (HTTP ${loginRes.status})`);
  }
  if (loginRes.data?.data && loginRes.data.data.complete === false) {
    throw new Error('Akun panel mengaktifkan 2FA. Nonaktifkan 2FA sementara atau buat API Key manual dari panel.');
  }

  return { baseUrl, jar };
}

function setupWebApp(bot, CONFIG, deps) {
  const {
    EGGS,
    EGG_MAP,
    RAM_MAP,
    db,
    isOwner,
    isUserJoined,
    generateCredentials,
    createPteroUser,
    createPteroServer,
    getPteroServers,
    getPteroUsers,
    deletePteroServer,
    deletePteroUser,
    resolveTelegramUser,
    buildPanelDataMessage,
    panelKeyboard,
    sendRichTable,
    sendNotifToChannel,
    getSystemStats,
  } = deps;

  const app = express();

  // CORS agar Frontend Vercel bisa memanggil Backend VPS jika dipisah
  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-telegram-init-data');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  app.use(express.json());
  app.use(express.static(path.join(__dirname, 'public')));

  function authMiddleware(req, res, next) {
    const initData = req.headers['x-telegram-init-data'] || req.query.initData || req.body?.initData;
    const tgUser = verifyTelegramInitData(initData, process.env.BOT_TOKEN);
    if (!tgUser) {
      return res.status(401).json({ ok: false, error: 'Sesi Telegram tidak valid atau kadaluarsa. Buka ulang Web App dari bot.' });
    }
    req.tgUser = tgUser;
    db.allUsers.add(tgUser.id);
    next();
  }

  function ownerMiddleware(req, res, next) {
    if (!isOwner(req.tgUser.id)) {
      return res.status(403).json({ ok: false, error: 'Akses ditolak. Khusus Owner.' });
    }
    next();
  }

  app.get('/api/health', (req, res) => {
    res.json({ ok: true, vercel: IS_VERCEL, system: getSystemStats() });
  });

  app.get('/api/me', authMiddleware, async (req, res) => {
    try {
      const user = req.tgUser;
      const joined = await isUserJoined(user.id);
      const owner = isOwner(user.id);
      const approved = owner || db.approvedUsers.has(user.id);

      const rams = Object.entries(RAM_MAP).map(([key, mb]) => ({
        key,
        label: key === 'cadp' ? 'ADMIN 10GB' : mb === 0 ? 'UNLIMITED' : `${mb / 1024} GB`,
        mb,
      }));
      const eggs = EGGS.map((e) => ({ key: e.key, label: e.label }));

      res.json({
        ok: true,
        user: { id: user.id, first_name: user.first_name, username: user.username || '' },
        joined,
        isOwner: owner,
        isApproved: approved,
        maintenance: false,
        channelUrl: CONFIG.CHANNEL_URL,
        groupUrl: CONFIG.GROUP_URL,
        system: getSystemStats(),
        rams,
        eggs,
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.get('/api/system/stats', authMiddleware, (req, res) => {
    res.json({ ok: true, system: getSystemStats() });
  });

  app.post('/api/create-panel', authMiddleware, async (req, res) => {
    try {
      const user = req.tgUser;
      if (!(await isUserJoined(user.id))) {
        return res.status(403).json({ ok: false, error: 'Wajib join Channel & Group terlebih dahulu!' });
      }
      if (!isOwner(user.id) && !db.approvedUsers.has(user.id)) {
        return res.status(403).json({ ok: false, error: 'Akses ditolak. Ketik ADD di group terlebih dahulu.' });
      }

      const { ramKey, eggKey, serverName } = req.body || {};
      const cleanName = String(serverName || '').trim();
      if (cleanName.length < 3 || cleanName.length > 30 || !/^[a-zA-Z0-9 _-]+$/.test(cleanName)) {
        return res.status(400).json({ ok: false, error: 'Nama panel 3-30 karakter (huruf, angka, spasi, _ atau -).' });
      }

      const ramMB = RAM_MAP[String(ramKey || '').toLowerCase()];
      const egg = EGG_MAP[eggKey];
      if (ramMB === undefined || !egg) {
        return res.status(400).json({ ok: false, error: 'Pilihan RAM atau Egg tidak valid.' });
      }

      const { username, password } = generateCredentials(cleanName);
      const email = `${username.toLowerCase()}@bot.local`;

      const newUserId = await createPteroUser({ email, username, password });
      if (!newUserId) return res.status(500).json({ ok: false, error: 'Gagal membuat user di Pterodactyl.' });

      const server = await createPteroServer({ userId: newUserId, serverName: cleanName, ramMB, egg });
      if (!server) return res.status(500).json({ ok: false, error: 'Gagal membuat server (Port penuh / Error Pterodactyl).' });

      const domain = `${CONFIG.PTERO_URL}`;
      const ramLabel = ramMB === 0 ? 'UNLIMITED' : `${ramMB / 1024}GB`;
      const panelDataMsg = buildPanelDataMessage({ username, password, domain, eggLabel: egg.label, ramLabel });

      await sendRichTable(user.id, panelDataMsg, panelKeyboard(username, password, domain)).catch(() => {});
      await sendNotifToChannel({ user, serverName: cleanName, ramMB, egg, username }).catch(() => {});

      res.json({
        ok: true,
        panel: { username, password, domain, eggLabel: egg.label, ramLabel, serverName: cleanName },
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.get('/api/owner/servers', authMiddleware, ownerMiddleware, async (req, res) => {
    const page = parseInt(req.query.page, 10) || 1;
    const result = await getPteroServers(page, 20);
    if (!result.ok) return res.status(500).json(result);

    res.json({
      ok: true,
      hasPltc: Boolean(CONFIG.PTERO_CLIENT_API_KEY),
      servers: result.data.map((item) => ({
        id: item.attributes.id,
        identifier: item.attributes.identifier,
        uuid: item.attributes.uuid,
        name: item.attributes.name,
        userId: item.attributes.user,
        ram: item.attributes.limits?.memory === 0 ? 'UNLI' : `${Math.round(((item.attributes.limits?.memory || 0) / 1024) * 10) / 10}GB`,
        disk: item.attributes.limits?.disk === 0 ? 'UNLI' : `${Math.round(((item.attributes.limits?.disk || 0) / 1024) * 10) / 10}GB`,
        suspended: !!item.attributes.suspended,
      })),
      pagination: result.pagination,
    });
  });

  app.delete('/api/owner/servers/:id', authMiddleware, ownerMiddleware, async (req, res) => {
    const force = req.query.force === 'true';
    const result = await deletePteroServer(req.params.id, force);
    if (!result.ok) return res.status(400).json(result);
    res.json({ ok: true });
  });

  app.get('/api/owner/console/stream/:identifier', authMiddleware, ownerMiddleware, async (req, res) => {
    const { identifier } = req.params;
    const pltc = CONFIG.PTERO_CLIENT_API_KEY;
    const baseUrl = (CONFIG.PTERO_URL || '').replace(/\/+$/, '');

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const sendEvent = (type, payload) => {
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify({ type, payload })}\n\n`);
      }
    };

    if (!pltc) {
      sendEvent('error_msg', 'PLTC (Client API Key) belum diatur! Buka menu Pengaturan untuk mengisi atau membuat PLTC.');
      return res.end();
    }

    let ws = null;
    let closed = false;
    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(': ping\n\n');
    }, 20000);

    const fetchWsToken = async () => {
      const wsRes = await axios.get(`${baseUrl}/api/client/servers/${identifier}/websocket`, {
        headers: { Authorization: `Bearer ${pltc}`, Accept: 'application/json' },
      });
      return wsRes.data?.data;
    };

    try {
      const wsData = await fetchWsToken();
      if (!wsData?.socket || !wsData?.token) {
        sendEvent('error_msg', 'Gagal mendapatkan token WebSocket dari Pterodactyl.');
        clearInterval(heartbeat);
        return res.end();
      }

      ws = new WebSocket(wsData.socket, { headers: { Origin: baseUrl } });

      ws.on('open', () => {
        ws.send(JSON.stringify({ event: 'auth', args: [wsData.token] }));
      });

      ws.on('message', async (raw) => {
        try {
          const msg = JSON.parse(raw.toString());
          if (msg.event === 'auth success') {
            sendEvent('auth_success', true);
            ws.send(JSON.stringify({ event: 'send logs', args: [null] }));
            ws.send(JSON.stringify({ event: 'send stats', args: [null] }));
          } else if (msg.event === 'token expiring') {
            try {
              const fresh = await fetchWsToken();
              if (fresh?.token && ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ event: 'auth', args: [fresh.token] }));
              }
            } catch (_) {}
          } else if (msg.event === 'console output' || msg.event === 'daemon message') {
            sendEvent('log', msg.args?.[0] || '');
          } else if (msg.event === 'status') {
            sendEvent('status', msg.args?.[0] || 'offline');
          } else if (msg.event === 'stats') {
            const parsed = typeof msg.args?.[0] === 'string' ? JSON.parse(msg.args[0]) : msg.args?.[0];
            sendEvent('stats', parsed);
          } else if (msg.event === 'daemon error') {
            sendEvent('error_msg', msg.args?.[0] || 'Daemon error');
          }
        } catch (_) {}
      });

      ws.on('error', (err) => {
        sendEvent('error_msg', `WebSocket error: ${err.message}`);
      });

      ws.on('close', () => {
        if (!closed) {
          sendEvent('status', 'disconnected');
          clearInterval(heartbeat);
          if (!res.writableEnded) res.end();
        }
      });
    } catch (err) {
      const detail = err.response?.data?.errors?.[0]?.detail || err.message;
      sendEvent('error_msg', `Gagal terhubung ke console: ${detail}`);
      clearInterval(heartbeat);
      if (!res.writableEnded) res.end();
    }

    req.on('close', () => {
      closed = true;
      clearInterval(heartbeat);
      if (ws && ws.readyState === WebSocket.OPEN) ws.close();
    });
  });

  app.post('/api/owner/console/:identifier/command', authMiddleware, ownerMiddleware, async (req, res) => {
    try {
      const pltc = CONFIG.PTERO_CLIENT_API_KEY;
      if (!pltc) return res.status(400).json({ ok: false, error: 'PLTC (Client API Key) belum diatur di Pengaturan.' });
      const { command } = req.body || {};
      if (!command) return res.status(400).json({ ok: false, error: 'Command tidak boleh kosong.' });

      const baseUrl = (CONFIG.PTERO_URL || '').replace(/\/+$/, '');
      await axios.post(
        `${baseUrl}/api/client/servers/${req.params.identifier}/command`,
        { command: String(command) },
        { headers: { Authorization: `Bearer ${pltc}`, 'Content-Type': 'application/json', Accept: 'application/json' } }
      );
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.response?.data?.errors?.[0]?.detail || err.message });
    }
  });

  app.post('/api/owner/console/:identifier/power', authMiddleware, ownerMiddleware, async (req, res) => {
    try {
      const pltc = CONFIG.PTERO_CLIENT_API_KEY;
      if (!pltc) return res.status(400).json({ ok: false, error: 'PLTC (Client API Key) belum diatur di Pengaturan.' });
      const { signal } = req.body || {};
      if (!['start', 'stop', 'restart', 'kill'].includes(signal)) {
        return res.status(400).json({ ok: false, error: 'Signal power tidak valid.' });
      }

      const baseUrl = (CONFIG.PTERO_URL || '').replace(/\/+$/, '');
      await axios.post(
        `${baseUrl}/api/client/servers/${req.params.identifier}/power`,
        { signal },
        { headers: { Authorization: `Bearer ${pltc}`, 'Content-Type': 'application/json', Accept: 'application/json' } }
      );
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.response?.data?.errors?.[0]?.detail || err.message });
    }
  });

  app.get('/api/owner/users', authMiddleware, ownerMiddleware, async (req, res) => {
    const page = parseInt(req.query.page, 10) || 1;
    const result = await getPteroUsers(page, 20);
    if (!result.ok) return res.status(500).json(result);

    res.json({
      ok: true,
      users: result.data.map((item) => ({
        id: item.attributes.id,
        username: item.attributes.username,
        email: item.attributes.email,
        first_name: item.attributes.first_name,
        last_name: item.attributes.last_name,
        root_admin: !!item.attributes.root_admin,
      })),
      pagination: result.pagination,
    });
  });

  app.post('/api/owner/users', authMiddleware, ownerMiddleware, async (req, res) => {
    try {
      const { email, username, password, firstName, lastName, rootAdmin } = req.body || {};
      if (!email || !username || !password) {
        return res.status(400).json({ ok: false, error: 'Email, username, dan password wajib diisi.' });
      }
      const userId = await createPteroUser({
        email: String(email).trim(),
        username: String(username).trim(),
        password: String(password),
        firstName: String(firstName || username).trim(),
        lastName: String(lastName || 'User').trim(),
        rootAdmin: Boolean(rootAdmin),
      });
      if (!userId) return res.status(400).json({ ok: false, error: 'Gagal membuat user di Pterodactyl (cek email/username unik).' });
      res.json({ ok: true, userId });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.delete('/api/owner/users/:id', authMiddleware, ownerMiddleware, async (req, res) => {
    const result = await deletePteroUser(req.params.id);
    if (!result.ok) return res.status(400).json(result);
    res.json({ ok: true });
  });

  app.get('/api/owner/admins', authMiddleware, ownerMiddleware, async (req, res) => {
    const adminIds = [...new Set([CONFIG.MAIN_ADMIN_ID, ...db.owners])];
    const resellerIds = [...db.approvedUsers].filter((id) => !isOwner(id)).slice(0, 50);

    const [admins, resellers, pteroRes] = await Promise.all([
      Promise.all(adminIds.map(resolveTelegramUser)),
      Promise.all(resellerIds.map(resolveTelegramUser)),
      getPteroUsers(1, 100),
    ]);

    const pteroAdmins = (pteroRes.ok ? pteroRes.data : [])
      .filter((u) => u.attributes.root_admin)
      .map((u) => ({
        id: u.attributes.id,
        username: u.attributes.username,
        email: u.attributes.email,
      }));

    res.json({
      ok: true,
      admins: admins.map((u) => ({ ...u, isMain: u.id === CONFIG.MAIN_ADMIN_ID })),
      resellers,
      pteroAdmins,
    });
  });

  app.post('/api/owner/admins', authMiddleware, ownerMiddleware, async (req, res) => {
    const { userId, role } = req.body || {};
    const targetId = parseInt(userId, 10);
    if (!targetId) return res.status(400).json({ ok: false, error: 'ID Telegram tidak valid.' });

    if (role === 'owner') {
      if (req.tgUser.id !== CONFIG.MAIN_ADMIN_ID) {
        return res.status(403).json({ ok: false, error: 'Hanya Main Admin yang dapat menambah Owner baru.' });
      }
      db.owners.add(targetId);
      db.approvedUsers.add(targetId);
    } else {
      db.approvedUsers.add(targetId);
    }
    res.json({ ok: true });
  });

  app.delete('/api/owner/admins/:id', authMiddleware, ownerMiddleware, async (req, res) => {
    const targetId = parseInt(req.params.id, 10);
    const role = req.query.role || 'owner';

    if (targetId === CONFIG.MAIN_ADMIN_ID) {
      return res.status(400).json({ ok: false, error: 'Main Admin tidak bisa dihapus.' });
    }
    if (role === 'owner') {
      if (req.tgUser.id !== CONFIG.MAIN_ADMIN_ID) {
        return res.status(403).json({ ok: false, error: 'Hanya Main Admin yang dapat menghapus Owner.' });
      }
      db.owners.delete(targetId);
    } else {
      db.approvedUsers.delete(targetId);
    }
    res.json({ ok: true });
  });

  app.get('/api/owner/resellers', authMiddleware, ownerMiddleware, async (req, res) => {
    const ids = [...db.approvedUsers].filter((id) => !isOwner(id)).slice(0, 50);
    const list = await Promise.all(ids.map(resolveTelegramUser));
    res.json({ ok: true, resellers: list });
  });

  app.get('/api/owner/settings/keys', authMiddleware, ownerMiddleware, (req, res) => {
    const reveal = req.query.reveal === 'true';
    res.json({
      ok: true,
      isVercel: IS_VERCEL,
      pteroUrl: CONFIG.PTERO_URL || '',
      nodeId: CONFIG.PTERO_NODE_ID || '1',
      pltaMasked: maskKey(CONFIG.PTERO_API_KEY),
      pltcMasked: maskKey(CONFIG.PTERO_CLIENT_API_KEY),
      hasPlta: Boolean(CONFIG.PTERO_API_KEY),
      hasPltc: Boolean(CONFIG.PTERO_CLIENT_API_KEY),
      ...(reveal ? {
        plta: CONFIG.PTERO_API_KEY || '',
        pltc: CONFIG.PTERO_CLIENT_API_KEY || '',
      } : {}),
    });
  });

  app.post('/api/owner/settings/keys', authMiddleware, ownerMiddleware, (req, res) => {
    try {
      const { pteroUrl, nodeId, plta, pltc } = req.body || {};
      const updates = {};

      if (pteroUrl !== undefined && String(pteroUrl).trim()) {
        const cleanUrl = String(pteroUrl).trim().replace(/\/+$/, '');
        CONFIG.PTERO_URL = cleanUrl;
        updates.PTERO_URL = cleanUrl;
      }
      if (nodeId !== undefined && String(nodeId).trim()) {
        CONFIG.PTERO_NODE_ID = String(nodeId).trim();
        updates.PTERO_NODE_ID = CONFIG.PTERO_NODE_ID;
      }
      if (plta !== undefined && String(plta).trim()) {
        CONFIG.PTERO_API_KEY = String(plta).trim();
        updates.PTERO_API_KEY = CONFIG.PTERO_API_KEY;
      }
      if (pltc !== undefined && String(pltc).trim()) {
        CONFIG.PTERO_CLIENT_API_KEY = String(pltc).trim();
        updates.PTERO_CLIENT_API_KEY = CONFIG.PTERO_CLIENT_API_KEY;
      }

      const saveRes = saveEnvVars(updates);
      res.json({ ok: true, ...saveRes });
    } catch (err) {
      res.status(500).json({ ok: false, error: `Gagal menyimpan: ${err.message}` });
    }
  });

  app.post('/api/owner/settings/test', authMiddleware, ownerMiddleware, async (req, res) => {
    const baseUrl = (CONFIG.PTERO_URL || '').replace(/\/+$/, '');
    const report = { plta: { ok: false, message: 'Belum diisi' }, pltc: { ok: false, message: 'Belum diisi' } };

    if (CONFIG.PTERO_API_KEY && baseUrl) {
      try {
        const r = await axios.get(`${baseUrl}/api/application/users?per_page=1`, {
          headers: { Authorization: `Bearer ${CONFIG.PTERO_API_KEY}`, Accept: 'application/json' },
        });
        report.plta = { ok: true, message: `Terhubung (${r.data.meta?.pagination?.total ?? 0} user)` };
      } catch (err) {
        report.plta = { ok: false, message: err.response?.data?.errors?.[0]?.detail || `HTTP ${err.response?.status || err.message}` };
      }
    }

    if (CONFIG.PTERO_CLIENT_API_KEY && baseUrl) {
      try {
        const r = await axios.get(`${baseUrl}/api/client/account`, {
          headers: { Authorization: `Bearer ${CONFIG.PTERO_CLIENT_API_KEY}`, Accept: 'application/json' },
        });
        const acc = r.data?.attributes;
        report.pltc = { ok: true, message: `Terhubung (${acc?.username}${acc?.admin ? ' • Root Admin' : ''})` };
      } catch (err) {
        report.pltc = { ok: false, message: err.response?.data?.errors?.[0]?.detail || `HTTP ${err.response?.status || err.message}` };
      }
    }

    res.json({ ok: true, report });
  });

  app.get('/api/owner/settings/pltc-list', authMiddleware, ownerMiddleware, async (req, res) => {
    try {
      if (!CONFIG.PTERO_CLIENT_API_KEY) {
        return res.status(400).json({ ok: false, error: 'PLTC aktif belum diisi. Buat atau simpan PLTC terlebih dahulu.' });
      }
      const baseUrl = (CONFIG.PTERO_URL || '').replace(/\/+$/, '');
      const r = await axios.get(`${baseUrl}/api/client/account/api-keys`, {
        headers: { Authorization: `Bearer ${CONFIG.PTERO_CLIENT_API_KEY}`, Accept: 'application/json' },
      });
      const keys = (r.data?.data || []).map((k) => ({
        identifier: k.attributes.identifier,
        description: k.attributes.description,
        allowed_ips: k.attributes.allowed_ips || [],
        last_used_at: k.attributes.last_used_at,
        created_at: k.attributes.created_at,
      }));
      res.json({ ok: true, keys });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.response?.data?.errors?.[0]?.detail || err.message });
    }
  });

  app.post('/api/owner/settings/create-pltc', authMiddleware, ownerMiddleware, async (req, res) => {
    try {
      const { description, panelUrl, panelUser, panelPassword, autoApply } = req.body || {};
      const baseUrl = (panelUrl || CONFIG.PTERO_URL || '').replace(/\/+$/, '');
      const desc = String(description || `Bot-Client-${Date.now()}`).trim();

      let keyResult = null;
      if (panelUser && panelPassword) {
        const session = await loginPteroSession(baseUrl, panelUser, panelPassword);
        const r = await axios.post(
          `${session.baseUrl}/api/client/account/api-keys`,
          { description: desc, allowed_ips: [] },
          {
            headers: {
              Cookie: session.jar.header(),
              'X-XSRF-TOKEN': session.jar.xsrf(),
              'Content-Type': 'application/json',
              Accept: 'application/json',
            },
          }
        );
        keyResult = { identifier: r.data?.attributes?.identifier, token: r.data?.meta?.secret_token, description: desc };
      } else if (CONFIG.PTERO_CLIENT_API_KEY) {
        const r = await axios.post(
          `${baseUrl}/api/client/account/api-keys`,
          { description: desc, allowed_ips: [] },
          {
            headers: {
              Authorization: `Bearer ${CONFIG.PTERO_CLIENT_API_KEY}`,
              'Content-Type': 'application/json',
              Accept: 'application/json',
            },
          }
        );
        keyResult = { identifier: r.data?.attributes?.identifier, token: r.data?.meta?.secret_token, description: desc };
      } else {
        return res.status(400).json({ ok: false, error: 'Isi Username & Password Panel Admin, atau simpan PLTC aktif terlebih dahulu.' });
      }

      if (autoApply && keyResult?.token) {
        CONFIG.PTERO_CLIENT_API_KEY = keyResult.token;
        if (baseUrl) CONFIG.PTERO_URL = baseUrl;
        saveEnvVars({ PTERO_URL: CONFIG.PTERO_URL, PTERO_CLIENT_API_KEY: keyResult.token });
      }

      res.json({ ok: true, key: keyResult });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.response?.data?.errors?.[0]?.detail || err.message });
    }
  });

  app.delete('/api/owner/settings/pltc/:identifier', authMiddleware, ownerMiddleware, async (req, res) => {
    try {
      if (!CONFIG.PTERO_CLIENT_API_KEY) return res.status(400).json({ ok: false, error: 'PLTC aktif belum diisi.' });
      const baseUrl = (CONFIG.PTERO_URL || '').replace(/\/+$/, '');
      await axios.delete(`${baseUrl}/api/client/account/api-keys/${req.params.identifier}`, {
        headers: { Authorization: `Bearer ${CONFIG.PTERO_CLIENT_API_KEY}`, Accept: 'application/json' },
      });
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.response?.data?.errors?.[0]?.detail || err.message });
    }
  });

  app.post('/api/owner/settings/generate-pair', authMiddleware, ownerMiddleware, async (req, res) => {
    try {
      const { panelUrl, panelUser, panelPassword, memo, autoApply } = req.body || {};
      const baseUrl = (panelUrl || CONFIG.PTERO_URL || '').replace(/\/+$/, '');
      if (!baseUrl || !panelUser || !panelPassword) {
        return res.status(400).json({ ok: false, error: 'URL Panel, Username/Email Admin, dan Password wajib diisi.' });
      }

      const keyMemo = String(memo || `Bot-Auto-${new Date().toISOString().slice(0, 10)}`).trim();
      const session = await loginPteroSession(baseUrl, panelUser, panelPassword);

      const pltcRes = await axios.post(
        `${session.baseUrl}/api/client/account/api-keys`,
        { description: `${keyMemo} (PLTC)`, allowed_ips: [] },
        {
          headers: {
            Cookie: session.jar.header(),
            'X-XSRF-TOKEN': session.jar.xsrf(),
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
        }
      );
      const pltcToken = pltcRes.data?.meta?.secret_token || '';

      let pltaToken = '';
      let pltaNote = '';

      if (pltcToken) {
        try {
          const v2Res = await axios.post(
            `${session.baseUrl}/api/admin/api-keys`,
            {
              memo: `${keyMemo} (PLTA)`,
              r_servers: 3, r_nodes: 3, r_allocations: 3, r_users: 3,
              r_locations: 3, r_nests: 3, r_eggs: 3, r_database_hosts: 3, r_server_databases: 3,
            },
            {
              headers: {
                Authorization: `Bearer ${pltcToken}`,
                'Content-Type': 'application/json',
                Accept: 'application/json',
              },
              validateStatus: () => true,
            }
          );
          if (v2Res.status >= 200 && v2Res.status < 300) {
            pltaToken = v2Res.data?.meta?.secret_token || v2Res.data?.attributes?.token || '';
          }
        } catch (_) {}
      }

      if (!pltaToken) {
        const formPage = await axios.get(`${session.baseUrl}/admin/api/new`, {
          headers: { Cookie: session.jar.header() },
          validateStatus: () => true,
        });
        session.jar.absorb(formPage.headers['set-cookie']);

        const html = String(formPage.data || '');
        const csrfMatch = html.match(/name="_token"\s+value="([^"]+)"/) || html.match(/meta name="_token" content="([^"]+)"/);
        const formToken = csrfMatch ? csrfMatch[1] : session.jar.xsrf();

        const formBody = new URLSearchParams({
          _token: formToken,
          memo: `${keyMemo} (PLTA)`,
          r_servers: '3', r_nodes: '3', r_allocations: '3', r_users: '3',
          r_locations: '3', r_nests: '3', r_eggs: '3', r_database_hosts: '3', r_server_databases: '3',
        });

        const postAdmin = await axios.post(`${session.baseUrl}/admin/api/new`, formBody.toString(), {
          headers: {
            Cookie: session.jar.header(),
            'X-XSRF-TOKEN': session.jar.xsrf(),
            'Content-Type': 'application/x-www-form-urlencoded',
            Referer: `${session.baseUrl}/admin/api/new`,
          },
          maxRedirects: 0,
          validateStatus: (s) => s >= 200 && s < 400,
        });
        session.jar.absorb(postAdmin.headers['set-cookie']);

        let resultHtml = String(postAdmin.data || '');
        if (postAdmin.status >= 300 && postAdmin.headers.location) {
          const redirUrl = postAdmin.headers.location.startsWith('http')
            ? postAdmin.headers.location
            : `${session.baseUrl}${postAdmin.headers.location}`;
          const redirRes = await axios.get(redirUrl, {
            headers: { Cookie: session.jar.header() },
            validateStatus: () => true,
          });
          resultHtml = String(redirRes.data || '');
        }

        const pltaMatch = resultHtml.match(/ptla_[A-Za-z0-9]{20,}/);
        if (pltaMatch) {
          pltaToken = pltaMatch[0];
        } else {
          pltaNote = 'Cek Admin -> Application API di panel jika token PLTA tidak tampil.';
        }
      }

      if (autoApply) {
        const updates = { PTERO_URL: baseUrl };
        CONFIG.PTERO_URL = baseUrl;
        if (pltaToken) { CONFIG.PTERO_API_KEY = pltaToken; updates.PTERO_API_KEY = pltaToken; }
        if (pltcToken) { CONFIG.PTERO_CLIENT_API_KEY = pltcToken; updates.PTERO_CLIENT_API_KEY = pltcToken; }
        saveEnvVars(updates);
      }

      res.json({ ok: true, plta: pltaToken, pltc: pltcToken, note: pltaNote });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.response?.data?.errors?.[0]?.detail || err.message });
    }
  });

  if (!IS_VERCEL) {
    const port = CONFIG.WEBAPP_PORT || 3000;
    app.listen(port, () => {
      console.log(`🌐 Web App Server berjalan di port ${port}`);
      if (!CONFIG.WEBAPP_URL || !CONFIG.WEBAPP_URL.startsWith('https://')) {
        console.warn('⚠️ WEBAPP_URL belum diset ke HTTPS! Isi WEBAPP_URL=https://... di .env');
      }
    });
  }

  return app;
}

module.exports = { setupWebApp };
