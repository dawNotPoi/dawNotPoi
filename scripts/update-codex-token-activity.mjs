#!/usr/bin/env node

import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

// 只在本机运行。T3 Code 的状态库与本地 Usage 扫描可能覆盖相同请求，禁止跨源求和。
const base = process.env.T3CODE_HOME || join(homedir(), '.t3');
const database = join(base, 'userdata', 'statev2.sqlite');
const DAY = 86_400_000;
const OFFSET = 8 * 3_600_000;
const DAYS = 30;
const dateKey = ms => new Date(ms + OFFSET).toISOString().slice(0, 10);

// 每个完成的 run 最多匹配一个成功的根回合。多次尝试和独立子代理不在此重复计入。
// 只提取计量字段，不取消息、标题、项目、模型原名、路径、账号或会话标识。
const query = `
WITH runs AS (
  SELECT r.run_id, date(r.completed_at, '+8 hours') AS day
  FROM orchestration_v2_projection_runs r
  JOIN orchestration_v2_projection_threads h ON h.thread_id = r.thread_id
  WHERE r.status = 'completed' AND h.deleted_at IS NULL
    AND r.thread_id NOT LIKE 'import:%' AND r.thread_id NOT LIKE 'thread:import:%'
    AND julianday(r.completed_at) BETWEEN julianday(?) AND julianday(?)
), turns AS (
  SELECT r.run_id, r.day,
    CASE
      WHEN p.driver = 'codex' THEN 'codex'
      WHEN json_array_length(t.payload_json, '$.turnTokenUsage.models') = 1
        AND lower(json_extract(t.payload_json, '$.turnTokenUsage.models[0]')) LIKE 'gemini-%'
        THEN 'gemini'
      ELSE 'other'
    END AS source,
    json_extract(t.payload_json, '$.turnTokenUsage.localCommand') AS local_cmd,
    json_extract(t.payload_json, '$.turnTokenUsage.usageStatus') AS quality,
    json_extract(t.payload_json, '$.turnTokenUsage.usageScope') AS scope,
    json_extract(t.payload_json, '$.turnTokenUsage.inputTokens') AS inp,
    json_extract(t.payload_json, '$.turnTokenUsage.outputTokens') AS outp
  FROM runs r
  LEFT JOIN orchestration_v2_projection_run_attempts a
    ON a.run_id = r.run_id AND a.status = 'completed'
  LEFT JOIN orchestration_v2_projection_provider_turns t
    ON t.run_attempt_id = a.attempt_id AND t.node_id = a.root_node_id AND t.status = 'completed'
  LEFT JOIN orchestration_v2_projection_provider_threads p
    ON p.provider_thread_id = t.provider_thread_id
), counted AS (
  SELECT day, run_id, count(*) AS matches, max(coalesce(local_cmd, 0)) AS local_cmd,
         min(source) AS source,
         max(CASE WHEN scope = 'main_agent' AND quality = 'complete'
           AND typeof(inp) = 'integer' AND typeof(outp) = 'integer' AND inp >= 0 AND outp >= 0
           THEN inp + outp END) AS tokens
  FROM turns GROUP BY day, run_id
)
SELECT day, source, count(*) AS runs, max(matches) AS matches,
       count(tokens) AS metered, sum(tokens) AS tokens
FROM counted WHERE local_cmd = 0
GROUP BY day, source ORDER BY day, source`;

function readActivity(now) {
  const days = Array.from({ length: DAYS }, (_, index) => ({
    day: dateKey(now - (DAYS - 1 - index) * DAY), runs: 0, codex: null, gemini: null,
  }));
  const db = new DatabaseSync(database, { readOnly: true, allowExtension: false });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=3000;');
    const rows = db.prepare(query).all(days[0].day + 'T00:00:00+08:00', new Date(now).toISOString());
    if (!rows.length) throw new Error('Empty window');
    for (const row of rows) {
      const day = days.find(item => item.day === row.day);
      if (!day || row.matches !== 1) throw new Error('Ambiguous run');
      day.runs += row.runs;
      if (row.source === 'codex' || row.source === 'gemini') {
        day[row.source] = { runs: row.runs, metered: row.metered, tokens: row.tokens };
      }
    }
    if (!days.some(day => day.codex?.metered || day.gemini?.metered)) {
      throw new Error('Missing counters');
    }
    return days;
  } finally {
    db.close();
  }
}

const fmtTokens = n => {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2).replace(/\.?0+$/, '')}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1).replace(/\.0$/, '')}K`;
  return String(n);
};

const themes = {
  light: {
    suffix: '',
    bg: '#ffffff',
    tileBg: '#f6f8fa',
    tileStroke: '#e6ebf1',
    pillBg: '#f6f8fa',
    pillStroke: '#d8dee4',
    stroke: '#d0d7de',
    divider: '#e7ebf1',
    ink: '#1f2328',
    muted: '#59636e',
    ramps: {
      runs: ['#eef2f6', '#d6e1ed', '#b1c3da', '#859ebc', '#56769e', '#304d71'],
      tokens: ['#eef2f6', '#cfe4ff', '#93c5fd', '#60a5fa', '#2563eb', '#1d4ed8'],
    },
  },
  dark: {
    suffix: '-dark',
    bg: '#0d1117',
    tileBg: '#161b22',
    tileStroke: '#262c36',
    pillBg: '#161b22',
    pillStroke: '#30363d',
    stroke: '#30363d',
    divider: '#21262d',
    ink: '#e6edf3',
    muted: '#8b949e',
    ramps: {
      runs: ['#161b22', '#263344', '#384e68', '#4f6e91', '#7093ba', '#9ab8d9'],
      tokens: ['#161b22', '#122b4d', '#194580', '#1f6feb', '#388bfd', '#58a6ff'],
    },
  },
};

export function summarize(days, theme) {
  const totalRuns = days.reduce((s, d) => s + d.runs, 0);
  const activeDays = days.filter(d => d.runs > 0).length;
  const dailyTokens = days.map(d => (d.codex?.tokens ?? 0) + (d.gemini?.tokens ?? 0));
  const totalTokens = dailyTokens.reduce((s, n) => s + n, 0);
  const meteredRuns = days.reduce((s, d) => s + (d.codex?.metered ?? 0) + (d.gemini?.metered ?? 0), 0);

  const runsPeak = Math.max(1, ...days.map(d => d.runs));
  const tokensPeak = Math.max(1, ...dailyTokens);

  const runCells = days.map(d => {
    const level = d.runs > 0 ? Math.min(5, Math.ceil(5 * Math.sqrt(d.runs / runsPeak))) : 0;
    return { color: theme.ramps.runs[level], title: `${d.day} · ${d.runs} completed runs` };
  });

  const tokenCells = days.map((d, i) => {
    const val = dailyTokens[i];
    const level = val > 0 ? Math.min(5, Math.ceil(5 * Math.sqrt(val / tokensPeak))) : 0;
    return {
      color: theme.ramps.tokens[level],
      title: `${d.day} · ${val > 0 ? `${fmtTokens(val)} tokens` : 'No metered tokens'}`,
    };
  });

  return [
    {
      key: 'runs',
      name: 'Completed runs',
      shortName: 'Runs',
      value: String(totalRuns),
      sub: `${activeDays} active days`,
      tint: theme.ramps.runs[5],
      cells: runCells,
    },
    {
      key: 'tokens',
      name: 'Total tokens',
      shortName: 'Tokens',
      value: totalTokens > 0 ? fmtTokens(totalTokens) : 'n/a',
      sub: `${meteredRuns} metered runs · incl. cache`,
      tint: theme.ramps.tokens[5],
      cells: tokenCells,
    },
  ];
}

function makeCard(width, height, title, description, theme, scale = 1) {
  const content = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width * scale}" height="${height * scale}" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="title desc">`,
    `<title id="title">${title}</title><desc id="desc">${description}</desc>`,
    '<style>text{font-family:"Segoe UI",Ubuntu,Arial,sans-serif;font-variant-numeric:tabular-nums}.mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace}</style>',
    `<rect x=".5" y=".5" width="${width - 1}" height="${height - 1}" rx="10" fill="${theme.bg}" stroke="${theme.stroke}"/>`,
  ];
  const add = text => content.push(text);
  const label = (x, y, text, size = 13, fill = theme.muted, weight = 400, anchor = 'start', cls = '') =>
    add(`<text x="${x}" y="${y}"${cls ? ` class="${cls}"` : ''} fill="${fill}" font-size="${size}" font-weight="${weight}" text-anchor="${anchor}">${text}</text>`);
  const done = () => [...content, '</svg>', ''].join('\n');
  return { label, add, done };
}

function drawRow(card, cells, x, y, step, w, h) {
  cells.forEach(({ color, title }, index) => {
    const left = +(x + step * index).toFixed(2);
    card.add(`<g><title>${title}</title><rect x="${left}" y="${y}" width="${w}" height="${h}" rx="${w < 10 ? 2 : 3}" fill="${color}"/></g>`);
  });
}

function renderTheme(days, theme) {
  const rows = summarize(days, theme);
  const desc = `Rolling 30-day local T3 Code V2 activity (${days[0].day} through ${days.at(-1).day}, UTC+8). Completed runs and total metered tokens (input + output including cache).`;

  // Desktop unified card (700×216)
  const wide = makeCard(700, 216, 'T3 Code · Last 30 days', desc, theme, 2);
  wide.label(24, 29, 'T3 Code', 16, theme.ink, 600);
  wide.add(`<rect x="96" y="15" width="88" height="19" rx="9.5" fill="${theme.pillBg}" stroke="${theme.pillStroke}"/>`);
  wide.label(140, 28, 'last 30 days', 10.8, theme.muted, 500, 'middle');
  wide.add(`<path d="M24 42H676" stroke="${theme.divider}"/>`);

  // 2 balanced KPI tiles across top band
  rows.forEach((row, i) => {
    const x = 24 + i * 334;
    wide.add(`<rect x="${x}" y="52" width="318" height="56" rx="8" fill="${theme.tileBg}" stroke="${theme.tileStroke}"/>`);
    wide.add(`<rect x="${x}" y="61" width="3.2" height="38" rx="1.6" fill="${row.tint}"/>`);
    wide.label(x + 14, 70, row.name, 12, theme.muted, 600);
    wide.label(x + 304, 82, row.value, 22, row.tint, 700, 'end');
    wide.label(x + 14, 96, row.sub, 10.8, theme.muted, 400);
  });

  // 30-day aligned activity grid
  const gridX = 108;
  const step = 19;
  const cellW = 15.5;
  for (const i of [0, 7, 14, 21, 29]) {
    const day = days[i].day.slice(5).replace('-', '/');
    const anchor = i === 29 ? 'end' : 'start';
    wide.label(i === 29 ? gridX + 29 * step + cellW : gridX + i * step, 126, day, 10.5, theme.muted, 400, anchor, 'mono');
  }
  rows.forEach((row, i) => {
    const y = 134 + i * 24;
    wide.add(`<circle cx="29" cy="${y + 8}" r="3.2" fill="${row.tint}"/>`);
    wide.label(39, y + 12.2, row.shortName, 12.2, theme.ink, 600);
    drawRow(wide, row.cells, gridX, y, step, cellW, 16);
  });

  // Clean footer legend
  wide.add(`<path d="M24 186H676" stroke="${theme.divider}"/>`);
  wide.label(24, 203, 'Less', 10.8, theme.muted);
  theme.ramps.tokens.forEach((c, i) => {
    wide.add(`<rect x="${54 + i * 12}" y="194" width="9" height="9" rx="2" fill="${c}"/>`);
  });
  wide.label(131, 203, 'More / row', 10.8, theme.muted);
  wide.label(676, 203, 'Local V2 · metered input + output (incl. cache)', 10.8, theme.muted, 400, 'end');

  // Mobile unified card (340×224)
  const mobile = makeCard(340, 224, 'T3 Code · Last 30 days', desc, theme);
  mobile.label(18, 28, 'T3 Code', 15.5, theme.ink, 600);
  mobile.add(`<rect x="86" y="14" width="84" height="18" rx="9" fill="${theme.pillBg}" stroke="${theme.pillStroke}"/>`);
  mobile.label(128, 26.5, 'last 30 days', 10.4, theme.muted, 500, 'middle');
  mobile.add(`<path d="M18 40H322" stroke="${theme.divider}"/>`);

  // 2 side-by-side KPI tiles on mobile
  rows.forEach((row, i) => {
    const x = 18 + i * 156;
    const shortSub = i === 0 ? row.sub : 'metered · incl. cache';
    mobile.add(`<rect x="${x}" y="48" width="148" height="48" rx="7" fill="${theme.tileBg}" stroke="${theme.tileStroke}"/>`);
    mobile.label(x + 10, 62, row.name, 10.5, theme.muted, 600);
    mobile.label(x + 10, 80, row.value, 16, row.tint, 700);
    mobile.label(x + 10, 91, shortSub, 9.4, theme.muted, 400);
  });

  for (const i of [0, 7, 14, 21, 29]) {
    const day = days[i].day.slice(5).replace('-', '/');
    const anchor = i === 29 ? 'end' : 'start';
    mobile.label(i === 29 ? 320 : 18 + i * 10.1, 112, day, 10, theme.muted, 400, anchor, 'mono');
  }
  rows.forEach((row, i) => {
    const y = 128 + i * 36;
    mobile.add(`<circle cx="22" cy="${y - 3.5}" r="2.8" fill="${row.tint}"/>`);
    mobile.label(30, y, row.name, 11.5, theme.ink, 600);
    drawRow(mobile, row.cells, 18, y + 6, 10.1, 8.2, 14);
  });

  mobile.add(`<path d="M18 194H322" stroke="${theme.divider}"/>`);
  mobile.label(18, 211, 'Local V2 · metered input + output (incl. cache)', 10.2, theme.muted);

  const s = theme.suffix;
  const wideSvg = wide.done();
  const mobileSvg = mobile.done();
  return [
    [fileURLToPath(new URL(`../assets/codex-token-activity${s}.svg`, import.meta.url)), wideSvg],
    [fileURLToPath(new URL(`../assets/t3-mobile${s}.svg`, import.meta.url)), mobileSvg],
    [fileURLToPath(new URL(`../assets/t3-compact${s}.svg`, import.meta.url)), wideSvg],
    [fileURLToPath(new URL(`../assets/t3-compact-mobile${s}.svg`, import.meta.url)), mobileSvg],
  ];
}

export function render(days) {
  return new Map([
    ...renderTheme(days, themes.light),
    ...renderTheme(days, themes.dark),
  ]);
}

// 仅在内容实际变化时原子替换，避免定时刷新产生无意义的空提交。
async function publishLocal(files) {
  const pending = new Map();
  const originals = new Map();
  const changed = [];
  try {
    for (const [path, data] of files) {
      const before = await readFile(path, 'utf8').catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (before === data) continue;
      originals.set(path, before);
      const temp = path + '.' + process.pid + '.tmp';
      await writeFile(temp, data, { encoding: 'utf8', flag: 'wx' });
      pending.set(path, temp);
    }
    for (const [path, temp] of pending) {
      await rename(temp, path);
      changed.push(path);
    }
    return changed.length;
  } catch (error) {
    for (const path of changed.reverse()) {
      const original = originals.get(path);
      if (original === null) await unlink(path);
      else await writeFile(path, original);
    }
    throw error;
  } finally {
    for (const temp of pending.values()) await unlink(temp).catch(() => {});
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) {
  const now = Date.now();
  try {
    const days = readActivity(now);
    const updatedCount = await publishLocal(render(days));
    const totalTokens = days.reduce((n, d) => n + (d.codex?.tokens ?? 0) + (d.gemini?.tokens ?? 0), 0);
    console.log(`T3 Code · ${days[0].day} to ${days.at(-1).day} UTC+8 · ${days.reduce((n, d) => n + d.runs, 0)} runs · ${fmtTokens(totalTokens)} tokens · ${updatedCount ? `updated ${updatedCount} SVGs` : 'no changes'}`);
  } catch (error) {
    console.error('Cannot refresh T3 Code activity. Check T3CODE_HOME, the V2 schema and available counters. Check the local SVG files before use.');
    console.error(error.code || 'No verified usage or ambiguous records.');
    process.exitCode = 1;
  }
}
