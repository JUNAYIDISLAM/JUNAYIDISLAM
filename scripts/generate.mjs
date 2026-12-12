// Builds the SVG cards shown on the profile README.
// Private repositories are counted, but their names and owners are never written out.
//
// Usage: STATS_TOKEN=<token> node scripts/generate.mjs
// The token needs the `repo` and `read:user` scopes so private work is counted.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";

const TOKEN = process.env.STATS_TOKEN || process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
if (!TOKEN) {
  console.error("Set STATS_TOKEN (a token with repo + read:user scopes).");
  process.exit(1);
}

const OUT = new URL("../assets/", import.meta.url);
const DAY = 86_400_000;
const now = new Date();

async function gql(query, variables = {}) {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { Authorization: `bearer ${TOKEN}`, "Content-Type": "application/json", "User-Agent": "profile-stats" },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json();
  // Run logs of a public repo are public, so never print GitHub's error details (they can name repos).
  if (!res.ok || json.errors) {
    console.error(`GitHub API request failed (HTTP ${res.status}).`);
    process.exit(1);
  }
  return json.data;
}

// ---------- data ----------

const base = (
  await gql(`query {
    viewer {
      id login name createdAt
      contributionsCollection { contributionYears }
    }
  }`)
).viewer;

const years = [...base.contributionsCollection.contributionYears].sort();
const thisYear = now.getUTCFullYear();

const yearly = {};
const days = [];
for (const y of years) {
  const from = `${y}-01-01T00:00:00Z`;
  const to = y === thisYear ? now.toISOString() : `${y}-12-31T23:59:59Z`;
  const c = (
    await gql(
      `query($from: DateTime!, $to: DateTime!) { viewer { contributionsCollection(from: $from, to: $to) {
        totalCommitContributions totalPullRequestContributions totalIssueContributions
        totalPullRequestReviewContributions restrictedContributionsCount
        contributionCalendar { totalContributions weeks { contributionDays { date contributionCount } } }
      } } }`,
      { from, to }
    )
  ).viewer.contributionsCollection;
  yearly[y] = c;
  for (const w of c.contributionCalendar.weeks) for (const d of w.contributionDays) days.push(d);
}
days.sort((a, b) => a.date.localeCompare(b.date));

const repoFields = `
  nameWithOwner name isPrivate isFork isArchived pushedAt
  primaryLanguage { name color }
  languages(first: 12, orderBy: { field: SIZE, direction: DESC }) { edges { size node { name color } } }
  defaultBranchRef { target { ... on Commit {
    mine: history(author: { id: $id }) { totalCount }
    recent: history(author: { id: $id }, since: $since) { totalCount }
  } } }`;

async function allRepos(field, args) {
  const out = [];
  let after = null;
  do {
    const data = await gql(
      `query($id: ID!, $since: GitTimestamp!, $after: String) { viewer {
        ${field}(first: 50, after: $after, ${args}) {
          totalCount pageInfo { hasNextPage endCursor } nodes { ${repoFields} }
        } } }`,
      { id: base.id, since: new Date(now - 30 * DAY).toISOString(), after }
    );
    const page = data.viewer[field];
    out.push(...page.nodes);
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after);
  return out;
}

// Every repo the user owns or is a collaborator on, plus any others GitHub says they contributed to.
const accessible = await allRepos(
  "repositories",
  "affiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER], ownerAffiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER]"
);
const contributed = await allRepos(
  "repositoriesContributedTo",
  "includeUserRepositories: false, contributionTypes: [COMMIT, PULL_REQUEST, ISSUE, PULL_REQUEST_REVIEW, REPOSITORY]"
);
const isMine = (r) => r.nameWithOwner.split("/")[0].toLowerCase() === base.login.toLowerCase();
// Count every repo the user owns, the same way GitHub's Repositories tab does.
const owned = accessible.filter(isMine);
const others = [...accessible, ...contributed].filter((r) => !isMine(r));

const seen = new Set();
const projects = [...owned, ...others].filter((r) => !seen.has(r.nameWithOwner) && seen.add(r.nameWithOwner));
const commitsIn = (r) => r.defaultBranchRef?.target?.mine?.totalCount ?? 0;
const recentIn = (r) => r.defaultBranchRef?.target?.recent?.totalCount ?? 0;

// ---------- numbers ----------

const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const totalAll = sum(years.map((y) => yearly[y].contributionCalendar.totalContributions));
const totalYear = yearly[thisYear]?.contributionCalendar.totalContributions ?? 0;
const privateAll = sum(years.map((y) => yearly[y].restrictedContributionsCount));

const todayKey = now.toISOString().slice(0, 10);
const pastDays = days.filter((d) => d.date <= todayKey);
let longest = 0, run = 0, longestEnd = null;
for (const d of pastDays) {
  run = d.contributionCount > 0 ? run + 1 : 0;
  if (run > longest) { longest = run; longestEnd = d.date; }
}
let current = 0;
for (let i = pastDays.length - 1; i >= 0; i--) {
  if (pastDays[i].contributionCount > 0) current++;
  else if (i === pastDays.length - 1) continue; // today may not have activity yet
  else break;
}
const activeDays = pastDays.filter((d) => d.date.startsWith(String(thisYear)) && d.contributionCount > 0).length;

const ownedPublic = owned.filter((r) => !r.isPrivate).length;
const ownedPrivate = owned.filter((r) => r.isPrivate).length;
const activeProjects = projects.filter((r) => recentIn(r) > 0 || Date.parse(r.pushedAt) > now - 30 * DAY && !r.isArchived && commitsIn(r) > 0).length;

const langBytes = new Map();
for (const r of projects) {
  for (const e of r.languages.edges) {
    const cur = langBytes.get(e.node.name) || { size: 0, color: e.node.color || "#8b949e" };
    cur.size += e.size;
    langBytes.set(e.node.name, cur);
  }
}
const langTotal = sum([...langBytes.values()].map((l) => l.size)) || 1;
let langs = [...langBytes.entries()].map(([name, l]) => ({ name, ...l, pct: (l.size / langTotal) * 100 })).sort((a, b) => b.size - a.size);
if (langs.length > 8) {
  const rest = langs.slice(7);
  langs = [...langs.slice(0, 7), { name: "Other", color: "#6e7681", pct: sum(rest.map((l) => l.pct)) }];
}


// ---------- drawing ----------
// Transparent backgrounds, hairlines, one accent colour. No gradients.

const THEMES = {
  dark: {
    text: "#f0f6fc", muted: "#9198a1", line: "#30363d", track: "#262c36", accent: "#3fb950",
    card: "#151b23", cardLine: "#2b323c", tint: 0.16,
    hero: "#196c2e", heroLine: "#238636",
    hues: { green: "#3fb950", orange: "#f0883e", blue: "#58a6ff", indigo: "#8b8ffa", teal: "#2fbcb0" },
  },
  light: {
    text: "#1f2328", muted: "#59636e", line: "#d1d9e0", track: "#e3e8ee", accent: "#1a7f37",
    card: "#f6f8fa", cardLine: "#d1d9e0", tint: 0.12,
    hero: "#1a7f37", heroLine: "#1a7f37",
    hues: { green: "#1a7f37", orange: "#bc4c00", blue: "#0969da", indigo: "#4f55d1", teal: "#0f7d74" },
  },
};
const SANS = `Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans', Helvetica, Arial, sans-serif`;
const MONO = `ui-monospace, SFMono-Regular, 'SF Mono', 'JetBrains Mono', Menlo, Consolas, 'Liberation Mono', monospace`;

const fmt = (n) => n.toLocaleString("en-US");
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const shortDate = (iso) => new Date(iso + "T00:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const sinceLabel = new Date(base.createdAt).toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });

function svg(w, h, body) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" font-family="${SANS}">
<style>
  .mono { font-family: ${MONO}; }
  .num { font-variant-numeric: tabular-nums; }
  .fade { animation: fade .6s ease-out backwards; }
  .growx { transform-box: fill-box; transform-origin: left; animation: growx .8s cubic-bezier(.2,.8,.2,1) backwards; }
  .pulse { animation: pulse 2.4s ease-in-out infinite; }
  @keyframes fade { from { opacity: 0; } }
  @keyframes growx { from { transform: scaleX(0); } }
  @keyframes pulse { 50% { opacity: .35; } }
</style>
${body}
</svg>`;
}

const rule = (t, y, x1 = 0, x2 = 840) => `<line x1="${x1}" x2="${x2}" y1="${y}" y2="${y}" stroke="${t.line}"/>`;

function header(t) {
  const W = 840, H = 124;
  const status = `shipping ${activeProjects} projects now`;
  return svg(W, H, `
  <g class="fade">
    <circle class="pulse" cx="${W - status.length * 7.25 - 12}" cy="26" r="4" fill="${t.accent}"/>
    <text class="mono" x="${W}" y="30" font-size="12" fill="${t.muted}" text-anchor="end">${status}</text>
  </g>
  <text class="fade" x="-2" y="78" font-size="46" font-weight="700" letter-spacing="-1.6" fill="${t.text}">${esc(base.name || base.login)}</text>
  <text class="fade" style="animation-delay:120ms" x="0" y="112" font-size="19" fill="${t.text}">Software Engineer<tspan fill="${t.muted}">  ·  Dhaka, Bangladesh</tspan></text>
  `);
}

const heading = (t, y, title, right = "") =>
  `<text x="0" y="${y}" font-size="15" font-weight="600" fill="${t.text}">${esc(title)}</text>` +
  (right ? `<text x="840" y="${y}" font-size="12.5" fill="${t.muted}" text-anchor="end">${esc(right)}</text>` : "");

const card = (t, x, y, w, h) =>
  `<rect x="${x + 0.5}" y="${y + 0.5}" width="${w - 1}" height="${h - 1}" rx="12" fill="${t.card}" stroke="${t.cardLine}"/>`;

// Small 16×16 line icons, drawn in the card's colour.
const ICONS = {
  grid: (c) => `<rect x="2" y="2" width="5" height="5" rx="1.2" fill="${c}" opacity=".45"/><rect x="9" y="2" width="5" height="5" rx="1.2" fill="${c}"/>
    <rect x="2" y="9" width="5" height="5" rx="1.2" fill="${c}"/><rect x="9" y="9" width="5" height="5" rx="1.2" fill="${c}" opacity=".7"/>`,
  flame: (c) => `<path d="M8 14.5C5.2 14.5 3.5 12.4 3.5 10c0-2.9 2.6-4.4 2.9-7.5 2.2 1.3 3 3.5 2.8 5.1.8-.6 1.3-1.4 1.4-2.4 1.2 1.2 1.9 3 1.9 4.8 0 2.4-1.7 4.5-4.5 4.5z" fill="none" stroke="${c}" stroke-width="1.6" stroke-linejoin="round"/>`,
  trophy: (c) => `<path d="M5 2.5h6V6a3 3 0 0 1-6 0V2.5zM5 3.5H3.2A2 2 0 0 0 5 6.6M11 3.5h1.8A2 2 0 0 1 11 6.6M8 9v3.2M5.5 13.5h5" fill="none" stroke="${c}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`,
  repo: (c) => `<path d="M3.5 12.2V3.8A1.3 1.3 0 0 1 4.8 2.5h7.7v9H4.8a1.3 1.3 0 0 0 0 2.6h7.7" fill="none" stroke="${c}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`,
  layers: (c) => `<path d="M8 2 14 5.2 8 8.4 2 5.2Z M2 8.4l6 3.2 6-3.2M2 11.4l6 3.2 6-3.2" fill="none" stroke="${c}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`,
  pulse: (c) => `<polyline points="1.5,8.5 4.5,8.5 6.5,4 9.5,12.5 11.5,8.5 14.5,8.5" fill="none" stroke="${c}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`,
  lock: (c) => `<rect x="3.5" y="7" width="9" height="7" rx="1.6" fill="none" stroke="${c}" stroke-width="1.6"/><path d="M5.5 7V5.2a2.5 2.5 0 0 1 5 0V7" fill="none" stroke="${c}" stroke-width="1.6"/>`,
  code: (c) => `<path d="M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5" fill="none" stroke="${c}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`,
};

// Tinted square with an icon, followed by the card's label.
const chipLabel = (t, x, y, hue, icon, text) =>
  `<rect x="${x}" y="${y}" width="30" height="30" rx="8" fill="${hue}" fill-opacity="${t.tint}"/>
   <g transform="translate(${x + 7} ${y + 7})">${ICONS[icon](hue)}</g>
   <text x="${x + 42}" y="${y + 19.5}" font-size="13.5" font-weight="500" fill="${t.muted}">${esc(text)}</text>`;

// A thin bar split into parts: [{ v, dim }], out of `total`, in the card's colour.
function meter(t, x, y, w, hue, parts, total, delay) {
  let out = `<rect x="${x}" y="${y}" width="${w}" height="5" rx="2.5" fill="${t.track}"/>`;
  let cx = x;
  parts.forEach((p, i) => {
    const pw = Math.max(0, (w * p.v) / Math.max(1, total) - (i < parts.length - 1 ? 2 : 0));
    if (pw > 0) out += `<rect class="growx" style="animation-delay:${delay + i * 120}ms" x="${cx.toFixed(1)}" y="${y}" width="${pw.toFixed(1)}" height="5" rx="2.5" fill="${hue}" ${p.dim ? `opacity=".38"` : ""}/>`;
    cx += pw + 2;
  });
  return out;
}

// One caption line under a meter. Two-part captions get a colour key that matches the bar.
function caption(t, x, y, hue, left, right) {
  const dot = (o) => `<tspan font-size="10" fill="${hue}" fill-opacity="${o}" dy="-1">●</tspan><tspan dy="1"> </tspan>`;
  if (!right) return `<text x="${x}" y="${y}" font-size="12.5" fill="${t.muted}">${esc(left)}</text>`;
  return `<text x="${x}" y="${y}" font-size="12.5" fill="${t.muted}" xml:space="preserve">${dot(1)}${esc(left)}   ${dot(0.38)}${esc(right)}</text>`;
}

function stats(t) {
  const W = 840, gap = 12, colW = (W - 3 * gap) / 4, pad = 22;
  const colX = (i) => i * (colW + gap);
  const todayCount = pastDays.at(-1)?.date === todayKey ? pastDays.at(-1).contributionCount : 0;
  const { green, orange, blue, indigo, teal } = t.hues;
  const updated = now.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "Asia/Dhaka" });
  let body = heading(t, 18, "At a glance", `Updated ${updated}`);

  // Row 1: the headline card spans two columns, then one card per streak.
  const r1 = 38, h1 = 176;
  body += `<g class="fade">
    <rect x="0.5" y="${r1 + 0.5}" width="${colW * 2 + gap - 1}" height="${h1 - 1}" rx="12" fill="${t.hero}" stroke="${t.heroLine}"/>
    <rect x="${pad}" y="${r1 + pad}" width="30" height="30" rx="8" fill="#ffffff" fill-opacity=".16"/>
    <g transform="translate(${pad + 7} ${r1 + pad + 7})">${ICONS.grid("#ffffff")}</g>
    <text x="${pad + 42}" y="${r1 + pad + 19.5}" font-size="13.5" font-weight="500" fill="#ffffff" fill-opacity=".85">Contributions in ${thisYear}</text>
    <text class="num" x="${pad - 3}" y="${r1 + 124}" font-size="66" font-weight="700" letter-spacing="-2.8" fill="#ffffff">${fmt(totalYear)}</text>
    <text x="${pad}" y="${r1 + 154}" font-size="13.5" fill="#ffffff" fill-opacity=".78"><tspan font-weight="600" fill-opacity="1">${activeDays}</tspan> active days<tspan fill-opacity=".4">   |   </tspan><tspan font-weight="600" fill-opacity="1">${fmt(totalAll)}</tspan> all time, since ${sinceLabel}</text>
  </g>`;
  const streakCard = (i, hue, icon, label, n, note, delay) => {
    const x = colX(i);
    return `<g class="fade" style="animation-delay:${delay}ms">
      ${card(t, x, r1, colW, h1)}
      ${chipLabel(t, x + pad, r1 + pad, hue, icon, label)}
      <text class="num" x="${x + pad - 2}" y="${r1 + 118}" font-size="46" font-weight="700" letter-spacing="-1.8" fill="${t.text}">${n}<tspan font-size="17" font-weight="500" letter-spacing="0" fill="${t.muted}"> ${n === 1 ? "day" : "days"}</tspan></text>
      ${note(x + pad, r1 + 154)}
    </g>`;
  };
  body += streakCard(2, orange, "flame", "Current streak", current, (x, y) =>
    todayCount > 0
      ? `<circle class="pulse" cx="${x + 4}" cy="${y - 4.5}" r="4" fill="${green}"/><text x="${x + 15}" y="${y}" font-size="13.5" font-weight="500" fill="${green}">Active today</text>`
      : `<text x="${x}" y="${y}" font-size="13.5" fill="${t.muted}">No commits yet today</text>`, 100);
  body += streakCard(3, orange, "trophy", "Longest streak", longest, (x, y) =>
    `<text x="${x}" y="${y}" font-size="13.5" fill="${t.muted}">${current >= longest && current > 0 ? "Happening now" : longestEnd ? `Ended ${shortDate(longestEnd)}` : ""}</text>`, 160);

  // Row 2: supporting numbers, each with a bar that shows its split.
  const r2 = r1 + h1 + gap, h2 = 156, bw = colW - 2 * pad;
  const team = projects.length - owned.length;
  const share = totalAll ? Math.round((privateAll / totalAll) * 100) : 0;
  const cells = [
    { hue: blue, icon: "repo", l: "Repositories", v: fmt(owned.length), parts: [{ v: ownedPublic }, { v: ownedPrivate, dim: 1 }], total: owned.length,
      cap: [`${ownedPublic} public`, `${ownedPrivate} private`] },
    { hue: indigo, icon: "layers", l: "Projects", v: fmt(projects.length), parts: [{ v: owned.length }, { v: team, dim: 1 }], total: projects.length,
      cap: [`${owned.length} mine`, `${team} with teams`] },
    { hue: teal, icon: "pulse", l: "Active, 30 days", v: fmt(activeProjects), of: projects.length, parts: [{ v: activeProjects }], total: projects.length,
      cap: ["projects with my commits"] },
    { hue: green, icon: "lock", l: "Private work", v: fmt(privateAll), parts: [{ v: privateAll }], total: totalAll,
      cap: [`${share}% of all contributions`] },
  ];
  cells.forEach((c, i) => {
    const x = colX(i), ix = x + pad;
    body += `<g class="fade" style="animation-delay:${220 + i * 70}ms">
      ${card(t, x, r2, colW, h2)}
      ${chipLabel(t, ix, r2 + pad, c.hue, c.icon, c.l)}
      <text class="num" x="${ix - 1}" y="${r2 + 96}" font-size="32" font-weight="700" letter-spacing="-1.2" fill="${t.text}">${c.v}${c.of ? `<tspan font-size="16" font-weight="500" letter-spacing="0" fill="${t.muted}"> / ${c.of}</tspan>` : ""}</text>
      ${meter(t, ix, r2 + 110, bw, c.hue, c.parts, c.total, 300 + i * 70)}
      ${caption(t, ix, r2 + 136, c.hue, c.cap[0], c.cap[1])}
    </g>`;
  });

  // Languages, in a card of its own.
  const ly = r2 + h2 + 46;
  body += heading(t, ly, "Languages", `Across ${projects.length} projects`);
  const lc = ly + 20, lh = 92;
  body += card(t, 0, lc, W, lh);
  const shown = langs.filter((l) => l.pct >= 0.5 || l.name === "Other").slice(0, 6);
  const barY = lc + pad + 4, barW = W - 2 * pad, lgap = 3, usable = barW - lgap * (langs.length - 1);
  let x = pad;
  langs.forEach((l, i) => {
    const w = Math.max(2, (usable * l.pct) / 100);
    body += `<rect class="fade" style="animation-delay:${i * 60}ms" x="${x.toFixed(1)}" y="${barY}" width="${w.toFixed(1)}" height="8" rx="2" fill="${l.color}"/>`;
    x += w + lgap;
  });
  const slot = barW / 6;
  shown.forEach((l, i) => {
    const lx = pad + i * slot;
    const pct = l.pct < 1 ? l.pct.toFixed(1) : Math.round(l.pct);
    body += `<circle cx="${lx + 4}" cy="${barY + 34}" r="4" fill="${l.color}"/>
      <text x="${lx + 14}" y="${barY + 38.5}" font-size="13" font-weight="500" fill="${t.text}">${esc(l.name)} <tspan font-weight="400" fill="${t.muted}">${pct}%</tspan></text>`;
  });
  return svg(W, lc + lh + 1, body);
}

// Safety check: stop before writing anything if a private repo's name or a team owner's name
// ended up in the output. A false alarm only skips one update; a leak would be public.
const secretNames = new Set();
for (const r of projects) {
  const [owner, name] = r.nameWithOwner.split("/");
  if (r.isPrivate) secretNames.add(name);
  if (owner.toLowerCase() !== base.login.toLowerCase()) secretNames.add(owner);
}
const reEscape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function assertNoPrivateNames(text) {
  for (const n of secretNames) {
    if (n.length >= 3 && new RegExp(`(^|[^\\w-])${reEscape(n)}($|[^\\w-])`, "i").test(text)) {
      console.error("Stopped: the output would reveal a private repository. Nothing was written.");
      process.exit(1);
    }
  }
}

// Build everything first, check it all, and only then write, so a failed check leaves no partial files.
const outputs = {};
for (const [mode, t] of Object.entries(THEMES)) {
  outputs[`header-${mode}.svg`] = header(t);
  outputs[`stats-${mode}.svg`] = stats(t);
}
const hashes = Object.fromEntries(
  Object.entries(outputs).map(([file, content]) => [file, createHash("sha1").update(content).digest("hex").slice(0, 8)])
);
// GitHub and browsers cache images by URL, so give each image a version that changes with its content.
const readmeUrl = new URL("../README.md", import.meta.url);
const readme = (await readFile(readmeUrl, "utf8")).replace(/assets\/([\w-]+\.svg)(\?v=\w+)?/g, (m, file) =>
  hashes[file] ? `assets/${file}?v=${hashes[file]}` : m
);
for (const text of [...Object.values(outputs), readme]) assertNoPrivateNames(text);

await mkdir(OUT, { recursive: true });
for (const [file, content] of Object.entries(outputs)) await writeFile(new URL(file, OUT), content);
await writeFile(readmeUrl, readme);

console.log(JSON.stringify({ totalYear, totalAll, current, longest, owned: owned.length, projects: projects.length, activeProjects, privateAll }));
