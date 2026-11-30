require('dotenv').config();
const { Bot } = require('node-telegram-bot-api');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const { setupSSHFeatures } = require('./ssh-features'); // Import fitur SSH

const bot = new Bot(process.env.BOT_TOKEN);
bot.startPolling();

// ============================================================
// ==================== KONFIGURASI ============================
// ============================================================
const CONFIG = {
  PTERO_URL: process.env.PTERO_URL,
  PTERO_API_KEY: process.env.PTERO_API_KEY,
  PTERO_NODE_ID: process.env.PTERO_NODE_ID,
  REQUIRED_CHANNEL_ID: process.env.REQUIRED_CHANNEL_ID,
  REQUIRED_GROUP_ID: process.env.REQUIRED_GROUP_ID,
  MAIN_ADMIN_ID: parseInt(process.env.MAIN_ADMIN_ID),
  BANNER_URL: process.env.BANNER_URL,
  CHANNEL_URL: process.env.CHANNEL_URL,
  GROUP_URL: process.env.GROUP_URL,
};

const EGG_CONFIG = JSON.parse(fs.readFileSync(path.join(__dirname, 'config-eggs.json'), 'utf8'));
const EGGS = EGG_CONFIG.eggs;
const EGG_MAP = Object.fromEntries(EGGS.map((e) => [e.key, e]));

const RAM_MAP = {
  '1gb': 1024, '2gb': 2048, '3gb': 3072, '4gb': 4096, '5gb': 5120,
  '6gb': 6144, '7gb': 7168, '8gb': 8192, '9gb': 9216, unli: 0, cadp: 10240,
};

// ============================================================
// ==================== HELPER FUNCTIONS =======================
// ============================================================
function pad(str, length) {
  str = String(str);
  const spaces = length - str.length;
  if (spaces <= 0) return str;
  return str + '\u00A0'.repeat(spaces);
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function sendRichTable(chatId, htmlContent, replyMarkup, isEdit = false, messageId = null) {
  try {
    const payload = {
      chat_id: chatId,
      rich_message: { html: htmlContent },
      reply_markup: replyMarkup,
    };

    if (isEdit) {
      payload.message_id = messageId;
      return await bot.api.editMessageText(payload);
    } else {
      return await bot.api.sendRichMessage(payload);
    }
  } catch (err) {
    console.error('Gagal kirim Rich Message, fallback ke teks biasa:', err.response?.data || err.message);
    const plainText = htmlContent.replace(/<[^>]*>?/gm, '');
    try {
      if (isEdit) {
        return await bot.api.editMessageText({ chat_id: chatId, message_id: messageId, text: plainText, reply_markup: replyMarkup });
      } else {
        return await bot.api.sendMessage({ chat_id: chatId, text: plainText, reply_markup: replyMarkup });
      }
    } catch (fallbackErr) {
      console.error('Fallback edit gagal, kirim pesan baru:', fallbackErr.response?.data || fallbackErr.message);
      if (isEdit && messageId) {
        await bot.api.deleteMessage({ chat_id: chatId, message_id: messageId }).catch(() => {});
      }
      try {
        return await bot.api.sendRichMessage({ chat_id: chatId, rich_message: { html: htmlContent }, reply_markup: replyMarkup });
      } catch {
        return await bot.api.sendMessage({ chat_id: chatId, text: plainText, reply_markup: replyMarkup }).catch(() => {});
      }
    }
  }
}

// ============================================================
// ==================== LOADING MODULE =========================
// ============================================================
const SPINNER = ['⏳', '⌛', '🔄'];

async function withLoading(chatId, label, onFinish, durationMs = 600) {
  const loadingMsg = await bot.api.sendMessage({ chat_id: chatId, text: `${SPINNER[0]} ${label}` });
  let i = 0;
  let stopped = false;
  let pendingEdit = Promise.resolve();

  const interval = setInterval(() => {
    if (stopped) return;
    i = (i + 1) % SPINNER.length;
    pendingEdit = bot.api.editMessageText({
      chat_id: chatId,
      message_id: loadingMsg.message_id,
      text: `${SPINNER[i]} ${label}`,
    }).catch(() => {});
  }, 500);

  const [result] = await Promise.all([
    onFinish(loadingMsg),
    new Promise((r) => setTimeout(r, durationMs)),
  ]);

  stopped = true;
  clearInterval(interval);
  await pendingEdit;

  if (result) {
    await sendRichTable(chatId, result.text, result.reply_markup, true, loadingMsg.message_id);
  }
  return loadingMsg;
}

async function withLoadingCallback(ctx, label, onFinish, durationMs = 600) {
  const chatId = ctx.chat.id;
  const messageId = ctx.message.message_id;
  const hasPhoto = !!(ctx.message.photo && ctx.message.photo.length > 0);

  await bot.api.answerCallbackQuery({ callback_query_id: ctx.id }).catch(() => {});

  let stopped = false;
  let pendingEdit = Promise.resolve();

  const editLoading = async (text) => {
    if (stopped) return;
    try {
      if (hasPhoto) await bot.api.editMessageCaption({ chat_id: chatId, message_id: messageId, caption: text });
      else await bot.api.editMessageText({ chat_id: chatId, message_id: messageId, text: text });
    } catch (_) {}
  };

  pendingEdit = editLoading(`${SPINNER[0]} ${label}`);
  let i = 0;
  const interval = setInterval(() => {
    if (stopped) return;
    i = (i + 1) % SPINNER.length;
    pendingEdit = editLoading(`${SPINNER[i]} ${label}`);
  }, 500);

  const [result] = await Promise.all([
    onFinish(),
    new Promise((r) => setTimeout(r, durationMs)),
  ]);

  stopped = true;
  clearInterval(interval);
  await pendingEdit;

  if (result) {
    if (hasPhoto) {
      await bot.api.deleteMessage({ chat_id: chatId, message_id: messageId }).catch(() => {});
      await sendRichTable(chatId, result.text, result.reply_markup);
    } else {
      await sendRichTable(chatId, result.text, result.reply_markup, true, messageId);
    }
  }
}

// ============================================================
// ==================== STATE MANAGEMENT =======================
// ============================================================
const userState = new Map();
function stateKey(userId, chatId) { return `${userId}:${chatId}`; }
function setState(userId, chatId, data) { userState.set(stateKey(userId, chatId), data); }
function getState(userId, chatId) { return userState.get(stateKey(userId, chatId)); }
function clearState(userId, chatId) { userState.delete(stateKey(userId, chatId)); }
setInterval(() => {
  const now = Date.now();
  for (const [key, st] of userState.entries()) { if (now - st.createdAt > 5 * 60 * 1000) userState.delete(key); }
}, 60 * 1000);

const db = { approvedUsers: new Set(), owners: new Set([CONFIG.MAIN_ADMIN_ID]), allUsers: new Set([CONFIG.MAIN_ADMIN_ID]) };

function isOwner(userId) {
  return userId === CONFIG.MAIN_ADMIN_ID || db.owners.has(userId);
}

async function resolveTelegramUser(userId) {
  try {
    const chat = await bot.api.getChat({ chat_id: userId });
    const name = escapeHtml(chat.first_name || chat.username || 'User');
    const username = chat.username ? `@${escapeHtml(chat.username)}` : '-';
    return { id: userId, name, username };
  } catch {
    return { id: userId, name: 'Unknown', username: '-' };
  }
}

// ============================================================
// ==================== HELPER BANNER ==========================
// ============================================================
async function sendWithBanner(chatId, caption, replyMarkup) {
  try {
    await bot.api.sendPhoto({ chat_id: chatId, photo: CONFIG.BANNER_URL }).catch(() => {});
    return await sendRichTable(chatId, caption, replyMarkup);
  } catch (err) {
    return await sendRichTable(chatId, caption, replyMarkup);
  }
}

function generateCredentials(baseName) {
  const clean = baseName.replace(/[^a-zA-Z0-9]/g, '').toUpperCase() || 'PANEL';
  const rand = Math.floor(1000 + Math.random() * 9000);
  return { username: `${clean}${rand}`, password: `${clean}${rand}` };
}

async function isUserJoined(userId) {
  try {
    const ch = await bot.api.getChatMember({ chat_id: CONFIG.REQUIRED_CHANNEL_ID, user_id: userId });
    if (['left', 'kicked'].includes(ch.status)) return false;
    const gr = await bot.api.getChatMember({ chat_id: CONFIG.REQUIRED_GROUP_ID, user_id: userId });
    if (['left', 'kicked'].includes(gr.status)) return false;
    return true;
  } catch (err) { return false; }
}

// ============================================================
// ================== PTERODACTYL API ==========================
// ============================================================
async function createPteroUser({ email, username, password }) {
  try {
    const res = await axios.post(`${CONFIG.PTERO_URL}/api/application/users`, {
      email, username: username.toLowerCase(), first_name: username, last_name: 'Panel', password,
    }, { headers: { Authorization: `Bearer ${CONFIG.PTERO_API_KEY}`, 'Content-Type': 'application/json', Accept: 'application/json' } });
    return res.data.attributes.id;
  } catch (err) {
    console.error('Create user error:', err.response?.data || err.message);
    return null;
  }
}

async function getFreeAllocation() {
  try {
    const res = await axios.get(`${CONFIG.PTERO_URL}/api/application/nodes/${CONFIG.PTERO_NODE_ID}/allocations`, {
      headers: { Authorization: `Bearer ${CONFIG.PTERO_API_KEY}`, Accept: 'application/json' },
    });
    const allocations = res.data.data;
    const free = allocations.find((a) => a.attributes.assigned === false);
    if (free) return free.attributes.id;
    return null;
  } catch (err) {
    console.error('Gagal cari alokasi:', err.response?.data || err.message);
    return null;
  }
}

async function createPteroServer({ userId, serverName, ramMB, egg }) {
  try {
    const env = {};
    for (const [k, v] of Object.entries(egg.environment || {})) env[k] = String(v);

    if (!env.CMD_RUN) env.CMD_RUN = 'npm start';

    const disk = ramMB === 0 ? 0 : ramMB * (egg.disk_multiplier || 2);

    const allocationId = await getFreeAllocation();
    if (!allocationId) throw new Error('Tidak ada port (allocation) kosong di Node ini.');

    const res = await axios.post(`${CONFIG.PTERO_URL}/api/application/servers`, {
      name: serverName,
      user: userId,
      egg: egg.egg_id,
      docker_image: egg.docker_image,
      startup: egg.startup,
      environment: env,
      limits: { memory: ramMB, swap: 0, disk, io: 500, cpu: 0 },
      feature_limits: { databases: 5, backups: 3, allocations: 1 },
      allocation: { default: allocationId },
    }, { headers: { Authorization: `Bearer ${CONFIG.PTERO_API_KEY}`, 'Content-Type': 'application/json', Accept: 'application/json' } });
    return res.data.attributes;
  } catch (err) {
    console.error('Create server error:', err.response?.data || err.message);
    return null;
  }
}

async function getPteroServers(page = 1, perPage = 10) {
  try {
    const res = await axios.get(`${CONFIG.PTERO_URL}/api/application/servers?page=${page}&per_page=${perPage}`, {
      headers: { Authorization: `Bearer ${CONFIG.PTERO_API_KEY}`, Accept: 'application/json' },
    });
    return {
      ok: true,
      data: res.data.data || [],
      pagination: res.data.meta?.pagination || { current_page: 1, total_pages: 1, total: 0 },
    };
  } catch (err) {
    return { ok: false, error: err.response?.data?.errors?.[0]?.detail || err.message };
  }
}

async function getPteroUsers(page = 1, perPage = 10) {
  try {
    const res = await axios.get(`${CONFIG.PTERO_URL}/api/application/users?page=${page}&per_page=${perPage}`, {
      headers: { Authorization: `Bearer ${CONFIG.PTERO_API_KEY}`, Accept: 'application/json' },
    });
    return {
      ok: true,
      data: res.data.data || [],
      pagination: res.data.meta?.pagination || { current_page: 1, total_pages: 1, total: 0 },
    };
  } catch (err) {
    return { ok: false, error: err.response?.data?.errors?.[0]?.detail || err.message };
  }
}

async function deletePteroServer(serverId, force = false) {
  try {
    const endpoint = force
      ? `${CONFIG.PTERO_URL}/api/application/servers/${serverId}/force`
      : `${CONFIG.PTERO_URL}/api/application/servers/${serverId}`;
    await axios.delete(endpoint, {
      headers: { Authorization: `Bearer ${CONFIG.PTERO_API_KEY}`, Accept: 'application/json' },
    });
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      status: err.response?.status,
      error: err.response?.data?.errors?.[0]?.detail || err.message,
    };
  }
}

async function deletePteroUser(userId) {
  try {
    await axios.delete(`${CONFIG.PTERO_URL}/api/application/users/${userId}`, {
      headers: { Authorization: `Bearer ${CONFIG.PTERO_API_KEY}`, Accept: 'application/json' },
    });
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      status: err.response?.status,
      error: err.response?.data?.errors?.[0]?.detail || err.message,
    };
  }
}

// ============================================================
// ==================== BUILD MESSAGES =========================
// ============================================================
function buildWelcomeMessage(user) {
  const n = user.first_name || user.username;
  return `\n<b>↪𝐈𝐧𝐠𝐞𝐭 𝐘𝐚 𝐊𝐨𝐧𝐭𝐨𝐥 𝐊𝐚𝐥𝐨 𝐁𝐮𝐚𝐭 𝐏𝐚𝐧𝐞𝐥 𝐃𝐢𝐩𝐚𝐤𝐞 𝐍𝐲𝐞𝐭, 𝐇𝐚𝐫𝐠𝐚𝐢𝐧 𝐀𝐝𝐦𝐢𝐧 𝐘𝐚, 𝐓𝐡𝐚𝐧𝐤𝐬</b>\n\n` +
    `<blockquote><table bordered striped>\n` +
    `<tr><td><b>NAMA</b></td><td>${pad(':', 3)}${n}</td></tr>\n` +
    `<tr><td><b>ID</b></td><td>${pad(':', 3)}${user.id}</td></tr>\n` +
    `<tr><td><b>DEVELOPER</b></td><td>${pad(':', 3)}@YourDev</td></tr>\n` +
    `<tr><td><b>VERSION</b></td><td>${pad(':', 3)}v3.2.0</td></tr>\n` +
    `<tr><td><b>RAM VPS</b></td><td>${pad(':', 3)}8GB</td></tr>\n` +
    `<tr><td><b>VPS RUNTIME</b></td><td>${pad(':', 3)}Online ✅</td></tr>\n` +
    `<tr><td><b>PING</b></td><td>${pad(':', 3)}20ms</td></tr>\n` +
    `</table></blockquote>\n\n<b>📋 SILAHKAN PILIH MENU DIBAWAH INI</b>\n`;
}

function buildPanelDataMessage({ username, password, domain, eggLabel, ramLabel }) {
  return `\n<b>✅ DATA PANEL ANDA SUDAH SIAP</b>\n\n` +
    `<blockquote><table bordered striped>\n` +
    `<tr><td><b>USERNAME</b></td><td>${pad(':', 3)}<code>${username}</code></td></tr>\n` +
    `<tr><td><b>PASSWORD</b></td><td>${pad(':', 3)}<code>${password}</code></td></tr>\n` +
    `<tr><td><b>DOMAIN</b></td><td>${pad(':', 3)}${domain}</td></tr>\n` +
    `<tr><td><b>EGG</b></td><td>${pad(':', 3)}${eggLabel}</td></tr>\n` +
    `<tr><td><b>RAM</b></td><td>${pad(':', 3)}${ramLabel}</td></tr>\n` +
    `</table></blockquote>\n\n<b>⚠️ SIMPAN DATA BAIK-BAIK</b>\n`;
}

function panelKeyboard(username, password, domain) {
  return { inline_keyboard: [
    [{ text: '📋 SALIN USERNAME', callback_data: `copy_user_${username}`, style: 'primary' }],
    [{ text: '📋 SALIN PASSWORD', callback_data: `copy_pass_${password}`, style: 'primary' }],
    [{ text: '🚀 LOGIN PANEL', url: domain, style: 'success' }],
  ] };
}

function buildMainMenuKeyboard() {
  return { inline_keyboard: [
    [{ text: '➥ C-PANEL', callback_data: 'menu_cpanel', style: 'primary' }],
    [{ text: 'ℹ️ INFO BOT', callback_data: 'menu_info', style: 'primary' }],
    [{ text: '📢 BROADCAST', callback_data: 'menu_broadcast', style: 'danger' }, { text: '📣 CHANNEL', url: CONFIG.CHANNEL_URL, style: 'success' }],
    [{ text: '👥 GROUP', url: CONFIG.GROUP_URL, style: 'success' }, { text: '👑 MENU OWNER', callback_data: 'menu_owner', style: 'danger' }],
  ] };
}

function buildRamKeyboard() {
  return { inline_keyboard: [
    [{ text: '1 GB', callback_data: 'ram_1gb', style: 'primary' }, { text: '2 GB', callback_data: 'ram_2gb', style: 'primary' }, { text: '3 GB', callback_data: 'ram_3gb', style: 'primary' }],
    [{ text: '4 GB', callback_data: 'ram_4gb', style: 'primary' }, { text: '5 GB', callback_data: 'ram_5gb', style: 'primary' }, { text: '6 GB', callback_data: 'ram_6gb', style: 'primary' }],
    [{ text: '7 GB', callback_data: 'ram_7gb', style: 'primary' }, { text: '8 GB', callback_data: 'ram_8gb', style: 'primary' }, { text: '9 GB', callback_data: 'ram_9gb', style: 'primary' }],
    [{ text: '♾️ UNLIMITED', callback_data: 'ram_unli', style: 'success' }],
    [{ text: '👑 ADMIN PANEL (10GB)', callback_data: 'ram_cadp', style: 'success' }],
    [{ text: '↩ Kembali', callback_data: 'menu_home', style: 'danger' }],
  ] };
}

function buildEggKeyboard() {
  const rows = EGGS.map((egg) => [{ text: egg.label, callback_data: `egg_${egg.key}`, style: 'primary' }]);
  rows.push([{ text: '↩ Kembali', callback_data: 'menu_cpanel', style: 'danger' }]);
  return { inline_keyboard: rows };
}

async function buildListServResult(page = 1) {
  const res = await getPteroServers(page, 10);
  if (!res.ok) {
    return {
      text: `❌ Gagal mengambil daftar server:\n<code>${escapeHtml(res.error)}</code>`,
      reply_markup: { inline_keyboard: [[{ text: '🔙 Menu Owner', callback_data: 'menu_owner', style: 'danger' }]] },
    };
  }

  const { data, pagination } = res;
  if (data.length === 0) {
    return {
      text: `<b>🖥️ LIST SERVER PANEL</b>\n\nBelum ada server yang terdaftar.`,
      reply_markup: { inline_keyboard: [[{ text: '🔙 Menu Owner', callback_data: 'menu_owner', style: 'danger' }]] },
    };
  }

  let rows = '';
  for (const item of data) {
    const s = item.attributes;
    const ram = s.limits?.memory === 0 ? 'UNLI' : `${Math.round(((s.limits?.memory || 0) / 1024) * 10) / 10}GB`;
    const status = s.suspended ? '⛔' : '✅';
    rows += `<tr><td><b>#${s.id}</b></td><td>${escapeHtml(s.name)}</td><td>${ram} ${status}</td></tr>\n`;
  }

  const text = `<b>🖥️ LIST SERVER PANEL (${pagination.total})</b>\n` +
    `Halaman: <b>${pagination.current_page}/${pagination.total_pages}</b>\n\n` +
    `<blockquote><table bordered striped>\n` +
    `<tr><td><b>ID</b></td><td><b>NAMA SERVER</b></td><td><b>RAM</b></td></tr>\n` +
    rows +
    `</table></blockquote>\n\n💡 Hapus server: <code>/deleteserv ID</code>`;

  const nav = [];
  if (pagination.current_page > 1) nav.push({ text: '⬅️ Prev', callback_data: `listserv_page_${pagination.current_page - 1}`, style: 'primary' });
  if (pagination.current_page < pagination.total_pages) nav.push({ text: 'Next ➡️', callback_data: `listserv_page_${pagination.current_page + 1}`, style: 'primary' });

  const keyboard = [];
  if (nav.length) keyboard.push(nav);
  keyboard.push([{ text: '🔙 Menu Owner', callback_data: 'menu_owner', style: 'danger' }]);

  return { text, reply_markup: { inline_keyboard: keyboard } };
}

async function buildListUsrResult(page = 1) {
  const res = await getPteroUsers(page, 10);
  if (!res.ok) {
    return {
      text: `❌ Gagal mengambil daftar user:\n<code>${escapeHtml(res.error)}</code>`,
      reply_markup: { inline_keyboard: [[{ text: '🔙 Menu Owner', callback_data: 'menu_owner', style: 'danger' }]] },
    };
  }

  const { data, pagination } = res;
  if (data.length === 0) {
    return {
      text: `<b>👤 LIST USER PANEL</b>\n\nBelum ada user yang terdaftar.`,
      reply_markup: { inline_keyboard: [[{ text: '🔙 Menu Owner', callback_data: 'menu_owner', style: 'danger' }]] },
    };
  }

  let rows = '';
  for (const item of data) {
    const u = item.attributes;
    const role = u.root_admin ? '👑' : '👤';
    rows += `<tr><td><b>#${u.id}</b></td><td>${role} ${escapeHtml(u.username)}</td><td>${escapeHtml(u.email)}</td></tr>\n`;
  }

  const text = `<b>👤 LIST USER PANEL (${pagination.total})</b>\n` +
    `Halaman: <b>${pagination.current_page}/${pagination.total_pages}</b>\n\n` +
    `<blockquote><table bordered striped>\n` +
    `<tr><td><b>ID</b></td><td><b>USERNAME</b></td><td><b>EMAIL</b></td></tr>\n` +
    rows +
    `</table></blockquote>\n\n💡 Hapus user: <code>/deleteusr ID</code>`;

  const nav = [];
  if (pagination.current_page > 1) nav.push({ text: '⬅️ Prev', callback_data: `listusr_page_${pagination.current_page - 1}`, style: 'primary' });
  if (pagination.current_page < pagination.total_pages) nav.push({ text: 'Next ➡️', callback_data: `listusr_page_${pagination.current_page + 1}`, style: 'primary' });

  const keyboard = [];
  if (nav.length) keyboard.push(nav);
  keyboard.push([{ text: '🔙 Menu Owner', callback_data: 'menu_owner', style: 'danger' }]);

  return { text, reply_markup: { inline_keyboard: keyboard } };
}

async function buildListResllResult() {
  const resellers = [...db.approvedUsers].filter((id) => !isOwner(id));
  if (resellers.length === 0) {
    return {
      text: `<b>💼 LIST RESELLER (MEMBER ADD)</b>\n\nBelum ada reseller yang terdaftar (ketik <code>ADD</code> di group).`,
      reply_markup: { inline_keyboard: [[{ text: '🔙 Menu Owner', callback_data: 'menu_owner', style: 'danger' }]] },
    };
  }

  const resolved = await Promise.all(resellers.slice(0, 30).map(resolveTelegramUser));
  let rows = '';
  resolved.forEach((u, idx) => {
    rows += `<tr><td><b>${idx + 1}.</b></td><td>${u.name} (${u.username})</td><td><code>${u.id}</code></td></tr>\n`;
  });

  const extra = resellers.length > 30 ? `\n\n<i>Menampilkan 30 dari ${resellers.length} reseller.</i>` : '';
  return {
    text: `<b>💼 LIST RESELLER (${resellers.length})</b>\n\n` +
      `<blockquote><table bordered striped>\n` +
      `<tr><td><b>NO</b></td><td><b>NAMA</b></td><td><b>ID</b></td></tr>\n` +
      rows +
      `</table></blockquote>${extra}`,
    reply_markup: { inline_keyboard: [[{ text: '🔙 Menu Owner', callback_data: 'menu_owner', style: 'danger' }]] },
  };
}

async function buildListAdminResult() {
  const admins = [...new Set([CONFIG.MAIN_ADMIN_ID, ...db.owners])];
  const resolved = await Promise.all(admins.map(resolveTelegramUser));

  let rows = '';
  resolved.forEach((u, idx) => {
    const tag = u.id === CONFIG.MAIN_ADMIN_ID ? '👑 MAIN' : '🛡️ OWNER';
    rows += `<tr><td><b>${idx + 1}.</b></td><td>${tag} • ${u.name} (${u.username})</td><td><code>${u.id}</code></td></tr>\n`;
  });

  return {
    text: `<b>👑 LIST ADMIN / OWNER (${admins.length})</b>\n\n` +
      `<blockquote><table bordered striped>\n` +
      `<tr><td><b>NO</b></td><td><b>NAMA</b></td><td><b>ID</b></td></tr>\n` +
      rows +
      `</table></blockquote>`,
    reply_markup: { inline_keyboard: [[{ text: '🔙 Menu Owner', callback_data: 'menu_owner', style: 'danger' }]] },
  };
}

// ============================================================
// ================= PROCESS CREATE PANEL ======================
// ============================================================
async function processCreatePanel({ chatId, user, ramKey, eggKey, serverName }) {
  const ramMB = RAM_MAP[ramKey], egg = EGG_MAP[eggKey];
  if (ramMB === undefined || !egg) return bot.api.sendMessage({ chat_id: chatId, text: '❌ Data RAM atau Egg tidak valid.' });

  const { username, password } = generateCredentials(serverName);
  const email = `${username.toLowerCase()}@bot.local`;

  await bot.api.sendMessage({ chat_id: chatId, text: `⏳ Membuat panel <b>${serverName}</b> dengan ${egg.label} RAM ${ramMB === 0 ? 'UNLIMITED' : ramMB / 1024 + 'GB'}...`, parse_mode: 'HTML' });

  const newUserId = await createPteroUser({ email, username, password });
  if (!newUserId) return bot.api.sendMessage({ chat_id: chatId, text: '❌ Gagal membuat user di panel. Coba lagi.' });

  const server = await createPteroServer({ userId: newUserId, serverName, ramMB, egg });
  if (!server) return bot.api.sendMessage({ chat_id: chatId, text: '❌ Gagal membuat server (Port Penuh / Error Pterodactyl).' });

  const domain = `${CONFIG.PTERO_URL}`;
  const ramLabel = ramMB === 0 ? 'UNLIMITED' : ramMB / 1024 + 'GB';
  const panelDataMsg = buildPanelDataMessage({ username, password, domain, eggLabel: egg.label, ramLabel });

  try {
    await sendRichTable(user.id, panelDataMsg, panelKeyboard(username, password, domain));
  } catch (err) {
    return bot.api.sendMessage({ chat_id: chatId, text: `⚠️ ${user.first_name}, silakan START bot di private dulu agar data panel terkirim.` });
  }

  await bot.api.sendMessage({ chat_id: chatId, text: `✅ <b>DATA PANEL ANDA SUDAH DI KIRIM KE PRIVATE</b>\n👤 ${user.first_name}`, parse_mode: 'HTML' });
  await sendNotifToChannel({ user, serverName, ramMB, egg, username });
}

async function sendNotifToChannel({ user, serverName, ramMB, egg, username }) {
  const caption = `\n<b>🧾 STRUK PEMBUATAN PANEL</b>\n\n` +
    `<blockquote><table bordered striped>\n` +
    `<tr><td><b>USER</b></td><td>${pad(':', 3)}${user.first_name}</td></tr>\n` +
    `<tr><td><b>ID</b></td><td>${pad(':', 3)}${user.id}</td></tr>\n` +
    `<tr><td><b>PANEL</b></td><td>${pad(':', 3)}${serverName}</td></tr>\n` +
    `<tr><td><b>EGG</b></td><td>${pad(':', 3)}${egg.label}</td></tr>\n` +
    `<tr><td><b>RAM</b></td><td>${pad(':', 3)}${ramMB === 0 ? 'UNLIMITED' : ramMB / 1024 + 'GB'}</td></tr>\n` +
    `<tr><td><b>USERNAME</b></td><td>${pad(':', 3)}<code>${username}</code></td></tr>\n` +
    `<tr><td><b>STATUS</b></td><td>${pad(':', 3)}✅ SUCCESS</td></tr>\n` +
    `</table></blockquote>\n`;

  const imgPath = path.join(__dirname, 'struk.jpg');
  try {
    if (fs.existsSync(imgPath)) await bot.api.sendPhoto({ chat_id: CONFIG.REQUIRED_CHANNEL_ID, photo: fs.createReadStream(imgPath), caption: 'Struk Pembuatan Panel', parse_mode: 'HTML' });
    else await bot.api.sendPhoto({ chat_id: CONFIG.REQUIRED_CHANNEL_ID, photo: CONFIG.BANNER_URL, caption: 'Struk Pembuatan Panel' });

    await sendRichTable(CONFIG.REQUIRED_CHANNEL_ID, caption);
  } catch (err) {
    await sendRichTable(CONFIG.REQUIRED_CHANNEL_ID, caption).catch(() => {});
  }
}

function validateAccess(user, chatType, ramKey) {
  if (chatType === 'private') {
    if (!db.owners.has(user.id) && user.id !== CONFIG.MAIN_ADMIN_ID) return '❌ Hanya ADMIN yang bisa membuat panel di private.\nSilakan buat di group dengan mengetik ADD.';
  } else if (['group', 'supergroup'].includes(chatType)) {
    if (!db.approvedUsers.has(user.id) && !db.owners.has(user.id)) return `❌ ${user.first_name}, ketik ADD dulu untuk mendapatkan akses.`;
  } else { return '❌ Buat panel hanya di group / private admin.'; }
  return null;
}

// ============================================================
// ====================== HANDLERS ============================
// ============================================================
bot.on('new_chat_members', async (ctx) => {
  for (const member of ctx.message.new_chat_members) {
    if (member.is_bot) continue;
    const name = member.first_name || member.username;
    const welcomeText = `👋 <b>Halo ${name}!</b>\n\nMakasih Dah Gabung, Ketik <code>ADD</code> untuk Membuat Panel.`;
    await bot.api.sendMessage({ chat_id: ctx.chat.id, text: welcomeText, parse_mode: 'HTML' }).catch(() => {});
  }
});

bot.command('start', async (ctx) => {
  const user = ctx.from; db.allUsers.add(user.id);

  if (!(await isUserJoined(user.id))) {
    return bot.api.sendMessage({
      chat_id: ctx.chat.id,
      text: '⚠️ Join dulu lah nyet!',
      reply_markup: { inline_keyboard: [[{ text: '📢 JOIN CHANNEL', url: CONFIG.CHANNEL_URL, style: 'primary' }], [{ text: '👥 JOIN GROUP', url: CONFIG.GROUP_URL, style: 'success' }]] },
    });
  }

  await bot.api.sendChatAction({ chat_id: ctx.chat.id, action: 'upload_photo' }).catch(() => {});
  await sendWithBanner(ctx.chat.id, buildWelcomeMessage(user), buildMainMenuKeyboard());
});

bot.hears(/^ADD$/i, async (ctx) => {
  if (!['group', 'supergroup'].includes(ctx.chat.type)) return;
  const user = ctx.from; db.allUsers.add(user.id);

  if (!(await isUserJoined(user.id))) return bot.api.sendMessage({ chat_id: ctx.chat.id, text: `⚠️ ${user.first_name}, Anda wajib JOIN Channel & Group dulu!` });

  db.approvedUsers.add(user.id);
  await bot.api.sendMessage({ chat_id: ctx.chat.id, text: `✅ ${user.first_name} sekarang bisa membuat panel di group ini.\n\nCara 1 (GUI): Ketik /start lalu pilih [🎛️ C-PANEL]\nCara 2 (Cepat): /1gb namapanel`, parse_mode: 'HTML' });
});

bot.command('owner', async (ctx) => {
  if (ctx.from.id !== CONFIG.MAIN_ADMIN_ID) return bot.api.sendMessage({ chat_id: ctx.chat.id, text: '❌ Khusus Admin Utama.' });
  if (!ctx.message.reply_to_message) return bot.api.sendMessage({ chat_id: ctx.chat.id, text: '❌ Reply ke pesan user dulu.' });

  const target = ctx.message.reply_to_message.from;
  db.owners.add(target.id); db.approvedUsers.add(target.id);
  await bot.api.sendMessage({ chat_id: ctx.chat.id, text: `✅ ${target.first_name} (${target.id}) sekarang jadi OWNER & ADMIN GROUP.` });
  try {
    await bot.api.promoteChatMember({ chat_id: ctx.chat.id, user_id: target.id, can_change_info: true, can_delete_messages: true, can_invite_users: true, can_restrict_members: true, can_pin_messages: true, can_promote_members: false });
  } catch (err) { console.error('Gagal promote:', err.message); }
});

bot.command('delowner', async (ctx) => {
  if (ctx.from.id !== CONFIG.MAIN_ADMIN_ID) return bot.api.sendMessage({ chat_id: ctx.chat.id, text: '❌ Khusus Admin Utama.' });
  if (!ctx.message.reply_to_message) return bot.api.sendMessage({ chat_id: ctx.chat.id, text: '❌ Reply ke pesan user dulu.' });

  db.owners.delete(ctx.message.reply_to_message.from.id);
  await bot.api.sendMessage({ chat_id: ctx.chat.id, text: `✅ ${ctx.message.reply_to_message.from.first_name} bukan OWNER lagi.` });
});

bot.hears(/^\/broadcast\s+([\s\S]+)$/, async (ctx) => {
  if (ctx.from.id !== CONFIG.MAIN_ADMIN_ID && !db.owners.has(ctx.from.id)) return bot.api.sendMessage({ chat_id: ctx.chat.id, text: '❌ Khusus Admin.' });

  await withLoading(ctx.chat.id, 'Mengirim broadcast...', async () => {
    let sent = 0, failed = 0;
    for (const uid of [...db.allUsers]) {
      try { await bot.api.sendMessage({ chat_id: uid, text: ctx.match[1], parse_mode: 'HTML' }); sent++; } catch { failed++; }
    }
    return { text: `✅ Broadcast selesai.\nTerkirim: ${sent}\nGagal: ${failed}` };
  }, 600);
});

bot.hears(/^\/listserv(?:\s+(\d+))?$/i, async (ctx) => {
  if (!isOwner(ctx.from.id)) return bot.api.sendMessage({ chat_id: ctx.chat.id, text: '❌ Khusus Owner.' });
  const page = parseInt(ctx.match[1], 10) || 1;
  await withLoading(ctx.chat.id, 'Mengambil list server...', () => buildListServResult(page), 600);
});

bot.hears(/^\/listusr(?:\s+(\d+))?$/i, async (ctx) => {
  if (!isOwner(ctx.from.id)) return bot.api.sendMessage({ chat_id: ctx.chat.id, text: '❌ Khusus Owner.' });
  const page = parseInt(ctx.match[1], 10) || 1;
  await withLoading(ctx.chat.id, 'Mengambil list user...', () => buildListUsrResult(page), 600);
});

bot.hears(/^\/deleteserv(?:\s+(\d+)(?:\s+(force))?)?$/i, async (ctx) => {
  if (!isOwner(ctx.from.id)) return bot.api.sendMessage({ chat_id: ctx.chat.id, text: '❌ Khusus Owner.' });

  const serverId = ctx.match[1];
  const force = Boolean(ctx.match[2]);
  if (!serverId) {
    return bot.api.sendMessage({
      chat_id: ctx.chat.id,
      text: '❌ Format salah!\nGunakan: <code>/deleteserv ID_SERVER</code>\nPaksa hapus: <code>/deleteserv ID_SERVER force</code>\n\nCek ID server via /listserv',
      parse_mode: 'HTML',
    });
  }

  await withLoading(ctx.chat.id, `Menghapus server #${serverId}...`, async () => {
    const res = await deletePteroServer(serverId, force);
    if (!res.ok) {
      return {
        text: `❌ Gagal menghapus server <b>#${serverId}</b>.\nAlasan: <code>${escapeHtml(res.error)}</code>` +
          (force ? '' : `\n\n💡 Jika node offline, coba: <code>/deleteserv ${serverId} force</code>`),
      };
    }
    return { text: `✅ Server <b>#${serverId}</b> berhasil dihapus${force ? ' (Force Delete)' : ''}.` };
  }, 600);
});

bot.hears(/^\/deleteusr(?:\s+(\d+))?$/i, async (ctx) => {
  if (!isOwner(ctx.from.id)) return bot.api.sendMessage({ chat_id: ctx.chat.id, text: '❌ Khusus Owner.' });

  const userId = ctx.match[1];
  if (!userId) {
    return bot.api.sendMessage({
      chat_id: ctx.chat.id,
      text: '❌ Format salah!\nGunakan: <code>/deleteusr ID_USER</code>\n\nCek ID user via /listusr',
      parse_mode: 'HTML',
    });
  }

  await withLoading(ctx.chat.id, `Menghapus user #${userId}...`, async () => {
    const res = await deletePteroUser(userId);
    if (!res.ok) {
      return {
        text: `❌ Gagal menghapus user <b>#${userId}</b>.\nAlasan: <code>${escapeHtml(res.error)}</code>\n\n💡 Pastikan user tersebut tidak memiliki server aktif (hapus dulu via <code>/deleteserv</code>).`,
      };
    }
    return { text: `✅ User <b>#${userId}</b> berhasil dihapus dari panel.` };
  }, 600);
});

bot.command('listresll', async (ctx) => {
  if (!isOwner(ctx.from.id)) return bot.api.sendMessage({ chat_id: ctx.chat.id, text: '❌ Khusus Owner.' });
  await withLoading(ctx.chat.id, 'Mengambil list reseller...', () => buildListResllResult(), 600);
});

bot.command('listadmin', async (ctx) => {
  if (!isOwner(ctx.from.id)) return bot.api.sendMessage({ chat_id: ctx.chat.id, text: '❌ Khusus Owner.' });
  await withLoading(ctx.chat.id, 'Mengambil list admin...', () => buildListAdminResult(), 600);
});

const panelRegex = /^\/(1gb|2gb|3gb|4gb|5gb|6gb|7gb|8gb|9gb|unli|cadp)\s+(.+?)(?:,(\d+))?$/i;
bot.hears(panelRegex, async (ctx) => {
  const user = ctx.from; db.allUsers.add(user.id);
  if (!(await isUserJoined(user.id))) return bot.api.sendMessage({ chat_id: ctx.chat.id, text: '⚠️ Anda harus JOIN Channel & Group dulu!' });

  const ramKey = ctx.match[1].toLowerCase(), serverName = ctx.match[2].trim().split(',')[0]?.trim();
  if (!serverName || serverName.length < 3) return bot.api.sendMessage({ chat_id: ctx.chat.id, text: '❌ Nama panel minimal 3 karakter.' });

  const accessError = validateAccess(user, ctx.chat.type, ramKey);
  if (accessError) return bot.api.sendMessage({ chat_id: ctx.chat.id, text: accessError });

  await withLoading(ctx.chat.id, 'Sedang membuat panel...', async () => {
    await processCreatePanel({ chatId: ctx.chat.id, user, ramKey, eggKey: 'nodejs_v1', serverName });
    return null;
  }, 600);
});

bot.on('message', async (ctx) => {
  if (!ctx.message.text || ctx.message.text.startsWith('/')) return;

  const st = getState(ctx.from.id, ctx.chat.id);
  if (!st || st.step !== 'await_name') return;

  const serverName = ctx.message.text.trim();
  if (serverName.length < 3) return bot.api.sendMessage({ chat_id: ctx.chat.id, text: '❌ Nama panel minimal 3 karakter.' });
  if (serverName.length > 30) return bot.api.sendMessage({ chat_id: ctx.chat.id, text: '❌ Nama panel maksimal 30 karakter.' });
  if (!/^[a-zA-Z0-9 _-]+$/.test(serverName)) return bot.api.sendMessage({ chat_id: ctx.chat.id, text: '❌ Masukan Nama Panel Lu' });

  const { ramKey, eggKey } = st;
  clearState(ctx.from.id, ctx.chat.id);
  await processCreatePanel({ chatId: ctx.chat.id, user: ctx.from, ramKey, eggKey, serverName });
});

bot.on('callback_query', async (ctx) => {
  try {
    const data = ctx.callbackQuery.data;
    const user = ctx.callbackQuery.from;
    const chatId = ctx.callbackQuery.message.chat.id;
    const chatType = ctx.callbackQuery.message.chat.type;
    const messageId = ctx.callbackQuery.message.message_id;

    if (!(await isUserJoined(user.id))) return bot.api.answerCallbackQuery({ callback_query_id: ctx.callbackQuery.id, text: '⚠️ Join Channel & Group dulu!', show_alert: true });

    db.allUsers.add(user.id);

    if (data === 'menu_home') return withLoadingCallback({ id: ctx.callbackQuery.id, chat: { id: chatId }, message: { message_id: messageId } }, 'Memuat menu utama...', async () => ({ text: buildWelcomeMessage(user), reply_markup: buildMainMenuKeyboard() }));

    if (data === 'menu_cpanel') {
      if (chatType === 'private' && !db.owners.has(user.id) && user.id !== CONFIG.MAIN_ADMIN_ID) return bot.api.answerCallbackQuery({ callback_query_id: ctx.callbackQuery.id, text: '❌ Hanya ADMIN yang bisa akses di private. Ketik ADD di group.', show_alert: true });
      return withLoadingCallback({ id: ctx.callbackQuery.id, chat: { id: chatId }, message: { message_id: messageId } }, 'Membuka C-Panel...', async () => ({
        text: `<b>🎛️ C-PANEL — PILIH RAM</b>\n\nSilakan pilih RAM:\n\n` +
          `<blockquote><table bordered striped>\n` +
          `<tr><td><b>»1GB</b></td><td>${pad('➥', 3)}RAM 1000</td></tr>\n` +
          `<tr><td><b>»2GB</b></td><td>${pad('➥', 3)}RAM 2000</td></tr>\n` +
          `<tr><td><b>»3GB</b></td><td>${pad('➥', 3)}RAM 3000</td></tr>\n` +
          `<tr><td><b>»4GB</b></td><td>${pad('➥', 3)}RAM 4000</td></tr>\n` +
          `<tr><td><b>»5GB</b></td><td>${pad('➥', 3)}RAM 5000</td></tr>\n` +
          `<tr><td><b>»6GB</b></td><td>${pad('➥', 3)}RAM 6000</td></tr>\n` +
          `<tr><td><b>»7GB</b></td><td>${pad('➥', 3)}RAM 7000</td></tr>\n` +
          `<tr><td><b>»8GB</b></td><td>${pad('➥', 3)}RAM 8000</td></tr>\n` +
          `<tr><td><b>»9GB</b></td><td>${pad('➥', 3)}RAM 9000</td></tr>\n` +
          `<tr><td><b>»UNLIMITED</b></td><td>${pad('➥', 3)}RAM UNLIMITED</td></tr>\n` +
          `<tr><td><b>»ADMIN PANEL</b></td><td>${pad('➥', 3)}RAM 10GB (Khusus Member ADD)</td></tr>\n` +
          `</table></blockquote>\n\n💡 Setelah pilih RAM, pilih <b>Egg</b>, lalu <b>nama panel</b>.`,
        reply_markup: buildRamKeyboard(),
      }));
    }

    if (data === 'menu_info') {
      return withLoadingCallback({ id: ctx.callbackQuery.id, chat: { id: chatId }, message: { message_id: messageId } }, 'Mengambil info bot...', async () => {
        const botInfo = await bot.api.getMe();
        const uptime = process.uptime();
        return {
          text: `<b>ℹ️ INFO BOT</b>\n\n` +
            `<blockquote><table bordered striped>\n` +
            `<tr><td><b>NAMA BOT</b></td><td>${pad(':', 3)}${botInfo.first_name}</td></tr>\n` +
            `<tr><td><b>USERNAME</b></td><td>${pad(':', 3)}@${botInfo.username}</td></tr>\n` +
            `<tr><td><b>VERSION</b></td><td>${pad(':', 3)}v3.2.0</td></tr>\n` +
            `<tr><td><b>UPTIME</b></td><td>${pad(':', 3)}${Math.floor(uptime / 3600)}j ${Math.floor((uptime % 3600) / 60)}m</td></tr>\n` +
            `<tr><td><b>STATUS</b></td><td>${pad(':', 3)}✅ ONLINE</td></tr>\n` +
            `</table></blockquote>`,
          reply_markup: { inline_keyboard: [[{ text: '↩ Kembali', callback_data: 'menu_home', style: 'danger' }]] },
        };
      });
    }

    if (data === 'menu_broadcast') {
      if (user.id !== CONFIG.MAIN_ADMIN_ID && !db.owners.has(user.id)) return bot.api.answerCallbackQuery({ callback_query_id: ctx.callbackQuery.id, text: '❌ Khusus Admin.', show_alert: true });
      return withLoadingCallback({ id: ctx.callbackQuery.id, chat: { id: chatId }, message: { message_id: messageId } }, 'Membuka Broadcast...', async () => ({
        text: `<b>📢 BROADCAST</b>\n\nKirim format:\n<code>/broadcast pesan</code>`,
        reply_markup: { inline_keyboard: [[{ text: '↩ Kembali', callback_data: 'menu_home', style: 'danger' }]] },
      }));
    }

    if (data === 'menu_owner') {
      if (!isOwner(user.id)) return bot.api.answerCallbackQuery({ callback_query_id: ctx.callbackQuery.id, text: '❌ Khusus Owner.', show_alert: true });
      return withLoadingCallback({ id: ctx.callbackQuery.id, chat: { id: chatId }, message: { message_id: messageId } }, 'Membuka Menu Owner...', async () => ({
        text: `<b>👑 MENU OWNER</b>\n\n` +
          `<blockquote><table bordered striped>\n` +
          `<tr><td><b>/owner</b></td><td>${pad(':', 3)}Jadikan owner</td></tr>\n` +
          `<tr><td><b>/delowner</b></td><td>${pad(':', 3)}Hapus owner</td></tr>\n` +
          `<tr><td><b>/listserv</b></td><td>${pad(':', 3)}List server panel</td></tr>\n` +
          `<tr><td><b>/listusr</b></td><td>${pad(':', 3)}List user panel</td></tr>\n` +
          `<tr><td><b>/deleteserv</b></td><td>${pad(':', 3)}Hapus server (/deleteserv id)</td></tr>\n` +
          `<tr><td><b>/deleteusr</b></td><td>${pad(':', 3)}Hapus user (/deleteusr id)</td></tr>\n` +
          `<tr><td><b>/listresll</b></td><td>${pad(':', 3)}List reseller (member ADD)</td></tr>\n` +
          `<tr><td><b>/listadmin</b></td><td>${pad(':', 3)}List admin & owner bot</td></tr>\n` +
          `<tr><td><b>/installpanel</b></td><td>${pad(':', 3)}Install panel via SSH</td></tr>\n` +
          `<tr><td><b>/uninstallpanel</b></td><td>${pad(':', 3)}Uninstall panel via SSH</td></tr>\n` +
          `<tr><td><b>/login</b></td><td>${pad(':', 3)}Cek status VPS via SSH</td></tr>\n` +
          `</table></blockquote>`,
        reply_markup: {
          inline_keyboard: [
            [{ text: '🖥️ List Server', callback_data: 'listserv_page_1', style: 'primary' }, { text: '👤 List User', callback_data: 'listusr_page_1', style: 'primary' }],
            [{ text: '💼 List Reseller', callback_data: 'owner_listresll', style: 'primary' }, { text: '👑 List Admin', callback_data: 'owner_listadmin', style: 'primary' }],
            [{ text: '🔙 Kembali', callback_data: 'menu_home', style: 'danger' }],
          ],
        },
      }));
    }

    if (data.startsWith('listserv_page_')) {
      if (!isOwner(user.id)) return bot.api.answerCallbackQuery({ callback_query_id: ctx.callbackQuery.id, text: '❌ Khusus Owner.', show_alert: true });
      const page = parseInt(data.replace('listserv_page_', ''), 10) || 1;
      return withLoadingCallback({ id: ctx.callbackQuery.id, chat: { id: chatId }, message: { message_id: messageId } }, 'Mengambil daftar server...', () => buildListServResult(page), 600);
    }

    if (data.startsWith('listusr_page_')) {
      if (!isOwner(user.id)) return bot.api.answerCallbackQuery({ callback_query_id: ctx.callbackQuery.id, text: '❌ Khusus Owner.', show_alert: true });
      const page = parseInt(data.replace('listusr_page_', ''), 10) || 1;
      return withLoadingCallback({ id: ctx.callbackQuery.id, chat: { id: chatId }, message: { message_id: messageId } }, 'Mengambil daftar user...', () => buildListUsrResult(page), 600);
    }

    if (data === 'owner_listresll') {
      if (!isOwner(user.id)) return bot.api.answerCallbackQuery({ callback_query_id: ctx.callbackQuery.id, text: '❌ Khusus Owner.', show_alert: true });
      return withLoadingCallback({ id: ctx.callbackQuery.id, chat: { id: chatId }, message: { message_id: messageId } }, 'Mengambil daftar reseller...', () => buildListResllResult(), 600);
    }

    if (data === 'owner_listadmin') {
      if (!isOwner(user.id)) return bot.api.answerCallbackQuery({ callback_query_id: ctx.callbackQuery.id, text: '❌ Khusus Owner.', show_alert: true });
      return withLoadingCallback({ id: ctx.callbackQuery.id, chat: { id: chatId }, message: { message_id: messageId } }, 'Mengambil daftar admin...', () => buildListAdminResult(), 600);
    }

    if (data.startsWith('ram_')) {
      const ramKey = data.replace('ram_', '').toLowerCase();
      setState(user.id, chatId, { step: 'await_egg', ramKey, chatType, createdAt: Date.now() });
      return withLoadingCallback({ id: ctx.callbackQuery.id, chat: { id: chatId }, message: { message_id: messageId } }, 'Memilih RAM...', async () => ({
        text: `<b>🥚 PILIH EGG</b>\n\nRAM dipilih: <b>${RAM_MAP[ramKey] === 0 ? 'UNLIMITED' : RAM_MAP[ramKey] / 1024 + 'GB'}</b>\n\nPilih jenis egg/server:`,
        reply_markup: buildEggKeyboard(),
      }));
    }

    if (data.startsWith('egg_')) {
      const eggKey = data.replace('egg_', ''), egg = EGG_MAP[eggKey];
      const st = getState(user.id, chatId);
      if (!st || st.step !== 'await_egg') return bot.api.answerCallbackQuery({ callback_query_id: ctx.callbackQuery.id, text: '❌ Sesi kadaluarsa. Mulai dari C-Panel.', show_alert: true });
      setState(user.id, chatId, { step: 'await_name', ramKey: st.ramKey, eggKey, chatType, createdAt: Date.now() });
      return withLoadingCallback({ id: ctx.callbackQuery.id, chat: { id: chatId }, message: { message_id: messageId } }, 'Memilih Egg...', async () => ({
        text: `<b>📝 MASUKKAN NAMA PANEL</b>\n\n` +
          `<blockquote><table bordered striped>\n` +
          `<tr><td><b>RAM</b></td><td>${pad(':', 3)}${RAM_MAP[st.ramKey] === 0 ? 'UNLIMITED' : RAM_MAP[st.ramKey] / 1024 + 'GB'}</td></tr>\n` +
          `<tr><td><b>EGG</b></td><td>${pad(':', 3)}${egg.label}</td></tr>\n` +
          `</table></blockquote>\n\nKetik nama panel (min 3, maks 30 karakter):\nContoh: <code>serverku</code>`,
        reply_markup: { inline_keyboard: [[{ text: '↩ Batal', callback_data: 'menu_home', style: 'danger' }]] },
      }));
    }

    if (data.startsWith('copy_user_') || data.startsWith('copy_pass_')) {
      const text = data.replace(/^copy_(user|pass)_/, '');
      await bot.api.answerCallbackQuery({ callback_query_id: ctx.callbackQuery.id, text: `📋 ${text}` });
      await bot.api.sendMessage({ chat_id: chatId, text: `\`${text}\``, parse_mode: 'MarkdownV2' });
      return;
    }

    await bot.api.answerCallbackQuery({ callback_query_id: ctx.callbackQuery.id }).catch(() => {});
  } catch (err) {
    console.error('Callback error:', err.response?.data || err.message || err);
    await bot.api.answerCallbackQuery({ callback_query_id: ctx.callbackQuery.id, text: '❌ Terjadi kesalahan, coba lagi.', show_alert: true }).catch(() => {});
  }
});

// Panggil setup SSH di paling bawah
setupSSHFeatures(bot, CONFIG);

bot.on('polling_error', (err) => console.error('Polling error:', err.message));
console.log('🤖 Bot berjalan... (v3.2.0 - Modular SSH)');
