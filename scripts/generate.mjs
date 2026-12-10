// Builds the SVG cards shown on the profile README.
// Private repositories are counted, but their names and owners are never written out.
//
// Usage: STATS_TOKEN=<token> node scripts/generate.mjs
// The token needs the `repo` and `read:user` scopes so private work is counted.

import { mkdir, writeFile } from "node:fs/promises";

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
  if (!res.ok || json.errors) throw new Error(JSON.stringify(json.errors || json));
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

// Skip forks and this profile repo itself.
const owned = (await allRepos("repositories", "ownerAffiliations: [OWNER]")).filter(
  (r) => !r.isFork && r.name.toLowerCase() !== base.login.toLowerCase()
);
const others = await allRepos(
  "repositoriesContributedTo",
  "includeUserRepositories: false, contributionTypes: [COMMIT, PULL_REQUEST, ISSUE, PULL_REQUEST_REVIEW, REPOSITORY]"
);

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

const last30 = pastDays.slice(-30);
const total30 = sum(last30.map((d) => d.contributionCount));

// ---------- drawing ----------
// Transparent backgrounds, hairlines, one accent colour. No gradients.

const THEMES = {
  dark: { text: "#e6edf3", muted: "#7d8590", line: "#30363d", track: "#21262d", accent: "#3fb950" },
  light: { text: "#1f2328", muted: "#656d76", line: "#d8dee4", track: "#eaeef2", accent: "#1a7f37" },
};
const SANS = `Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans', Helvetica, Arial, sans-serif`;
const MONO = `ui-monospace, SFMono-Regular, 'SF Mono', 'JetBrains Mono', Menlo, Consolas, 'Liberation Mono', monospace`;
const STACK = ["TypeScript", "React", "Next.js", "Node.js", "PostgreSQL", "Prisma", "Tailwind CSS"];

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
  .grow { transform-box: fill-box; transform-origin: bottom; animation: grow .7s cubic-bezier(.2,.8,.2,1) backwards; }
  .pulse { animation: pulse 2.4s ease-in-out infinite; }
  @keyframes fade { from { opacity: 0; } }
  @keyframes grow { from { transform: scaleY(0); } }
  @keyframes pulse { 50% { opacity: .35; } }
</style>
${body}
</svg>`;
}

const label = (t, x, y, text, anchor = "start") =>
  `<text class="mono" x="${x}" y="${y}" font-size="11" letter-spacing="1.2" fill="${t.muted}" text-anchor="${anchor}">${esc(text)}</text>`;
const rule = (t, y, x1 = 0, x2 = 840) => `<line x1="${x1}" x2="${x2}" y1="${y}" y2="${y}" stroke="${t.line}"/>`;

function header(t) {
  const W = 840, H = 172;
  const status = `shipping ${activeProjects} projects now`;
  return svg(W, H, `
  <g class="fade">
    <circle class="pulse" cx="${W - status.length * 7.25 - 12}" cy="26" r="4" fill="${t.accent}"/>
    <text class="mono" x="${W}" y="30" font-size="12" fill="${t.muted}" text-anchor="end">${status}</text>
  </g>
  <text class="fade" x="-2" y="78" font-size="46" font-weight="700" letter-spacing="-1.6" fill="${t.text}">${esc(base.name || base.login)}</text>
  <text class="fade" style="animation-delay:120ms" x="0" y="112" font-size="19" fill="${t.text}">Software Engineer<tspan fill="${t.muted}">  ·  Dhaka, Bangladesh</tspan></text>
  ${rule(t, 138)}
  <text class="mono fade" style="animation-delay:240ms" x="0" y="162" font-size="12.5" fill="${t.muted}">${STACK.map(esc).join(`<tspan fill="${t.line}">  /  </tspan>`)}</text>
  `);
}

function stats(t) {
  const W = 840;
  let body = "";

  // --- at a glance
  body += label(t, 0, 16, "AT A GLANCE") + label(t, W, 16, `UPDATED ${shortDate(todayKey).toUpperCase()}`, "end") + rule(t, 30);
  const cells = [
    [
      { l: `CONTRIBUTIONS ${thisYear}`, v: fmt(totalYear), s: `${activeDays} active days` },
      { l: "ALL TIME", v: fmt(totalAll), s: `since ${sinceLabel}` },
      { l: "CURRENT STREAK", v: `${current}`, u: current === 1 ? "day" : "days", live: current > 0 },
      { l: "LONGEST STREAK", v: `${longest}`, u: longest === 1 ? "day" : "days", s: current >= longest && current > 0 ? "happening now" : longestEnd ? `ended ${shortDate(longestEnd)}` : "" },
    ],
    [
      { l: "REPOSITORIES", v: `${owned.length}`, s: `${ownedPublic} public · ${ownedPrivate} private` },
      { l: "PROJECTS", v: `${projects.length}`, s: `${others.length} with other teams` },
      { l: "ACTIVE · 30 DAYS", v: `${activeProjects}`, s: "projects with commits" },
      { l: "PRIVATE WORK", v: fmt(privateAll), s: "contributions, unnamed" },
    ],
  ];
  const rowH = 108, colW = W / 4;
  cells.forEach((row, r) => {
    const top = 30 + r * rowH;
    if (r) body += rule(t, top);
    row.forEach((c, i) => {
      const x = i * colW + (i ? 22 : 0);
      if (i) body += `<line x1="${i * colW}" x2="${i * colW}" y1="${top + 18}" y2="${top + rowH - 18}" stroke="${t.line}"/>`;
      body += `<g class="fade" style="animation-delay:${(r * 4 + i) * 60}ms">
        ${label(t, x, top + 30, c.l)}
        <text class="num" x="${x - 1}" y="${top + 70}" font-size="34" font-weight="600" letter-spacing="-1" fill="${t.text}">${c.v}${c.u ? `<tspan font-size="15" font-weight="400" letter-spacing="0" fill="${t.muted}"> ${c.u}</tspan>` : ""}</text>
        ${c.live ? `<circle class="pulse" cx="${x + 4}" cy="${top + 88}" r="3.5" fill="${t.accent}"/><text x="${x + 14}" y="${top + 92}" font-size="12.5" fill="${t.muted}">active today</text>` : ""}
        ${c.s ? `<text x="${x}" y="${top + 92}" font-size="12.5" fill="${t.muted}">${esc(c.s)}</text>` : ""}
      </g>`;
    });
  });
  let y = 30 + 2 * rowH;
  body += rule(t, y);

  // --- last 30 days
  y += 50;
  body += label(t, 0, y, "LAST 30 DAYS") + label(t, W, y, `${fmt(total30)} CONTRIBUTIONS`, "end") + rule(t, y + 14);
  const chartTop = y + 40, chartH = 96, base_ = chartTop + chartH;
  const max = Math.max(1, ...last30.map((d) => d.contributionCount));
  const slot = W / last30.length, bw = slot - 8;
  last30.forEach((d, i) => {
    const x = i * slot + 4;
    const v = d.contributionCount;
    const h = v ? Math.max(3, (chartH * v) / max) : 2;
    body += `<rect class="${v ? "grow" : ""}" style="animation-delay:${i * 18}ms" x="${x.toFixed(1)}" y="${(base_ - h).toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="2" fill="${v ? t.accent : t.track}"/>`;
    if (v === max) body += `<text class="mono num fade" x="${(x + bw / 2).toFixed(1)}" y="${(base_ - h - 8).toFixed(1)}" font-size="11" fill="${t.text}" text-anchor="middle">${fmt(v)}</text>`;
  });
  [0, 7, 14, 21, last30.length - 1].forEach((i, k, arr) => {
    if (!last30[i]) return;
    const anchor = k === 0 ? "start" : k === arr.length - 1 ? "end" : "middle";
    const x = k === 0 ? 4 : k === arr.length - 1 ? W - 4 : i * slot + slot / 2;
    body += label(t, x, base_ + 22, shortDate(last30[i].date).toUpperCase(), anchor);
  });
  y = base_ + 22;

  // --- languages
  y += 50;
  body += label(t, 0, y, "LANGUAGES") + label(t, W, y, `ACROSS ${projects.length} PROJECTS`, "end") + rule(t, y + 14);
  const shown = langs.filter((l) => l.pct >= 0.5 || l.name === "Other").slice(0, 6);
  let x = 0;
  const barY = y + 34, gap = 3, usable = W - gap * (langs.length - 1);
  langs.forEach((l, i) => {
    const w = Math.max(2, (usable * l.pct) / 100);
    body += `<rect class="fade" style="animation-delay:${i * 60}ms" x="${x.toFixed(1)}" y="${barY}" width="${w.toFixed(1)}" height="8" rx="2" fill="${l.color}"/>`;
    x += w + gap;
  });
  let lx = 0;
  shown.forEach((l) => {
    const text = `${l.name} ${l.pct < 1 ? l.pct.toFixed(1) : Math.round(l.pct)}%`;
    body += `<circle cx="${lx + 4}" cy="${barY + 35}" r="4" fill="${l.color}"/>
      <text class="mono" x="${lx + 14}" y="${barY + 39}" font-size="12" fill="${t.text}">${esc(l.name)} <tspan fill="${t.muted}">${l.pct < 1 ? l.pct.toFixed(1) : Math.round(l.pct)}%</tspan></text>`;
    lx += text.length * 7.3 + 34;
  });
  const H = barY + 52;
  return svg(W, H, body);
}

await mkdir(OUT, { recursive: true });
for (const [mode, t] of Object.entries(THEMES)) {
  await writeFile(new URL(`header-${mode}.svg`, OUT), header(t));
  await writeFile(new URL(`stats-${mode}.svg`, OUT), stats(t));
}

console.log(JSON.stringify({ totalYear, totalAll, current, longest, owned: owned.length, projects: projects.length, activeProjects, privateAll, total30 }));
