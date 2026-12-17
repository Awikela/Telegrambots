import { Bot, InlineKeyboard, Keyboard, webhookCallback } from 'grammy';
import dotenv from 'dotenv';
import http from 'node:http';
import { fetchGroups, fetchSchedule, formatDay, formatWeek } from './schedule.js';
import { getUser, setUserGroup } from './store.js';

dotenv.config();

const token = process.env.BOT_TOKEN;
if (!token) {
  console.error('Не задан BOT_TOKEN. Создайте файл .env (см. .env.example).');
  process.exit(1);
}

const bot = new Bot(token);

// Simple in-memory caches (reduce load on timetable site)
const groupsCache = { data: null, ts: 0 };
const scheduleCache = new Map(); // key: groupId:week -> {data, ts}
const GROUPS_TTL = 10 * 60 * 1000;
const SCHEDULE_TTL = 5 * 60 * 1000;

async function getGroupsCached() {
  const now = Date.now();
  if (groupsCache.data && now - groupsCache.ts < GROUPS_TTL) return groupsCache.data;
  const data = await fetchGroups();
  groupsCache.data = data;
  groupsCache.ts = now;
  return data;
}

async function getScheduleCached(groupId, week) {
  const key = `${groupId}:${week || 'current'}`;
  const now = Date.now();
  const hit = scheduleCache.get(key);
  if (hit && now - hit.ts < SCHEDULE_TTL) return hit.data;
  const data = await fetchSchedule(groupId, week);
  scheduleCache.set(key, { data, ts: now });
  // also cache under resolved week key
  if (!week && data.weekLabel) {
    // no-op; key already 'current'
  }
  return data;
}

function mainMenu() {
  return new Keyboard()
    .text('Сегодня').text('Завтра').row()
    .text('Эта неделя').text('След. неделя').row()
    .text('Выбрать группу').text('Моя группа')
    .resized()
    .persistent();
}

function weekNavKeyboard(groupId, prevWeek, nextWeek) {
  const kb = new InlineKeyboard();
  if (prevWeek) kb.text('⬅️ Пред. неделя', `week:${groupId}:${prevWeek}`);
  if (nextWeek) kb.text('След. неделя ➡️', `week:${groupId}:${nextWeek}`);
  return kb;
}

function norm(s = '') {
  return s.toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
}

function dayDateKey(dateStr) {
  // dateStr like "14 дек., пн." or "14 декабря..." -> extract day number
  const m = dateStr.match(/(\d{1,2})\s*([а-яa-z]+)/i);
  if (!m) return null;
  const day = parseInt(m[1], 10);
  const monRaw = norm(m[2]).slice(0, 3);
  const months = { 'янв':0,'фев':1,'мар':2,'апр':3,'мая':4,'май':4,'июн':5,'июл':6,'авг':7,'сен':8,'окт':9,'ноя':10,'дек':11 };
  const month = months[monRaw];
  if (month === undefined) return null;
  return { day, month };
}

function isSameDay(dateStr, targetDate) {
  const k = dayDateKey(dateStr);
  if (!k) return false;
  return k.day === targetDate.getDate() && k.month === targetDate.getMonth();
}

function findDay(schedule, targetDate) {
  return schedule.days.find((d) => isSameDay(d.date, targetDate));
}

async function ensureGroup(ctx) {
  const user = getUser(ctx.chat.id);
  if (!user || !user.groupId) {
    await ctx.reply('Сначала выберите группу.', { reply_markup: mainMenu() });
    await sendGroupSelection(ctx);
    return null;
  }
  return user;
}

async function sendGroupSelection(ctx) {
  let courses;
  try {
    courses = await getGroupsCached();
  } catch (e) {
    await ctx.reply('Не удалось загрузить список групп. Попробуйте позже.\n' + e.message);
    return;
  }
  if (!courses.length) {
    await ctx.reply('Группы не найдены.');
    return;
  }
  // Show courses as inline buttons, then groups
  const kb = new InlineKeyboard();
  for (const c of courses) {
    kb.text(c.course, `course:${encodeURIComponent(c.course)}`).row();
  }
  await ctx.reply('Выберите курс (Медицинский институт):', { reply_markup: kb });
}

async function sendCourseGroups(ctx, courseName) {
  const courses = await getGroupsCached();
  const course = courses.find((c) => norm(c.course) === norm(courseName));
  if (!course) {
    await ctx.reply('Курс не найден. Попробуйте ещё раз: /start');
    return;
  }
  const kb = new InlineKeyboard();
  for (const g of course.groups) {
    // callback data has size limit; keep it small
    kb.text(g.name, `group:${g.id}`).row();
  }
  kb.text('⬅️ К курсам', 'courses');
  await ctx.reply(`${courseName}. Выберите группу:`, { reply_markup: kb });
}

async function replyWithSchedule(ctx, groupId, week, { dayOnly = null, fallbackNextWeek = false } = {}) {
  await ctx.replyWithChatAction('typing');
  let schedule;
  try {
    schedule = await getScheduleCached(groupId, week);
  } catch (e) {
    await ctx.reply('Не удалось загрузить расписание с сайта.\n' + e.message);
    return;
  }

  if (dayOnly) {
    let day = findDay(schedule, dayOnly);
    let usedSchedule = schedule;

    // If requested day is not in current week (e.g. tomorrow is next week), try next week.
    if (!day && fallbackNextWeek && !week && schedule.nextWeek) {
      try {
        const next = await getScheduleCached(groupId, schedule.nextWeek);
        const nextDay = findDay(next, dayOnly);
        if (nextDay) {
          usedSchedule = next;
          day = nextDay;
        }
      } catch {
        // ignore fallback errors
      }
    }

    const header = `${usedSchedule.groupName ? 'Группа: ' + usedSchedule.groupName + '\n' : ''}`;
    if (!day) {
      const label = dayOnly.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', weekday: 'short' });
      await ctx.reply(`${header}📅 ${label}\n\nПар нет или день не найден в этой неделе.`, {
        reply_markup: weekNavKeyboard(groupId, usedSchedule.prevWeek, usedSchedule.nextWeek),
      });
      return;
    }
    await ctx.reply(`${header}${formatDay(day)}`, {
      reply_markup: weekNavKeyboard(groupId, usedSchedule.prevWeek, usedSchedule.nextWeek),
    });
    return;
  }

  const text = formatWeek(schedule);
  // Telegram message limit ~4096 chars; split if needed
  const chunks = splitMessage(text, 3800);
  for (let i = 0; i < chunks.length; i++) {
    const isLast = i === chunks.length - 1;
    await ctx.reply(chunks[i], isLast ? { reply_markup: weekNavKeyboard(groupId, schedule.prevWeek, schedule.nextWeek) } : {});
  }
}

function splitMessage(text, maxLen) {
  if (text.length <= maxLen) return [text];
  const parts = [];
  let rest = text;
  while (rest.length > maxLen) {
    let cut = rest.lastIndexOf('\n────────────\n', maxLen);
    if (cut < 200) cut = rest.lastIndexOf('\n\n', maxLen);
    if (cut < 200) cut = rest.lastIndexOf('\n', maxLen);
    if (cut < 200) cut = maxLen;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

bot.command('start', async (ctx) => {
  const user = getUser(ctx.chat.id);
  const name = user?.groupName ? `\nТекущая группа: ${user.groupName}.` : '';
  await ctx.reply(
    `Привет! Я показываю расписание Медицинского института МарГУ.${name}\n\nВыберите действие:`,
    { reply_markup: mainMenu() }
  );
  if (!user?.groupId) {
    await sendGroupSelection(ctx);
  }
});

bot.command('group', sendGroupSelection);
bot.command('today', async (ctx) => {
  const user = await ensureGroup(ctx); if (!user) return;
  await replyWithSchedule(ctx, user.groupId, undefined, { dayOnly: new Date() });
});
bot.command('tomorrow', async (ctx) => {
  const user = await ensureGroup(ctx); if (!user) return;
  const d = new Date(); d.setDate(d.getDate() + 1);
  await replyWithSchedule(ctx, user.groupId, undefined, { dayOnly: d, fallbackNextWeek: true });
});
bot.command('week', async (ctx) => {
  const user = await ensureGroup(ctx); if (!user) return;
  await replyWithSchedule(ctx, user.groupId, undefined);
});

bot.on('callback_query:data', async (ctx) => {
  const data = ctx.callbackQuery.data;
  // Answer callback ASAP to avoid Telegram "query is too old" timeout.
  try { await ctx.answerCallbackQuery(); } catch {}
  try {
    if (data === 'courses') {
      await sendGroupSelection(ctx);
      return;
    }
    if (data.startsWith('course:')) {
      const courseName = decodeURIComponent(data.slice('course:'.length));
      await sendCourseGroups(ctx, courseName);
      return;
    }
    if (data.startsWith('group:')) {
      const groupId = data.slice('group:'.length);
      // find name
      const courses = await getGroupsCached();
      let groupName = `Группа ${groupId}`;
      for (const c of courses) {
        const g = c.groups.find((x) => x.id === groupId);
        if (g) { groupName = g.name; break; }
      }
      setUserGroup(ctx.chat.id, { id: groupId, name: groupName });
      await ctx.reply(`Группа сохранена: ${groupName}`, { reply_markup: mainMenu() });
      await replyWithSchedule(ctx, groupId, undefined, { dayOnly: new Date() });
      return;
    }
    if (data.startsWith('week:')) {
      const [, groupId, week] = data.split(':');
      await replyWithSchedule(ctx, groupId, week);
      return;
    }
  } catch (e) {
    console.error('callback error', e);
    try { await ctx.reply('Ошибка: ' + e.message); } catch {}
  }
});

bot.hears('Сегодня', async (ctx) => {
  const user = await ensureGroup(ctx); if (!user) return;
  await replyWithSchedule(ctx, user.groupId, undefined, { dayOnly: new Date() });
});
bot.hears('Завтра', async (ctx) => {
  const user = await ensureGroup(ctx); if (!user) return;
  const d = new Date(); d.setDate(d.getDate() + 1);
  await replyWithSchedule(ctx, user.groupId, undefined, { dayOnly: d, fallbackNextWeek: true });
});
bot.hears('Эта неделя', async (ctx) => {
  const user = await ensureGroup(ctx); if (!user) return;
  await replyWithSchedule(ctx, user.groupId, undefined);
});
bot.hears('След. неделя', async (ctx) => {
  const user = await ensureGroup(ctx); if (!user) return;
  // load current to discover next week id
  try {
    const current = await getScheduleCached(user.groupId, undefined);
    if (current.nextWeek) {
      await replyWithSchedule(ctx, user.groupId, current.nextWeek);
    } else {
      await ctx.reply('Не удалось определить следующую неделю.');
    }
  } catch (e) {
    await ctx.reply('Не удалось загрузить расписание.\n' + e.message);
  }
});
bot.hears('Выбрать группу', async (ctx) => { await sendGroupSelection(ctx); });
bot.hears('Моя группа', async (ctx) => {
  const user = getUser(ctx.chat.id);
  if (!user?.groupId) {
    await ctx.reply('Группа не выбрана.', { reply_markup: mainMenu() });
    await sendGroupSelection(ctx);
    return;
  }
  await ctx.reply(`Текущая группа: ${user.groupName} (id: ${user.groupId})`, { reply_markup: mainMenu() });
});

bot.on('message:text', async (ctx) => {
  // Allow typing group name manually
  const text = ctx.message.text.trim();
  if (text.startsWith('/')) return;
  // ignore menu texts handled above
  const menu = ['Сегодня','Завтра','Эта неделя','След. неделя','Выбрать группу','Моя группа'];
  if (menu.includes(text)) return;
  try {
    const courses = await getGroupsCached();
    const q = norm(text);
    const matches = [];
    for (const c of courses) for (const g of c.groups) {
      if (norm(g.name) === q || norm(g.name).includes(q)) matches.push(g);
    }
    if (matches.length === 1) {
      setUserGroup(ctx.chat.id, matches[0]);
      await ctx.reply(`Группа сохранена: ${matches[0].name}`, { reply_markup: mainMenu() });
      await replyWithSchedule(ctx, matches[0].id, undefined, { dayOnly: new Date() });
      return;
    }
    if (matches.length > 1 && matches.length <= 20) {
      const kb = new InlineKeyboard();
      for (const g of matches.slice(0, 20)) kb.text(g.name, `group:${g.id}`).row();
      await ctx.reply('Найдено несколько групп:', { reply_markup: kb });
      return;
    }
    if (matches.length > 20) {
      await ctx.reply('Слишком много совпадений, уточните название группы.');
      return;
    }
  } catch (e) {
    // fall through
  }
  await ctx.reply('Не понял запрос. Используйте кнопки меню или напишите название группы (например: ЛД-11).', { reply_markup: mainMenu() });
});

bot.catch((err) => {
  console.error('Bot error:', err);
});

const port = process.env.PORT;
const webhookBase = process.env.WEBHOOK_BASE_URL; // e.g. https://your-app.onrender.com
const useWebhook = Boolean(port && webhookBase);

if (useWebhook) {
  const secretPath = `/webhook/${bot.token}`;
  const server = http.createServer((req, res) => {
    if (req.url === '/' || req.url === '/health') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('marsu-schedule-bot: ok');
      return;
    }
    if (req.url === secretPath && req.method === 'POST') {
      webhookCallback(bot, 'http')(req, res);
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  server.listen(port, async () => {
    console.log(`HTTP server listening on port ${port}`);
    const url = `${webhookBase.replace(/\/$/, '')}${secretPath}`;
    await bot.api.setWebhook(url);
    const me = await bot.api.getMe();
    console.log(`Webhook mode. Bot: @${me.username}`);
    console.log(`Webhook URL set.`);
  });
} else {
  // Optional HTTP health server (needed for some hosting platforms that require an open PORT).
  if (port) {
    http
      .createServer((_, res) => {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('marsu-schedule-bot: ok');
      })
      .listen(port, () => {
        console.log(`Health server listening on port ${port}`);
      });
  }

  // Ensure no stale webhook blocks polling updates.
  bot.api.deleteWebhook({ drop_pending_updates: false }).catch(() => {});

  bot.start({
    onStart: (info) => {
      console.log(`Бот запущен: @${info.username}`);
    },
  });

  // Graceful shutdown (polling mode)
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, () => {
      console.log(`Получен ${sig}, останавливаю бота...`);
      bot.stop();
    });
  }
}
