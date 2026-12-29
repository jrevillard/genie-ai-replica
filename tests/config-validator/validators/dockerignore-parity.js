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
// The reverse direction (#3295) — no COPY/ADD source of a Dockerfile may
// resolve to nothing because the .dockerignore excludes every file it
// selects — is judged in findParityGaps, where the full rules live.
//
// The forward direction is measured on concrete probe paths derived from every tracked
// .gitignore rule over the WHOLE build context (what Docker receives, not only
// the files a Dockerfile happens to COPY):
//   - git decides whether a probe is ignored (its own `check-ignore
//     --no-index`, asked in a scratch tree that holds only the tracked
//     .gitignore files, so negation rules and `**` semantics are git's
//     answer, and the answer is the same on every machine with a current
//     git);
//   - Docker's matcher is a port of moby/patternmatcher
//     v0.6.x `MatchesOrParentMatches` — the function the builder calls on
//     each context file, fed by the pattern list `ignorefile.ReadAll` builds.
//
// Each positive rule yields up to two distinct concrete probes (one when it
// has no wildcard, or both samples coincide), so a .dockerignore rule that
// matches only one sampled substitution still fails. Every probe is placed
// at the rule's base and two nested depths (so a slashless git pattern
// cannot pass by ignoring only one or two levels). A context without a
// tracked .dockerignore is always a gap.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const YAML = require('yaml');
const { withTree } = require('./temp-tree');

// --- Docker ignore matching (moby/patternmatcher v0.6.x) ------------------

// filepath.Clean, on POSIX: collapse repeated slashes, drop `.` segments and
// trailing slashes, resolve `..` where possible. The builder cleans each
// pattern before compiling it, so `logs/` becomes `logs`.
function cleanPath(p) {
  const absolute = p.startsWith('/');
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
  const joined = parts.join('/');
  if (absolute) return `/${joined}`;
  return joined || '.';
}

// The characters moby's `shouldEscape` escapes. Its lookup bitmap is
// addressed with `1 << (b / 8)`, which loses the bit of every character at
// or above 64: moby (and the builder with it) emits `|`, `{` and `}`
// unescaped — RE2 alternation and repetition — where this port reads them
// literally. No ignore file of this repository uses them.
const REGEX_SPECIAL = new Set(['.', '+', '(', ')', '|', '{', '}', '$']);

// Refuse, by name, the syntax this port cannot mirror exactly instead of
// compiling it into a different matcher (#3250). Outside a bracket
// expression, `|`, `{` and `}` reach the Go regexp RAW (moby's shouldEscape
// bitmap loses the bit of every character at or above 64, so they arrive as
// RE2 alternation and repetition where the port would read them literally);
// `[:…:]` is a POSIX class; and a dangling escape (an ODD number of trailing
// backslashes) is a `filepath.Match` syntax error the builder refuses the
// whole file on. INSIDE a bracket expression these characters are literal —
// moby's bracket parser and RE2 both read `[a|b]` as the class of `a`, `|`
// and `b`, exactly what the port compiles — so they stay accepted there, as
// does every escape pair (`\\p` is an escaped backslash then a literal `p`).
//
// Outside a class, an escape pair must mean the same thing to the Go regexp
// the builder compiles and to this port (#3297). The pairs both engines
// read alike are an allowlist, so the family stays closed: the control
// escapes (`\f \n \r \t \v`), the ASCII classes (`\d \D \w \W`), the
// word-boundary pair (`\b \B`) and hex (`\x##`) carry the same meaning on
// both sides, and so does escaping a non-word character (punctuation,
// space, an escaped backslash). Octal carries the same character only in
// the forms both engines read identically: `\0` alone and every run of two
// digits, or three digits whose value stays ≤ `\377` (`\12`, `\041`,
// `\377`). Everything else is
// refused: the RE2-only escapes JavaScript does not understand (`\p{…}`,
// `\P{…}`, `\A`, `\z`, `\Q…\E` literal quoting, `\C` one-byte match, and
// `\a`, which is a bell there and a literal `a` here), the escapes whose
// meaning diverges on non-ASCII input (`\s`/`\S`: JavaScript matches
// Unicode spaces — NBSP, U+3000 — where RE2's ASCII class does not; RE2
// compiles the pair, so the divergence is a silently different matcher,
// not a refused file), the escapes only JavaScript assigns a meaning
// (`\c` control char, `\u` unicode, `\8`/`\9` backreferences — RE2
// refuses backreferences) and the remaining identity escapes Go's regexp
// refuses outright (`\e`, `\g`, … — a pattern Docker would reject the
// whole file on, where this port would silently judge a file the builder
// will never read). The `\x{…}` brace form is RE2-only hex and refused as
// well.
//
// INSIDE a bracket expression the other unported letters stay accepted
// (every character is literal for this port there — the `[a\p]` contract
// from #3250) — but the two divergences above are refused inside a class
// too, because Go parses an escape pair the same way there: `\s`/`\S`
// keep their Unicode/ASCII mismatch, and the octal forms the engines read
// differently (a lone `\1`–`\7` is a backreference attempt Go refuses the
// whole file on, and a three-digit `\4##`–`\7##` is U+0100–U+01FF in Go
// where this port reads a two-digit escape plus a literal digit) would
// make the class a different matcher.
//
// No tracked .dockerignore of this repository uses any refused shape; a
// new one fails the gate naming the pattern instead of matching something
// else silently.
const SHARED_ESCAPE_LETTERS = /[fnrtvdDwWbBx]/;

// The octal escape forms the Go regexp and this port read differently.
// `after` is the pattern text following the escape pair.
function octalDiverges(next, after) {
  // A lone `\1`–`\7`: a backreference attempt Go refuses the whole file on.
  if (/[1-7]/.test(next) && !/[0-7]/.test(after[0] ?? '')) return true;
  // `\400`–`\777`: U+0100–U+01FF in Go, a two-digit escape plus a literal
  // digit in this port (JS legacy octal caps at `\377`).
  return /[4-7]/.test(next) && /[0-7]/.test(after[0] ?? '') && /[0-7]/.test(after[1] ?? '');
}

function hasUnportedSyntax(pattern) {
  let inClass = false;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '\\') {
      const next = pattern[i + 1];
      if (next === undefined) return true; // dangling escape
      if (!inClass) {
        const shared = SHARED_ESCAPE_LETTERS.test(next) || /[0-7]/.test(next);
        const literal = !/[A-Za-z0-9]/.test(next); // punctuation, space, an escaped backslash
        if (!shared && !literal) return true;
        if (next === 'x' && pattern[i + 2] === '{') return true; // \x{…}: RE2-only brace hex
        if (octalDiverges(next, pattern.slice(i + 2))) return true;
      } else if (next === 's' || next === 'S' || octalDiverges(next, pattern.slice(i + 2))) {
        return true;
      }
      i += 1;
      continue;
    }
    if (ch === '[' && pattern[i + 1] === ':') return true; // POSIX class — only meaningful inside a bracket, refused wherever it appears
    if (inClass) {
      if (ch === ']') inClass = false;
      continue;
    }
    if (ch === '[') {
      inClass = true;
      continue;
    }
    if (ch === '|' || ch === '{' || ch === '}') return true;
  }
  return false;
}

// Port of Pattern.compile in moby/patternmatcher/patternmatcher.go. Returns
// the match kind and the value `Pattern.match` compares against: the cleaned
// pattern for exact/prefix/suffix, a RegExp for regexp.

// The refusal path of compileDockerPattern carries a MARKER, not a message
// regex: a caller that must distinguish "this pattern cannot be judged here"
// from a real bug checks `isRefusedDockerPattern` on the cause chain instead
// of matching prose (a message rename would otherwise turn a legitimate skip
// into a whole-gate crash).
function refusedDockerPatternError(message, options) {
  const err = new Error(message, options);
  err.refusedDockerPattern = true;
  return err;
}

function isRefusedDockerPattern(err) {
  for (let cause = err; cause; cause = cause.cause) {
    if (cause.refusedDockerPattern) return true;
  }
  return false;
}

function compileDockerPattern(pattern) {
  if (hasUnportedSyntax(pattern)) {
    throw refusedDockerPatternError(`unported Docker pattern syntax ${JSON.stringify(pattern)}`);
  }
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
      // moby appends `\` + the next character to the Go regexp verbatim, so
      // `\d` is a digit class in Docker too (as it is here). RE2-only escapes
      // (`\p{…}`, `\A`, `\z`) and POSIX classes (`[[:alpha:]]`) are NOT
      // ported: JavaScript does not understand them, so such a pattern does
      // not mean here what it means in Docker. Nor is the builder's syntax
      // check: a pattern ending in a lone `\`, or a malformed class such as
      // `[a-]`, is accepted here where Docker refuses the whole file on it
      // (filepath.Match), and the build then fails on its own.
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
    let value;
    try {
      value = new RegExp(`${regStr}$`);
    } catch (err) {
      // Go's regexp refuses the same shapes (an unterminated class, a range
      // out of order). Name the pattern instead of failing on a bare
      // SyntaxError that carries neither the file nor the line.
      throw refusedDockerPatternError(`illegal Docker pattern ${JSON.stringify(cleaned)}: ${err.message}`, {
        cause: err
      });
    }
    return { type: 'regexp', value };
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

// Go's strings.TrimSpace, which ignorefile.ReadAll and PatternMatcher.New
// both use: Unicode white space, WITHOUT U+FEFF. JS `String.prototype.trim`
// strips that character too, and a byte-order mark past the first line is
// part of the pattern.
const GO_WHITESPACE = '\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
const GO_WHITESPACE_EDGE = new RegExp(`^[${GO_WHITESPACE}]+|[${GO_WHITESPACE}]+$`, 'g');
const trimGo = (text) => text.replace(GO_WHITESPACE_EDGE, '');

// Parse a .dockerignore file into ordered rules, mirroring
// moby/patternmatcher/ignorefile.ReadAll + PatternMatcher.New: strip a
// first-line UTF-8 BOM, drop comments (checked on the raw line, before
// trimming), trim the line, strip the `!` prefix (trimming the remainder),
// clean the pattern, drop ONE leading slash, then trim again like
// PatternMatcher.New does. Docker treats `/foo/bar` as `foo/bar`.
function parseDockerignore(content) {
  const rules = [];
  const lines = content.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    let line = lines[index].replace(/\r$/, '');
    if (index === 0) line = line.replace(/^\uFEFF/, '');
    if (line.startsWith('#')) continue;
    let p = trimGo(line);
    if (!p) continue;
    let negated = false;
    if (p.startsWith('!')) {
      negated = true;
      p = trimGo(p.slice(1));
    }
    if (negated && !p) {
      throw new Error('illegal exclusion pattern: "!"');
    }
    let cleaned = cleanPath(p);
    if (cleaned.length > 1 && cleaned.startsWith('/')) cleaned = cleaned.slice(1);
    cleaned = trimGo(cleaned);
    let compiled;
    try {
      compiled = compileDockerPattern(cleaned);
    } catch (err) {
      // The file is named by the caller (the reader of the tree); name the
      // line here so a bad rule is one grep away.
      throw new Error(`line ${index + 1}: ${err.message}`, { cause: err });
    }
    rules.push({
      negated,
      pattern: cleaned,
      compiled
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

// GitLab's third inheritance mechanism, `!reference [.template, key]`,
// travels as a YAML custom tag. The yaml package cannot resolve it: an
// undeclared tag arrives as the literal value (the array `[".t",
// "script"]`) with only a stderr TAG_RESOLVE_FAILED warning — never a
// throw — so a build line carried behind the tag was invisible to
// jobScriptLines and the coverage guard judged a script the job does not
// run (#3297). Declaring the tag makes the resolve throw instead, and the
// composer turns the throw into a document ERROR the parse re-throws with
// the tag's position: the gate refuses the file loudly, the same posture
// as the `<<:` merge keys the options below enable and the `extends:`
// chain jobScriptLines already follows. GitLab's grammar always applies
// the tag to a sequence; the sequence and map spellings each need their
// own declaration (the composer looks tags up by collection type), and a
// collection-less entry covers the stray scalar spelling.
const REFERENCE_TAG_MESSAGE =
  '!reference: the coverage gate cannot resolve GitLab reference tags — inline the referenced values (#3297)';
const refuseReferenceTag = () => {
  throw new Error(REFERENCE_TAG_MESSAGE);
};
const REFERENCE_TAGS = [
  { tag: '!reference', collection: 'seq', resolve: refuseReferenceTag },
  { tag: '!reference', collection: 'map', resolve: refuseReferenceTag },
  { tag: '!reference', resolve: refuseReferenceTag }
];

const YAML_PARSE_OPTIONS = { maxAliasCount: 10000, merge: true, customTags: REFERENCE_TAGS };

// Parse the CI file once for both consumers (context discovery and the
// build-line coverage guard of findParityGaps share the one document).
// Merge keys must be enabled explicitly: without `merge: true` the yaml
// package keeps `<<` as a literal key and a job that receives its
// `variables` through `<<: *anchor` looks variable-less (#3250).
function parseGitlabCiDocument(content) {
  return YAML.parse(content, YAML_PARSE_OPTIONS);
}

// Every job that carries BOTH a CONTEXT and a DOCKERFILE in its RESOLVED
// `variables:` is an image CI creates. Read through the YAML document, not
// line by line: a job that receives the two through a YAML merge
// (`<<: *anchor`) is invisible to a literal-line reader, and so was the
// discovery pin that counted literal `CONTEXT:` lines. Hidden keys
// (`.template`) are templates, not jobs; a `parallel:matrix` job's
// per-dimension variables are not resolvable here and are caught by the
// build-line coverage guard instead. Accepts a pre-parsed document so a
// caller that also needs the document does not parse the file twice.
function parseGitlabCiBuildContexts(content, document = parseGitlabCiDocument(content)) {
  const jobs = [];
  for (const [name, job] of Object.entries(document || {})) {
    if (name.startsWith('.')) continue;
    const variables = job && typeof job === 'object' ? job.variables : null;
    if (!variables || typeof variables !== 'object') continue;
    if (variables.CONTEXT && variables.DOCKERFILE) {
      jobs.push({
        name,
        imageName: String(variables.IMAGE_NAME || ''),
        context: String(variables.CONTEXT),
        dockerfile: String(variables.DOCKERFILE)
      });
    }
  }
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
        // Malformed JSON array (a stray quote, a missing comma): the builder
        // does not name the sources this line carries — it word-splits or
        // refuses the instruction, and the CI build fails loudly at COPY
        // time either way. Skip the instruction entirely rather than
        // manufacturing judgments about sources the builder never sees (the
        // same treatment as ${VAR} sources and unported pattern syntax).
        continue;
      }
    } else {
      tokens = argsText.split(/\s+/);
    }
    if (tokens.length < 2) continue;

    for (const source of tokens.slice(0, -1)) {
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(source)) continue; // ADD <url>
      let s = source;
      while (s.startsWith('./')) s = s.slice(2);
      while (s.endsWith('/.')) s = s.slice(0, -2);
      sources.push(s.replace(/\/+$/, '') || '.');
    }
  }
  return sources;
}

// The stage Docker ships is the LAST one (no --target is used by the CI
// builds these gates cover), read from its `FROM` line to the end of the
// file. The image-surface tests consume this: the FROM-line grammar (flags,
// AS casing, what counts as a stage) lives here, in one place.
function runtimeStageLines(content) {
  const stages = [...content.matchAll(/^FROM\s.*$/gm)];
  const lastStage = stages[stages.length - 1];
  const runtimeStage = lastStage ? content.slice(lastStage.index) : '';
  return {
    stages,
    lastStage,
    lines: runtimeStage
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
  };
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

// The context-relative files a COPY/ADD source token selects, among the files
// CI checks out (the tracked tree — what the build context receives). An
// exact token is one tracked file or the whole tracked subtree of one
// directory; a token with a wildcard (`*`, `?`, a bracket class, `**`) is
// expanded with the same moby pattern compiler the builder uses for COPY
// sources (`instructions` resolves them through moby/patternmatcher). A token
// selecting nothing here is NOT a finding: the build then fails loudly at
// COPY time in CI whatever the ignore file says.
function resolveCopySourceSelection(source, contextFiles) {
  // The token is cleaned like the builder cleans its patterns before
  // compiling: an interior dot segment or a doubled slash
  // (`shared/lib/./index.js`, `docs//x.md`) would otherwise resolve to
  // nothing tracked and silently escape the check.
  const token = cleanPath(source);
  if (token === '.') return contextFiles;
  if (/[*?[]/.test(token)) {
    let compiled;
    try {
      compiled = compileDockerPattern(token);
    } catch (err) {
      throw new Error(`COPY source ${JSON.stringify(source)}: ${err.message}`, { cause: err });
    }
    // Docker copies a matched DIRECTORY with its whole subtree, so a
    // wildcard that matches an ancestor of tracked files selects those
    // files too (`COPY src/* /app/` ships src/lib's contents even when
    // every direct file of src/ is excluded). One matcher serves both
    // questions: a single positive rule through the ported
    // MatchesOrParentMatches selects a file when the pattern matches the
    // file itself or one of its ancestor directories — the same moby
    // semantics, not a second hand-rolled walk.
    return contextFiles.filter((file) => dockerignoreMatches([{ negated: false, compiled }], file));
  }
  // One pass for the exact token: the file itself, or the whole tracked
  // subtree of the directory it names.
  const prefix = `${token}/`;
  return contextFiles.filter((file) => file === token || file.startsWith(prefix));
}

// --- gitignore probes -----------------------------------------------------

function classContains(body, ch) {
  let i = 0;
  while (i < body.length) {
    if (i + 2 < body.length && body[i + 1] === '-') {
      if (ch >= body[i] && ch <= body[i + 2]) return true;
      i += 3;
    } else {
      if (ch === body[i]) return true;
      i += 1;
    }
  }
  return false;
}

function sampleClass(chars, variant) {
  const negated = chars.startsWith('!') || chars.startsWith('^');
  const body = negated ? chars.slice(1) : chars;
  if (negated) {
    const allowed = ['a', 'b', 'c', 'x', 'y', 'z', '0', '1', '9', '_', '-'].filter((ch) => !classContains(body, ch));
    if (!allowed.length) return 'x';
    return allowed[Math.min(variant, allowed.length - 1)];
  }
  if (!body) return 'x';
  return variant === 0 ? body[0] : body[body.length - 1];
}

// Two distinct concrete names for a pattern: variant 0 substitutes `x` for
// `*`, `x` for `?` and the first character of a class; variant 1 substitutes
// `yy` for `*`, `y` for `?` and the last character of a class (for a negated
// class, a character outside it). Escaped characters stay literal. If a
// .dockerignore pattern matches only variant 0, the gate still sees variant 1
// as uncovered.
function samplesFromPattern(pattern) {
  const sample = (variant) => {
    let out = '';
    let i = 0;
    while (i < pattern.length) {
      const ch = pattern[i];
      if (ch === '\\' && i + 1 < pattern.length) {
        out += pattern[i + 1];
        i += 2;
        continue;
      }
      if (ch === '[') {
        let end = i + 1;
        let chars = '';
        if (pattern[end] === '!' || pattern[end] === '^') {
          chars += pattern[end];
          end += 1;
        }
        if (pattern[end] === ']') {
          chars += pattern[end];
          end += 1;
        }
        while (end < pattern.length && pattern[end] !== ']') {
          chars += pattern[end];
          end += 1;
        }
        if (end < pattern.length && pattern[end] === ']') {
          out += sampleClass(chars, variant);
          i = end + 1;
          continue;
        }
      }
      if (ch === '?') out += variant === 0 ? 'x' : 'y';
      else if (ch === '*') out += variant === 0 ? 'x' : 'yy';
      else out += ch;
      i += 1;
    }
    return out;
  };
  const first = sample(0);
  const second = sample(1);
  return first === second ? [first] : [first, second];
}

// One probe per sample of each positive rule of a .gitignore file. Negation
// rules are kept by git's own matcher and need no probe: a positive rule's
// sample is confirmed ignored by `git check-ignore` before it is used.
// Lines are read as git reads them: only a `#` in column 1 is a comment,
// leading whitespace is part of the pattern, and trailing unescaped spaces
// (after one CR before the newline) are dropped. git's own trim also counts
// a backslash as escaping the next character, so `foo\\ ` loses its space
// there and keeps it here; that line only ever fails loud, through
// `uncoveredProbes`.
function probesForGitignore(base, content) {
  const probes = [];
  for (const raw of content.split('\n')) {
    let line = raw.replace(/(?<!\\)[ \r]+$/, '');
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    if (/^\\[#!]/.test(line)) line = line.slice(1);
    const isDir = line.endsWith('/');
    let pattern = line.replace(/\/+$/, '');
    pattern = pattern.replace(/^\/+/, '');
    const rest = pattern.startsWith('**/') ? pattern.slice(3) : pattern;

    if (!rest) continue;
    // `kind` says where the sample may sit: a rule with a slash in it is
    // anchored to its file's directory (`path`), a slashless one matches a
    // basename at any depth (`name`).
    const kind = rest.includes('/') ? 'path' : 'name';
    for (const sample of samplesFromPattern(rest)) {
      probes.push({ base, pattern: line, kind, path: sample, isDir });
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

// Both arguments are repository-relative POSIX paths, '' meaning the root.
const joinRepo = (base, rel) => path.posix.join(base, rel);
const relativeTo = (from, to) => path.posix.relative(from || '.', to || '.');

// Where a slashless rule's sample is placed for a build context: the context
// root when the rule's file is at or above it, the rule's own directory when
// it is inside, null when the two trees are unrelated.
function placement(base, contextRoot) {
  if (isAncestor(base, contextRoot)) return contextRoot;
  if (isAncestor(contextRoot, base)) return base;
  return null;
}

// Source-of-truth git decision for a batch of repo-relative paths, asked in a
// scratch tree that holds only the tracked .gitignore files. Asked in the
// working tree, git would also read whatever the machine has — an untracked
// .gitignore, the repository's .git/info/exclude, a global excludes file —
// and it names ONE deciding file per path (the last matching pattern wins), so
// such a file could answer for a path a tracked rule also ignores, or hide a
// gap that a clean checkout reports. The scratch tree holds the repository
// contract and nothing else. A negation match (`!pattern`) means the path is
// NOT ignored. `-z` keeps paths NUL-delimited (no C-quoting), records are
// source\0line\0pattern\0path\0.
function gitIgnoredPaths(root, repoPaths, gitignoreFiles) {
  const unique = [...new Set(repoPaths)].sort();
  const ignored = new Map();
  if (!unique.length) return ignored;

  const scratchFiles = Object.fromEntries(gitignoreFiles.map((file) => [file, fs.readFileSync(path.join(root, file))]));
  return withTree('gitignore-scratch-', scratchFiles, (scratch) => {
    const git = (args, options = {}) =>
      spawnSync('git', args, {
        cwd: scratch,
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
        // The user's git configuration has no say in the decision either
        // (`GIT_CONFIG_GLOBAL` is honoured by git 2.32 and later), nor has
        // git's default excludes file, which lives under $HOME or
        // $XDG_CONFIG_HOME: neither variable is passed. Passing the whole
        // environment back would read it again unless `check-ignore` also gets
        // `-c core.excludesFile=<null device>`.
        env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' },
        ...options
      });
    const init = git(['init', '-q']);
    if (init.status !== 0) throw new Error(`git init failed (status ${init.status}): ${init.stderr}`);
    // `-c core.excludesFile=<null device>` must come BEFORE the subcommand:
    // with HOME or XDG_CONFIG_HOME back in the child environment (libuv puts
    // them back on Windows), git reads its default excludes file whatever
    // GIT_CONFIG_GLOBAL says — a machine-local leak that would decide probes
    // on this machine and not in CI.
    const result = git(['-c', `core.excludesFile=${os.devNull}`, 'check-ignore', '--no-index', '-v', '-z', '--stdin'], {
      input: `${unique.join('\0')}\0`
    });
    if (result.error) throw result.error;
    if (result.status !== 0 && result.status !== 1) {
      throw new Error(`git check-ignore failed (status ${result.status}): ${result.stderr}`);
    }

    const fields = result.stdout.split('\0');
    for (let i = 0; i + 3 < fields.length; i += 4) {
      if (fields[i + 2].startsWith('!')) continue;
      ignored.set(fields[i + 3], { source: fields[i], pattern: fields[i + 2] });
    }
    return ignored;
  });
}

// Every probe that can appear in a build context, as context-relative Docker
// paths: the whole context is what Docker receives, not just the files a
// Dockerfile happens to COPY. A nested .gitignore outside the context cannot
// match anything inside it; a nested one inside the context constrains its
// probes to its own subtree.
function candidatesForContext(context, gitignores) {
  const contextRoot = cleanPath(context) === '.' ? '' : cleanPath(context);
  const candidates = new Map();

  const add = (repoPath, probe) => {
    if (!isAncestor(contextRoot, repoPath)) return;
    const existing = candidates.get(repoPath);
    if (existing) {
      existing.probes.push(probe);
    } else {
      candidates.set(repoPath, {
        repoPath,
        dockerPath: relativeTo(contextRoot, repoPath),
        probes: [probe]
      });
    }
  };

  for (const { base, probes } of gitignores) {
    for (const probe of probes) {
      // A slashless rule reaches every directory of the context; a rule with
      // a slash only the tree below its own file.
      const probeRoot = probe.kind === 'path' ? base : placement(base, contextRoot);
      if (probeRoot === null) continue;
      const target = probe.isDir ? `${probe.path}/probe` : probe.path;
      for (const prefix of ['', 'nested/', 'deep/nested/']) {
        add(joinRepo(probeRoot, `${prefix}${target}`), probe);
      }
    }
  }

  return [...candidates.values()];
}

// The script lines one config block contributes for the given keys, each a
// string or a list of strings.
function scriptLinesOf(block, keys) {
  const lines = [];
  for (const key of keys) {
    const value = block[key];
    if (Array.isArray(value)) lines.push(...value.map((line) => String(line)));
    else if (value) lines.push(String(value));
  }
  return lines;
}

// The script lines one job (or template) contributes: `script`,
// `before_script` and `after_script`. The extends chain resolves here too:
// GitLab resolves `extends:` on ITS side (the yaml package only resolves
// `<<:` merge keys), so a job that receives its build lines from an extends
// parent is judged on the union of the chain — a build line anywhere in it
// makes the job a build job.
function jobScriptLines(job, document, seen = new Set()) {
  if (!job || typeof job !== 'object' || seen.has(job)) return [];
  seen.add(job);
  const lines = scriptLinesOf(job, ['before_script', 'script', 'after_script']);
  const parents = Array.isArray(job.extends) ? job.extends : job.extends ? [job.extends] : [];
  for (const parent of parents) {
    if (typeof parent !== 'string' || !document || typeof document[parent] !== 'object') continue;
    lines.push(...jobScriptLines(document[parent], document, seen));
  }
  return lines;
}

const BUILD_LINE = /\b(?:docker\s+(?:buildx\s+)?build|buildx\s+build)\b/;

// The script lines GitLab's `default:` block contributes: `before_script`
// and `after_script` run in every job that does not override them (#3297).
// `script` is not a valid `default:` key. The union is over-inclusive on
// purpose, like the extends chain: a default carrying a docker build line
// makes every concrete job a build job in the guard's eyes, so a job the
// discovery never saw cannot hide its build behind the block. The repository
// carries no `default:` block today — this keeps the latent hole closed.
function defaultScriptLines(document) {
  const def = document && typeof document === 'object' ? document.default : null;
  if (!def || typeof def !== 'object' || Array.isArray(def)) return [];
  return scriptLinesOf(def, ['before_script', 'after_script']);
}

// Every job whose RESOLVED script runs a docker/buildx build must be one the
// context discovery above found: a build job whose CONTEXT / DOCKERFILE ride
// in through a branch the merge key cannot resolve (a `parallel:matrix`
// dimension, an `extends:` whose variables stayed in the hidden template)
// would otherwise build an image this gate never judged (#3250). Hidden keys
// are templates; the concrete jobs that merge a build template carry the
// same script lines through `merge: true`.
function findCiBuildLineGaps(document, jobs) {
  const discovered = new Set(jobs.map((job) => job.name));
  const defaultLines = defaultScriptLines(document);
  const gaps = [];
  for (const [name, job] of Object.entries(document || {})) {
    // `default` is configuration, not a job: its lines are judged through
    // every concrete job via defaultScriptLines, never as a "job" of its own.
    if (name.startsWith('.') || name === 'default') continue;
    if (discovered.has(name)) continue;
    if (
      !jobScriptLines(job, document)
        .concat(defaultLines)
        .some((line) => BUILD_LINE.test(line))
    )
      continue;
    gaps.push({
      job: name,
      imageName: null,
      dockerfile: null,
      context: null,
      dockerignore: null,
      gitignore: null,
      gitPattern: null,
      path: null,
      dockerPath: null,
      reason: 'the job runs a docker build but the gate discovered no CONTEXT/DOCKERFILE for it'
    });
  }
  return gaps;
}

// The full real-tree check. `root` is the repository root.
function findParityGaps(root) {
  const ciText = fs.readFileSync(path.join(root, '.gitlab-ci.yml'), 'utf8');
  const ciDocument = parseGitlabCiDocument(ciText);
  const jobs = parseGitlabCiBuildContexts(ciText, ciDocument);
  const gaps = findCiBuildLineGaps(ciDocument, jobs);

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

  const gitignores = trackedFiles
    .filter((file) => path.posix.basename(file) === '.gitignore')
    .map((file) => {
      const dir = path.posix.dirname(file);
      const base = dir === '.' ? '' : dir;
      return {
        file,
        base,
        probes: probesForGitignore(base, fs.readFileSync(path.join(root, file), 'utf8'))
      };
    });
  const probes = gitignores.flatMap((entry) => entry.probes);

  const tracked = new Set(trackedFiles);

  const perJob = jobs.map((job) => {
    const context = cleanPath(job.context) === '.' ? '' : cleanPath(job.context);
    const candidates = candidatesForContext(context, gitignores);
    // A tracked-but-gitignored file (force-added, or ignored after the fact) is
    // also in the context: real paths catch whatever a probe did not sample.
    const known = new Set(candidates.map((c) => c.repoPath));
    for (const file of trackedFiles) {
      if (isAncestor(context, file) && !known.has(file)) {
        candidates.push({ repoPath: file, dockerPath: relativeTo(context, file), probes: [] });
      }
    }
    return { job, candidates };
  });

  const allRepoPaths = perJob.flatMap((entry) => entry.candidates.map((c) => c.repoPath));
  const ignored = gitIgnoredPaths(
    root,
    allRepoPaths,
    gitignores.map((entry) => entry.file)
  );
  const coveredProbes = new Set();
  for (const { candidates } of perJob) {
    for (const candidate of candidates) {
      if (ignored.has(candidate.repoPath)) {
        for (const probe of candidate.probes) coveredProbes.add(probe);
      }
    }
  }
  const uncoveredProbes = probes.filter((probe) => !coveredProbes.has(probe));

  const dockerignoreCache = new Map();
  // Several jobs share one context and one .dockerignore: without the memo,
  // the same (ignore file, Docker path) pair would be matched once per job.
  const matchCache = new Map();
  let candidatesChecked = 0;
  let copySourcesSeen = 0;
  let copySourcesChecked = 0;

  for (const { job, candidates } of perJob) {
    // What CI checks out decides: an ignore file that exists only in this
    // working tree is not the one the build will read.
    const ignoreFile = effectiveDockerignore(job.context, job.dockerfile).find((file) => tracked.has(file));
    if (!ignoreFile) {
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
        reason: 'the build context has no tracked .dockerignore'
      });
      continue;
    }
    if (!dockerignoreCache.has(ignoreFile)) {
      try {
        dockerignoreCache.set(ignoreFile, parseDockerignore(fs.readFileSync(path.join(root, ignoreFile), 'utf8')));
      } catch (err) {
        throw new Error(`${ignoreFile}: ${err.message}`, { cause: err });
      }
    }
    const rules = dockerignoreCache.get(ignoreFile);

    // The reverse check (#3295): a COPY/ADD source that resolves to NOTHING —
    // every tracked context file it selects is excluded by the .dockerignore
    // — breaks the build at COPY time (an exact file excluded) or silently
    // copies an empty tree (a glob or directory whose matches are all
    // excluded). Judged on files, not patterns: the token is expanded against
    // the tracked tree and the surviving set decides, so an over-broad rule
    // like `**/.*` does not false-alarm a source that selects more than
    // hidden files. A token the Dockerfile fills from an ARG (`${VAR}`) is
    // not statically resolvable and is skipped, and so is a source that
    // selects nothing tracked (the build fails loudly at COPY time in CI,
    // whatever the ignore file says). A Dockerfile the repository does not
    // track never runs in CI — the build fails on the missing `-f` input
    // before any ignore file is consulted — so it is not judged either.
    if (tracked.has(job.dockerfile)) {
      // The tracked files of the context, as Docker paths: the SAME
      // projection the forward check just materialized into the candidate
      // list (every tracked context file was appended there), not a second
      // scan of the tracked tree with its own cache — one enumeration per
      // context, and the two checks cannot drift onto different file sets.
      const contextFiles = candidates.filter((c) => tracked.has(c.repoPath)).map((c) => c.dockerPath);
      const sources = parseDockerfileCopySources(fs.readFileSync(path.join(root, job.dockerfile), 'utf8'));
      for (const source of sources) {
        copySourcesSeen += 1;
        if (source.includes('${')) continue;
        let selected;
        try {
          selected = resolveCopySourceSelection(source, contextFiles);
        } catch (err) {
          // The pattern port refuses the shapes it cannot mirror exactly
          // (`|`, `{`, `}` — moby hands them to RE2 raw where the port
          // reads them literally; see compileDockerPattern). Such a source
          // is not judgeable here and the same quirk applies on the
          // builder side: skip it instead of crashing the whole gate.
          if (!isRefusedDockerPattern(err)) throw err;
          continue;
        }
        if (!selected.length) continue;
        copySourcesChecked += 1;
        // Early exit: the first surviving file decides "not a gap" — the
        // whole selection is only re-read in the gap branch below, where
        // every file was evaluated anyway.
        const notExcluded = (file) => {
          const key = `${ignoreFile}\0${file}`;
          if (!matchCache.has(key)) matchCache.set(key, dockerignoreMatches(rules, file));
          return !matchCache.get(key);
        };
        if (selected.some(notExcluded)) continue;
        gaps.push({
          job: job.name,
          imageName: job.imageName,
          dockerfile: job.dockerfile,
          context: job.context,
          dockerignore: ignoreFile,
          gitignore: null,
          gitPattern: null,
          path: null,
          dockerPath: null,
          copySource: source,
          selected: selected.length,
          reason: `the COPY/ADD source ${JSON.stringify(source)} resolves to nothing: every file it selects is excluded by ${ignoreFile}`
        });
      }
    }

    for (const candidate of candidates) {
      const matched = ignored.get(candidate.repoPath);
      if (!matched) continue;
      candidatesChecked += 1;
      const key = `${ignoreFile}\0${candidate.dockerPath}`;
      if (!matchCache.has(key)) {
        matchCache.set(key, dockerignoreMatches(rules, candidate.dockerPath));
      }
      if (!matchCache.get(key)) {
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

  return { jobs, gaps, candidatesChecked, probes, uncoveredProbes, copySourcesSeen, copySourcesChecked };
}

module.exports = {
  dockerignoreMatches,
  parseDockerignore,
  parseGitlabCiBuildContexts,
  parseDockerfileCopySources,
  resolveCopySourceSelection,
  runtimeStageLines,
  findParityGaps
};
