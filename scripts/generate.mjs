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
  dark: { text: "#e6edf3", muted: "#7d8590", line: "#30363d", track: "#21262d", accent: "#3fb950" },
  light: { text: "#1f2328", muted: "#656d76", line: "#d8dee4", track: "#eaeef2", accent: "#1a7f37" },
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
  (right ? `<text x="840" y="${y}" font-size="12.5" fill="${t.muted}" text-anchor="end">${esc(right)}</text>` : "") +
  rule(t, y + 16);

// A thin bar split into parts: [{ v, fill }], out of `total`.
function meter(t, x, y, w, parts, total, delay) {
  let out = `<rect x="${x}" y="${y}" width="${w}" height="4" rx="2" fill="${t.track}"/>`;
  let cx = x;
  parts.forEach((p, i) => {
    const pw = Math.max(0, (w * p.v) / Math.max(1, total) - (i < parts.length - 1 ? 2 : 0));
    if (pw > 0) out += `<rect class="growx" style="animation-delay:${delay + i * 120}ms" x="${cx.toFixed(1)}" y="${y}" width="${pw.toFixed(1)}" height="4" rx="2" fill="${p.fill}" ${p.dim ? `opacity=".4"` : ""}/>`;
    cx += pw + 2;
  });
  return out;
}

// One caption line under a meter. Two-part captions get a colour key that matches the bar.
function caption(t, x, y, left, right) {
  const dot = (o) => `<tspan font-size="10" fill="${t.accent}" fill-opacity="${o}" dy="-1">●</tspan><tspan dy="1"> </tspan>`;
  if (!right) return `<text x="${x}" y="${y}" font-size="12.5" fill="${t.muted}">${esc(left)}</text>`;
  return `<text x="${x}" y="${y}" font-size="12.5" fill="${t.muted}" xml:space="preserve">${dot(1)}${esc(left)}   ${dot(0.4)}${esc(right)}</text>`;
}

function stats(t) {
  const W = 840;
  const strong = (s) => `<tspan fill="${t.text}" font-weight="600">${s}</tspan>`;
  const todayCount = pastDays.at(-1)?.date === todayKey ? pastDays.at(-1).contributionCount : 0;
  let body = heading(t, 18, "At a glance", `Updated ${shortDate(todayKey)}`);

  // Tier 1: the headline number across two columns, then both streaks on the same grid as the row below.
  const streakCol = (x, label, n, delay, note) => `<g class="fade" style="animation-delay:${delay}ms">
    <text x="${x}" y="72" font-size="13.5" font-weight="500" fill="${t.muted}">${label}</text>
    <text class="num" x="${x - 2}" y="132" font-size="46" font-weight="700" letter-spacing="-1.8" fill="${t.text}">${n}<tspan font-size="17" font-weight="500" letter-spacing="0" fill="${t.muted}"> ${n === 1 ? "day" : "days"}</tspan></text>
    ${note}
  </g>`;
  body += `<g class="fade">
    <text x="0" y="72" font-size="13.5" font-weight="500" fill="${t.muted}">Contributions in ${thisYear}</text>
    <text class="num" x="-4" y="142" font-size="76" font-weight="700" letter-spacing="-3.5" fill="${t.text}">${fmt(totalYear)}</text>
    <text x="0" y="174" font-size="13.5" fill="${t.muted}">${strong(activeDays)} active days<tspan fill="${t.line}">   |   </tspan>${strong(fmt(totalAll))} all time, since ${sinceLabel}</text>
  </g>
  <line x1="420" x2="420" y1="56" y2="180" stroke="${t.line}"/>
  <line x1="630" x2="630" y1="56" y2="180" stroke="${t.line}"/>`;
  body += streakCol(444, "Current streak", current, 120,
    todayCount > 0
      ? `<circle class="pulse" cx="448" cy="169.5" r="4" fill="${t.accent}"/><text x="460" y="174" font-size="13.5" font-weight="500" fill="${t.accent}">Active today</text>`
      : `<text x="444" y="174" font-size="13.5" fill="${t.muted}">No commits yet today</text>`);
  body += streakCol(654, "Longest streak", longest, 180,
    `<text x="654" y="174" font-size="13.5" fill="${t.muted}">${current >= longest && current > 0 ? "Happening now" : longestEnd ? `Ended ${shortDate(longestEnd)}` : ""}</text>`);
  body += rule(t, 204);

  // Tier 2: supporting numbers, each with a bar that shows its split.
  const team = projects.length - owned.length;
  const share = totalAll ? Math.round((privateAll / totalAll) * 100) : 0;
  const cells = [
    { l: "Repositories", v: fmt(owned.length), parts: [{ v: ownedPublic, fill: t.accent }, { v: ownedPrivate, fill: t.accent, dim: 1 }], total: owned.length,
      cap: [`${ownedPublic} public`, `${ownedPrivate} private`] },
    { l: "Projects", v: fmt(projects.length), parts: [{ v: owned.length, fill: t.accent }, { v: team, fill: t.accent, dim: 1 }], total: projects.length,
      cap: [`${owned.length} mine`, `${team} with teams`] },
    { l: "Active, last 30 days", v: fmt(activeProjects), of: projects.length, parts: [{ v: activeProjects, fill: t.accent }], total: projects.length,
      cap: [`projects with my commits`] },
    { l: "Private work", v: fmt(privateAll), parts: [{ v: privateAll, fill: t.accent }], total: totalAll,
      cap: [`${share}% of all contributions`] },
  ];
  const top = 204, colW = W / 4, bw = 162;
  cells.forEach((c, i) => {
    const x = i * colW + (i ? 24 : 0);
    if (i) body += `<line x1="${i * colW}" x2="${i * colW}" y1="${top + 24}" y2="${top + 116}" stroke="${t.line}"/>`;
    body += `<g class="fade" style="animation-delay:${240 + i * 70}ms">
      <text x="${x}" y="${top + 38}" font-size="13" font-weight="500" fill="${t.muted}">${esc(c.l)}</text>
      <text class="num" x="${x - 1}" y="${top + 76}" font-size="30" font-weight="700" letter-spacing="-1.2" fill="${t.text}">${c.v}${c.of ? `<tspan font-size="16" font-weight="500" letter-spacing="0" fill="${t.muted}"> / ${c.of}</tspan>` : ""}</text>
      ${meter(t, x, top + 90, bw, c.parts, c.total, 300 + i * 70)}
      ${caption(t, x, top + 116, c.cap[0], c.cap[1])}
    </g>`;
  });
  let y = top + 140;
  body += rule(t, y);

  // Languages
  y += 52;
  body += heading(t, y, "Languages", `Across ${projects.length} projects`);
  const shown = langs.filter((l) => l.pct >= 0.5 || l.name === "Other").slice(0, 6);
  let x = 0;
  const barY = y + 38, gap = 3, usable = W - gap * (langs.length - 1);
  langs.forEach((l, i) => {
    const w = Math.max(2, (usable * l.pct) / 100);
    body += `<rect class="fade" style="animation-delay:${i * 60}ms" x="${x.toFixed(1)}" y="${barY}" width="${w.toFixed(1)}" height="8" rx="2" fill="${l.color}"/>`;
    x += w + gap;
  });
  let lx = 0;
  shown.forEach((l) => {
    const pct = l.pct < 1 ? l.pct.toFixed(1) : Math.round(l.pct);
    body += `<circle cx="${lx + 4}" cy="${barY + 34}" r="4" fill="${l.color}"/>
      <text x="${lx + 14}" y="${barY + 38.5}" font-size="13" font-weight="500" fill="${t.text}">${esc(l.name)} <tspan font-weight="400" fill="${t.muted}">${pct}%</tspan></text>`;
    lx += `${l.name} ${pct}%`.length * 7 + 36;
  });
  return svg(W, barY + 52, body);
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
