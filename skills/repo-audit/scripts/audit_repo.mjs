#!/usr/bin/env node
/**
 * audit_repo.mjs
 * Deterministic one-time / periodic repository diagnosis for TS/JS repos & monorepos.
 * Checks:
 *  1. Fresh AST code map (workspaces, hubs, circular module dependencies)
 *  2. Repeated UI component families outside core ui/ primitives
 *  3. Singular/plural & overlapping sibling directory names
 *  4. UI adapter layer bypasses (distinguishing bypassed wrapped primitives vs. unique primitives)
 *  5. Docs & AGENTS.md health + broken local file links + lint/guardrail inventory
 */

import fs from 'node:fs';
import path from 'node:path';
import { scanRepository } from '../../code-map/scripts/scan_map.mjs';

const args = process.argv.slice(2);
let outDir = null;
let jsonOut = false;
const positional = [];

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--out' && args[i + 1]) outDir = args[++i];
  else if (args[i].startsWith('--out=')) outDir = args[i].slice('--out='.length);
  else if (args[i] === '--json') jsonOut = true;
  else positional.push(args[i]);
}

const repoRoot = path.resolve(positional[0] || process.cwd());
const resolvedOutDir = path.resolve(outDir || path.join(repoRoot, '.agents', 'code-map'));

// 1. Refresh deterministic AST code map
const scanRes = scanRepository(repoRoot, { outDir: resolvedOutDir });
const graph = JSON.parse(fs.readFileSync(path.join(resolvedOutDir, 'graph.json'), 'utf8'));
const allFilePaths = Object.keys(graph.files);

// 2. Repeated UI component families outside core ui/ & soft-ui/
const FAMILY_PATTERNS = [
  { name: 'Empty States', re: /(empty|blank|no-?data)/i },
  { name: 'Error Notices', re: /(error|fail|fallback).*(notice|banner|line|card|state|boundary)/i },
  { name: 'Loading / Skeleton', re: /(loading|skeleton|placeholder|spinner)/i },
  { name: 'Modals & Dialogs', re: /(modal|dialog)$/i },
  { name: 'Drawers & Sheets', re: /(drawer|sheet)$/i },
  { name: 'Confirmations', re: /confirm/i },
  { name: 'Status Badges', re: /badge$/i },
  { name: 'Pagination', re: /pagination/i }
];

const CORE_UI_RE = /\/components\/(ui|soft-ui)\//i;
const repeatedFamilies = [];
const tsxFiles = allFilePaths.filter(f => /\.(tsx|jsx|vue)$/.test(f));

for (const fam of FAMILY_PATTERNS) {
  const hits = tsxFiles.filter(f => {
    if (CORE_UI_RE.test('/' + f)) return false;
    const stem = path.posix.basename(f, path.posix.extname(f));
    return fam.re.test(stem);
  });
  if (hits.length >= 3) {
    repeatedFamilies.push({
      family: fam.name,
      count: hits.length,
      samples: hits.slice(0, 12)
    });
  }
}
repeatedFamilies.sort((a, b) => b.count - a.count);

// 3. Overlapping / singular-plural sibling directory names under components/ or src/
function detectDirectoryOverlaps() {
  const parentToChildren = new Map();
  for (const rel of allFilePaths) {
    const parts = rel.split('/');
    for (let i = 1; i < parts.length - 1; i++) {
      const parent = parts.slice(0, i).join('/');
      const child = parts[i];
      if (!parentToChildren.has(parent)) parentToChildren.set(parent, new Set());
      parentToChildren.get(parent).add(child);
    }
  }

  const overlaps = [];
  for (const [parent, childrenSet] of parentToChildren.entries()) {
    if (!/(components|domains|pages|modules|features|lib)$/.test(parent)) continue;
    const children = [...childrenSet].sort();
    for (let i = 0; i < children.length; i++) {
      for (let j = i + 1; j < children.length; j++) {
        const a = children[i];
        const b = children[j];
        const isSingularPlural = (b === a + 's') || (b === a + 'es') || (a.endsWith('y') && b === a.slice(0, -1) + 'ies');
        const isHyphenOverlap = (b.startsWith(a + '-') || b.endsWith('-' + a)) && a.length >= 4;
        if (isSingularPlural || isHyphenOverlap) {
          overlaps.push({
            parent,
            pair: [a, b],
            kind: isSingularPlural ? 'singular-plural' : 'prefix/suffix-overlap'
          });
        }
      }
    }
  }
  return overlaps;
}
const dirOverlaps = detectDirectoryOverlaps();

// 4. UI Adapter Layer Bypass / Dual-Track Detection
// Finds cases where `<ws>/src/components/ui/*` wraps `<ws>/src/components/<alt>/*` (e.g. soft-ui or primitives),
// and distinguishes TRUE bypassed wrappers from legitimate unique primitives.
function detectUiDualTracks() {
  const reports = [];
  for (const ws of graph.workspaces) {
    const prefix = ws.relDir ? `${ws.relDir}/src/components/` : 'src/components/';
    const uiPrefix = prefix + 'ui/';
    const uiFiles = allFilePaths.filter(f => f.startsWith(uiPrefix));
    if (uiFiles.length === 0) continue;

    // Look for candidate primitive sibling dirs wrapped by ui/ (only UI component files, not token/style/hook .ts helpers)
    const altDirs = new Map(); // altDirPrefix -> Map(primitiveRel -> Set(uiAdapterRel))
    for (const uiFile of uiFiles) {
      for (const dep of graph.files[uiFile]?.deps || []) {
        if (!dep.startsWith(prefix) || dep.startsWith(uiPrefix)) continue;
        if (!/\.(tsx|jsx|vue)$/.test(dep)) continue;
        if (/\/(index|.*-(tokens|classes|styles|motion))\./i.test(dep)) continue;
        const sub = dep.slice(prefix.length).split('/')[0];
        if (!sub || !/(soft-ui|primitive|base|core|radix|headless)/i.test(sub)) continue;
        const altPrefix = prefix + sub + '/';
        if (!altDirs.has(altPrefix)) altDirs.set(altPrefix, new Map());
        const map = altDirs.get(altPrefix);
        if (!map.has(dep)) map.set(dep, new Set());
        map.get(dep).add(uiFile);
      }
    }

    for (const [altPrefix, wrappedMap] of altDirs.entries()) {
      let uiImportCount = 0;
      let bypassedImportCount = 0;
      let uniquePrimitiveImportCount = 0;
      const bypassedBreakdown = new Map(); // primitive -> { wrappedBy, callers[] }
      const uniqueBreakdown = new Map(); // primitive -> count

      for (const [caller, rec] of Object.entries(graph.files)) {
        // Ignore internal imports inside ui/ or the alt primitive dir itself
        if (caller.startsWith(uiPrefix) || caller.startsWith(altPrefix)) continue;
        for (const dep of rec.deps || []) {
          if (dep.startsWith(uiPrefix)) {
            uiImportCount++;
          } else if (dep.startsWith(altPrefix)) {
            if (wrappedMap.has(dep)) {
              bypassedImportCount++;
              const entry = bypassedBreakdown.get(dep) || {
                wrappedBy: [...wrappedMap.get(dep)],
                callers: []
              };
              entry.callers.push(caller);
              bypassedBreakdown.set(dep, entry);
            } else {
              uniquePrimitiveImportCount++;
              uniqueBreakdown.set(dep, (uniqueBreakdown.get(dep) || 0) + 1);
            }
          }
        }
      }

      reports.push({
        workspace: ws.id,
        publicAdapterDir: uiPrefix,
        primitiveDir: altPrefix,
        wrappedPrimitiveCount: wrappedMap.size,
        businessImportsToUi: uiImportCount,
        bypassedAdapterImports: bypassedImportCount,
        legitimateUniquePrimitiveImports: uniquePrimitiveImportCount,
        topBypassed: [...bypassedBreakdown.entries()]
          .map(([prim, v]) => ({ primitive: prim, wrappedBy: v.wrappedBy, callerCount: v.callers.length, sampleCallers: v.callers.slice(0, 5) }))
          .sort((a, b) => b.callerCount - a.callerCount)
          .slice(0, 12),
        topUniquePrimitives: [...uniqueBreakdown.entries()]
          .map(([prim, count]) => ({ primitive: prim, callerCount: count }))
          .sort((a, b) => b.callerCount - a.callerCount)
          .slice(0, 10)
      });
    }
  }
  return reports;
}
const uiDualTracks = detectUiDualTracks();

// 5. Docs & AGENTS.md health + broken local link check
function auditDocs() {
  const checks = {
    agentsMd: null,
    docsReadme: null,
    entrypointsPresent: [],
    entrypointsMissing: [],
    brokenLinks: []
  };

  const agentsPath = path.join(repoRoot, 'AGENTS.md');
  if (fs.existsSync(agentsPath)) {
    const lines = fs.readFileSync(agentsPath, 'utf8').split('\n').length;
    checks.agentsMd = { exists: true, lines, bloated: lines > 120 };
  } else {
    checks.agentsMd = { exists: false, lines: 0, bloated: false };
  }

  const expected = [
    'docs/README.md',
    'docs/contributing/documentation.md',
    'docs/architecture',
    'docs/reference',
    'docs/adr'
  ];
  for (const rel of expected) {
    if (fs.existsSync(path.join(repoRoot, rel))) checks.entrypointsPresent.push(rel);
    else checks.entrypointsMissing.push(rel);
  }

  const docsReadmePath = path.join(repoRoot, 'docs/README.md');
  if (fs.existsSync(docsReadmePath)) {
    const text = fs.readFileSync(docsReadmePath, 'utf8');
    checks.docsReadme = { exists: true, lines: text.split('\n').length };
  }

  // Scan AGENTS.md & docs/README.md for broken local links and backtick repo paths
  const filesToCheck = ['AGENTS.md', 'docs/README.md', 'docs/contributing/documentation.md'];
  for (const relDoc of filesToCheck) {
    const fullDoc = path.join(repoRoot, relDoc);
    if (!fs.existsSync(fullDoc)) continue;
    const docDir = path.dirname(fullDoc);
    const lines = fs.readFileSync(fullDoc, 'utf8').split('\n');
    const seen = new Set();

    lines.forEach((line, idx) => {
      // Markdown links: [label](target)
      for (const m of line.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
        const rawTarget = m[1].trim().split('#')[0];
        if (!rawTarget || /^(https?:|mailto:|file:|#)/.test(rawTarget)) continue;
        const resolved = path.resolve(docDir, rawTarget);
        const key = `${relDoc}:${idx + 1}:${rawTarget}`;
        if (!fs.existsSync(resolved) && !seen.has(key)) {
          seen.add(key);
          checks.brokenLinks.push({ source: `${relDoc}:${idx + 1}`, target: rawTarget });
        }
      }
      // Backtick paths like `docs/foo.md`, `reference/foo.md`, `apps/web/...`, `../ops/...`
      for (const m of line.matchAll(/`((?:\.\.\/|\/)?(?:docs|apps|packages|ops|archive|reference|architecture|contributing|planning|deployment-notes|product|adr)\/[A-Za-z0-9._/@-]+)`/g)) {
        const rawRef = m[1];
        if (rawRef.includes('*') || rawRef.includes('<') || rawRef.endsWith('/')) continue;
        const candidates = [
          path.resolve(docDir, rawRef),
          path.resolve(repoRoot, rawRef.replace(/^\//, ''))
        ];
        if (!candidates.some(c => fs.existsSync(c))) {
          const key = `${relDoc}:${idx + 1}:${rawRef}`;
          if (!seen.has(key)) {
            seen.add(key);
            checks.brokenLinks.push({ source: `${relDoc}:${idx + 1}`, target: rawRef });
          }
        }
      }
    });
  }
  return checks;
}
const docsHealth = auditDocs();

// 6. Lint & Hard-Guardrails Inventory
function auditGuardrails() {
  const eslintConfigs = [];
  const customChecks = [];
  const roots = [
    { id: 'root', dir: repoRoot },
    ...graph.workspaces.filter(w => w.relDir).map(w => ({ id: w.id, dir: path.join(repoRoot, w.relDir) }))
  ];

  for (const r of roots) {
    for (const cfg of ['eslint.config.js', 'eslint.config.mjs', 'eslint.config.ts', '.eslintrc.json', '.eslintrc.js', 'biome.json']) {
      const p = path.join(r.dir, cfg);
      if (!fs.existsSync(p)) continue;
      const text = fs.readFileSync(p, 'utf8');
      eslintConfigs.push({
        workspace: r.id,
        file: path.relative(repoRoot, p).split(path.sep).join('/'),
        hasRestrictedImports: /no-restricted-imports/.test(text),
        noExplicitAnyOff: /no-explicit-any['"]?\s*:\s*['"]off['"]/.test(text),
        noUnusedVarsOff: /no-unused-vars['"]?\s*:\s*['"]off['"]/.test(text)
      });
    }

    const pkgPath = path.join(r.dir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        for (const [k, v] of Object.entries(pkg.scripts || {})) {
          if (/^(lint|check|audit|verify|typecheck)/i.test(k)) {
            customChecks.push({ workspace: r.id, script: k, command: v });
          }
        }
      } catch {}
    }
  }

  return {
    codeMapGitignored: scanRes.codeMapIgnored,
    eslintConfigs,
    customChecks
  };
}
const guardrails = auditGuardrails();

const report = {
  repoRoot,
  codeMapOutDir: resolvedOutDir,
  workspaces: graph.workspaces,
  totalFiles: graph.totalFiles,
  circularModulePairs: graph.circularModulePairs.slice(0, 15),
  repeatedComponentFamilies: repeatedFamilies,
  overlappingDirectories: dirOverlaps,
  uiDualTracks,
  docsHealth,
  guardrails
};

if (jsonOut) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`# AntiAtom Repository Audit: ${path.basename(repoRoot)}`);
  console.log(`Scanned ${graph.totalFiles} files across ${graph.workspaces.length} workspace(s) -> map written to ${resolvedOutDir}`);
  for (const w of graph.workspaces) {
    console.log(`  - ${w.id} (${w.name}): ${w.files} files, ${w.components} components, ${w.hooks} hooks [${w.parser}]`);
  }

  console.log(`\n## 1. UI Dual-Track / Adapter Bypass`);
  if (uiDualTracks.length === 0) {
    console.log(`  None detected.`);
  } else {
    for (const u of uiDualTracks) {
      console.log(`  - [${u.workspace}] ${u.publicAdapterDir} wraps ${u.wrappedPrimitiveCount} files in ${u.primitiveDir}`);
      console.log(`    Business imports -> ui/: ${u.businessImportsToUi} | BYPASSED wrapped primitives: ${u.bypassedAdapterImports} | Unique (unwrapped) primitives: ${u.legitimateUniquePrimitiveImports}`);
      if (u.topBypassed.length > 0) {
        console.log(`    Top bypassed primitives (real dual-track candidates):`);
        for (const b of u.topBypassed.slice(0, 8)) {
          console.log(`      * ${b.primitive} (${b.callerCount} callers) -> already wrapped by ${b.wrappedBy.join(', ')}`);
        }
      }
    }
  }

  console.log(`\n## 2. Repeated Component Families (outside ui/ & soft-ui/)`);
  if (repeatedFamilies.length === 0) {
    console.log(`  None with >= 3 files.`);
  } else {
    for (const f of repeatedFamilies) {
      console.log(`  - ${f.family}: ${f.count} files (e.g. ${f.samples.slice(0, 4).map(s => path.posix.basename(s)).join(', ')})`);
    }
  }

  console.log(`\n## 3. Overlapping / Split Sibling Directories`);
  if (dirOverlaps.length === 0) {
    console.log(`  None detected.`);
  } else {
    for (const o of dirOverlaps) {
      console.log(`  - ${o.parent}/: ${o.pair[0]} <-> ${o.pair[1]} (${o.kind})`);
    }
  }

  console.log(`\n## 4. Circular Module Dependencies (${graph.circularModulePairs.length})`);
  for (const c of graph.circularModulePairs.slice(0, 10)) {
    console.log(`  - ${c.a} <-> ${c.b} (${c.aToB} / ${c.bToA})`);
  }

  console.log(`\n## 5. Docs & Entrypoints`);
  console.log(`  - AGENTS.md: ${docsHealth.agentsMd.exists ? `${docsHealth.agentsMd.lines} lines${docsHealth.agentsMd.bloated ? ' (bloated)' : ''}` : 'missing'}`);
  console.log(`  - docs/README.md: ${docsHealth.docsReadme ? `${docsHealth.docsReadme.lines} lines` : 'missing'}`);
  console.log(`  - Broken local links in entry docs: ${docsHealth.brokenLinks.length}`);
  for (const bl of docsHealth.brokenLinks.slice(0, 10)) {
    console.log(`    * ${bl.source} -> ${bl.target}`);
  }

  console.log(`\n## 6. Hard Guardrails & Gitignore`);
  console.log(`  - .agents/code-map/ gitignored: ${guardrails.codeMapGitignored ? 'yes' : 'NO (add .agents/code-map/ to .gitignore)'}`);
  for (const cfg of guardrails.eslintConfigs) {
    const flags = [
      cfg.hasRestrictedImports ? 'has no-restricted-imports' : 'NO no-restricted-imports',
      cfg.noExplicitAnyOff ? 'no-explicit-any=off' : null,
      cfg.noUnusedVarsOff ? 'no-unused-vars=off' : null
    ].filter(Boolean).join(', ');
    console.log(`  - ${cfg.file}: ${flags}`);
  }
  console.log(`  - Existing lint/check scripts: ${guardrails.customChecks.map(c => `${c.workspace}:${c.script}`).join(', ') || 'none'}`);
}
