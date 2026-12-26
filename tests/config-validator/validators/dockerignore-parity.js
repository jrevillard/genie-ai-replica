// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// .gitignore <-> .dockerignore parity for the images CI builds (#3178).
//
// A path ignored by git must not enter a Docker build context: git keeps
// refusing to stage it (a secret, a key file, a local env) while Docker has
// its own, separate ignore file to consult. The two rule systems also do not
// read the same syntax: git's slashless pattern matches a basename at ANY
// depth, while Docker's moby/patternmatcher matches a slashless pattern
// against the whole path, so a nested file needs the `**/` prefix.
//
// The parity is measured on concrete probe paths derived from every tracked
// .gitignore rule and intersected with what each Dockerfile can COPY from its
// build context:
//   - git decides whether a probe is ignored (its own `check-ignore
//     --no-index`, so negation rules and `**` semantics are git's answer,
//     not a re-implementation);
//   - Docker's matcher is a port of moby/patternmatcher
//     v0.6.x `MatchesOrParentMatches` — the function the builder calls on
//     each context file.
//
// The probe for a name rule is placed directly under the COPY source AND one
// directory deeper, so a context rooted at the top but copying a subtree
// cannot pass by ignoring only the root-level name.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

// --- Docker ignore matching (moby/patternmatcher v0.6.x) ------------------

// filepath.Clean, on POSIX: collapse repeated slashes, drop `.` segments and
// trailing slashes, resolve `..` where possible. The builder cleans each
// pattern before compiling it, so `logs/` becomes `logs`.
function cleanPath(p) {
  const parts = [];
  for (const part of p.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (parts.length && parts[parts.length - 1] !== '..') parts.pop();
      else parts.push('..');
    } else {
      parts.push(part);
    }
  }
  return parts.length ? parts.join('/') : '.';
}

const REGEX_SPECIAL = new Set(['.', '+', '(', ')', '|', '{', '}', '$']);

// Port of Pattern.compile in moby/patternmatcher/patternmatcher.go. Returns
// the match kind and the value `Pattern.match` compares against: the cleaned
// pattern for exact/prefix/suffix, a RegExp for regexp.
function compileDockerPattern(pattern) {
  let regStr = '^';
  let detectedType = 'exact';
  const cleaned = pattern;
  let i = 0;

  while (i < cleaned.length) {
    const index = i;
    const ch = cleaned[i];
    i += 1;

    if (ch === '*') {
      if (cleaned[i] === '*') {
        i += 1;
        if (cleaned[i] === '/') i += 1;
        if (i >= cleaned.length) {
          if (detectedType === 'exact') {
            detectedType = 'prefix';
          } else {
            regStr += '.*';
            detectedType = 'regexp';
          }
        } else {
          // `**` matches any number of `/`-separated segments, including zero.
          regStr += '(.*/)?';
          detectedType = 'regexp';
        }
        if (index === 0) detectedType = 'suffix';
      } else {
        regStr += '[^/]*';
        detectedType = 'regexp';
      }
    } else if (ch === '?') {
      regStr += '[^/]';
      detectedType = 'regexp';
    } else if (REGEX_SPECIAL.has(ch)) {
      regStr += `\\${ch}`;
    } else if (ch === '\\') {
      if (i < cleaned.length) {
        regStr += `\\${cleaned[i]}`;
        i += 1;
        detectedType = 'regexp';
      } else {
        regStr += '\\';
      }
    } else if (ch === '[' || ch === ']') {
      regStr += ch;
      detectedType = 'regexp';
    } else {
      regStr += ch;
    }
  }

  if (detectedType === 'regexp') {
    return { type: 'regexp', value: new RegExp(`${regStr}$`) };
  }
  return { type: detectedType, value: cleaned };
}

function dockerPatternMatches(compiled, filePath) {
  switch (compiled.type) {
    case 'exact':
      return filePath === compiled.value;
    case 'prefix':
      return filePath.startsWith(compiled.value.slice(0, -2));
    case 'suffix': {
      // `**/foo` also matches `foo` at the context root.
      const suffix = compiled.value.slice(2);
      return filePath.endsWith(suffix) || (suffix.startsWith('/') && filePath === suffix.slice(1));
    }
    case 'regexp':
      return compiled.value.test(filePath);
    default:
      return false;
  }
}

// Parse a .dockerignore file into ordered rules. The builder cleans each
// pattern (trailing slashes included) before compiling it.
function parseDockerignore(content) {
  const rules = [];
  for (const raw of content.split('\n')) {
    let p = raw.trim();
    if (!p || p.startsWith('#')) continue;
    let negated = false;
    if (p.startsWith('!')) {
      negated = true;
      p = p.slice(1);
    }
    const cleaned = cleanPath(p);
    rules.push({
      negated,
      pattern: cleaned,
      compiled: compileDockerPattern(cleaned)
    });
  }
  return rules;
}

// Port of PatternMatcher.MatchesOrParentMatches: a file is excluded when it
// or any of its parent directories matches an active pattern; a later `!`
// rule re-includes it.
function dockerignoreMatches(rules, filePath) {
  let matched = false;
  const file = cleanPath(filePath);
  const parent = path.posix.dirname(file);
  const parentDirs = parent === '.' ? [] : parent.split('/');

  for (const rule of rules) {
    if (rule.negated !== matched) continue;
    let match = dockerPatternMatches(rule.compiled, file);
    if (!match && parent !== '.') {
      for (let i = 0; i < parentDirs.length; i += 1) {
        if (dockerPatternMatches(rule.compiled, parentDirs.slice(0, i + 1).join('/'))) {
          match = true;
          break;
        }
      }
    }
    if (match) matched = !rule.negated;
  }
  return matched;
}

// --- .gitlab-ci.yml -------------------------------------------------------

const stripInlineComment = (value) =>
  value
    .replace(/\s+#.*$/, '')
    .trim()
    .replace(/^['"]|['"]$/g, '');

// Every job that declares BOTH a CONTEXT and a DOCKERFILE is an image CI
// creates. Line-based like the other CI parsers in this suite: the file uses
// anchors and merge keys that a YAML loader resolves past its alias limit,
// and the variables block is a plain mapping.
function parseGitlabCiBuildContexts(content) {
  const jobs = [];
  let current = null;
  let variablesIndent = null;

  const flush = () => {
    if (current && current.variables.CONTEXT && current.variables.DOCKERFILE) {
      jobs.push({
        name: current.name,
        imageName: current.variables.IMAGE_NAME || '',
        context: current.variables.CONTEXT,
        dockerfile: current.variables.DOCKERFILE
      });
    }
  };

  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;

    if (indent === 0) {
      flush();
      const jobMatch = trimmed.match(/^([\w:.-]+):\s*(?:&[\w-]+)?\s*(?:#.*)?$/);
      current = jobMatch ? { name: jobMatch[1], variables: {} } : null;
      variablesIndent = null;
      continue;
    }

    if (!current) continue;

    if (variablesIndent === null) {
      if (/^variables:\s*(?:#.*)?$/.test(trimmed)) variablesIndent = indent;
      continue;
    }

    if (indent <= variablesIndent) {
      variablesIndent = null;
      continue;
    }

    const varMatch = trimmed.match(/^([A-Z_][A-Z0-9_]*):\s*(.*)$/);
    if (varMatch) current.variables[varMatch[1]] = stripInlineComment(varMatch[2]);
  }
  flush();
  return jobs;
}

// --- Dockerfile COPY sources ---------------------------------------------

// Context-relative COPY/ADD sources of a Dockerfile (COPY --from=… reads an
// earlier stage, not the build context, and is skipped). Line continuations
// are joined and instruction-level flags are stripped.
function parseDockerfileCopySources(content) {
  const instructions = [];
  let buffer = '';

  const flush = (line) => {
    const trimmed = line.trim();
    if (trimmed) instructions.push(trimmed);
  };

  for (const raw of content.split('\n')) {
    const line = raw.trim();
    if (!buffer && (!line || line.startsWith('#'))) continue;
    if (line.endsWith('\\')) {
      buffer += `${line.slice(0, -1)} `;
      continue;
    }
    buffer += line;
    flush(buffer);
    buffer = '';
  }
  if (buffer) flush(buffer);

  const sources = [];
  for (const line of instructions) {
    const match = line.match(/^(COPY|ADD)\s+(.*)$/i);
    if (!match) continue;
    const rest = match[2].trim();
    const flags = rest.match(/^((?:--\S+\s+)*)/)[1];
    if (/--from=/.test(flags)) continue;
    const argsText = rest.slice(flags.length).trim();

    let tokens;
    if (argsText.startsWith('[')) {
      try {
        tokens = JSON.parse(argsText);
      } catch {
        tokens = argsText.split(/\s+/);
      }
    } else {
      tokens = argsText.split(/\s+/);
    }
    if (tokens.length < 2) continue;

    for (const source of tokens.slice(0, -1)) {
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(source)) continue; // ADD <url>
      let s = source;
      if (s.startsWith('./')) s = s.slice(2);
      s = s.replace(/\/+$/, '') || '.';
      sources.push({ source: s, hasVariable: /\$\{?[A-Za-z_]/.test(s) });
    }
  }
  return sources;
}

// Dockerfile-specific ignore file wins over the context-root one.
function effectiveDockerignore(context, dockerfile) {
  const contextRoot = cleanPath(context);
  const candidates = [
    `${dockerfile}.dockerignore`,
    contextRoot === '.' ? '.dockerignore' : `${contextRoot}/.dockerignore`
  ];
  return candidates;
}

// --- gitignore probes -----------------------------------------------------

function sampleFromPattern(pattern) {
  return pattern
    .replace(/\[([^\]]+)\]/g, (_m, chars) => chars[0])
    .replace(/\?/g, 'x')
    .replace(/\*/g, 'x');
}

// One probe per positive rule of a .gitignore file. Negation rules are kept
// by git's own matcher and need no probe: a positive rule's sample is
// confirmed ignored by `git check-ignore` before it is used.
function probesForGitignore(base, content) {
  const probes = [];
  for (const raw of content.split('\n')) {
    let line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    if (line.startsWith('\\')) line = line.slice(1);
    const isDir = line.endsWith('/');
    let pattern = line.replace(/\/+$/, '');
    pattern = pattern.replace(/^\/+/, '');
    const rest = pattern.startsWith('**/') ? pattern.slice(3) : pattern;

    if (!rest) continue;
    if (!rest.includes('/')) {
      probes.push({
        base,
        pattern: raw.trim(),
        kind: 'name',
        name: sampleFromPattern(rest),
        isDir
      });
    } else {
      probes.push({
        base,
        pattern: raw.trim(),
        kind: 'path',
        path: sampleFromPattern(rest),
        isDir
      });
    }
  }
  return probes;
}

// A path `base` is an ancestor-or-equal of `child` (both repo-relative, ''
// meaning the repository root).
function isAncestor(base, child) {
  if (base === '') return true;
  return child === base || child.startsWith(`${base}/`);
}

const joinRepo = (base, rel) => {
  if (base === '') return cleanPath(rel);
  if (rel === '.' || rel === '') return base;
  return cleanPath(`${base}/${rel}`);
};

const relativeTo = (from, to) => {
  const fromParts = from === '' || from === '.' ? [] : from.split('/');
  const toParts = to === '' || to === '.' ? [] : to.split('/');
  let common = 0;
  while (common < fromParts.length && fromParts[common] === toParts[common]) common += 1;
  const up = fromParts.slice(common).map(() => '..');
  return [...up, ...toParts.slice(common)].join('/') || '.';
};

// Source-of-truth git decision for a batch of repo-relative paths: only
// matches from a tracked .gitignore file count (a machine-local exclude or
// global excludes file is not part of the repository contract). A negation
// match (`!pattern`) means the path is NOT ignored.
function gitIgnoredPaths(root, repoPaths) {
  const unique = [...new Set(repoPaths)].sort();
  const ignored = new Map();
  if (!unique.length) return ignored;

  const result = spawnSync('git', ['check-ignore', '--no-index', '-v', '--stdin'], {
    cwd: root,
    input: `${unique.join('\n')}\n`,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(`git check-ignore failed (status ${result.status}): ${result.stderr}`);
  }

  for (const line of result.stdout.split('\n')) {
    if (!line) continue;
    const match = line.match(/^(.*?):(\d+):(.*)\t(.*)$/);
    if (!match) continue;
    const [, source, , pattern, filePath] = match;
    if (!/(^|\/)\.gitignore$/.test(source)) continue;
    if (pattern.startsWith('!')) continue;
    ignored.set(filePath, { source, pattern });
  }
  return ignored;
}

// Every probe a job's Dockerfile can copy from its build context. Returns
// `{context, candidates: [{repoPath, dockerPath, probe, source}],
// hasDirectorySource}`.
function candidatesForJob(root, job, probes, stat = fs.statSync) {
  const context = cleanPath(job.context) === '.' ? '' : cleanPath(job.context);
  const dockerfileContent = fs.readFileSync(path.join(root, job.dockerfile), 'utf8');
  const sources = parseDockerfileCopySources(dockerfileContent);
  const candidates = [];
  let hasDirectorySource = false;

  for (const { source, hasVariable } of sources) {
    if (hasVariable) continue;
    const sourceRepo = source === '.' ? context : joinRepo(context, source);
    let isDir = false;
    if (!/[*?[]/.test(source)) {
      try {
        isDir = stat(path.join(root, sourceRepo)).isDirectory();
      } catch {
        isDir = false;
      }
    } else if (source.endsWith('/')) {
      isDir = true;
    }
    if (isDir) hasDirectorySource = true;

    if (isDir) {
      for (const probe of probes) {
        if (probe.kind === 'name') {
          let probeRoot = null;
          if (isAncestor(probe.base, sourceRepo)) probeRoot = sourceRepo;
          else if (isAncestor(sourceRepo, probe.base)) probeRoot = probe.base;
          if (probeRoot === null) continue;
          const probeName = probe.isDir ? `${probe.name}/probe` : probe.name;
          for (const relativeName of [probeName, `nested/${probeName}`]) {
            const repoPath = joinRepo(probeRoot, relativeName);
            candidates.push({
              repoPath,
              dockerPath: relativeTo(context, repoPath),
              probe,
              source
            });
          }
        } else {
          const probePath = probe.isDir ? `${probe.path}/probe` : probe.path;
          const repoPath = joinRepo(probe.base, probePath);
          if (isAncestor(sourceRepo, repoPath)) {
            candidates.push({
              repoPath,
              dockerPath: relativeTo(context, repoPath),
              probe,
              source
            });
          }
        }
      }
    } else {
      // A named file source can only carry its own name; probe it directly.
      if (isAncestor(context, sourceRepo)) {
        candidates.push({
          repoPath: sourceRepo,
          dockerPath: relativeTo(context, sourceRepo),
          probe: null,
          source
        });
      }
    }
  }

  return { context, candidates, hasDirectorySource };
}

// The full real-tree check. `root` is the repository root.
function findParityGaps(root) {
  const ciText = fs.readFileSync(path.join(root, '.gitlab-ci.yml'), 'utf8');
  const jobs = parseGitlabCiBuildContexts(ciText);

  let trackedFiles;
  try {
    const ls = spawnSync('git', ['ls-files', '-z'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024
    });
    if (ls.status !== 0) throw new Error(ls.stderr || 'git ls-files failed');
    trackedFiles = ls.stdout.split('\0').filter(Boolean);
  } catch (err) {
    throw new Error(`cannot enumerate tracked files: ${err.message}`, { cause: err });
  }

  const probes = trackedFiles
    .filter((file) => path.posix.basename(file) === '.gitignore')
    .flatMap((file) => {
      const base = path.posix.dirname(file);
      return probesForGitignore(base === '.' ? '' : base, fs.readFileSync(path.join(root, file), 'utf8'));
    });

  const perJob = jobs.map((job) => {
    const { context, candidates, hasDirectorySource } = candidatesForJob(root, job, probes);
    return { job, context, candidates, hasDirectorySource };
  });

  const allRepoPaths = perJob.flatMap((entry) => entry.candidates.map((c) => c.repoPath));
  const ignored = gitIgnoredPaths(root, allRepoPaths);

  const dockerignoreCache = new Map();
  const gaps = [];
  let candidatesChecked = 0;

  for (const { job, candidates, hasDirectorySource } of perJob) {
    const ignoreCandidates = effectiveDockerignore(job.context, job.dockerfile);
    const ignoreFile = ignoreCandidates.find((file) => fs.existsSync(path.join(root, file)));
    if (!ignoreFile) {
      if (hasDirectorySource) {
        gaps.push({
          job: job.name,
          imageName: job.imageName,
          dockerfile: job.dockerfile,
          context: job.context,
          dockerignore: null,
          gitignore: null,
          gitPattern: null,
          path: null,
          dockerPath: null,
          reason: 'the Dockerfile copies a directory but the build context has no .dockerignore'
        });
      }
      continue;
    }
    if (!dockerignoreCache.has(ignoreFile)) {
      dockerignoreCache.set(ignoreFile, parseDockerignore(fs.readFileSync(path.join(root, ignoreFile), 'utf8')));
    }
    const rules = dockerignoreCache.get(ignoreFile);

    for (const candidate of candidates) {
      const matched = ignored.get(candidate.repoPath);
      if (!matched) continue;
      candidatesChecked += 1;
      if (!dockerignoreMatches(rules, candidate.dockerPath)) {
        gaps.push({
          job: job.name,
          imageName: job.imageName,
          dockerfile: job.dockerfile,
          context: job.context,
          dockerignore: ignoreFile,
          gitignore: matched.source,
          gitPattern: matched.pattern,
          path: candidate.repoPath,
          dockerPath: candidate.dockerPath,
          reason: null
        });
      }
    }
  }

  return { jobs, gaps, candidatesChecked, probes };
}

module.exports = {
  cleanPath,
  compileDockerPattern,
  dockerignoreMatches,
  parseDockerignore,
  parseGitlabCiBuildContexts,
  parseDockerfileCopySources,
  effectiveDockerignore,
  probesForGitignore,
  gitIgnoredPaths,
  candidatesForJob,
  findParityGaps
};
