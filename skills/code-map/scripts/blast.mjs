#!/usr/bin/env node
/**
 * blast.mjs
 * Instant upstream blast-radius & downstream dependency lookup with lazy auto-refresh.
 *
 * Usage:
 *   node blast.mjs <repo-root> <file-path-or-substring> [--depth=2] [--out=<dir>] [--no-refresh] [--json]
 */

import fs from 'node:fs';
import path from 'node:path';
import { scanRepository, getGitState } from './scan_map.mjs';

const args = process.argv.slice(2);
let depth = 2;
let outDir = null;
let noRefresh = false;
let jsonOut = false;
const positional = [];

for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--depth' && args[i + 1]) depth = Math.max(1, Math.min(6, Number(args[++i]) || 2));
  else if (a.startsWith('--depth=')) depth = Math.max(1, Math.min(6, Number(a.slice('--depth='.length)) || 2));
  else if (a === '--out' && args[i + 1]) outDir = args[++i];
  else if (a.startsWith('--out=')) outDir = a.slice('--out='.length);
  else if (a === '--no-refresh') noRefresh = true;
  else if (a === '--json') jsonOut = true;
  else positional.push(a);
}

if (positional.length < 2) {
  console.error('Usage: node blast.mjs <repo-root> <file-path-or-substring> [--depth=2] [--out=<dir>] [--no-refresh] [--json]');
  process.exit(1);
}

const repoRoot = path.resolve(positional[0]);
const query = positional[1].replace(/\\/g, '/').replace(/^\.\//, '');
const resolvedOutDir = path.resolve(outDir || path.join(repoRoot, '.agents', 'code-map'));
const graphPath = path.join(resolvedOutDir, 'graph.json');

let refreshed = false;
function loadFreshGraph() {
  let graph = null;
  if (fs.existsSync(graphPath)) {
    try {
      graph = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
    } catch {}
  }

  let stale = !graph;
  if (graph && !noRefresh) {
    const gitState = getGitState(repoRoot);
    if (gitState.isGit) {
      if (graph.gitHead !== gitState.head || graph.gitDirtyHash !== gitState.dirtyHash) {
        stale = true;
      }
    } else {
      const ageMs = Date.now() - new Date(graph.generatedAt || 0).getTime();
      if (ageMs > 30 * 60 * 1000) stale = true;
    }
  }

  if (stale) {
    scanRepository(repoRoot, { outDir: resolvedOutDir });
    refreshed = true;
    graph = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
  }
  return graph;
}

const graph = loadFreshGraph();
const allFiles = Object.keys(graph.files || {});

// Match target file: exact -> suffix -> case-insensitive substring
let target = allFiles.find(f => f === query);
if (!target) {
  const suffixMatches = allFiles.filter(f => f.endsWith('/' + query) || f.endsWith(query));
  if (suffixMatches.length === 1) {
    target = suffixMatches[0];
  } else if (suffixMatches.length > 1) {
    const out = {
      ok: false,
      ambiguous: true,
      query,
      matches: suffixMatches.slice(0, 20)
    };
    if (jsonOut) console.log(JSON.stringify(out, null, 2));
    else {
      console.log(`Ambiguous query "${query}" (${suffixMatches.length} matches). Pick one:`);
      for (const m of suffixMatches.slice(0, 20)) console.log(`  - ${m}`);
    }
    process.exit(2);
  }
}
if (!target) {
  const qLower = query.toLowerCase();
  const subMatches = allFiles.filter(f => f.toLowerCase().includes(qLower));
  if (subMatches.length === 1) {
    target = subMatches[0];
  } else if (subMatches.length > 1) {
    if (jsonOut) console.log(JSON.stringify({ ok: false, ambiguous: true, query, matches: subMatches.slice(0, 20) }, null, 2));
    else {
      console.log(`Multiple matches for "${query}" (${subMatches.length}). Narrow it down:`);
      for (const m of subMatches.slice(0, 20)) console.log(`  - ${m}`);
    }
    process.exit(2);
  } else {
    console.error(`File not found in graph: "${query}"`);
    process.exit(1);
  }
}

// BFS upstream callers
const levels = [];
const visited = new Set([target]);
let frontier = [target];

for (let d = 1; d <= depth; d++) {
  const nextSet = new Set();
  for (const node of frontier) {
    for (const caller of graph.importedBy[node] || []) {
      if (!visited.has(caller)) {
        visited.add(caller);
        nextSet.add(caller);
      }
    }
  }
  const list = [...nextSet].sort();
  if (list.length === 0) break;
  levels.push({ depth: d, callers: list });
  frontier = list;
}

const directDeps = (graph.files[target]?.deps || []).slice().sort();

// Find sibling test files for target and direct callers
function findSiblingTests(relPaths) {
  const found = new Set();
  for (const rel of relPaths) {
    const dir = path.join(repoRoot, path.dirname(rel));
    const stem = path.basename(rel, path.extname(rel));
    if (!fs.existsSync(dir)) continue;
    try {
      for (const entry of fs.readdirSync(dir)) {
        if (entry.startsWith(stem + '.') && /\.(test|spec)\.[tj]sx?$/.test(entry)) {
          found.add(path.posix.join(path.posix.dirname(rel), entry));
        }
      }
    } catch {}
  }
  return [...found].sort();
}

const directCallers = levels[0]?.callers || [];
const relatedTests = findSiblingTests([target, ...directCallers.slice(0, 30)]);
const totalUpstream = visited.size - 1;

const result = {
  ok: true,
  refreshed,
  target,
  workspace: graph.files[target]?.workspace,
  totalUpstreamCallers: totalUpstream,
  depthSearched: depth,
  levels,
  directDeps,
  relatedTests
};

if (jsonOut) {
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log(`Target: ${target}${refreshed ? ' (map auto-refreshed)' : ''}`);
  console.log(`Blast radius (depth <= ${depth}): ${totalUpstream} upstream file(s) | ${directDeps.length} direct dep(s)`);
  for (const lvl of levels) {
    console.log(`\nUpstream depth ${lvl.depth} (${lvl.callers.length}):`);
    for (const c of lvl.callers.slice(0, 40)) console.log(`  - ${c}`);
    if (lvl.callers.length > 40) console.log(`  ... +${lvl.callers.length - 40} more`);
  }
  if (levels.length === 0) {
    console.log('\nUpstream callers: none (leaf entrypoint)');
  }
  if (directDeps.length > 0) {
    console.log(`\nDirect dependencies (${directDeps.length}):`);
    for (const d of directDeps.slice(0, 25)) console.log(`  - ${d}`);
    if (directDeps.length > 25) console.log(`  ... +${directDeps.length - 25} more`);
  }
  if (relatedTests.length > 0) {
    console.log(`\nSibling tests (${relatedTests.length}):`);
    for (const t of relatedTests.slice(0, 20)) console.log(`  - ${t}`);
  }
}
