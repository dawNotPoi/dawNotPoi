import fs from 'node:fs';

const dir = 'profile-summary-card-output/github_dark';
const langFile = `${dir}/2-most-commit-language.svg`;
const svg = fs.readFileSync(langFile, 'utf8');

// Parse language slices from either upstream github-profile-summary-cards output
// or our own previously styled SVG so repeated runs stay 100% idempotent.
function readSlices(source) {
  const fromMeta = [...source.matchAll(/data-lang="([^"]+)"\s+data-sweep="([^"]+)"/g)]
    .map(m => ({ label: m[1], sweep: Number(m[2]) }))
    .filter(item => Number.isFinite(item.sweep) && item.sweep > 0);
  if (fromMeta.length) return fromMeta;

  const cleanLabel = value => value.replace(/\s+·\s+\d+(?:\.\d+)?%$/, '').trim();
  const labels = [...source.matchAll(/<text x="16\.8"[^>]*>([^<]+)<\/text>/g)].map(m => cleanLabel(m[1]));
  const arcs = [...source.matchAll(/<g class="arc"[^>]*>\s*<path d="([^"]+)"[^>]*><\/path><\/g>/g)].map(m => m[1]);
  if (!arcs.length) throw new Error(`Could not read donut slices from ${langFile}`);
  if (arcs.length !== labels.length) {
    throw new Error(`Found ${arcs.length} slices but ${labels.length} language labels in ${langFile}`);
  }

  return labels.map((label, index) => {
    const match = arcs[index].match(/^M([^,]+),([^A]+)A([^,]+),([^,]+),0,([01]),1,([^,]+),([^L]+)L/);
    if (!match) throw new Error(`Unrecognized language donut path in ${langFile}`);
    const [, sx, sy, outerRx, outerRy, largeArc, ex, ey] = match;
    if (Math.abs(Number(outerRx) - Number(outerRy)) > 0.01) {
      throw new Error(`Unexpected non-circular donut radius (${outerRx}×${outerRy})`);
    }
    let sweep = Math.atan2(Number(ey), Number(ex)) - Math.atan2(Number(sy), Number(sx));
    while (sweep < 0) sweep += Math.PI * 2;
    if (sweep < 1e-9 && largeArc === '1') sweep = Math.PI * 2;
    return { label, sweep };
  });
}

const sourceSlices = readSlices(svg);
const totalSweep = sourceSlices.reduce((sum, slice) => sum + slice.sweep, 0);
if (Math.abs(totalSweep - Math.PI * 2) > 0.005) {
  throw new Error(`Language donut angles do not sum to a full circle (${totalSweep})`);
}

// Keep every language distinct (TypeScript, JavaScript, Rust, Go, Python, ...),
// normalizing sweeps cleanly to 2π so percentages and arcs match the real commit share.
const slices = sourceSlices.map(item => ({
  label: item.label,
  sweep: (item.sweep / totalSweep) * Math.PI * 2,
  pct: (item.sweep / totalSweep) * 100,
}));

const palettes = {
  light: {
    bg: '#ffffff',
    stroke: '#d0d7de',
    divider: '#e7ebf1',
    track: '#eef2f6',
    ink: '#1f2328',
    muted: '#59636e',
    pillBg: '#f6f8fa',
    pillStroke: '#d8dee4',
    lang: {
      TypeScript: '#2563eb',
      JavaScript: '#d97706',
      Rust: '#ea580c',
      Go: '#0891b2',
      Python: '#10b981',
      Vue: '#16a34a',
      CSS: '#7c3aed',
      HTML: '#e11d48',
    },
    fallback: ['#2563eb', '#d97706', '#ea580c', '#0891b2', '#10b981', '#7c3aed'],
  },
  dark: {
    bg: '#0d1117',
    stroke: '#30363d',
    divider: '#21262d',
    track: '#161b22',
    ink: '#e6edf3',
    muted: '#8b949e',
    pillBg: '#161b22',
    pillStroke: '#30363d',
    lang: {
      TypeScript: '#3b82f6',
      JavaScript: '#facc15',
      Rust: '#fb923c',
      Go: '#22d3ee',
      Python: '#34d399',
      Vue: '#4ade80',
      CSS: '#a78bfa',
      HTML: '#fb7185',
    },
    fallback: ['#3b82f6', '#facc15', '#fb923c', '#22d3ee', '#34d399', '#a78bfa'],
  },
};

const sliceColor = (theme, label, index) => theme.lang[label] || theme.fallback[index % theme.fallback.length];
const fmt = value => Number(value.toFixed(4)).toString();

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

function renderLanguageWide(theme) {
  const top = slices[0];
  const barX = 24;
  const barW = 414;
  const rowStart = 62;
  const rowStep = slices.length <= 4 ? 30 : 27;
  const height = Math.max(196, rowStart + (slices.length - 1) * rowStep + 26);
  const centerY = Math.round((42 + height) / 2);

  const rows = slices.map((slice, i) => {
    const color = sliceColor(theme, slice.label, i);
    const y = rowStart + i * rowStep;
    const fillW = Math.max(5, (slice.pct / 100) * barW);
    return `<g data-lang="${slice.label}" data-sweep="${slice.sweep.toFixed(6)}">
      <circle cx="${barX + 5}" cy="${y - 4}" r="3.8" fill="${color}"/>
      <text x="${barX + 16}" y="${y}" fill="${theme.ink}" font-size="12.8" font-weight="600">${slice.label}</text>
      <text x="${barX + barW}" y="${y}" fill="${theme.muted}" font-size="12.2" font-weight="600" text-anchor="end">${slice.pct.toFixed(1)}%</text>
      <rect x="${barX}" y="${y + 6.5}" width="${barW}" height="5.5" rx="2.75" fill="${theme.track}"/>
      <rect x="${barX}" y="${y + 6.5}" width="${fillW.toFixed(1)}" height="5.5" rx="2.75" fill="${color}"/>
    </g>`;
  }).join('\n');

  let angle = 0;
  const donut = slices.map((slice, i) => {
    const color = sliceColor(theme, slice.label, i);
    const d = arcPath(angle, slice.sweep, 58, 37);
    angle += slice.sweep;
    return `<g class="arc"><path d="${d}" fill="${color}" stroke="${theme.bg}" stroke-width="2.2"/></g>`;
  }).join('');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="1400" height="${height * 2}" viewBox="0 0 700 ${height}" role="img" aria-labelledby="title desc">
<title id="title">Top Languages by Commit</title>
<desc id="desc">Public repository commit shares: ${slices.map(s => `${s.label} ${s.pct.toFixed(1)}%`).join(', ')}.</desc>
<style>text{font-family:"Segoe UI",Ubuntu,Arial,sans-serif;font-variant-numeric:tabular-nums}.mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace}</style>
<rect x=".5" y=".5" width="699" height="${height - 1}" rx="10" fill="${theme.bg}" stroke="${theme.stroke}"/>
<text x="24" y="29" fill="${theme.ink}" font-size="16" font-weight="600">Top Languages</text>
<rect x="148" y="15" width="84" height="19" rx="9.5" fill="${theme.pillBg}" stroke="${theme.pillStroke}"/>
<text x="190" y="28" fill="${theme.muted}" font-size="10.8" font-weight="500" text-anchor="middle">by commit</text>
<text x="676" y="28" class="mono" fill="${theme.muted}" font-size="11.2" text-anchor="end">public repos</text>
<path d="M24 42H676" stroke="${theme.divider}"/>
${rows}
<path d="M466 56V${height - 18}" stroke="${theme.divider}"/>
<g transform="translate(572,${centerY})">
  ${donut}
  <text y="2" fill="${theme.ink}" font-size="18.5" font-weight="700" text-anchor="middle">${top.pct.toFixed(1)}%</text>
  <text y="18" class="mono" fill="${theme.muted}" font-size="10" font-weight="600" text-anchor="middle">${top.label}</text>
</g>
</svg>
`;
}

function renderLanguageMobile(theme) {
  const top = slices[0];
  const barX = 148;
  const barW = 174;
  const rowStart = 64;
  const rowStep = slices.length <= 4 ? 32 : 28;
  const height = Math.max(212, rowStart + (slices.length - 1) * rowStep + 26);
  const centerY = Math.round((40 + height) / 2);

  const rows = slices.map((slice, i) => {
    const color = sliceColor(theme, slice.label, i);
    const y = rowStart + i * rowStep;
    const fillW = Math.max(4, (slice.pct / 100) * barW);
    return `<g data-lang="${slice.label}" data-sweep="${slice.sweep.toFixed(6)}">
      <circle cx="${barX + 4}" cy="${y - 3.8}" r="3.4" fill="${color}"/>
      <text x="${barX + 13}" y="${y}" fill="${theme.ink}" font-size="12" font-weight="600">${slice.label}</text>
      <text x="${barX + barW}" y="${y}" fill="${theme.muted}" font-size="11.5" font-weight="600" text-anchor="end">${slice.pct.toFixed(1)}%</text>
      <rect x="${barX}" y="${y + 5.5}" width="${barW}" height="5" rx="2.5" fill="${theme.track}"/>
      <rect x="${barX}" y="${y + 5.5}" width="${fillW.toFixed(1)}" height="5" rx="2.5" fill="${color}"/>
    </g>`;
  }).join('\n');

  let angle = 0;
  const donut = slices.map((slice, i) => {
    const color = sliceColor(theme, slice.label, i);
    const d = arcPath(angle, slice.sweep, 50, 32);
    angle += slice.sweep;
    return `<g class="arc"><path d="${d}" fill="${color}" stroke="${theme.bg}" stroke-width="2"/></g>`;
  }).join('');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="340" height="${height}" viewBox="0 0 340 ${height}" role="img" aria-labelledby="title desc">
<title id="title">Top Languages by Commit</title>
<desc id="desc">Public repository commit shares: ${slices.map(s => `${s.label} ${s.pct.toFixed(1)}%`).join(', ')}.</desc>
<style>text{font-family:"Segoe UI",Ubuntu,Arial,sans-serif;font-variant-numeric:tabular-nums}.mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace}</style>
<rect x=".5" y=".5" width="339" height="${height - 1}" rx="10" fill="${theme.bg}" stroke="${theme.stroke}"/>
<text x="18" y="28" fill="${theme.ink}" font-size="15.5" font-weight="600">Top Languages</text>
<text x="322" y="27" class="mono" fill="${theme.muted}" font-size="10.8" text-anchor="end">by commit</text>
<path d="M18 40H322" stroke="${theme.divider}"/>
<g transform="translate(76,${centerY})">
  ${donut}
  <text y="2" fill="${theme.ink}" font-size="15.5" font-weight="700" text-anchor="middle">${top.pct.toFixed(1)}%</text>
  <text y="15" class="mono" fill="${theme.muted}" font-size="8.8" font-weight="600" text-anchor="middle">${top.label}</text>
</g>
${rows}
</svg>
`;
}

fs.writeFileSync(langFile, renderLanguageMobile(palettes.light));
fs.writeFileSync(`${dir}/2-most-commit-language-dark.svg`, renderLanguageMobile(palettes.dark));
fs.writeFileSync(`${dir}/2-most-commit-language-wide.svg`, renderLanguageWide(palettes.light));
fs.writeFileSync(`${dir}/2-most-commit-language-wide-dark.svg`, renderLanguageWide(palettes.dark));
console.log(`Rendered 4 styled language cards (${slices.map(s => `${s.label} ${s.pct.toFixed(1)}%`).join(', ')})`);

// 保留原有其他 GitHub 卡片深色派生逻辑，保证工作流向后兼容。
function toDarkCard(source) {
  const map = new Map([
    ['#ffffff', '#0d1117'],
    ['#d0d7de', '#30363d'],
    ['#24292f', '#e6edf3'],
    ['#6e7781', '#8b949e'],
    ['#576578', '#8b949e'],
    ['#2563eb', '#3b82f6'],
    ['#e7ebf1', '#21262d'],
  ]);
  const pattern = new RegExp([...map.keys()].join('|'), 'gi');
  return source.replace(pattern, hex => map.get(hex.toLowerCase()) ?? hex);
}

const overview = `${dir}/0-profile-details.svg`;
if (fs.existsSync(overview)) {
  fs.writeFileSync(`${dir}/0-profile-details-dark.svg`, toDarkCard(fs.readFileSync(overview, 'utf8')));
}
const hourly = `${dir}/4-productive-time.svg`;
if (fs.existsSync(hourly)) {
  fs.writeFileSync(`${dir}/4-productive-time-dark.svg`, toDarkCard(fs.readFileSync(hourly, 'utf8')));
}
