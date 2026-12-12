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

// Icons: GitHub Octicons (24px set), https://github.com/primer/octicons
// MIT License, Copyright (c) GitHub Inc.
const ICON_PATHS = {
  commit: `<path d="M16.944 11h4.306a.75.75 0 0 1 0 1.5h-4.306a5.001 5.001 0 0 1-9.888 0H2.75a.75.75 0 0 1 0-1.5h4.306a5.001 5.001 0 0 1 9.888 0Zm-1.444.75a3.5 3.5 0 1 0-7 0 3.5 3.5 0 0 0 7 0Z"/>`,
  flame: `<path d="M14.265 1.627c0 3.545 1.869 5.327 3.479 7.021 1.54 1.62 3.006 3.163 3.006 6.102 0 4.812-3.753 8.25-8.565 8.25-4.813 0-8.935-3.421-8.935-8.25 0-2.039.962-4.011 2.509-4.899.305-.175.672.007.803.334C7.563 12.684 8.797 12.64 9.437 12c.388-.387.47-1.116-.004-2.062-2.405-4.812 1.863-8.279 4.2-8.854.336-.082.615.198.632.543ZM12.185 21.5c4.059 0 7.065-2.84 7.065-6.75 0-2.337-1.093-3.489-2.678-5.158l-.021-.023c-1.44-1.517-3.139-3.351-3.649-6.557a6.148 6.148 0 0 0-1.911 1.76c-.787 1.144-1.147 2.633-.216 4.495.603 1.205.777 2.74-.277 3.794-.657.657-1.762 1.1-2.956.586-.752-.324-1.353-.955-1.838-1.79-.567.706-.954 1.74-.954 2.893 0 3.847 3.288 6.75 7.435 6.75Z"/>`,
  trophy: `<path d="M5.09 10.121A5.251 5.251 0 0 1 1 5V3.75C1 2.784 1.784 2 2.75 2h2.364c.236-.586.81-1 1.48-1h10.812c.67 0 1.244.414 1.48 1h2.489c.966 0 1.75.784 1.75 1.75V5a5.252 5.252 0 0 1-4.219 5.149 7.01 7.01 0 0 1-4.644 5.478l.231 3.003a.5.5 0 0 0 .034.031c.079.065.303.203.836.282.838.124 1.637.81 1.637 1.807v.75h2.25a.75.75 0 0 1 0 1.5H4.75a.75.75 0 0 1 0-1.5H7v-.75c0-.996.8-1.683 1.637-1.807.533-.08.757-.217.836-.282a.5.5 0 0 0 .034-.031l.231-3.003A7.012 7.012 0 0 1 5.09 10.12ZM6.5 2.594V9a5.5 5.5 0 1 0 11 0V2.594a.094.094 0 0 0-.094-.094H6.594a.094.094 0 0 0-.094.094Zm4.717 13.363-.215 2.793-.001.021-.003.043a1.212 1.212 0 0 1-.022.147c-.05.237-.194.567-.553.86-.348.286-.853.5-1.566.605a.478.478 0 0 0-.274.136.264.264 0 0 0-.083.188v.75h7v-.75a.264.264 0 0 0-.083-.188.478.478 0 0 0-.274-.136c-.713-.105-1.218-.32-1.567-.604-.358-.294-.502-.624-.552-.86a1.22 1.22 0 0 1-.025-.19l-.001-.022-.215-2.793a7.069 7.069 0 0 1-1.566 0ZM19 8.578A3.751 3.751 0 0 0 21.625 5V3.75a.25.25 0 0 0-.25-.25H19ZM5 3.5H2.75a.25.25 0 0 0-.25.25V5A3.752 3.752 0 0 0 5 8.537Z"/>`,
  repo: `<path d="M3 2.75A2.75 2.75 0 0 1 5.75 0h14.5a.75.75 0 0 1 .75.75v20.5a.75.75 0 0 1-.75.75h-6a.75.75 0 0 1 0-1.5h5.25v-4H6A1.5 1.5 0 0 0 4.5 18v.75c0 .716.43 1.334 1.05 1.605a.75.75 0 0 1-.6 1.374A3.251 3.251 0 0 1 3 18.75ZM19.5 1.5H5.75c-.69 0-1.25.56-1.25 1.25v12.651A2.989 2.989 0 0 1 6 15h13.5Z"/><path d="M7 18.25a.25.25 0 0 1 .25-.25h5a.25.25 0 0 1 .25.25v5.01a.25.25 0 0 1-.397.201l-2.206-1.604a.25.25 0 0 0-.294 0L7.397 23.46a.25.25 0 0 1-.397-.2v-5.01Z"/>`,
  stack: `<path d="M11.063 1.456a1.749 1.749 0 0 1 1.874 0l8.383 5.316a1.751 1.751 0 0 1 0 2.956l-8.383 5.316a1.749 1.749 0 0 1-1.874 0L2.68 9.728a1.751 1.751 0 0 1 0-2.956Zm1.071 1.267a.25.25 0 0 0-.268 0L3.483 8.039a.25.25 0 0 0 0 .422l8.383 5.316a.25.25 0 0 0 .268 0l8.383-5.316a.25.25 0 0 0 0-.422Z"/><path d="M1.867 12.324a.75.75 0 0 1 1.035-.232l8.964 5.685a.25.25 0 0 0 .268 0l8.964-5.685a.75.75 0 0 1 .804 1.267l-8.965 5.685a1.749 1.749 0 0 1-1.874 0l-8.965-5.685a.75.75 0 0 1-.231-1.035Z"/><path d="M1.867 16.324a.75.75 0 0 1 1.035-.232l8.964 5.685a.25.25 0 0 0 .268 0l8.964-5.685a.75.75 0 0 1 .804 1.267l-8.965 5.685a1.749 1.749 0 0 1-1.874 0l-8.965-5.685a.75.75 0 0 1-.231-1.035Z"/>`,
  pulse: `<path d="M9.002 2.5a.75.75 0 0 1 .691.464l6.302 15.305 2.56-6.301a.75.75 0 0 1 .695-.468h4a.75.75 0 0 1 0 1.5h-3.495l-3.06 7.532a.75.75 0 0 1-1.389.004L8.997 5.21l-3.054 7.329A.75.75 0 0 1 5.25 13H.75a.75.75 0 0 1 0-1.5h4l3.558-8.538a.75.75 0 0 1 .694-.462Z"/>`,
  lock: `<path d="M6 9V7.25C6 3.845 8.503 1 12 1s6 2.845 6 6.25V9h.5a2.5 2.5 0 0 1 2.5 2.5v8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 19.5v-8A2.5 2.5 0 0 1 5.5 9Zm-1.5 2.5v8a1 1 0 0 0 1 1h13a1 1 0 0 0 1-1v-8a1 1 0 0 0-1-1h-13a1 1 0 0 0-1 1Zm3-4.25V9h9V7.25c0-2.67-1.922-4.75-4.5-4.75-2.578 0-4.5 2.08-4.5 4.75Z"/>`,
};
const ICONS = Object.fromEntries(
  Object.entries(ICON_PATHS).map(([k, paths]) => [k, (c) => `<g transform="scale(.75)" fill="${c}">${paths}</g>`])
);

// Tinted square with an icon, followed by the card's label.
const chipLabel = (t, x, y, hue, icon, text) =>
  `<rect x="${x}" y="${y}" width="36" height="36" rx="9" fill="${hue}" fill-opacity="${t.tint}"/>
   <g transform="translate(${x + 9} ${y + 9})">${ICONS[icon](hue)}</g>
   <text x="${x + 48}" y="${y + 22.5}" font-size="13.5" font-weight="500" fill="${t.muted}">${esc(text)}</text>`;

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
    <rect x="${pad}" y="${r1 + pad}" width="36" height="36" rx="9" fill="#ffffff" fill-opacity=".16"/>
    <g transform="translate(${pad + 9} ${r1 + pad + 9})">${ICONS.commit("#ffffff")}</g>
    <text x="${pad + 48}" y="${r1 + pad + 22.5}" font-size="13.5" font-weight="500" fill="#ffffff" fill-opacity=".85">Contributions in ${thisYear}</text>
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
  const r2 = r1 + h1 + gap, h2 = 162, bw = colW - 2 * pad;
  const team = projects.length - owned.length;
  const share = totalAll ? Math.round((privateAll / totalAll) * 100) : 0;
  const cells = [
    { hue: blue, icon: "repo", l: "Repositories", v: fmt(owned.length), parts: [{ v: ownedPublic }, { v: ownedPrivate, dim: 1 }], total: owned.length,
      cap: [`${ownedPublic} public`, `${ownedPrivate} private`] },
    { hue: indigo, icon: "stack", l: "Projects", v: fmt(projects.length), parts: [{ v: owned.length }, { v: team, dim: 1 }], total: projects.length,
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
      <text class="num" x="${ix - 1}" y="${r2 + 102}" font-size="32" font-weight="700" letter-spacing="-1.2" fill="${t.text}">${c.v}${c.of ? `<tspan font-size="16" font-weight="500" letter-spacing="0" fill="${t.muted}"> / ${c.of}</tspan>` : ""}</text>
      ${meter(t, ix, r2 + 116, bw, c.hue, c.parts, c.total, 300 + i * 70)}
      ${caption(t, ix, r2 + 142, c.hue, c.cap[0], c.cap[1])}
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
