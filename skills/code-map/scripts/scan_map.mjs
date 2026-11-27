#!/usr/bin/env node
/**
 * scan_map.mjs
 * Deterministic TypeScript/JS single-repo & monorepo AST scanner for AntiAtom.
 * - Auto-discovers monorepo subpackages (apps/*, packages/*, libs/*, services/*) or root repo
 * - Loads each workspace's own `typescript` compiler API when installed (regex fallback otherwise)
 * - Resolves per-workspace tsconfig path aliases (supports tsconfig.app.json, tsconfig.json, extends)
 * - Writes concise, LLM-friendly SUMMARY.md, COMPONENTS.md, and machine-readable graph.json
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const IGNORE_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'out', 'out-tsc',
  '.next', '.nuxt', '.turbo', '.vercel', '.output', '.nx', 'coverage',
  '.agents', '.agent', '.local', '.claude', '.codex', '.playwright-cli',
  'storybook-static', 'public', '.cache', 'tmp', 'temp', 'output', 'outputs',
  'archive', 'e2e', 'playwright-report', 'test-results', 'miniprogram'
]);

const CODE_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.jsx', '.vue']);
const TEST_FILE_RE = /\.(test|spec|stories|e2e)\.[cm]?[tj]sx?$|\/(__tests__|__mocks__|test|tests|e2e)\//i;
const VARIANT_PROP_RE = /^(variant|variants|size|intent|tone|color|theme|mode|kind|type|status|appearance|shape|layout|align|placement|asChild|render\w+|slot\w*|icon\w*|footer|header|extra)$/i;
const SHARED_COMP_DIR_RE = /\/components\/(ui|soft-ui|common|shared|errors|primitives)\//i;

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function compactText(str, maxLen = 80) {
  const clean = String(str || '').replace(/\s+/g, ' ').trim();
  return clean.length > maxLen ? clean.slice(0, maxLen - 1) + '…' : clean;
}

export function getGitState(repoRoot) {
  try {
    const head = execFileSync('git', ['-C', repoRoot, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000
    }).trim();
    const status = execFileSync('git', ['-C', repoRoot, 'status', '--porcelain', '--untracked-files=normal'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2500
    });
    const dirtyHash = crypto.createHash('sha1').update(status).digest('hex').slice(0, 12);
    return { isGit: true, head, dirtyHash };
  } catch {
    return { isGit: false, head: null, dirtyHash: null };
  }
}

export function isPathIgnoredByGit(repoRoot, relPath) {
  try {
    execFileSync('git', ['-C', repoRoot, 'check-ignore', '-q', relPath], {
      stdio: 'ignore',
      timeout: 1500
    });
    return true;
  } catch {
    return false;
  }
}

function stripJsonc(raw) {
  // Remove block comments, line comments (outside strings), and trailing commas safely
  let out = '';
  let inStr = false;
  let escape = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inStr) {
      out += ch;
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
    } else if (ch === '/' && next === '/') {
      while (i < raw.length && raw[i] !== '\n') i++;
      out += '\n';
    } else if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++;
      i++;
    } else {
      out += ch;
    }
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

function readTsConfigMerged(tsconfigPath, seen = new Set()) {
  const abs = path.resolve(tsconfigPath);
  if (seen.has(abs) || !fs.existsSync(abs)) return {};
  seen.add(abs);
  try {
    const parsed = JSON.parse(stripJsonc(fs.readFileSync(abs, 'utf8')));
    let baseOpts = {};
    if (typeof parsed.extends === 'string' && parsed.extends.startsWith('.')) {
      let extPath = path.resolve(path.dirname(abs), parsed.extends);
      if (!extPath.endsWith('.json') && fs.existsSync(extPath + '.json')) extPath += '.json';
      baseOpts = readTsConfigMerged(extPath, seen);
    }
    return {
      ...baseOpts,
      ...(parsed.compilerOptions || {}),
      paths: { ...(baseOpts.paths || {}), ...(parsed.compilerOptions?.paths || {}) }
    };
  } catch {
    return {};
  }
}

function loadPathAliases(wsDir) {
  const aliases = [];
  const candidates = ['tsconfig.app.json', 'tsconfig.json', 'tsconfig.base.json'];
  let merged = {};
  for (const name of candidates) {
    const p = path.join(wsDir, name);
    if (fs.existsSync(p)) {
      const opts = readTsConfigMerged(p);
      merged = {
        ...merged,
        ...opts,
        paths: { ...(merged.paths || {}), ...(opts.paths || {}) }
      };
    }
  }

  const baseUrl = merged.baseUrl || '.';
  const pathsMap = merged.paths || {};
  for (const [pattern, targets] of Object.entries(pathsMap)) {
    if (!Array.isArray(targets) || targets.length === 0) continue;
    const prefix = pattern.replace(/\*.*$/, '');
    const targetPrefix = String(targets[0]).replace(/\*.*$/, '');
    if (prefix) {
      aliases.push({
        prefix,
        targetBase: path.resolve(wsDir, baseUrl, targetPrefix)
      });
    }
  }

  if (aliases.length === 0) {
    if (fs.existsSync(path.join(wsDir, 'src'))) {
      aliases.push({ prefix: '@/', targetBase: path.join(wsDir, 'src') + path.sep });
      aliases.push({ prefix: '~/', targetBase: path.join(wsDir, 'src') + path.sep });
    } else {
      aliases.push({ prefix: '@/', targetBase: wsDir + path.sep });
    }
  }
  // Longest prefix first to avoid partial shadowing
  aliases.sort((a, b) => b.prefix.length - a.prefix.length);
  return aliases;
}

function loadTypeScript(wsDir, repoRoot) {
  const candidates = [
    path.join(wsDir, 'package.json'),
    path.join(repoRoot, 'package.json')
  ];
  for (const pkgJson of candidates) {
    if (fs.existsSync(pkgJson)) {
      try {
        const req = createRequire(pkgJson);
        return req('typescript');
      } catch {}
    }
  }
  return null;
}

function discoverWorkspaces(repoRoot) {
  const workspaces = [];
  const containers = ['apps', 'packages', 'libs', 'services'];
  for (const c of containers) {
    const dir = path.join(repoRoot, c);
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const wsDir = path.join(dir, entry.name);
      const hasPkg = fs.existsSync(path.join(wsDir, 'package.json'));
      const hasTs = fs.existsSync(path.join(wsDir, 'tsconfig.json')) || fs.existsSync(path.join(wsDir, 'tsconfig.app.json'));
      if (!hasPkg && !hasTs) continue;
      let pkgName = `${c}/${entry.name}`;
      if (hasPkg) {
        try {
          const pkg = JSON.parse(fs.readFileSync(path.join(wsDir, 'package.json'), 'utf8'));
          if (pkg.name) pkgName = pkg.name;
        } catch {}
      }
      workspaces.push({
        id: `${c}/${entry.name}`,
        name: pkgName,
        dir: wsDir,
        relDir: `${c}/${entry.name}`
      });
    }
  }

  if (workspaces.length === 0) {
    let pkgName = path.basename(repoRoot);
    const rootPkg = path.join(repoRoot, 'package.json');
    if (fs.existsSync(rootPkg)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(rootPkg, 'utf8'));
        if (pkg.name) pkgName = pkg.name;
      } catch {}
    }
    workspaces.push({
      id: 'root',
      name: pkgName,
      dir: repoRoot,
      relDir: ''
    });
  }
  return workspaces;
}

function collectFiles(dir, repoRoot, acc = []) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(full, repoRoot, acc);
    } else if (entry.isFile()) {
      if (entry.name.endsWith('.d.ts')) continue;
      const ext = path.extname(entry.name);
      if (!CODE_EXTS.has(ext)) continue;
      const relPosix = '/' + toPosix(path.relative(repoRoot, full));
      if (TEST_FILE_RE.test(relPosix)) continue;
      acc.push(full);
    }
  }
  return acc;
}

function extractVueScript(content) {
  return [...content.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map(m => m[1]).join('\n');
}

function analyzeFileWithTS(ts, absPath, rawContent) {
  const ext = path.extname(absPath);
  const content = ext === '.vue' ? extractVueScript(rawContent) : rawContent;
  const scriptKind = (ext === '.tsx' || ext === '.jsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(absPath, content, ts.ScriptTarget.Latest, true, scriptKind);

  const imports = new Set();
  const typeDefs = new Map();
  const cvaVariants = new Map();
  const components = [];
  const hooks = [];
  const exportsList = [];

  function hasExportModifier(node) {
    return Boolean(node.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword));
  }

  function extractPropsMembers(typeNode) {
    const props = [];
    if (!typeNode) return props;
    if (ts.isTypeLiteralNode(typeNode)) {
      for (const member of typeNode.members) {
        if (ts.isPropertySignature(member) && member.name) {
          props.push({
            name: member.name.getText(sf),
            optional: Boolean(member.questionToken),
            type: member.type ? compactText(member.type.getText(sf), 70) : 'unknown'
          });
        }
      }
    } else if (ts.isIntersectionTypeNode(typeNode)) {
      for (const sub of typeNode.types) {
        if (ts.isTypeLiteralNode(sub)) props.push(...extractPropsMembers(sub));
        else if (ts.isTypeReferenceNode(sub)) {
          const refName = sub.typeName.getText(sf);
          if (typeDefs.has(refName)) props.push(...typeDefs.get(refName));
        }
      }
    }
    return props;
  }

  // Collect dynamic imports anywhere in the file as well
  function scanDynamicImports(n) {
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword && n.arguments.length > 0) {
      const arg = n.arguments[0];
      if (ts.isStringLiteral(arg)) imports.add(arg.text);
    }
    ts.forEachChild(n, scanDynamicImports);
  }
  scanDynamicImports(sf);

  // Pass 1: imports, interfaces, type aliases, cva/tv variants
  sf.forEachChild(node => {
    if (ts.isImportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      imports.add(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      imports.add(node.moduleSpecifier.text);
    } else if (ts.isInterfaceDeclaration(node)) {
      const props = [];
      for (const member of node.members) {
        if (ts.isPropertySignature(member) && member.name) {
          props.push({
            name: member.name.getText(sf),
            optional: Boolean(member.questionToken),
            type: member.type ? compactText(member.type.getText(sf), 70) : 'unknown'
          });
        }
      }
      typeDefs.set(node.name.text, props);
    } else if (ts.isTypeAliasDeclaration(node)) {
      const props = extractPropsMembers(node.type);
      if (props.length > 0) typeDefs.set(node.name.text, props);
      else typeDefs.set(node.name.text, [{ name: '$type', optional: false, type: compactText(node.type.getText(sf), 70) }]);
    } else if (ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) {
        if (decl.initializer && ts.isCallExpression(decl.initializer)) {
          const callee = decl.initializer.expression.getText(sf);
          if ((callee === 'cva' || callee === 'tv') && decl.initializer.arguments.length > 0) {
            for (const arg of decl.initializer.arguments) {
              if (!ts.isObjectLiteralExpression(arg)) continue;
              for (const prop of arg.properties) {
                if (ts.isPropertyAssignment(prop) && prop.name.getText(sf) === 'variants' && ts.isObjectLiteralExpression(prop.initializer)) {
                  const vList = [];
                  for (const vProp of prop.initializer.properties) {
                    if (ts.isPropertyAssignment(vProp) && ts.isObjectLiteralExpression(vProp.initializer)) {
                      const keys = vProp.initializer.properties
                        .map(k => k.name ? k.name.getText(sf).replace(/['"]/g, '') : '')
                        .filter(Boolean);
                      vList.push({
                        name: vProp.name.getText(sf),
                        optional: true,
                        type: keys.map(k => `'${k}'`).join(' | ')
                      });
                    }
                  }
                  if (vList.length > 0) cvaVariants.set(decl.name.getText(sf), vList);
                }
              }
            }
          }
        }
      }
    }
  });

  function resolvePropsForComponent(compName, paramNode) {
    const collected = [];
    if (paramNode?.type) {
      if (ts.isTypeReferenceNode(paramNode.type)) {
        const refName = paramNode.type.typeName.getText(sf);
        if (typeDefs.has(refName)) collected.push(...typeDefs.get(refName));
      } else {
        collected.push(...extractPropsMembers(paramNode.type));
      }
    }
    if (collected.length === 0) {
      for (const candidate of [`${compName}Props`, 'Props', `I${compName}Props`]) {
        if (typeDefs.has(candidate)) {
          collected.push(...typeDefs.get(candidate));
          break;
        }
      }
    }
    for (const [, vProps] of cvaVariants) {
      for (const vp of vProps) {
        if (!collected.some(c => c.name === vp.name)) collected.push(vp);
      }
    }
    return collected;
  }

  function containsJsx(node) {
    let found = false;
    function visit(n) {
      if (found) return;
      if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxFragment(n)) {
        found = true;
        return;
      }
      ts.forEachChild(n, visit);
    }
    visit(node);
    return found;
  }

  if (ext === '.vue') {
    const compName = path.basename(absPath, '.vue');
    const props = [];
    for (const [, pList] of typeDefs) {
      if (pList.length > 0 && pList[0].name !== '$type') props.push(...pList);
    }
    components.push({ name: compName, props });
  }

  const localComponentCandidates = new Map();
  sf.forEachChild(node => {
    if (ts.isFunctionDeclaration(node) && node.name) {
      const name = node.name.text;
      const isExp = hasExportModifier(node);
      if (/^[A-Z]/.test(name) && (ext === '.tsx' || ext === '.jsx' || containsJsx(node))) {
        const comp = { name, props: resolvePropsForComponent(name, node.parameters[0]) };
        if (isExp) components.push(comp);
        else localComponentCandidates.set(name, comp);
      } else if (isExp && /^use[A-Z0-9]/.test(name)) {
        hooks.push(name);
      } else if (isExp) {
        exportsList.push(name);
      }
    } else if (ts.isClassDeclaration(node) && node.name && hasExportModifier(node)) {
      exportsList.push(node.name.text);
    } else if (ts.isVariableStatement(node)) {
      const isExp = hasExportModifier(node);
      for (const decl of node.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) continue;
        const name = decl.name.text;
        const init = decl.initializer;
        if (/^[A-Z]/.test(name) && init) {
          let paramNode = null;
          let isCompShape = false;
          if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
            paramNode = init.parameters[0];
            isCompShape = ext === '.tsx' || ext === '.jsx' || containsJsx(init);
          } else if (ts.isCallExpression(init)) {
            const callee = init.expression.getText(sf);
            if (/forwardRef|memo|observer|styled|defineComponent/.test(callee)) {
              isCompShape = true;
              const fnArg = init.arguments.find(a => ts.isArrowFunction(a) || ts.isFunctionExpression(a));
              if (fnArg) paramNode = fnArg.parameters[0];
              if (!paramNode && init.typeArguments?.length >= 2) {
                const propsTypeArg = init.typeArguments[1];
                if (ts.isTypeReferenceNode(propsTypeArg)) {
                  const refName = propsTypeArg.typeName.getText(sf);
                  if (typeDefs.has(refName)) {
                    const comp = { name, props: typeDefs.get(refName) };
                    if (isExp) components.push(comp);
                    else localComponentCandidates.set(name, comp);
                    continue;
                  }
                }
              }
            }
          }
          if (isCompShape) {
            const comp = { name, props: resolvePropsForComponent(name, paramNode) };
            if (isExp) components.push(comp);
            else localComponentCandidates.set(name, comp);
            continue;
          }
        }
        if (isExp && /^use[A-Z0-9]/.test(name)) hooks.push(name);
        else if (isExp) exportsList.push(name);
      }
    } else if (ts.isExportAssignment(node) && node.expression && ts.isIdentifier(node.expression)) {
      const defName = node.expression.text;
      if (localComponentCandidates.has(defName) && !components.some(c => c.name === defName)) {
        components.push(localComponentCandidates.get(defName));
      }
    } else if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)) {
      for (const el of node.exportClause.elements) {
        const orig = (el.propertyName || el.name).text;
        if (localComponentCandidates.has(orig) && !components.some(c => c.name === orig)) {
          components.push(localComponentCandidates.get(orig));
        } else if (/^use[A-Z0-9]/.test(el.name.text)) {
          hooks.push(el.name.text);
        } else {
          exportsList.push(el.name.text);
        }
      }
    }
  });

  return { imports: [...imports], components, hooks, exports: exportsList };
}

function analyzeFileFallback(absPath, rawContent) {
  const ext = path.extname(absPath);
  const content = ext === '.vue' ? extractVueScript(rawContent) : rawContent;
  const imports = new Set();
  for (const m of content.matchAll(/(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g)) {
    imports.add(m[1]);
  }
  const components = [];
  const hooks = [];
  const exportsList = [];
  for (const m of content.matchAll(/export\s+(?:default\s+)?(?:async\s+)?function\s+([A-Za-z0-9_]+)/g)) {
    const name = m[1];
    if (/^[A-Z]/.test(name) && (ext === '.tsx' || ext === '.jsx')) components.push({ name, props: [] });
    else if (/^use[A-Z0-9]/.test(name)) hooks.push(name);
    else exportsList.push(name);
  }
  for (const m of content.matchAll(/export\s+(?:const|class)\s+([A-Za-z0-9_]+)/g)) {
    const name = m[1];
    if (/^[A-Z]/.test(name) && (ext === '.tsx' || ext === '.jsx')) components.push({ name, props: [] });
    else if (/^use[A-Z0-9]/.test(name)) hooks.push(name);
    else exportsList.push(name);
  }
  return { imports: [...imports], components, hooks, exports: exportsList };
}

function resolveImport(fromFile, spec, aliases, allFilesSet) {
  if (!spec) return null;
  let candidateBase = null;
  if (spec.startsWith('.')) {
    candidateBase = path.resolve(path.dirname(fromFile), spec);
  } else {
    for (const a of aliases) {
      if (spec.startsWith(a.prefix)) {
        candidateBase = path.resolve(a.targetBase, spec.slice(a.prefix.length));
        break;
      }
    }
  }
  if (!candidateBase) return null;
  const tryPaths = [
    candidateBase,
    ...['.ts', '.tsx', '.mts', '.cts', '.jsx', '.vue'].map(ext => candidateBase + ext),
    ...['index.ts', 'index.tsx', 'index.jsx', 'index.vue'].map(idx => path.join(candidateBase, idx))
  ];
  if (/\.[cm]?js$/.test(candidateBase)) {
    const stem = candidateBase.replace(/\.[cm]?js$/, '');
    tryPaths.unshift(stem + '.ts', stem + '.tsx', stem + '.mts');
  }
  for (const p of tryPaths) {
    if (allFilesSet.has(p)) return p;
  }
  return null;
}

function getModuleBucket(wsRelDir, repoRelPath) {
  const localRel = wsRelDir ? repoRelPath.slice(wsRelDir.length + 1) : repoRelPath;
  const parts = localRel.split('/');
  const prefix = wsRelDir ? `${wsRelDir}/` : '';
  if (parts[0] === 'src' && parts.length >= 3) {
    // Group e.g. apps/web/src/components/ui or apps/api/src/domains/projects
    if (['components', 'domains', 'pages', 'modules', 'features', 'infrastructure'].includes(parts[1]) && parts.length >= 4) {
      return `${prefix}src/${parts[1]}/${parts[2]}`;
    }
    return `${prefix}src/${parts[1]}`;
  }
  if (parts[0] === 'src' && parts.length === 2) return `${prefix}src`;
  return `${prefix}${parts[0]}`;
}

export function scanRepository(repoRoot, options = {}) {
  const absRoot = path.resolve(repoRoot);
  if (!fs.existsSync(absRoot)) {
    throw new Error(`Directory not found: ${absRoot}`);
  }
  const outDir = path.resolve(options.outDir || path.join(absRoot, '.agents', 'code-map'));
  const workspaces = discoverWorkspaces(absRoot);
  const gitState = getGitState(absRoot);

  // Collect all source files per workspace
  const wsFilesMap = new Map();
  const allFilesSet = new Set();
  for (const ws of workspaces) {
    const scanBase = fs.existsSync(path.join(ws.dir, 'src')) ? path.join(ws.dir, 'src') : ws.dir;
    const files = collectFiles(scanBase, absRoot).sort();
    wsFilesMap.set(ws.id, files);
    for (const f of files) allFilesSet.add(f);
  }

  const fileRecords = {};
  const importedBy = {};
  const moduleEdges = {};
  const wsSummaries = [];

  for (const ws of workspaces) {
    const files = wsFilesMap.get(ws.id) || [];
    const ts = loadTypeScript(ws.dir, absRoot);
    const aliases = loadPathAliases(ws.dir);
    let compCount = 0;
    let hookCount = 0;

    for (const absFile of files) {
      const rel = toPosix(path.relative(absRoot, absFile));
      let raw = '';
      try {
        raw = fs.readFileSync(absFile, 'utf8');
      } catch {
        continue;
      }
      const parsed = ts ? analyzeFileWithTS(ts, absFile, raw) : analyzeFileFallback(absFile, raw);
      const resolvedDeps = [];
      const rawLocalSpecs = [];

      for (const spec of parsed.imports) {
        const targetAbs = resolveImport(absFile, spec, aliases, allFilesSet);
        if (targetAbs && targetAbs !== absFile) {
          const targetRel = toPosix(path.relative(absRoot, targetAbs));
          if (!resolvedDeps.includes(targetRel)) resolvedDeps.push(targetRel);
          if (!importedBy[targetRel]) importedBy[targetRel] = [];
          if (!importedBy[targetRel].includes(rel)) importedBy[targetRel].push(rel);
          rawLocalSpecs.push({ spec, target: targetRel });
        }
      }

      compCount += parsed.components.length;
      hookCount += parsed.hooks.length;

      fileRecords[rel] = {
        workspace: ws.id,
        deps: resolvedDeps,
        rawLocalSpecs,
        components: parsed.components,
        hooks: [...new Set(parsed.hooks)],
        exports: [...new Set(parsed.exports)]
      };

      const fromMod = getModuleBucket(ws.relDir, rel);
      for (const depRel of resolvedDeps) {
        const depWs = workspaces.find(w => w.relDir && depRel.startsWith(w.relDir + '/')) || ws;
        const toMod = getModuleBucket(depWs.relDir, depRel);
        if (fromMod !== toMod) {
          const edgeKey = `${fromMod}-->${toMod}`;
          moduleEdges[edgeKey] = (moduleEdges[edgeKey] || 0) + 1;
        }
      }
    }

    wsSummaries.push({
      id: ws.id,
      name: ws.name,
      relDir: ws.relDir,
      parser: ts ? `typescript-${ts.version}` : 'fallback',
      files: files.length,
      components: compCount,
      hooks: hookCount
    });
  }

  // Detect circular module pairs (A <-> B)
  const circularPairs = [];
  const seenPairs = new Set();
  for (const [edgeKey, abWeight] of Object.entries(moduleEdges)) {
    const [a, b] = edgeKey.split('-->');
    const revKey = `${b}-->${a}`;
    if (moduleEdges[revKey]) {
      const pairId = [a, b].sort().join('<->');
      if (!seenPairs.has(pairId)) {
        seenPairs.add(pairId);
        circularPairs.push({ a, b, aToB: abWeight, bToA: moduleEdges[revKey] });
      }
    }
  }
  circularPairs.sort((x, y) => (y.aToB + y.bToA) - (x.aToB + x.bToA));

  // Build concise COMPONENTS.md (shared/reusable components + hooks + shared libs + domain counts)
  const sharedCompRows = [];
  const domainCompBuckets = new Map();
  const hookRows = [];
  const utilRows = [];

  for (const [rel, rec] of Object.entries(fileRecords)) {
    const fanIn = (importedBy[rel] || []).length;
    const isSharedComp = SHARED_COMP_DIR_RE.test('/' + rel) || fanIn >= 3;

    if (rec.components.length > 0) {
      if (isSharedComp) {
        // Group compound exports from the same file into 1 concise row
        const names = rec.components.map(c => c.name);
        const primary = names[0];
        const displayName = names.length > 1
          ? `${primary} (+${names.length - 1}: ${names.slice(1, 4).join(', ')}${names.length > 4 ? '…' : ''})`
          : primary;
        const mergedProps = [];
        const seenProps = new Set();
        for (const comp of rec.components) {
          for (const p of comp.props) {
            if (!seenProps.has(p.name)) {
              seenProps.add(p.name);
              mergedProps.push(p);
            }
          }
        }
        const variantProps = mergedProps.filter(p => VARIANT_PROP_RE.test(p.name) || p.type.includes("'") || p.type.includes('"'));
        const otherProps = mergedProps.filter(p => !variantProps.includes(p) && p.name !== '$type');
        const vText = variantProps.length > 0
          ? variantProps.slice(0, 6).map(p => `\`${p.name}${p.optional ? '?' : ''}: ${p.type.replace(/\|/g, '\\|')}\``).join(', ')
          : '—';
        const oText = otherProps.length > 0
          ? otherProps.slice(0, 5).map(p => `\`${p.name}${p.optional ? '?' : ''}\``).join(', ') + (otherProps.length > 5 ? ` (+${otherProps.length - 5})` : '')
          : '—';
        sharedCompRows.push({ name: displayName, rel, fanIn, vText, oText });
      } else {
        const dir = path.posix.dirname(rel);
        const cur = domainCompBuckets.get(dir) || { files: new Set(), components: 0 };
        cur.files.add(rel);
        cur.components += rec.components.length;
        domainCompBuckets.set(dir, cur);
      }
    }

    if (rec.hooks.length > 0) {
      hookRows.push({ rel, fanIn, hooks: rec.hooks });
    }
    if (rec.components.length === 0 && rec.hooks.length === 0 && rec.exports.length > 0 && fanIn >= 3) {
      utilRows.push({ rel, fanIn, exports: rec.exports });
    }
  }

  sharedCompRows.sort((a, b) => b.fanIn - a.fanIn || a.name.localeCompare(b.name));
  hookRows.sort((a, b) => b.fanIn - a.fanIn || a.rel.localeCompare(b.rel));
  utilRows.sort((a, b) => b.fanIn - a.fanIn || a.rel.localeCompare(b.rel));

  const codeMapIgnored = gitState.isGit ? isPathIgnoredByGit(absRoot, '.agents/code-map/graph.json') : true;

  // Build SUMMARY.md
  const hubsByWs = {};
  for (const ws of wsSummaries) hubsByWs[ws.id] = [];
  for (const [rel, callers] of Object.entries(importedBy)) {
    const rec = fileRecords[rel];
    if (!rec) continue;
    hubsByWs[rec.workspace]?.push({ rel, count: callers.length });
  }
  for (const list of Object.values(hubsByWs)) {
    list.sort((a, b) => b.count - a.count || a.rel.localeCompare(b.rel));
  }

  const summaryLines = [
    `# Code Map Summary (Auto-generated by AntiAtom)`,
    ``,
    `> Generated: \`${new Date().toISOString().slice(0, 19)}Z\` | Git HEAD: \`${gitState.head ? gitState.head.slice(0, 10) : 'non-git'}\` | Total Files: \`${Object.keys(fileRecords).length}\``,
    ...(codeMapIgnored ? [] : [`> ⚠️ \`.agents/code-map/\` is not currently gitignored. Add \`.agents/code-map/\` to \`.gitignore\` to avoid polluting PR diffs.`]),
    ``,
    `## 1. Workspaces`,
    ``,
    `| Workspace | Package | Parser | Files | Components | Hooks |`,
    `| :--- | :--- | :--- | :---: | :---: | :---: |`,
    ...wsSummaries.map(w => `| \`${w.id}\` | \`${w.name}\` | \`${w.parser}\` | ${w.files} | ${w.components} | ${w.hooks} |`),
    ``,
    `## 2. Top Blast-Radius Hubs (Highest Fan-In per Workspace)`,
    ``
  ];

  for (const ws of wsSummaries) {
    const top = (hubsByWs[ws.id] || []).slice(0, 12);
    if (top.length === 0) continue;
    summaryLines.push(`### \`${ws.id}\``, ``, `| File | Direct Callers |`, `| :--- | :---: |`);
    for (const h of top) summaryLines.push(`| \`${h.rel}\` | ${h.count} |`);
    summaryLines.push(``);
  }

  summaryLines.push(`## 3. Circular Module Dependencies (${circularPairs.length})`, ``);
  if (circularPairs.length === 0) {
    summaryLines.push(`_None detected at module bucket level._`, ``);
  } else {
    summaryLines.push(`| Module A | Module B | A → B | B → A |`, `| :--- | :--- | :---: | :---: |`);
    for (const c of circularPairs.slice(0, 20)) {
      summaryLines.push(`| \`${c.a}\` | \`${c.b}\` | ${c.aToB} | ${c.bToA} |`);
    }
    summaryLines.push(``);
  }

  // Build COMPONENTS.md
  const domainSummaryRows = [...domainCompBuckets.entries()]
    .map(([dir, v]) => ({ dir, files: v.files.size, components: v.components }))
    .sort((a, b) => b.components - a.components || a.dir.localeCompare(b.dir));

  const compLines = [
    `# Shared Components, Variants, Hooks & Utilities (Auto-generated)`,
    ``,
    `> Check this index before creating a new UI component, hook, or shared utility. Prefer extending \`variant / size / slot\` props over parallel components.`,
    ``,
    `## 1. Shared / Reusable UI Components (${sharedCompRows.length})`,
    ``,
    sharedCompRows.length === 0
      ? `_No shared UI components detected._`
      : [
          `| Component | Fan-In | Variant / Slot Props | Other Props | Path |`,
          `| :--- | :---: | :--- | :--- | :--- |`,
          ...sharedCompRows.slice(0, 160).map(r => `| **${r.name}** | ${r.fanIn} | ${r.vText} | ${r.oText} | \`${r.rel}\` |`)
        ].join('\n'),
    ...(sharedCompRows.length > 160 ? [``, `_Showing top 160 of ${sharedCompRows.length}; query \`graph.json\` for the full list._`] : []),
    ``,
    `## 2. Custom Hooks (${hookRows.length}, Top 60 by Fan-In)`,
    ``,
    hookRows.length === 0
      ? `_No \`use*\` hooks detected._`
      : [
          `| Hooks | Fan-In | Path |`,
          `| :--- | :---: | :--- |`,
          ...hookRows.slice(0, 60).map(r => `| ${r.hooks.map(h => `\`${h}\``).join(', ')} | ${r.fanIn} | \`${r.rel}\` |`)
        ].join('\n'),
    ``,
    `## 3. High-Fan-In Shared Utilities / Stores / Services (Fan-In >= 3, Top 60)`,
    ``,
    utilRows.length === 0
      ? `_No high-fan-in utility modules detected._`
      : [
          `| Exports (first 6) | Fan-In | Path |`,
          `| :--- | :---: | :--- |`,
          ...utilRows.slice(0, 60).map(r => {
            const ex = r.exports.slice(0, 6).map(e => `\`${e}\``).join(', ') + (r.exports.length > 6 ? ` (+${r.exports.length - 6})` : '');
            return `| ${ex} | ${r.fanIn} | \`${r.rel}\` |`;
          })
        ].join('\n'),
    ``,
    `## 4. Domain Component Directories (Full detail in \`graph.json\`)`,
    ``,
    domainSummaryRows.length === 0
      ? `_None._`
      : [
          `| Directory | Files | Components |`,
          `| :--- | :---: | :---: |`,
          ...domainSummaryRows.slice(0, 45).map(r => `| \`${r.dir}\` | ${r.files} | ${r.components} |`)
        ].join('\n'),
    ``
  ];

  // Compact graph.json (strip rawLocalSpecs bloat if huge? Keep compact deps + specs for audit)
  const graphData = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    gitHead: gitState.head,
    gitDirtyHash: gitState.dirtyHash,
    codeMapIgnored,
    workspaces: wsSummaries,
    totalFiles: Object.keys(fileRecords).length,
    circularModulePairs: circularPairs,
    moduleEdges,
    importedBy,
    files: fileRecords
  };

  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'SUMMARY.md'), summaryLines.join('\n'), 'utf8');
  fs.writeFileSync(path.join(outDir, 'COMPONENTS.md'), compLines.join('\n'), 'utf8');
  fs.writeFileSync(path.join(outDir, 'graph.json'), JSON.stringify(graphData), 'utf8');

  return {
    ok: true,
    outDir,
    codeMapIgnored,
    totalFiles: graphData.totalFiles,
    workspaces: wsSummaries,
    sharedComponents: sharedCompRows.length,
    hooks: hookRows.length,
    circularModulePairs: circularPairs.length
  };
}

// CLI entrypoint
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  let repoRoot = process.cwd();
  let outDir = null;
  let positional = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--out' && args[i + 1]) {
      outDir = args[++i];
    } else if (args[i].startsWith('--out=')) {
      outDir = args[i].slice('--out='.length);
    } else if (!args[i].startsWith('--')) {
      positional.push(args[i]);
    }
  }
  if (positional[0]) repoRoot = positional[0];
  const res = scanRepository(repoRoot, { outDir });
  console.log(JSON.stringify(res, null, 2));
}
