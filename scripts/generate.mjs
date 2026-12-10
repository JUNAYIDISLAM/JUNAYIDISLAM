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

const owned = (await allRepos("repositories", "ownerAffiliations: [OWNER]")).filter((r) => !r.isFork);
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
const prsAll = sum(years.map((y) => yearly[y].totalPullRequestContributions));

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
const bestDay = pastDays.reduce((a, d) => (d.contributionCount > a.contributionCount ? d : a), { contributionCount: 0 });

const monthly = Array.from({ length: 12 }, (_, m) =>
  sum(pastDays.filter((d) => d.date.startsWith(`${thisYear}-${String(m + 1).padStart(2, "0")}`)).map((d) => d.contributionCount))
);

const ownedPublic = owned.filter((r) => !r.isPrivate).length;
const ownedPrivate = owned.filter((r) => r.isPrivate).length;
const activeProjects = projects.filter((r) => recentIn(r) > 0 || Date.parse(r.pushedAt) > now - 30 * DAY && !r.isArchived && commitsIn(r) > 0).length;

const top = [...projects]
  .filter((r) => commitsIn(r) > 0)
  .sort((a, b) => commitsIn(b) - commitsIn(a))
  .slice(0, 6);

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

const THEMES = {
  dark: { bg: "#0d1117", card: "#161b22", border: "#30363d", text: "#e6edf3", muted: "#8b949e", faint: "#21262d", a1: "#58a6ff", a2: "#bc8cff", a3: "#3fb950", warm: "#f0883e" },
  light: { bg: "#ffffff", card: "#f6f8fa", border: "#d0d7de", text: "#1f2328", muted: "#59636e", faint: "#eaeef2", a1: "#0969da", a2: "#8250df", a3: "#1a7f37", warm: "#bc4c00" },
};
const FONT = `-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans', Helvetica, Arial, sans-serif`;
const fmt = (n) => n.toLocaleString("en-US");
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const shortDate = (iso) => new Date(iso + "T00:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const sinceLabel = new Date(base.createdAt).toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });

function frame(t, w, h, title, body, subtitle = "") {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" font-family="${FONT}">
<defs>
  <linearGradient id="g" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="${t.a1}"/><stop offset="1" stop-color="${t.a2}"/></linearGradient>
  <style>
    .rise { animation: rise .7s ease-out backwards; }
    .grow { transform-box: fill-box; transform-origin: bottom; animation: grow .9s cubic-bezier(.2,.8,.2,1) backwards; }
    .growx { transform-box: fill-box; transform-origin: left; animation: growx .9s cubic-bezier(.2,.8,.2,1) backwards; }
    @keyframes rise { from { opacity: 0; transform: translateY(6px); } }
    @keyframes grow { from { transform: scaleY(0); } }
    @keyframes growx { from { transform: scaleX(0); } }
  </style>
</defs>
<rect x=".5" y=".5" width="${w - 1}" height="${h - 1}" rx="14" fill="${t.bg}" stroke="${t.border}"/>
${title ? `<text x="28" y="42" font-size="17" font-weight="700" fill="${t.text}">${esc(title)}</text>` : ""}
${subtitle ? `<text x="${w - 28}" y="42" font-size="12" fill="${t.muted}" text-anchor="end">${esc(subtitle)}</text>` : ""}
${body}
</svg>`;
}

function overview(t) {
  const W = 840, H = 300;
  const big = [
    { v: fmt(totalYear), l: `Contributions in ${thisYear}`, s: `${activeDays} active days` },
    { v: fmt(totalAll), l: "Total contributions", s: `since ${sinceLabel}` },
    { v: `${current}`, l: "Current streak", s: current === 1 ? "day" : "days", c: t.warm },
    { v: `${longest}`, l: "Longest streak", s: current >= longest && current > 0 ? "happening now" : longestEnd ? `ended ${shortDate(longestEnd)}` : "days" },
  ];
  const small = [
    { v: owned.length, l: "Repositories", s: `${ownedPublic} public · ${ownedPrivate} private` },
    { v: projects.length, l: "Projects worked on", s: `${others.length} with other teams` },
    { v: activeProjects, l: "Active right now", s: "commits in last 30 days" },
    { v: fmt(privateAll), l: "Private contributions", s: "counted, names hidden" },
  ];
  const cw = (W - 56 - 3 * 14) / 4;
  let body = "";
  big.forEach((b, i) => {
    const x = 28 + i * (cw + 14);
    body += `<g class="rise" style="animation-delay:${i * 90}ms">
      <rect x="${x}" y="62" width="${cw}" height="104" rx="10" fill="${t.card}" stroke="${t.border}"/>
      <text x="${x + 18}" y="106" font-size="32" font-weight="800" fill="${b.c ? b.c : "url(#g)"}">${b.v}</text>
      <text x="${x + 18}" y="132" font-size="13" font-weight="600" fill="${t.text}">${esc(b.l)}</text>
      <text x="${x + 18}" y="151" font-size="11.5" fill="${t.muted}">${esc(b.s)}</text>
    </g>`;
  });
  small.forEach((b, i) => {
    const x = 28 + i * (cw + 14);
    body += `<g class="rise" style="animation-delay:${360 + i * 90}ms">
      <rect x="${x}" y="180" width="${cw}" height="92" rx="10" fill="${t.card}" stroke="${t.border}"/>
      <text x="${x + 18}" y="218" font-size="26" font-weight="800" fill="${t.text}">${b.v}</text>
      <text x="${x + 18}" y="241" font-size="13" font-weight="600" fill="${t.text}">${esc(b.l)}</text>
      <text x="${x + 18}" y="259" font-size="11.5" fill="${t.muted}">${esc(b.s)}</text>
    </g>`;
  });
  return frame(t, W, H, "GitHub at a glance", body, `updated ${shortDate(todayKey)}, ${thisYear}`);
}

function activity(t) {
  const W = 840, H = 270;
  const names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const max = Math.max(1, ...monthly);
  const left = 28, right = W - 28, top = 74, bottom = H - 46;
  const slot = (right - left) / 12, bw = slot * 0.56;
  let body = "";
  for (let g = 0; g <= 3; g++) {
    const y = bottom - ((bottom - top) * g) / 3;
    body += `<line x1="${left}" x2="${right}" y1="${y}" y2="${y}" stroke="${t.faint}" stroke-dasharray="${g ? "3 4" : ""}"/>`;
  }
  monthly.forEach((v, m) => {
    const x = left + m * slot + (slot - bw) / 2;
    const h = v ? Math.max(3, ((bottom - top) * v) / max) : 0;
    const future = m > now.getUTCMonth();
    body += `<g>
      ${h ? `<rect class="grow" style="animation-delay:${m * 60}ms" x="${x}" y="${bottom - h}" width="${bw}" height="${h}" rx="5" fill="url(#g)"/>` : ""}
      ${v ? `<text class="rise" style="animation-delay:${400 + m * 60}ms" x="${x + bw / 2}" y="${bottom - h - 8}" font-size="11.5" font-weight="600" fill="${t.text}" text-anchor="middle">${fmt(v)}</text>` : ""}
      <text x="${x + bw / 2}" y="${bottom + 20}" font-size="12" fill="${future ? t.border : t.muted}" text-anchor="middle">${names[m]}</text>
    </g>`;
  });
  const best = bestDay.date ? `best day: ${fmt(bestDay.contributionCount)} on ${shortDate(bestDay.date)}` : "";
  return frame(t, W, H, `Contributions by month · ${thisYear}`, body, best);
}

function years_(t) {
  const W = 410, H = 270;
  const max = Math.max(1, ...years.map((y) => yearly[y].contributionCalendar.totalContributions));
  let body = "";
  const rows = years.slice(-3);
  const rowH = Math.min(34, (H - 190) / rows.length + 20);
  rows.forEach((y, i) => {
    const v = yearly[y].contributionCalendar.totalContributions;
    const yy = 76 + i * rowH;
    const w = Math.max(4, (250 * v) / max);
    body += `<text x="28" y="${yy + 17}" font-size="13" font-weight="600" fill="${t.text}">${y}</text>
      <rect x="76" y="${yy + 4}" width="250" height="18" rx="9" fill="${t.faint}"/>
      <rect class="growx" style="animation-delay:${i * 120}ms" x="76" y="${yy + 4}" width="${w}" height="18" rx="9" fill="url(#g)"/>
      <text x="${W - 28}" y="${yy + 17}" font-size="12.5" font-weight="600" fill="${t.text}" text-anchor="end">${fmt(v)}</text>`;
  });
  const activeAll = pastDays.filter((d) => d.contributionCount > 0).length;
  const facts = [
    { v: fmt(activeAll), l: "active days" },
    { v: bestDay.date ? fmt(bestDay.contributionCount) : "0", l: "best day" },
    { v: activeAll ? fmt(Math.round(totalAll / activeAll)) : "0", l: "per active day" },
  ];
  if (prsAll) facts[2] = { v: fmt(prsAll), l: "pull requests" };
  facts.forEach((f, i) => {
    const x = 28 + i * 122;
    body += `<g class="rise" style="animation-delay:${300 + i * 90}ms">
      <rect x="${x}" y="${H - 92}" width="110" height="64" rx="9" fill="${t.card}" stroke="${t.border}"/>
      <text x="${x + 14}" y="${H - 60}" font-size="19" font-weight="800" fill="${t.text}">${f.v}</text>
      <text x="${x + 14}" y="${H - 41}" font-size="11.5" fill="${t.muted}">${f.l}</text>
    </g>`;
  });
  return frame(t, W, H, "Year by year", body);
}

function languages(t) {
  const W = 410, H = 270;
  let body = "";
  let x = 28;
  const barW = W - 56;
  langs.forEach((l, i) => {
    const w = (barW * l.pct) / 100;
    body += `<rect class="growx" style="animation-delay:${i * 70}ms" x="${x}" y="66" width="${Math.max(w, 0)}" height="12" fill="${l.color}"/>`;
    x += w;
  });
  body = `<clipPath id="bar"><rect x="28" y="66" width="${barW}" height="12" rx="6"/></clipPath><g clip-path="url(#bar)">${body}</g>`;
  langs.forEach((l, i) => {
    const col = i % 2, row = Math.floor(i / 2);
    const lx = 28 + col * 182, ly = 112 + row * 34;
    body += `<g class="rise" style="animation-delay:${300 + i * 60}ms">
      <circle cx="${lx + 6}" cy="${ly - 4}" r="6" fill="${l.color}"/>
      <text x="${lx + 20}" y="${ly}" font-size="13" font-weight="600" fill="${t.text}">${esc(l.name)}</text>
      <text x="${lx + 168}" y="${ly}" font-size="12" fill="${t.muted}" text-anchor="end">${l.pct.toFixed(1)}%</text>
    </g>`;
  });
  return frame(t, W, H, "Languages I write", body);
}

function topRepos(t) {
  const W = 840, rowH = 46, H = 80 + Math.max(1, top.length) * rowH + 14;
  const max = Math.max(1, ...top.map(commitsIn));
  let body = "";
  let privateN = 0;
  top.forEach((r, i) => {
    const y = 66 + i * rowH;
    const name = r.name.length > 20 ? r.name.slice(0, 19) + "…" : r.name;
    const label = r.isPrivate ? `Private project ${String.fromCharCode(65 + privateN++)}` : name;
    const lang = r.primaryLanguage;
    const w = Math.max(6, (280 * commitsIn(r)) / max);
    const badge = r.isPrivate ? "Private" : "Public";
    const bw = r.isPrivate ? 54 : 50;
    body += `<g class="rise" style="animation-delay:${i * 80}ms">
      <rect x="28" y="${y}" width="${W - 56}" height="${rowH - 8}" rx="9" fill="${t.card}" stroke="${t.border}"/>
      <text x="46" y="${y + 24}" font-size="14" font-weight="700" fill="${r.isPrivate ? t.muted : t.a1}">${esc(label)}</text>
      <rect x="236" y="${y + 10}" width="${bw}" height="19" rx="9.5" fill="none" stroke="${t.border}"/>
      <text x="${236 + bw / 2}" y="${y + 23.5}" font-size="11" fill="${t.muted}" text-anchor="middle">${badge}</text>
      ${lang ? `<circle cx="342" cy="${y + 19}" r="5.5" fill="${lang.color || t.muted}"/><text x="354" y="${y + 23.5}" font-size="12.5" fill="${t.muted}">${esc(lang.name)}</text>` : ""}
      <rect x="460" y="${y + 13}" width="280" height="12" rx="6" fill="${t.faint}"/>
      <rect class="growx" style="animation-delay:${200 + i * 80}ms" x="460" y="${y + 13}" width="${w}" height="12" rx="6" fill="url(#g)"/>
      <text x="${W - 44}" y="${y + 23.5}" font-size="12.5" font-weight="600" fill="${t.text}" text-anchor="end">${fmt(commitsIn(r))}</text>
    </g>`;
  });
  if (!top.length) body += `<text x="28" y="90" font-size="13" fill="${t.muted}">No commits found yet.</text>`;
  return frame(t, W, H, "Top repositories", body, "by my commits · private names hidden");
}

function header(t) {
  const W = 840, H = 190;
  const name = base.name || base.login;
  const chips = ["Full-stack developer", "TypeScript · React · Next.js", "Dhaka, Bangladesh"];
  let cx = 28, chipsSvg = "";
  chips.forEach((c, i) => {
    const w = c.length * 6.7 + 28;
    chipsSvg += `<g class="rise" style="animation-delay:${250 + i * 90}ms">
      <rect x="${cx}" y="124" width="${w}" height="30" rx="15" fill="${t.card}" stroke="${t.border}"/>
      <text x="${cx + w / 2}" y="143.5" font-size="12.5" fill="${t.text}" text-anchor="middle">${esc(c)}</text></g>`;
    cx += w + 10;
  });
  const body = `
  <g opacity=".5">${Array.from({ length: 14 }, (_, i) => `<circle cx="${560 + (i % 7) * 38}" cy="${46 + Math.floor(i / 7) * 38}" r="2" fill="${t.border}"/>`).join("")}</g>
  <text class="rise" x="28" y="70" font-size="13" font-weight="600" fill="${t.muted}" letter-spacing="2">HI, I'M</text>
  <text class="rise" style="animation-delay:120ms" x="26" y="108" font-size="38" font-weight="800" fill="url(#g)">${esc(name)}</text>
  ${chipsSvg}
  <g class="rise" style="animation-delay:600ms">
    <circle cx="${W - 196}" cy="139" r="5" fill="${t.a3}"><animate attributeName="opacity" values="1;.3;1" dur="2s" repeatCount="indefinite"/></circle>
    <text x="${W - 184}" y="143.5" font-size="12.5" fill="${t.muted}">Building ${activeProjects} projects right now</text>
  </g>`;
  return frame(t, W, H, "", body);
}

await mkdir(OUT, { recursive: true });
for (const [mode, t] of Object.entries(THEMES)) {
  await writeFile(new URL(`header-${mode}.svg`, OUT), header(t));
  await writeFile(new URL(`overview-${mode}.svg`, OUT), overview(t));
  await writeFile(new URL(`activity-${mode}.svg`, OUT), activity(t));
  await writeFile(new URL(`years-${mode}.svg`, OUT), years_(t));
  await writeFile(new URL(`languages-${mode}.svg`, OUT), languages(t));
  await writeFile(new URL(`top-repos-${mode}.svg`, OUT), topRepos(t));
}

console.log(
  JSON.stringify(
    { totalYear, totalAll, current, longest, owned: owned.length, ownedPublic, ownedPrivate, projects: projects.length, activeProjects, privateAll,
      top: top.map((r) => ({ name: r.isPrivate ? "(private)" : r.name, commits: commitsIn(r) })), langs: langs.map((l) => `${l.name} ${l.pct.toFixed(1)}%`) },
    null,
    2
  )
);
