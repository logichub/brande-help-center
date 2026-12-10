/**
 * Pre-PR checks for the help center. `npm run build` cannot catch most of these
 * (VitePress runs with ignoreDeadLinks: true), so run this before opening a PR.
 *
 * Checks
 *   links     every markdown link (and #anchor) and every sidebar link resolves
 *   images    referenced images exist, have alt text, live in the article's own
 *             section, and are not byte-identical copies of another image
 *   removed   deleted/renamed pages have no leftover sidebar, index or script entries
 *   branch    branch is cut from staging, no commits or merges that came from main,
 *             no CNAME, no new root markdown files
 *   safety    no internal files (docs/tasks, CLAUDE.md, .claude, .env) tracked or staged
 *   vocab     "Brand-E" / "AI-generated" in lines changed by this branch (warning)
 *
 * Run: npm run preflight [-- --base origin/staging]
 * Exit code 1 if any error is found. Warnings never fail the run.
 *
 * Findings in files this branch did not touch are warnings (pre-existing);
 * findings in files it did touch are errors.
 */

import { readdirSync, readFileSync, existsSync, statSync } from 'fs';
import { join, dirname, relative, resolve, sep, posix } from 'path';
import { fileURLToPath } from 'url';
import { createHash } from 'crypto';
import { execFileSync } from 'child_process';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_DIRS = new Set(['node_modules', '.git', '.claude', '.vitepress', '.github', 'docs', 'scripts', 'public', '_preview']);
const NON_ARTICLES = new Set(['README.md', 'CONTRIBUTING.md', 'CLAUDE.md', 'TODO.md']);

const args = process.argv.slice(2);
const baseArg = args.includes('--base') ? args[args.indexOf('--base') + 1] : null;
const BASE = baseArg || (process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : 'origin/staging');

const errors = [];
const warnings = [];
const fail = (check, msg) => errors.push(`[${check}] ${msg}`);
const warn = (check, msg) => warnings.push(`[${check}] ${msg}`);

const git = (...a) => {
  try {
    return execFileSync('git', ['-c', 'core.quotepath=off', ...a], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
};
const toPosix = (p) => p.split(sep).join('/');

// ---------- what changed on this branch ----------
const hasBase = git('rev-parse', '--verify', BASE) !== null;
const mergeBase = hasBase ? git('merge-base', BASE, 'HEAD') : null;
const changed = new Set(); // added/modified/renamed-to paths (working tree vs merge-base)
const removed = []; // deleted or renamed-from paths
if (mergeBase) {
  for (const line of (git('diff', '--name-status', '-M', mergeBase) || '').split('\n').filter(Boolean)) {
    const [status, a, b] = line.split('\t');
    if (status.startsWith('D')) removed.push(a);
    else if (status.startsWith('R')) { removed.push(a); changed.add(b); }
    else changed.add(a);
  }
  for (const f of (git('ls-files', '--others', '--exclude-standard') || '').split('\n').filter(Boolean)) changed.add(f);
} else {
  fail('branch', `base ref ${BASE} not found (run "git fetch"); nothing can be compared against it.`);
}
const isChanged = (p) => changed.has(toPosix(p));
const report = (check, file, msg) => (isChanged(file) ? fail : warn)(check, `${file}: ${msg}`);

// ---------- collect articles ----------
function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (name.endsWith('.md') && !NON_ARTICLES.has(name)) out.push(toPosix(relative(ROOT, full)));
  }
  return out;
}
const articles = walk(ROOT);
// Normalise line endings: on a Windows checkout with core.autocrlf the files carry CRLF, and
// `.*$` never matches a line that ends in \r, so every heading (and so every anchor) went missing.
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8').replace(/\r\n?/g, '\n');
const stripFences = (s) => s.replace(/(```|~~~)[\s\S]*?\1/g, (m) => m.replace(/[^\n]/g, ' '));
const stripCode = (s) => stripFences(s).replace(/`[^`\n]*`/g, (m) => ' '.repeat(m.length));

// ---------- link resolution ----------
function slugify(text) {
  return text
    .replace(/\{#[^}]+\}\s*$/, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*`]/g, '')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[\s~`!@#$%^&*()\-_+=[\]{}|\\;:"'<>,.?/]+/g, '-')
    .replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '')
    .replace(/^(\d)/, '_$1')
    .toLowerCase();
}
const anchorCache = new Map();
function anchorsOf(rel) {
  if (!anchorCache.has(rel)) {
    const set = new Set();
    for (const line of stripFences(read(rel)).split('\n')) {
      const m = line.match(/^#{1,6}\s+(.*)$/);
      if (!m) continue;
      set.add(slugify(m[1]));
      const explicit = m[1].match(/\{#([^}]+)\}\s*$/);
      if (explicit) set.add(explicit[1]);
    }
    anchorCache.set(rel, set);
  }
  return anchorCache.get(rel);
}
/** Resolve an href to a file in the repo (md page or static asset). Returns rel path or null. */
function candidatesFor(href, fromRel) {
  let p = href.split('?')[0];
  const base = p.startsWith('/') ? p.slice(1) : posix.join(posix.dirname(fromRel), p);
  const clean = posix.normalize(base).replace(/\/$/, '');
  if (clean.startsWith('..')) return [];
  return [clean, `${clean}.md`, `${clean}/index.md`, clean === '.' || clean === '' ? 'index.md' : null, `public/${clean}`]
    .filter(Boolean);
}
function resolveTarget(href, fromRel) {
  return candidatesFor(href, fromRel).find((c) => existsSync(join(ROOT, c)) && statSync(join(ROOT, c)).isFile()) || null;
}
/** Report an unresolved href: always an error if this branch deleted or renamed its target. */
function reportMissing(check, href, fromRel, msg) {
  if (candidatesFor(href.split('#')[0], fromRel).some((c) => removed.includes(c))) fail(check, `${fromRel}: ${msg} (deleted or renamed by this branch)`);
  else report(check, fromRel, msg);
}
function checkHref(href, fromRel, label) {
  if (/^(https?:|mailto:|tel:|data:|#?$)/.test(href)) {
    if (href.startsWith('#')) {
      const a = href.slice(1);
      if (a && fromRel.endsWith('.md') && !anchorsOf(fromRel).has(a)) warn('links', `${fromRel}: anchor ${href} not found in the same page`);
    }
    return;
  }
  const [path, anchor] = href.split('#');
  const target = path ? resolveTarget(path, fromRel) : fromRel;
  if (!target) return reportMissing('links', href, fromRel, `${label} ${href} does not resolve`);
  if (anchor && target.endsWith('.md') && !anchorsOf(target).has(anchor)) {
    warn('links', `${fromRel}: anchor #${anchor} not found in ${target} (check the heading text)`);
  }
}

// ---------- check: links, images, vocab ----------
const imageRefs = new Map(); // image rel path -> Set(articles)
const articleImages = new Map(); // article -> Set(image rel paths)
const refsIn = (rel, content) => {
  const refs = [];
  const text = stripCode(content);
  for (const m of text.matchAll(/!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?[^)]*\)/g)) refs.push({ kind: 'md-img', alt: m[1], href: m[2] });
  for (const m of text.matchAll(/<img\b[^>]*>/gi)) {
    const src = m[0].match(/\bsrc\s*=\s*["']([^"']+)["']/i);
    const alt = m[0].match(/\balt\s*=\s*["']([^"']*)["']/i);
    if (src) refs.push({ kind: 'html-img', alt: alt ? alt[1] : null, href: src[1] });
  }
  for (const m of text.matchAll(/(?<!!)\[[^\]]*\]\(\s*<?([^)\s>]+)>?[^)]*\)/g)) refs.push({ kind: 'link', href: m[1] });
  for (const m of text.matchAll(/<a\b[^>]*\bhref\s*=\s*["']([^"']+)["']/gi)) refs.push({ kind: 'link', href: m[1] });
  return refs;
};
const topFolder = (p) => p.split('/')[0];

for (const rel of articles) {
  const content = read(rel);
  for (const r of refsIn(rel, content)) {
    if (r.kind === 'link') {
      checkHref(r.href, rel, 'link');
      continue;
    }
    if (/^(https?:|data:)/.test(r.href)) continue;
    const target = resolveTarget(r.href, rel);
    if (!target) { reportMissing('images', r.href, rel, `image ${r.href} does not exist`); continue; }
    if (!imageRefs.has(target)) imageRefs.set(target, new Set());
    imageRefs.get(target).add(rel);
    if (!articleImages.has(rel)) articleImages.set(rel, new Set());
    articleImages.get(rel).add(target);
    if (r.alt === null || r.alt.trim() === '') report('images', rel, `image ${r.href} has no alt text`);
    if (!target.startsWith('public/') && topFolder(target) !== topFolder(rel)) {
      report('images', rel, `image ${r.href} belongs to another section (${topFolder(target)}); capture its own screenshot`);
    }
  }
  // index.md hero/feature cards use frontmatter "link:" keys
  if (rel === 'index.md') {
    for (const m of content.matchAll(/^\s*(?:-\s*)?link:\s*(\S+)\s*$/gm)) checkHref(m[1].replace(/["']/g, ''), rel, 'card link');
  }
}

// Images this branch adds a reference to (changed article now references it, base version did not)
const newlyReferenced = new Set();
const baseRefTargets = (rel) => {
  const before = mergeBase ? git('show', `${mergeBase}:${rel}`) : null;
  const out = new Set();
  if (!before) return out;
  for (const r of refsIn(rel, before)) {
    if (r.kind === 'link' || /^(https?:|data:)/.test(r.href)) continue;
    out.add(posix.normalize(r.href.startsWith('/') ? r.href.slice(1) : posix.join(posix.dirname(rel), r.href)));
  }
  return out;
};
if (mergeBase) {
  for (const [rel, imgs] of articleImages) {
    if (!isChanged(rel)) continue;
    const before = baseRefTargets(rel);
    for (const img of imgs) if (!before.has(img)) newlyReferenced.add(img);
  }
}

// duplicate images (byte-identical) among referenced images
const byHash = new Map();
for (const img of imageRefs.keys()) {
  const h = createHash('sha256').update(readFileSync(join(ROOT, img))).digest('hex');
  if (!byHash.has(h)) byHash.set(h, []);
  byHash.get(h).push(img);
}
for (const group of byHash.values()) {
  if (group.length < 2) continue;
  const articlesUsing = [...new Set(group.flatMap((i) => [...imageRefs.get(i)]))];
  const touched = group.some((i) => isChanged(i) || newlyReferenced.has(i));
  (touched ? fail : warn)('images', `byte-identical screenshots shared by ${articlesUsing.length} article(s): ${group.join(', ')}. Each article needs a screenshot relevant to it.`);
}

// orphaned images
const allImages = [];
(function findImages(dir) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) findImages(full);
    else if (/\.(jpe?g|png|webp|gif|svg)$/i.test(name) && toPosix(relative(ROOT, dir)).includes('images')) allImages.push(toPosix(relative(ROOT, full)));
  }
})(ROOT);
// An image is "newly orphaned" if a changed article referenced it at the merge-base but no longer does.
const newlyOrphaned = new Set();
if (mergeBase) {
  for (const rel of [...changed, ...removed].filter((f) => f.endsWith('.md') && !NON_ARTICLES.has(f))) {
    for (const t of baseRefTargets(rel)) newlyOrphaned.add(t);
  }
}
const screenshotScripts = ['scripts/capture-screenshots.js', 'scripts/capture-interactive.js', 'scripts/inject-image-refs.js']
  .filter((f) => existsSync(join(ROOT, f))).map((f) => read(f)).join('\n');
for (const img of allImages) {
  if (imageRefs.has(img)) continue;
  const base = posix.basename(img);
  const orphanedByThisBranch = newlyOrphaned.has(img) || isChanged(img);
  (orphanedByThisBranch ? fail : warn)('images', `${img} is not used by any article${screenshotScripts.includes(base) ? ' (still named in a screenshot script)' : ''}; delete it`);
}

// ---------- check: sidebar ----------
const config = read('.vitepress/config.ts');
const sidebarLinks = [...config.matchAll(/link:\s*["']([^"']+)["']/g)].map((m) => m[1]).filter((l) => !/^https?:/.test(l));
const sidebarTargets = new Set();
for (const l of sidebarLinks) {
  const t = resolveTarget(l, 'index.md');
  if (!t) report('sidebar', '.vitepress/config.ts', `link ${l} does not resolve`);
  else sidebarTargets.add(t);
}
for (const rel of articles) {
  if (rel === 'index.md' || rel.endsWith('/index.md')) continue;
  // Redirect stubs for retired URLs are intentionally kept out of the sidebar and search
  if (/^---\s*\n[\s\S]*?\bsearch:\s*false\b[\s\S]*?\n---/.test(read(rel))) continue;
  if (!sidebarTargets.has(rel)) (isChanged(rel) ? fail : warn)('sidebar', `${rel} is not in the sidebar (.vitepress/config.ts)`);
}

// ---------- check: removed pages ----------
for (const gone of removed.filter((f) => f.endsWith('.md') && !NON_ARTICLES.has(f))) {
  const slug = posix.basename(gone, '.md');
  const route = `/${gone.replace(/\.md$/, '')}`;
  for (const file of ['index.md', '.vitepress/config.ts', 'scripts/capture-screenshots.js', 'scripts/capture-interactive.js', 'scripts/inject-image-refs.js', 'troubleshooting/index.md']) {
    if (!existsSync(join(ROOT, file))) continue;
    const text = read(file);
    if (text.includes(route) || new RegExp(`['"/]${slug}['"./]`).test(text)) {
      fail('removed', `${file} still mentions removed page "${slug}"`);
    }
  }
}

// ---------- check: branch hygiene ----------
if (mergeBase) {
  const fromMain = [];
  const main = git('rev-parse', '--verify', 'origin/main') ? 'origin/main' : null;
  for (const c of (git('rev-list', `${BASE}..HEAD`) || '').split('\n').filter(Boolean)) {
    if (main && execOk(['merge-base', '--is-ancestor', c, main])) fromMain.push(c.slice(0, 7));
  }
  if (fromMain.length) fail('branch', `branch contains commit(s) that came from main (${fromMain.join(', ')}). Cut feature branches from ${BASE} and never merge main into them.`);
  for (const m of (git('rev-list', '--merges', `${BASE}..HEAD`) || '').split('\n').filter(Boolean)) {
    const parents = (git('rev-list', '--parents', '-n', '1', m) || '').split(' ').slice(1);
    if (main && parents.slice(1).some((p) => execOk(['merge-base', '--is-ancestor', p, main]) && !execOk(['merge-base', '--is-ancestor', p, BASE]))) {
      fail('branch', `merge commit ${m.slice(0, 7)} merges main into the branch. Rebase onto ${BASE} instead.`);
    }
  }
  if ([...changed, ...removed].includes('CNAME')) fail('branch', 'CNAME is in the diff. It must exist only on main.');
  for (const f of changed) {
    if (!f.includes('/') && f.endsWith('.md') && f !== 'index.md' && !NON_ARTICLES.has(f)) fail('branch', `new root markdown file ${f} would be published`);
    if (!f.includes('/') && f.endsWith('.md') && NON_ARTICLES.has(f) && !['README.md', 'CONTRIBUTING.md'].includes(f)) fail('branch', `${f} must not be committed`);
  }
}
function execOk(a) {
  try { execFileSync('git', a, { cwd: ROOT, stdio: 'ignore' }); return true; } catch { return false; }
}

// ---------- check: safety (public repo) ----------
const INTERNAL = [/^docs\/tasks\//, /^docs\/internal\//, /^CLAUDE\.md$/, /(^|\/)\.claude\//, /(^|\/)\.env/];
const tracked = (git('ls-files') || '').split('\n').filter(Boolean);
for (const f of new Set([...tracked, ...changed])) {
  if (INTERNAL.some((re) => re.test(f)) && existsSync(join(ROOT, f))) {
    (changed.has(f) ? fail : warn)('safety', `${f} is internal and must not be tracked (repo is public): ${changed.has(f) ? 'add it to .gitignore, do not commit it' : 'already tracked on the base branch; run "git rm --cached" in a separate PR'}`);
  }
}

// ---------- check: vocabulary (changed lines only) ----------
if (mergeBase) {
  const patterns = [
    [/brand-e\b/i, 'internal codename "Brand-E" (say "Brande.ai")'],
    [/\bAI[- ]generated\b/i, '"AI-generated" (say "Brande.ai generates ...")'],
    [/\bthe AI\b/, '"the AI" (say "Brande.ai")'],
  ];
  const diff = git('diff', '-U0', mergeBase, '--', '*.md') || '';
  const added = []; // [file, line]
  let file = null;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ b/')) file = line.slice(6);
    else if (line.startsWith('+') && !line.startsWith('+++') && file && !NON_ARTICLES.has(file)) added.push([file, line.slice(1)]);
  }
  // git diff omits untracked files, so every line of a new article counts as added
  const untracked = new Set((git('ls-files', '--others', '--exclude-standard') || '').split('\n'));
  for (const f of articles.filter((a) => untracked.has(a))) for (const line of read(f).split('\n')) added.push([f, line]);
  for (const [f, line] of added) {
    for (const [re, why] of patterns) if (re.test(line)) warn('vocab', `${f}: ${why}: ${line.trim().slice(0, 90)}`);
  }
}

// ---------- report ----------
const rule = '═'.repeat(70);
console.log(`\nBrande.ai Help Center, preflight (base: ${hasBase ? BASE : 'none'}, ${articles.length} articles, ${changed.size} changed files)\n${rule}`);
if (warnings.length) {
  console.log(`\nWarnings (${warnings.length}), pre-existing or advisory:`);
  warnings.forEach((w) => console.log(`  ⚠  ${w}`));
}
if (errors.length) {
  console.log(`\nErrors (${errors.length}), fix before opening the PR:`);
  errors.forEach((e) => console.log(`  ✖  ${e}`));
}
console.log(`\n${errors.length ? '✖ preflight failed' : '✔ preflight passed'}\n`);
process.exit(errors.length ? 1 : 0);
