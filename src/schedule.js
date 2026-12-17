export const UNIT_URL = 'https://timetable.marsu.ru/timetable/web/site/unit?unit=5dd5a638-8d64-11eb-569b-02b65c856db0';
export const BASE = 'https://timetable.marsu.ru';

const UA = 'Mozilla/5.0 (compatible; MarsuScheduleBot/1.0; +local-bot)';

function clean(s = '') {
  return s
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function decodeEntities(s = '') {
  return s
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

async function fetchHtml(url) {
  const res = await fetch(url, {
    headers: { 'user-agent': UA, 'accept-language': 'ru,en;q=0.8' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} при загрузке ${url}`);
  return await res.text();
}

export async function fetchGroups() {
  const html = await fetchHtml(UNIT_URL);
  // Structure: <h3>1 курс</h3> ... <a href="/timetable/web/timetable/group?group=569">ЛД-11</a>
  const courses = [];
  // Split by course headings
  const parts = html.split(/<h3[^>]*>/i).slice(1);
  for (const part of parts) {
    const courseName = clean(part.split('</h3>')[0] || '');
    if (!/курс/i.test(courseName)) continue;
    const groups = [];
    const re = /href="([^"]*\/timetable\/group\?group=(\d+)[^"]*)"[^>]*>\s*([^<]+?)\s*<\/a>/gi;
    let m;
    while ((m = re.exec(part))) {
      groups.push({ id: m[2], name: clean(m[3]) });
    }
    // dedupe by id
    const seen = new Set();
    const uniq = groups.filter((g) => (seen.has(g.id) ? false : (seen.add(g.id), true)));
    if (uniq.length) courses.push({ course: courseName, groups: uniq });
  }
  return courses;
}

export function groupUrl(groupId, week) {
  const u = new URL(`${BASE}/timetable/web/timetable/group`);
  u.searchParams.set('group', String(groupId));
  if (week) u.searchParams.set('week', String(week));
  return u.toString();
}

export async function fetchSchedule(groupId, week) {
  const url = groupUrl(groupId, week);
  const html = await fetchHtml(url);

  const titleMatch = html.match(/<h\d[^>]*>\s*<span>\s*([^<]*Расписание[^<]*)<\/span>/i);
  const weekLabelMatch = html.match(/switcher__link_active"[^>]*>\s*([^<]+?)\s*<\/a>/i);
  const groupNameMatch = html.match(/<h\d[^>]*class="[^"]*color[^"]*"[^>]*>\s*([^<]+?)\s*<\/h\d>/i)
    || html.match(/>\s*ЛД-[^<]+|ПЕ-[^<]+/); // fallback

  // Better group name from breadcrumb last item
  let groupName = '';
  const bc = [...html.matchAll(/<a[^>]*href="[^"]*\/timetable\/group\?group=\d+[^"]*"[^>]*>\s*([^<]+)\s*<\/a>/gi)].map(m=>clean(m[1]));
  // breadcrumb may not contain self as link; take h? 
  const h3s = [...html.matchAll(/<h3[^>]*>([\s\S]*?)<\/h3>/gi)].map(m=>clean(m[1]));
  // The page has "Расписание..." h3 and also breadcrumb shows group name as plain text item
  const bcPlain = html.match(/breadcrumb[\s\S]*?<li[^>]*class="active"[^>]*>\s*([^<]+)\s*<\/li>/i);
  if (bcPlain) groupName = clean(bcPlain[1]);
  if (!groupName) {
    // try last breadcrumb-ish text
    const m = html.match(/timetable\/web\/site\/unit[^>]*>[^<]+<\/a>[\s\S]*?<li[^>]*>\s*([^<]{2,20})\s*<\/li>/i);
    if (m) groupName = clean(m[1]);
  }

  const prevMatch = html.match(/href="([^"]*?(?:[?&]|&amp;)week=(\d+)[^"]*)"[^>]*>\s*Предыдущая неделя/i);
  const nextMatch = html.match(/href="([^"]*?(?:[?&]|&amp;)week=(\d+)[^"]*)"[^>]*>\s*Следующая неделя/i);

  const days = parseDays(html);

  return {
    url,
    groupId: String(groupId),
    groupName,
    title: titleMatch ? clean(titleMatch[1]) : '',
    weekLabel: weekLabelMatch ? clean(weekLabelMatch[1]) : '',
    prevWeek: prevMatch ? prevMatch[2] : null,
    nextWeek: nextMatch ? nextMatch[2] : null,
    days,
  };
}

function parseDays(html) {
  const days = [];
  const dayRe = /<li class="schedule__day">([\s\S]*?)<\/ul>\s*<\/li>/gi;
  let dm;
  while ((dm = dayRe.exec(html))) {
    const block = dm[1];
    const date = clean((block.match(/class="schedule__date">\s*([^<]+)</i) || [])[1] || '');
    if (!date) continue;
    const items = parseLessons(block);
    days.push({ date, items });
  }
  return days;
}

function parseLessons(dayBlock) {
  const items = [];
  // Each top-level lesson is <li class="lesson lesson-info"> ... </li>
  // but there can be nested structures; split carefully by <li class="lesson
  const lessonChunks = dayBlock.split(/<li class="lesson[^"]*">/i).slice(1);
  for (const chunk of lessonChunks) {
    // cut at the matching closing boundary: next lesson starts or end of lessons ul
    const lhtml = chunk.split(/<\/li>\s*(?=<li class="lesson|$)/i)[0];
    const item = parseLessonBlock(lhtml);
    if (item.entries.length) items.push(item);
  }
  return mergeByTime(items);
}

function parseLessonBlock(html) {
  // A lesson block can contain multiple subgroup entries.
  // Each entry has a time, optional group badge, subject, teacher, location.
  // We detect entries by looking for 'times' blocks.
  const timeMatches = [...html.matchAll(/class="times"[\s\S]*?<i[^>]*><\/i>\s*([\s\S]*?)<\/div>/gi)];
  if (timeMatches.length === 0) {
    // sometimes structure differs
    const subject = clean((html.match(/class="subject">([\s\S]*?)<\/div>/i) || [])[1] || '');
    if (!subject) return { entries: [] };
    return { entries: [{ time: '', group: '', subject, type: '', teacher: '', teacherInfo: '', location: '' }] };
  }

  // The HTML structure: for subgroups, each subgroup has group + subject + teacher + location after a time
  // but sometimes one time has one group. We'll parse by scanning "blocks" separated by subgroup markers or times.
  // Easier approach: split into segments starting at each times occurrence, but keep subgroup label context.
  const segments = [];
  const timeRe = /class="times"[\s\S]*?<i[^>]*><\/i>\s*([\s\S]*?)<\/div>/gi;
  let m;
  const indices = [];
  while ((m = timeRe.exec(html))) indices.push({ index: m.index, time: clean(m[1]), full: m[0] });
  for (let i = 0; i < indices.length; i++) {
    const start = indices[i].index;
    const end = i + 1 < indices.length ? indices[i + 1].index : html.length;
    segments.push({ time: indices[i].time, html: html.slice(start, end) });
  }

  // Also find group badges that may appear before the time (for subgroup case)
  // Look backwards from first time for group-type
  const entries = segments.map((seg, idx) => {
    // group badge may be inside this segment or right before it (for first segment)
    let group = '';
    const groupMatch = seg.html.match(/class="group-type"[\s\S]*?title="([^"]+)"/i)
      || seg.html.match(/class="group-type"[\s\S]*?<span[^>]*>([\s\S]*?)<\/span>/i);
    if (groupMatch) group = clean(groupMatch[1]);

    // If no group found in segment, look before segment in original html (for pattern where badge precedes time)
    if (!group && idx === 0) {
      const before = html.slice(0, indices[0].index);
      const gm = [...before.matchAll(/class="group-type"[\s\S]*?title="([^"]+)"/gi)].pop();
      if (gm) group = clean(gm[1]);
    }
    // For subsequent segments, also look between previous segment end and this time for a group badge
    if (!group && idx > 0) {
      const between = html.slice(indices[idx - 1].index, indices[idx].index);
      // group badge might be in between (belongs to current)
      // but be careful not to steal previous; check if previous already took it
      // heuristic: if between has group-type and previous segment didn't contain it
      const gm = between.match(/class="group-type"[\s\S]*?title="([^"]+)"/i);
      const prevHad = segments[idx-1].html.match(/class="group-type"/i);
      if (gm && !prevHad) group = clean(gm[1]);
    }

    const subjectRaw = (seg.html.match(/class="subject">([\s\S]*?)<\/div>/i) || [])[1] || '';
    const subject = clean(subjectRaw.replace(/<span[^>]*class="lesson-type"[^>]*>[\s\S]*?<\/span>/gi, ''));
    const type = clean((subjectRaw.match(/class="lesson-type"[^>]*>([\s\S]*?)<\/span>/i) || [])[1] || '');

    const teacherBlock = (seg.html.match(/class="teacher">([\s\S]*?)<\/div>/i) || [])[1] || '';
    const teacher = clean((teacherBlock.match(/<a[^>]*>([\s\S]*?)<\/a>/i) || [])[1] || '');
    const teacherInfo = clean((teacherBlock.match(/class="teacher-info"[^>]*>([\s\S]*?)<\/span>/i) || [])[1] || '');

    const location = clean((seg.html.match(/class="location"[\s\S]*?<i[^>]*><\/i>\s*([\s\S]*?)<\/div>/i) || [])[1] || '');

    return { time: seg.time, group, subject, type, teacher, teacherInfo, location };
  }).filter(e => e.subject || e.time);

  return { entries };
}

function mergeByTime(items) {
  // items are already in order; each item may have multiple entries (subgroups same slot)
  return items;
}

export function formatDay(day, { compact = false } = {}) {
  if (!day || !day.items || day.items.length === 0) {
    return `📅 ${day?.date || ''}\n\nПар нет.`;
  }
  const lines = [`📅 ${day.date}`, ''];
  for (const item of day.items) {
    for (const e of item.entries) {
      const time = e.time ? `⏰ ${e.time}` : '';
      const subj = e.subject ? `📚 ${e.subject}` : '';
      const type = e.type ? ` (${e.type})` : '';
      const group = e.group ? ` [${e.group}]` : '';
      const teacher = e.teacher ? `👤 ${e.teacher}` : '';
      const loc = e.location ? `📍 ${e.location}` : '';
      const block = [time + group, subj + type, teacher, loc].filter(Boolean).join('\n');
      lines.push(block);
      lines.push('');
    }
  }
  return lines.join('\n').trim();
}

export function formatWeek(schedule) {
  const headerParts = [];
  if (schedule.groupName) headerParts.push(`Группа: ${schedule.groupName}`);
  if (schedule.title) headerParts.push(schedule.title);
  else if (schedule.weekLabel) headerParts.push(`Неделя: ${schedule.weekLabel}`);
  const header = headerParts.length ? headerParts.join('\n') : 'Расписание';

  if (!schedule.days.length) {
    return `${header}\n\nНа эту неделю занятий не найдено.`;
  }
  const parts = [header, ''];
  for (const day of schedule.days) {
    parts.push(formatDay(day));
    parts.push('');
    parts.push('────────────');
    parts.push('');
  }
  // remove trailing separator
  while (parts.length && (parts[parts.length - 1] === '' || parts[parts.length - 1] === '────────────')) parts.pop();
  return parts.join('\n');
}
