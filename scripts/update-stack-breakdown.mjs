#!/usr/bin/env node

import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

// 统计指定 GitHub 账号下公开非 fork 仓库的源码字节数，并按目录 package.json 与扩展名分化到具体技术栈。
// 排除 vendor/docs/dist/node_modules 等非应用源码目录；仅使用公开仓库元信息，不读取私密或凭据内容。
const owner = process.env.GITHUB_REPOSITORY_OWNER || 'dawNotPoi';
const token = process.env.GITHUB_TOKEN || '';
const headers = {
  'User-Agent': 'dawn-profile-stack-card',
  Accept: 'application/vnd.github+json',
  ...(token ? { Authorization: `Bearer ${token}` } : {}),
};

const IGNORE_DIR = /(^|\/)(node_modules|vendor|dist|build|coverage|docs|website|evaluations|profile-summary-card-output|\.github)\//;
const CODE_EXT = new Set(['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'vue', 'rs', 'py', 'go']);

async function fetchJson(url) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`GitHub API ${res.status} for ${url}`);
  return res.json();
}

async function fetchOptionalJson(url) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) return null;
  return res.json().catch(() => null);
}

async function collectStackBytes() {
  const allRepos = await fetchJson(`https://api.github.com/users/${owner}/repos?type=owner&per_page=100`);
  const repos = allRepos.filter(repo => !repo.fork && !repo.archived);
  const buckets = new Map();
  const add = (key, bytes) => buckets.set(key, (buckets.get(key) || 0) + bytes);

  for (const repo of repos) {
    const tree = await fetchOptionalJson(
      `https://api.github.com/repos/${owner}/${repo.name}/git/trees/${repo.default_branch}?recursive=1`,
    );
    const blobs = (tree?.tree || []).filter(item => item.type === 'blob');
    if (!blobs.length) continue;

    // 读取仓库根目录与一级子目录的 package.json，用于识别 React / Vue / Electron / Node.js 工作区。
    const pkgPaths = blobs
      .filter(item => /(^|\/)package\.json$/.test(item.path) && item.path.split('/').length <= 2)
      .map(item => item.path);

    const scopes = [];
    for (const pkgPath of pkgPaths) {
      const pkg = await fetchOptionalJson(
        `https://raw.githubusercontent.com/${owner}/${repo.name}/${repo.default_branch}/${pkgPath}`,
      );
      if (!pkg) continue;
      const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      const prefix = pkgPath.includes('/') ? pkgPath.slice(0, pkgPath.lastIndexOf('/') + 1) : '';
      scopes.push({ prefix, deps });
    }
    scopes.sort((a, b) => b.prefix.length - a.prefix.length);
    const depsFor = filePath => scopes.find(scope => filePath.startsWith(scope.prefix))?.deps || {};

    for (const file of blobs) {
      const p = file.path;
      if (IGNORE_DIR.test(p)) continue;
      const ext = (p.match(/\.([^./]+)$/)?.[1] || '').toLowerCase();
      if (!CODE_EXT.has(ext)) continue;

      const deps = depsFor(p);
      let label;
      if (ext === 'rs') label = 'Rust';
      else if (ext === 'go') label = 'Go';
      else if (ext === 'py') label = 'Python';
      else if (ext === 'vue') label = 'Vue';
      else if (ext === 'tsx' || ext === 'jsx') label = 'React';
      else if (deps.vue && p.includes('renderer/')) label = 'Vue';
      else if (deps.electron && (p.includes('main/') || p.includes('preload/'))) label = 'Electron';
      else if (deps.react) label = 'React';
      else if (deps.express || deps['@modelcontextprotocol/sdk'] || deps.mongoose || ext === 'ts') label = 'Node.js';
      else label = 'JavaScript';

      add(label, file.size || 0);
    }
  }

  const totalBytes = [...buckets.values()].reduce((sum, n) => sum + n, 0);
  if (totalBytes <= 0) throw new Error('No source files found across public repositories');

  const sorted = [...buckets.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([label, bytes]) => ({
      label,
      bytes,
      pct: (bytes / totalBytes) * 100,
      sweep: (bytes / totalBytes) * Math.PI * 2,
    }));

  // 展示前 6 项，剩余极小比例归入 Other（若有）。
  if (sorted.length <= 6) return { items: sorted, repoCount: repos.length };
  const top = sorted.slice(0, 6);
  const restBytes = sorted.slice(6).reduce((s, x) => s + x.bytes, 0);
  top.push({
    label: 'Other',
    bytes: restBytes,
    pct: (restBytes / totalBytes) * 100,
    sweep: (restBytes / totalBytes) * Math.PI * 2,
  });
  return { items: top, repoCount: repos.length };
}

const palettes = {
  light: {
    suffix: '',
    bg: '#ffffff',
    stroke: '#d0d7de',
    divider: '#e7ebf1',
    track: '#eef2f6',
    ink: '#1f2328',
    muted: '#59636e',
    pillBg: '#f6f8fa',
    pillStroke: '#d8dee4',
    colors: {
      React: '#0284c7',
      'Node.js': '#16a34a',
      Rust: '#ea580c',
      Electron: '#4f46e5',
      JavaScript: '#d97706',
      Vue: '#10b981',
      Go: '#0891b2',
      Python: '#7c3aed',
      Other: '#64748b',
    },
  },
  dark: {
    suffix: '-dark',
    bg: '#0d1117',
    stroke: '#30363d',
    divider: '#21262d',
    track: '#161b22',
    ink: '#e6edf3',
    muted: '#8b949e',
    pillBg: '#161b22',
    pillStroke: '#30363d',
    colors: {
      React: '#38bdf8',
      'Node.js': '#4ade80',
      Rust: '#fb923c',
      Electron: '#818cf8',
      JavaScript: '#facc15',
      Vue: '#34d399',
      Go: '#22d3ee',
      Python: '#a78bfa',
      Other: '#94a3b8',
    },
  },
};

const fmt = n => Number(n.toFixed(4)).toString();
function arcPath(start, sweep, outerR, innerR) {
  const end = start + sweep;
  const pt = (r, a) => ({ x: r * Math.sin(a), y: -r * Math.cos(a) });
  const os = pt(outerR, start);
  const oe = pt(outerR, end);
  const is = pt(innerR, start);
  const ie = pt(innerR, end);
  const large = sweep > Math.PI ? 1 : 0;
  return `M${fmt(os.x)},${fmt(os.y)}A${outerR},${outerR},0,${large},1,${fmt(oe.x)},${fmt(oe.y)}L${fmt(ie.x)},${fmt(ie.y)}A${innerR},${innerR},0,${large},0,${fmt(is.x)},${fmt(is.y)}Z`;
}

function renderWide(items, theme) {
  const top = items[0];
  const barX = 24;
  const barW = 414;
  const rowStart = 60;
  const rowStep = 24.5;
  const height = Math.round(rowStart + (items.length - 1) * rowStep + 28);
  const centerY = Math.round((42 + height) / 2);

  const rows = items.map((item, i) => {
    const color = theme.colors[item.label] || theme.colors.Other;
    const y = +(rowStart + i * rowStep).toFixed(1);
    const fillW = Math.max(5, (item.pct / 100) * barW);
    return `<g>
      <circle cx="${barX + 4.5}" cy="${+(y - 3.8).toFixed(1)}" r="3.6" fill="${color}"/>
      <text x="${barX + 15}" y="${y}" fill="${theme.ink}" font-size="12.4" font-weight="600">${item.label}</text>
      <text x="${barX + barW}" y="${y}" fill="${theme.muted}" font-size="12" font-weight="600" text-anchor="end">${item.pct.toFixed(1)}%</text>
      <rect x="${barX}" y="${+(y + 6).toFixed(1)}" width="${barW}" height="5" rx="2.5" fill="${theme.track}"/>
      <rect x="${barX}" y="${+(y + 6).toFixed(1)}" width="${fillW.toFixed(1)}" height="5" rx="2.5" fill="${color}"/>
    </g>`;
  }).join('\n');

  let angle = 0;
  const donut = items.map(item => {
    const color = theme.colors[item.label] || theme.colors.Other;
    const d = arcPath(angle, item.sweep, 62, 39);
    angle += item.sweep;
    return `<path d="${d}" fill="${color}" stroke="${theme.bg}" stroke-width="2.2"/>`;
  }).join('');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="1400" height="${height * 2}" viewBox="0 0 700 ${height}" role="img" aria-labelledby="title desc">
<title id="title">Tech Stack · by source bytes</title>
<desc id="desc">Source code breakdown across public non-fork repositories: ${items.map(x => `${x.label} ${x.pct.toFixed(1)}%`).join(', ')}.</desc>
<style>text{font-family:"Segoe UI",Ubuntu,Arial,sans-serif;font-variant-numeric:tabular-nums}.mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace}</style>
<rect x=".5" y=".5" width="699" height="${height - 1}" rx="10" fill="${theme.bg}" stroke="${theme.stroke}"/>
<text x="24" y="29" fill="${theme.ink}" font-size="16" font-weight="600">Tech Stack</text>
<rect x="116" y="15" width="106" height="19" rx="9.5" fill="${theme.pillBg}" stroke="${theme.pillStroke}"/>
<text x="169" y="28" fill="${theme.muted}" font-size="10.6" font-weight="500" text-anchor="middle">by source bytes</text>
<text x="676" y="28" class="mono" fill="${theme.muted}" font-size="11" text-anchor="end">own public repos</text>
<path d="M24 42H676" stroke="${theme.divider}"/>
${rows}
<path d="M466 54V${height - 16}" stroke="${theme.divider}"/>
<g transform="translate(574,${centerY})">
  ${donut}
  <text y="2" fill="${theme.ink}" font-size="19" font-weight="700" text-anchor="middle">${top.pct.toFixed(1)}%</text>
  <text y="18" class="mono" fill="${theme.muted}" font-size="10" font-weight="600" text-anchor="middle">${top.label}</text>
</g>
</svg>
`;
}

function renderMobile(items, theme) {
  const top = items[0];
  const barX = 148;
  const barW = 174;
  const rowStart = 60;
  const rowStep = 24;
  const height = Math.round(rowStart + (items.length - 1) * rowStep + 26);
  const centerY = Math.round((40 + height) / 2);

  const rows = items.map((item, i) => {
    const color = theme.colors[item.label] || theme.colors.Other;
    const y = +(rowStart + i * rowStep).toFixed(1);
    const fillW = Math.max(4, (item.pct / 100) * barW);
    return `<g>
      <circle cx="${barX + 3.8}" cy="${+(y - 3.5).toFixed(1)}" r="3.2" fill="${color}"/>
      <text x="${barX + 12}" y="${y}" fill="${theme.ink}" font-size="11.5" font-weight="600">${item.label}</text>
      <text x="${barX + barW}" y="${y}" fill="${theme.muted}" font-size="11" font-weight="600" text-anchor="end">${item.pct.toFixed(1)}%</text>
      <rect x="${barX}" y="${+(y + 5).toFixed(1)}" width="${barW}" height="4.5" rx="2.25" fill="${theme.track}"/>
      <rect x="${barX}" y="${+(y + 5).toFixed(1)}" width="${fillW.toFixed(1)}" height="4.5" rx="2.25" fill="${color}"/>
    </g>`;
  }).join('\n');

  let angle = 0;
  const donut = items.map(item => {
    const color = theme.colors[item.label] || theme.colors.Other;
    const d = arcPath(angle, item.sweep, 52, 33);
    angle += item.sweep;
    return `<path d="${d}" fill="${color}" stroke="${theme.bg}" stroke-width="2"/>`;
  }).join('');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="340" height="${height}" viewBox="0 0 340 ${height}" role="img" aria-labelledby="title desc">
<title id="title">Tech Stack · by source bytes</title>
<desc id="desc">Source code breakdown across public non-fork repositories: ${items.map(x => `${x.label} ${x.pct.toFixed(1)}%`).join(', ')}.</desc>
<style>text{font-family:"Segoe UI",Ubuntu,Arial,sans-serif;font-variant-numeric:tabular-nums}.mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace}</style>
<rect x=".5" y=".5" width="339" height="${height - 1}" rx="10" fill="${theme.bg}" stroke="${theme.stroke}"/>
<text x="18" y="28" fill="${theme.ink}" font-size="15.5" font-weight="600">Tech Stack</text>
<text x="322" y="27" class="mono" fill="${theme.muted}" font-size="10.5" text-anchor="end">source bytes</text>
<path d="M18 40H322" stroke="${theme.divider}"/>
<g transform="translate(76,${centerY})">
  ${donut}
  <text y="2" fill="${theme.ink}" font-size="15.5" font-weight="700" text-anchor="middle">${top.pct.toFixed(1)}%</text>
  <text y="15" class="mono" fill="${theme.muted}" font-size="8.6" font-weight="600" text-anchor="middle">${top.label}</text>
</g>
${rows}
</svg>
`;
}

async function publishIfChanged(files) {
  let updated = 0;
  for (const [filePath, data] of files) {
    const prev = await readFile(filePath, 'utf8').catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
    if (prev === data) continue;
    const tmp = `${filePath}.${process.pid}.tmp`;
    await writeFile(tmp, data, { encoding: 'utf8', flag: 'wx' });
    try {
      await rename(tmp, filePath);
      updated += 1;
    } catch (err) {
      await unlink(tmp).catch(() => {});
      throw err;
    }
  }
  return updated;
}

const { items, repoCount } = await collectStackBytes();
const files = [
  [fileURLToPath(new URL('../assets/stack-breakdown.svg', import.meta.url)), renderWide(items, palettes.light)],
  [fileURLToPath(new URL('../assets/stack-breakdown-dark.svg', import.meta.url)), renderWide(items, palettes.dark)],
  [fileURLToPath(new URL('../assets/stack-breakdown-mobile.svg', import.meta.url)), renderMobile(items, palettes.light)],
  [fileURLToPath(new URL('../assets/stack-breakdown-mobile-dark.svg', import.meta.url)), renderMobile(items, palettes.dark)],
];
const updated = await publishIfChanged(files);
console.log(`Tech Stack (${repoCount} repos): ${items.map(x => `${x.label} ${x.pct.toFixed(1)}%`).join(', ')} · ${updated ? `updated ${updated} SVGs` : 'no changes'}`);
