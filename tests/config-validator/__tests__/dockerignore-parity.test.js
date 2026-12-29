// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// #3178 — every image CI creates must not have a repository-ignored path in
// its Docker build context. Git and Docker read two separate ignore files
// with different syntax: a slashless git pattern matches a basename at any
// depth, while Docker's moby/patternmatcher matches a slashless pattern
// against the whole path only (`**/` is required for nested names). A rule
// that drifts between the two is silent on the git side (the file stays
// unstaged) while the file still enters the image.
//
// This gate enumerates the build contexts from .gitlab-ci.yml, derives the
// probe paths every tracked .gitignore rule ignores over the WHOLE build
// context, and checks the effective .dockerignore with a port of
// moby/patternmatcher v0.6.x `MatchesOrParentMatches`. Git decides which
// probes are ignored through `git check-ignore --no-index`, so the two sides
// are evaluated by their real implementations.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { withTree } = require('../validators/temp-tree');
const { parseGitlabCiJobChanges } = require('../validators/parse-compose');
const { trackedFiles } = require('../validators/tracked-files');
const {
  dockerignoreMatches,
  parseDockerignore,
  parseGitlabCiBuildContexts,
  parseDockerfileCopySources,
  resolveCopySourceSelection,
  findParityGaps
} = require('../validators/dockerignore-parity');

const ROOT = path.resolve(__dirname, '../../..');
const CI_FILE = path.join(ROOT, '.gitlab-ci.yml');

describe('dockerignore matching follows moby/patternmatcher', () => {
  const rules = (text) => parseDockerignore(text);

  test('a slashless pattern matches the context root only, not a nested name', () => {
    const parsed = rules('node_modules\n*.log\n');
    expect(dockerignoreMatches(parsed, 'node_modules')).toBe(true);
    expect(dockerignoreMatches(parsed, 'app.log')).toBe(true);
    expect(dockerignoreMatches(parsed, 'nested/node_modules')).toBe(false);
    expect(dockerignoreMatches(parsed, 'nested/app.log')).toBe(false);
  });

  test('a `**/` pattern matches at any depth, including the root', () => {
    const parsed = rules('**/google-credentials*.json\n');
    expect(dockerignoreMatches(parsed, 'google-credentials.json')).toBe(true);
    expect(dockerignoreMatches(parsed, 'a/google-credentials-dev.json')).toBe(true);
    expect(dockerignoreMatches(parsed, 'a/b/google-credentials.json.example')).toBe(false);
  });

  test('a matched directory also excludes everything below it', () => {
    const parsed = rules('**/logs\n');
    expect(dockerignoreMatches(parsed, 'logs/backend.log')).toBe(true);
    expect(dockerignoreMatches(parsed, 'a/logs/backend.log')).toBe(true);
  });

  test('a later negation re-includes and a later rule re-excludes', () => {
    const parsed = rules('**/*.log\n!keep.log\nkeep.log\n');
    expect(dockerignoreMatches(parsed, 'keep.log')).toBe(true);
    const reIncluded = rules('**/node_modules\n!a/**\n');
    expect(dockerignoreMatches(reIncluded, 'a/node_modules')).toBe(false);
    expect(dockerignoreMatches(reIncluded, 'b/node_modules')).toBe(true);
  });

  test('patterns are cleaned like filepath.Clean (trailing slash, dot segments)', () => {
    const parsed = rules('./logs/\n');
    expect(parsed[0].pattern).toBe('logs');
    expect(dockerignoreMatches(parsed, 'logs/a.txt')).toBe(true);
  });

  test('a leading slash is stripped like ignorefile.ReadAll', () => {
    const parsed = rules('/google-credentials*.json\n');
    expect(parsed[0].pattern).toBe('google-credentials*.json');
    expect(dockerignoreMatches(parsed, 'google-credentials.json')).toBe(true);
    expect(dockerignoreMatches(parsed, 'a/google-credentials.json')).toBe(false);
  });

  test('a negated pattern is trimmed after the ! marker', () => {
    const parsed = rules('**/*.log\n!  keep.log\n');
    expect(parsed[1].pattern).toBe('keep.log');
    expect(dockerignoreMatches(parsed, 'keep.log')).toBe(false);
  });

  test('a BOM is stripped only on the first line, like strings.TrimSpace', () => {
    const parsed = rules('\uFEFFfoo\n\uFEFFbar\n');
    expect(parsed.map((rule) => rule.pattern)).toEqual(['foo', '\uFEFFbar']);
  });

  test('a # is a comment only in column 1, with or without a BOM before it', () => {
    const parsed = rules('\uFEFF# first comment\n# second comment\n**/a\n');
    expect(parsed).toHaveLength(1);
    expect(parsed[0].pattern).toBe('**/a');
    expect(parseDockerignore('  #not-a-comment\n').map((rule) => rule.pattern)).toEqual(['#not-a-comment']);
  });

  test('a lone ! is rejected like PatternMatcher.New', () => {
    expect(() => parseDockerignore('!\n')).toThrow('illegal exclusion pattern: "!"');
  });

  test('a pattern no regexp can compile is refused by name', () => {
    // The builder refuses both shapes as well. A bare SyntaxError would name
    // neither the line nor the file (the file is added by the caller).
    expect(() => parseDockerignore('**/ok\n[cache\n')).toThrow('illegal Docker pattern "[cache"');
    expect(() => parseDockerignore('[z-a]\n')).toThrow('illegal Docker pattern "[z-a]"');
  });

  test('syntax the port cannot mirror is refused by name, with the line (#3250)', () => {
    // Each class below means something different in moby/RE2 than it would
    // here: `|`, `{` and `}` reach the Go regexp raw (moby's shouldEscape
    // bitmap loses the bit of every character at or above 64), `\p{…}` and
    // `\A` are RE2-only escapes, `[[:alpha:]]` is a POSIX class, and a lone
    // trailing backslash is a filepath.Match syntax error the builder
    // refuses the whole file on.
    for (const pattern of ['a|b', 'a{2}', '\\p{L}', '\\Astart', '[[:alpha:]]', 'foo\\', 'ends\\\\with\\']) {
      expect(() => parseDockerignore(`${pattern}\n`)).toThrow('unported Docker pattern syntax');
    }
    expect(() => parseDockerignore('**/ok\na|b\n')).toThrow('line 2');
    // A trailing `\\` (an escaped backslash, an even count) is a valid
    // literal pattern: the builder accepts it and so does the gate.
    expect(parseDockerignore('ends\\\\with\\\\\n')[0].pattern).toBe('ends\\\\with\\\\');
    // Inside a bracket expression `|`, `{` and `}` are literal — moby's
    // bracket parser and RE2 both read `[a|b]` as the class of `a`, `|` and
    // `b`, exactly what the port compiles — so they stay accepted there, as
    // does an escape pair (`\\p` is an escaped backslash then a literal p),
    // inside a class or out.
    const classRules = parseDockerignore('logs/[a|b]/*.tmp\n');
    expect(classRules[0].pattern).toBe('logs/[a|b]/*.tmp');
    expect(dockerignoreMatches(classRules, 'logs/a/x.tmp')).toBe(true);
    expect(dockerignoreMatches(classRules, 'logs/b/x.tmp')).toBe(true);
    expect(dockerignoreMatches(classRules, 'logs/c/x.tmp')).toBe(false);
    expect(parseDockerignore('[a\\p]\n')[0].pattern).toBe('[a\\p]');
    expect(parseDockerignore('dir\\\\path\n')[0].pattern).toBe('dir\\\\path');
  });

  test('the RE2-only escape family is refused outside a class, the shared pairs accepted (#3297)', () => {
    // Outside a bracket expression an escape pair must mean the same thing
    // to the Go regexp the builder compiles and to this port. `\Q…\E` is
    // RE2 literal quoting, `\C` a RE2 one-byte match, `\a` a bell there and
    // a literal `a` here, `\s` and `\S` match Unicode spaces here and only
    // ASCII spaces there (RE2 compiles the pair, so the divergence is a
    // silently different matcher — inside a class too), `\c` and `\u` exist
    // only in JavaScript, `\8` is a backreference RE2 refuses, a lone `\7`
    // is a backreference attempt Go's regexp refuses the whole file on
    // (while this port compiles it as a legacy octal escape), a three-digit
    // `\4##`–`\7##` octal is U+0100–U+01FF in Go and a two-digit escape
    // plus a literal digit here (JS legacy octal caps at `\377`), `\x{…}`
    // the RE2-only brace hex, and `\g` stands for the identity escapes Go's
    // regexp refuses outright (a pattern Docker would reject the whole file
    // on). The shared pairs — control escapes, ASCII classes, `\b` word
    // boundary, `\x##` hex, `\0` alone, octal runs of two digits or of
    // three digits ≤ `\377`, punctuation, space and an escaped backslash —
    // stay accepted.
    for (const pattern of [
      'prefix\\Qa*b\\E',
      'byte\\C',
      'bell\\a',
      'space\\s',
      'negated\\S',
      'octal\\7',
      'wide\\400',
      'wide\\777',
      '[class\\s].txt',
      '[class\\S].txt',
      '[classOct\\600].txt',
      'ctrl\\cf',
      'uni\\u0041',
      'ref\\8',
      'hex\\x{41}',
      'idty\\g'
    ]) {
      expect(() => parseDockerignore(`${pattern}\n`)).toThrow('unported Docker pattern syntax');
    }
    const shared = parseDockerignore('my\\ name\\ d\\d\\w\\b\\x41\\041\\12\\0\\377\\-a\\\\b.txt\n');
    expect(shared[0].pattern).toBe('my\\ name\\ d\\d\\w\\b\\x41\\041\\12\\0\\377\\-a\\\\b.txt');
    // The octal runs the engines agree on work inside a class as well.
    expect(parseDockerignore('[a\\40].txt\n')[0].pattern).toBe('[a\\40].txt');
    // A shared pair carries its RE2 meaning through the port: `\d` in the
    // name rule `data\d.txt` is the digit class, not a literal `d`.
    const digits = rules('data\\d.txt\n');
    expect(dockerignoreMatches(digits, 'data1.txt')).toBe(true);
    expect(dockerignoreMatches(digits, 'dataA.txt')).toBe(false);
  });

  test('a build line behind a !reference tag refuses the parse (#3297)', () => {
    // GitLab's `!reference [.template, key]` reaches the yaml package as an
    // unresolved custom tag: the literal array with only a stderr warning —
    // never a throw. A build line carried behind it was invisible to the
    // coverage guard. Declaring the tag turns the parse into the loud
    // refusal, the same posture as the merge keys and extends chain.
    const yaml = [
      '.build-template:',
      '  script:',
      '    - docker buildx build -f Dockerfile.tpl .',
      'build:ref:',
      '  script: !reference [.build-template, script]',
      ''
    ].join('\n');
    expect(() => parseGitlabCiBuildContexts(yaml)).toThrow(/!reference/);
  });
});

describe('Dockerfile COPY source parsing', () => {
  test('collects context sources and skips --from stage copies', () => {
    const content = [
      'FROM node:22 AS builder',
      'COPY --chmod=755 app.js ./app.js',
      'COPY \\',
      '  src ./src',
      'COPY --from=builder /app/dist ./dist',
      'ADD https://example.invalid/file.txt /tmp/file.txt'
    ].join('\n');
    expect(parseDockerfileCopySources(content)).toEqual(['app.js', 'src']);
  });

  it('normalizes a trailing `/.` to the directory itself', () => {
    expect(parseDockerfileCopySources('COPY gov-chat-backend/. ./src\n')).toEqual(['gov-chat-backend']);
  });

  test('supports the JSON array form', () => {
    const content = ['COPY ["app.py", "requirements.txt", "./"]', 'COPY src/${FILE} /app/'].join('\n');
    expect(parseDockerfileCopySources(content)).toEqual(['app.py', 'requirements.txt', 'src/${FILE}']);
  });
});

describe('COPY source resolution against the tracked tree (#3295)', () => {
  const files = ['a.txt', 'src/index.js', 'src/lib/util.js', 'src/.hidden', 'docs/readme.md', 'docs/deep/x.md'];

  test('an exact token selects one file or the whole tracked subtree of a directory', () => {
    expect(resolveCopySourceSelection('a.txt', files)).toEqual(['a.txt']);
    expect(resolveCopySourceSelection('src', files)).toEqual(['src/index.js', 'src/lib/util.js', 'src/.hidden']);
    expect(resolveCopySourceSelection('docs/deep', files)).toEqual(['docs/deep/x.md']);
  });

  test('a wildcard token is expanded with the moby matcher, `.` selects everything', () => {
    expect(resolveCopySourceSelection('docs/*.md', files)).toEqual(['docs/readme.md']);
    expect(resolveCopySourceSelection('**/*.md', files)).toEqual(['docs/readme.md', 'docs/deep/x.md']);
    expect(resolveCopySourceSelection('src/**', files)).toEqual(['src/index.js', 'src/lib/util.js', 'src/.hidden']);
    expect(resolveCopySourceSelection('docs/**/*.md', files)).toEqual(['docs/readme.md', 'docs/deep/x.md']);
    expect(resolveCopySourceSelection('.', files)).toEqual(files);
    expect(resolveCopySourceSelection('absent/*', files)).toEqual([]);
  });
});

// Shared synthetic-repository scaffolding for the two findParityGaps
// describes below: one CI fixture, one git-scratch `run`. `untracked` files
// are written AFTER `git add -A`, so git reads them but the repository does
// not track them; `infoExclude` is appended to the repository's
// .git/info/exclude — an ignore source of the machine, not of the tree.
const ci = [
  'build:synthetic:',
  '  variables:',
  '    IMAGE_NAME: "synthetic"',
  '    CONTEXT: "."',
  '    DOCKERFILE: "Dockerfile"',
  '  script:',
  '    - "true"',
  ''
].join('\n');
const run = (files, untracked = {}, infoExclude) =>
  withTree('dockerignore-parity-', files, (root) => {
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['add', '-A'], { cwd: root });
    for (const [name, content] of Object.entries(untracked)) {
      fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      fs.writeFileSync(path.join(root, name), content);
    }
    if (infoExclude !== undefined) {
      fs.appendFileSync(path.join(root, '.git/info/exclude'), infoExclude);
    }
    return findParityGaps(root);
  });

describe('the reverse parity check reports COPY inputs the .dockerignore empties (#3295)', () => {
  test('an exact COPY source fully excluded by the .dockerignore is a gap', () => {
    const report = run({
      '.gitignore': '',
      '.gitlab-ci.yml': ci,
      Dockerfile: 'FROM node:22\nCOPY secret.env /app/\n',
      'secret.env': 'K=v\n',
      '.dockerignore': '**/secret.env\n'
    });
    expect(report.gaps).toEqual([
      expect.objectContaining({
        job: 'build:synthetic',
        copySource: 'secret.env',
        selected: 1,
        dockerignore: '.dockerignore',
        reason:
          'the COPY/ADD source "secret.env" resolves to nothing: every file it selects is excluded by .dockerignore'
      })
    ]);
    expect(report.copySourcesChecked).toBe(1);
  });

  test('a glob whose every match is excluded is a gap (the silent empty copy)', () => {
    const report = run({
      '.gitignore': '',
      '.gitlab-ci.yml': ci,
      Dockerfile: 'FROM node:22\nCOPY docs/*.md /app/\n',
      'docs/a.md': 'a\n',
      'docs/b.md': 'b\n',
      '.dockerignore': '**/*.md\n'
    });
    expect(report.gaps).toHaveLength(1);
    expect(report.gaps[0]).toMatchObject({ copySource: 'docs/*.md', selected: 2 });
  });

  test('a directory source with one surviving file is not a gap — files are judged, not patterns', () => {
    // `**/.*` is the over-broad rule of components/.dockerignore: it must not
    // empty a source that carries plain files beside hidden ones.
    const report = run({
      '.gitignore': '',
      '.gitlab-ci.yml': ci,
      Dockerfile: 'FROM node:22\nCOPY shared/lib /app/lib\n',
      'shared/lib/index.js': 'module.exports = {};\n',
      'shared/lib/.eslintrc.json': '{}\n',
      '.dockerignore': '**/.*\n'
    });
    expect(report.gaps).toEqual([]);
    expect(report.copySourcesChecked).toBe(1);
  });

  test('a directory source whose tracked files are all hidden IS a gap', () => {
    const report = run({
      '.gitignore': '',
      '.gitlab-ci.yml': ci,
      Dockerfile: 'FROM node:22\nCOPY shared/hidden /app/hidden\n',
      'shared/hidden/.a': 'a\n',
      'shared/hidden/.b': 'b\n',
      '.dockerignore': '**/.*\n'
    });
    expect(report.gaps).toHaveLength(1);
    expect(report.gaps[0]).toMatchObject({ copySource: 'shared/hidden', selected: 2 });
  });

  test('a source with surviving files is not a gap; only fully-excluded ones are', () => {
    const report = run({
      '.gitignore': '',
      '.gitlab-ci.yml': ci,
      Dockerfile: 'FROM node:22\nCOPY src /app/src\n',
      'src/keep.js': 'x\n',
      'src/drop.log': 'x\n',
      '.dockerignore': '**/*.log\n'
    });
    expect(report.gaps).toEqual([]);
    expect(report.copySourcesChecked).toBe(1);
  });

  test('an ARG-substituted token is skipped, even when a tracked file bears its literal name', () => {
    // Without the `${` skip the token would resolve to the tracked file named
    // `src/${FILE}` and the exclusion would be reported against a source the
    // Dockerfile never really names.
    const report = run({
      '.gitignore': '',
      '.gitlab-ci.yml': ci,
      Dockerfile: 'FROM node:22\nCOPY src/${FILE} /app/\n',
      'src/${FILE}': 'x\n',
      '.dockerignore': '**/*.json\nsrc/**\n'
    });
    expect(report.gaps).toEqual([]);
    expect(report.copySourcesChecked).toBe(0);
  });

  test('a source selecting nothing tracked, and an untracked Dockerfile, are not judged', () => {
    // A source selecting nothing tracked breaks the CI build loudly at COPY
    // time (the checkout has no such file) whatever the ignore file says; a
    // Dockerfile the repository does not track never runs in CI at all.
    const report = run(
      {
        '.gitignore': '',
        '.gitlab-ci.yml': ci,
        Dockerfile: 'FROM node:22\nCOPY absent.txt /app/\n',
        'present.txt': 'x\n',
        '.dockerignore': '**/absent.txt\n'
      },
      { Dockerfile2: 'FROM node:22\nCOPY present.txt /app/\n' }
    );
    expect(report.gaps).toEqual([]);
    expect(report.copySourcesChecked).toBe(0);
  });

  test('a wildcard matching a directory selects the subtree — files are judged, not the token', () => {
    // `COPY src/* /app/` copies the matched `src/lib` DIRECTORY with its
    // whole contents, so the direct files of src/ being all excluded does
    // not empty the copy while src/lib carries a surviving file.
    const report = run({
      '.gitignore': '',
      '.gitlab-ci.yml': ci,
      Dockerfile: 'FROM node:22\nCOPY src/* /app/\n',
      'src/index.js': 'x\n',
      'src/.hidden': 'x\n',
      'src/lib/util.js': 'x\n',
      '.dockerignore': '**/index.js\n**/.*\n'
    });
    expect(report.gaps).toEqual([]);
    expect(report.copySourcesChecked).toBe(1);
  });

  test('a wildcard whose direct and subtree matches are all excluded is a gap', () => {
    const report = run({
      '.gitignore': '',
      '.gitlab-ci.yml': ci,
      Dockerfile: 'FROM node:22\nCOPY src/* /app/\n',
      'src/index.js': 'x\n',
      'src/lib/util.js': 'x\n',
      '.dockerignore': '**/*.js\n'
    });
    expect(report.gaps).toHaveLength(1);
    expect(report.gaps[0]).toMatchObject({ copySource: 'src/*', selected: 2 });
  });

  test('dot segments in a token are cleaned before matching', () => {
    // `shared/lib/./index.js` and `shared/lib/index.js` name the same file;
    // an uncleaned token resolves to nothing tracked and the gap escapes.
    const report = run({
      '.gitignore': '',
      '.gitlab-ci.yml': ci,
      Dockerfile: 'FROM node:22\nCOPY shared/lib/./index.js /app/\n',
      'shared/lib/index.js': 'x\n',
      '.dockerignore': '**/index.js\n'
    });
    expect(report.gaps).toHaveLength(1);
    expect(report.gaps[0]).toMatchObject({ copySource: 'shared/lib/./index.js', selected: 1 });
  });

  test('a source with syntax the port cannot mirror is skipped, not a gate crash', () => {
    // `{` in a wildcard source: moby hands it to RE2 raw, the port refuses
    // it by name — the source is not judgeable here, so it is skipped
    // instead of crashing the whole gate on the full-repo run.
    const report = run({
      '.gitignore': '',
      '.gitlab-ci.yml': ci,
      Dockerfile: 'FROM node:22\nCOPY docs/{a}*.md /app/\n',
      'docs/{a}x.md': 'x\n',
      '.dockerignore': '**/*.md\n'
    });
    expect(report.gaps).toEqual([]);
    expect(report.copySourcesChecked).toBe(0);
    expect(report.copySourcesSeen).toBe(1);
  });

  test('a malformed JSON-array COPY is skipped, not judged', () => {
    // The builder does not name the sources of a malformed JSON array — it
    // word-splits or refuses the instruction, and the CI build fails loudly
    // at COPY time either way. No tokens are manufactured for it (an early
    // fix comma-split the text and judged sources the builder never saw).
    const report = run({
      '.gitignore': '',
      '.gitlab-ci.yml': ci,
      Dockerfile: 'FROM node:22\nCOPY ["a.env", "b.env" "/dest/"]\nCOPY b.env /app/\n',
      'a.env': 'x\n',
      'b.env': 'x\n',
      '.dockerignore': '**/a.env\n'
    });
    expect(report.gaps).toEqual([]);
    expect(report.copySourcesSeen).toBe(1);
    expect(report.copySourcesChecked).toBe(1);
  });
});

describe('CI build context parsing', () => {
  test('derives one entry per job declaring CONTEXT and DOCKERFILE', () => {
    const yaml = [
      '.build_template: &build_template',
      '  stage: build',
      'build:alpha:',
      '  <<: *build_template',
      '  variables:',
      '    IMAGE_NAME: "alpha"',
      '    CONTEXT: "components/alpha/"',
      '    DOCKERFILE: "components/alpha/Dockerfile"',
      '  rules:',
      '    - if: $CI_COMMIT_TAG',
      'build:beta:',
      '  <<: *build_template',
      '  variables:',
      '    IMAGE_NAME: "beta"',
      '    CONTEXT: "."',
      "    DOCKERFILE: 'Dockerfile.beta'",
      'scan:alpha:',
      '  variables:',
      '    IMAGE_NAME: "alpha"',
      // The nested block comes AFTER the job-level one: a parser that reads
      // any `variables:` mapping would take these values as the job's.
      'build:gamma:',
      '  variables:',
      '    IMAGE_NAME: "gamma"',
      '    CONTEXT: "contexts/gamma/"',
      '    DOCKERFILE: "contexts/gamma/Dockerfile"',
      '  some:',
      '    variables:',
      '      CONTEXT: "wrong/"',
      '      DOCKERFILE: "WrongDockerfile"'
    ].join('\n');
    expect(parseGitlabCiBuildContexts(yaml)).toEqual([
      {
        name: 'build:alpha',
        imageName: 'alpha',
        context: 'components/alpha/',
        dockerfile: 'components/alpha/Dockerfile'
      },
      {
        name: 'build:beta',
        imageName: 'beta',
        context: '.',
        dockerfile: 'Dockerfile.beta'
      },
      {
        name: 'build:gamma',
        imageName: 'gamma',
        context: 'contexts/gamma/',
        dockerfile: 'contexts/gamma/Dockerfile'
      }
    ]);
  });

  test('a quoted value keeps a ` #` inside it, an unquoted one ends there', () => {
    const yaml = [
      'build:quoted:',
      '  variables:',
      '    CONTEXT: "dir #1/"',
      "    DOCKERFILE: 'build #2/Dockerfile'",
      '    IMAGE_NAME: plain # comment'
    ].join('\n');
    expect(parseGitlabCiBuildContexts(yaml)).toEqual([
      {
        name: 'build:quoted',
        imageName: 'plain',
        context: 'dir #1/',
        dockerfile: 'build #2/Dockerfile'
      }
    ]);
  });

  test('a job whose CONTEXT arrives through a YAML merge key is discovered (#3250)', () => {
    // The literal-line reader this replaces saw only the variables a job
    // declared in its own block; `<<: *anchor` carried ones were invisible,
    // and so was the discovery pin that counted literal `CONTEXT:` lines.
    const yaml = [
      '.template: &template',
      '  variables:',
      '    IMAGE_NAME: "anchored"',
      '    CONTEXT: "."',
      '    DOCKERFILE: "Dockerfile"',
      'build:anchored:',
      '  <<: *template',
      '  script:',
      '    - "true"',
      ''
    ].join('\n');
    expect(parseGitlabCiBuildContexts(yaml)).toEqual([
      {
        name: 'build:anchored',
        imageName: 'anchored',
        context: '.',
        dockerfile: 'Dockerfile'
      }
    ]);
  });
});

describe('findParityGaps reports real gaps on a synthetic repository', () => {
  test('a build context with no .dockerignore is a gap', () => {
    const report = run({
      '.gitignore': 'secret.txt\n',
      '.gitlab-ci.yml': ci
    });
    expect(report.gaps).toEqual([
      expect.objectContaining({ reason: 'the build context has no tracked .dockerignore' })
    ]);
  });

  test('a job that runs docker build without CONTEXT/DOCKERFILE is a gap (#3250)', () => {
    // The coverage guard: every job whose resolved script runs a docker
    // build must be one the discovery found. A build job whose CONTEXT and
    // DOCKERFILE ride in through a branch the YAML merge cannot resolve (a
    // `parallel:matrix` dimension) would otherwise build an image the gate
    // never judged.
    const report = run({
      '.gitignore': '',
      '.gitlab-ci.yml': [
        'build:no-context:',
        '  script:',
        '    - docker buildx build -f Dockerfile.whatever .',
        ''
      ].join('\n')
    });
    expect(report.gaps).toEqual([
      expect.objectContaining({
        job: 'build:no-context',
        reason: 'the job runs a docker build but the gate discovered no CONTEXT/DOCKERFILE for it'
      })
    ]);
  });

  test('build lines in before_script and through an extends chain are judged (#3250)', () => {
    // GitLab resolves `extends:` on its own side — the yaml package only
    // resolves `<<:` — so a job that inherits its build lines from a hidden
    // template through extends (string or array form), or runs them in
    // before_script, must still be judged by the coverage guard. A parent
    // name with no matching key is skipped, not a crash.
    const report = run({
      '.gitignore': '',
      '.gitlab-ci.yml': [
        '.build-template:',
        '  before_script:',
        '    - echo preparing',
        '  script:',
        '    - docker buildx build -f Dockerfile.tpl .',
        'build:extends:',
        '  extends: .build-template',
        'build:extends-array:',
        '  extends:',
        '    - .build-template',
        '  variables:',
        '    IMAGE_NAME: inherited',
        'build:before:',
        '  before_script:',
        '    - docker build -t x .',
        'build:missing-parent:',
        '  extends: .does-not-exist',
        '  script:',
        '    - echo no build line here',
        ''
      ].join('\n')
    });
    expect(report.gaps.map((gap) => gap.job).sort()).toEqual(['build:before', 'build:extends', 'build:extends-array']);
    expect(report.gaps.every((gap) => gap.reason.includes('no CONTEXT/DOCKERFILE'))).toBe(true);
  });

  test('a build line behind a !reference tag refuses the whole CI file (#3297)', () => {
    // The guard and the discovery share the one document, so the loud
    // refusal at parse time covers both consumers: no job is judged against
    // a script it does not run.
    const report = () =>
      run({
        '.gitignore': '',
        '.gitlab-ci.yml': [
          '.build-template:',
          '  script:',
          '    - docker buildx build -f Dockerfile.tpl .',
          'build:ref:',
          '  script: !reference [.build-template, script]',
          ''
        ].join('\n')
      });
    expect(report).toThrow(/!reference/);
  });

  test('build lines in the default: block are judged (#3297)', () => {
    // `default: before_script:` runs in every job at GitLab runtime, so a
    // docker build line there makes every concrete job a build job — read
    // over-inclusively, like the extends chain, so a job the discovery
    // never saw cannot hide its build behind the block. The block itself is
    // configuration, never reported as a "job". The repository carries no
    // default block today; this keeps the latent hole closed.
    const report = run({
      '.gitignore': '',
      '.gitlab-ci.yml': [
        'default:',
        '  before_script:',
        '    - docker build -t x .',
        'build:uses-default:',
        '  script:',
        '    - echo only this',
        'build:plain:',
        '  script:',
        '    - echo no build line anywhere',
        ''
      ].join('\n')
    });
    expect(report.gaps.map((gap) => gap.job).sort()).toEqual(['build:plain', 'build:uses-default']);
    expect(report.gaps.every((gap) => gap.reason.includes('no CONTEXT/DOCKERFILE'))).toBe(true);
  });

  test('an untracked .dockerignore is not the file the build reads', () => {
    // It exists in this working tree only. CI checks out the tracked files,
    // where the context has no .dockerignore at all.
    const report = run({ '.gitignore': 'secret.txt\n', '.gitlab-ci.yml': ci }, { '.dockerignore': '**/secret.txt\n' });
    expect(report.gaps).toEqual([
      expect.objectContaining({ reason: 'the build context has no tracked .dockerignore' })
    ]);
  });

  test('a git-ignored name missing from .dockerignore is a gap', () => {
    const report = run({
      '.gitignore': 'secret.txt\n',
      '.dockerignore': '**/other\n',
      '.gitlab-ci.yml': ci
    });
    expect(report.gaps.map((gap) => gap.path).sort()).toEqual([
      'deep/nested/secret.txt',
      'nested/secret.txt',
      'secret.txt'
    ]);
    expect(report.gaps.every((gap) => gap.dockerignore === '.dockerignore')).toBe(true);
  });

  test('a covering rule clears the gap', () => {
    const report = run({
      '.gitignore': 'secret.txt\n',
      '.dockerignore': '**/secret.txt\n',
      '.gitlab-ci.yml': ci
    });
    expect(report.gaps).toEqual([]);
    expect(report.candidatesChecked).toBeGreaterThan(0);
  });

  test('a .dockerignore that matches only one sampled name is still a gap', () => {
    const report = run({
      '.gitignore': 'secret-*.txt\n',
      '.dockerignore': '**/secret-x.txt\n',
      '.gitlab-ci.yml': ci
    });
    expect(report.gaps.map((gap) => gap.path)).toContain('secret-yy.txt');
    expect(report.gaps.map((gap) => gap.path)).toContain('nested/secret-yy.txt');
  });

  test('a path rule is checked for every sampled name', () => {
    const report = run({
      '.gitignore': 'data/*.bin\n',
      '.dockerignore': 'data/x.bin\n',
      '.gitlab-ci.yml': ci
    });
    expect(report.gaps.map((gap) => gap.path)).toEqual(['data/yy.bin']);
  });

  test('negated character classes and escaped wildcards still yield probes git confirms', () => {
    const report = run({
      '.gitignore': '[!a-z].txt\n\\*.log\n',
      '.dockerignore': '**/other\n',
      '.gitlab-ci.yml': ci
    });
    expect(report.uncoveredProbes).toEqual([]);
    const paths = report.gaps.map((gap) => gap.path);
    expect(paths).toContain('0.txt');
    expect(paths).toContain('1.txt');
    expect(paths).toContain('*.log');
  });

  test('leading whitespace in a rule is part of the pattern, as git reads it', () => {
    const report = run({
      '.gitignore': '  secret.txt\n',
      '.dockerignore': '**/other\n',
      '.gitlab-ci.yml': ci
    });
    expect(report.uncoveredProbes).toEqual([]);
    expect(report.gaps.map((gap) => gap.path)).toContain('  secret.txt');
  });

  test('a name rule is checked at more than two depths', () => {
    const report = run({
      '.gitignore': 'secret.txt\n',
      '.dockerignore': 'secret.txt\nnested/secret.txt\n',
      '.gitlab-ci.yml': ci
    });
    expect(report.gaps.map((gap) => gap.path)).toEqual(['deep/nested/secret.txt']);
  });

  test('a non-ASCII ignored path is read back unquoted (NUL-delimited git output)', () => {
    const report = run({
      '.gitignore': 'secret-é.txt\n',
      '.dockerignore': '**/other\n',
      '.gitlab-ci.yml': ci
    });
    expect(report.gaps.map((gap) => gap.path).sort()).toEqual([
      'deep/nested/secret-é.txt',
      'nested/secret-é.txt',
      'secret-é.txt'
    ]);
  });

  test('an untracked .gitignore is not consulted: the tracked rule judges its paths', () => {
    // In the working tree git names the deeper, untracked `nested/.gitignore`
    // as the deciding file for `nested/secret.txt`. It is not one of the
    // repository's rules, so the root rule holds for that path too, and the
    // `**/` prefix the .dockerignore lacks is reported.
    const report = run(
      {
        '.gitignore': 'secret.txt\n',
        '.dockerignore': 'secret.txt\n',
        '.gitlab-ci.yml': ci
      },
      { 'nested/.gitignore': 'secret.txt\n' }
    );
    expect(report.gaps.map((gap) => gap.path).sort()).toEqual(['deep/nested/secret.txt', 'nested/secret.txt']);
    expect(report.gaps.map((gap) => gap.gitignore).sort()).toEqual(['.gitignore', '.gitignore']);
    expect(report.uncoveredProbes).toEqual([]);
  });

  test('a machine-local ignore file cannot confirm a probe the tracked rules do not', () => {
    // The samples the gate derives from the class rule (`[].txt`, `:].txt`)
    // are not names the rule ignores, so git does not confirm them and the
    // vacuity guard reports both probes. `.git/info/exclude` ignores both
    // here and must change no answer of the gate. A global excludes file is
    // the same kind of source; Jest hands the test a copy of `process`, so a
    // test cannot reach the environment its children inherit to place one.
    const files = {
      '.gitignore': '[[:digit:]].txt\n',
      '.dockerignore': '**/other\n',
      '.gitlab-ci.yml': ci
    };
    const clean = run(files);
    expect(clean.uncoveredProbes.map((probe) => probe.path).sort()).toEqual([':].txt', '[].txt']);
    expect(run(files, {}, '*].txt\n')).toEqual(clean);
  });
});

describe('the repository build contexts match the ignore rules', () => {
  const report = findParityGaps(ROOT);

  // Pinned exactly: a new build job must be added here (and get a
  // .dockerignore) rather than silently escaping the gate.
  const EXPECTED_JOB_NAMES = [
    'build:agent-service',
    'build:agent-service-deep-agents',
    'build:agent-service-pydantic',
    'build:backend',
    'build:chatqna-server',
    'build:dataprep-arango',
    'build:db-migrations',
    'build:document-repository',
    'build:embedding',
    'build:frontend',
    'build:keycloak-config',
    'build:kong-config',
    'build:mock-scheduler',
    'build:nginx',
    'build:okf-server',
    'build:pii-service',
    'build:postgres-init',
    'build:ragas-service',
    'build:reranker',
    'build:retrieval-service',
    'build:retriever-arango',
    'build:tempo-proxy',
    'build:textgen'
  ];

  test('every CI-created image is discovered', () => {
    // Pinned by name: a new build job must be added to EXPECTED_JOB_NAMES
    // above (and get a .dockerignore) rather than silently escaping the
    // gate. The list equality is the discovery pin — the YAML reader with
    // merge keys sees anchor-carried variables, so a job the list does not
    // name is a discovery change, and a job whose CONTEXT rides in through
    // a branch the merge cannot resolve is caught by the build-line
    // coverage guard (it surfaces as a gap with its own reason, asserted
    // empty in the gaps test below).
    expect(report.jobs.map((job) => job.name).sort()).toEqual(EXPECTED_JOB_NAMES);
    const contexts = new Set(report.jobs.map((job) => job.context));
    expect(contexts).toContain('components/');
    expect(contexts).toContain('components/gov-chat-frontend/');
    expect(contexts).toContain('.');
  });

  test('no git-ignored path enters a build context', () => {
    expect(report.gaps).toEqual([]);
  });

  test('the reverse check judges the COPY inputs, and is not vacuous (#3295)', () => {
    // A vacuity guard for the #3295 direction: a parser that stopped reading
    // COPY/ADD sources would make the reverse check compare nothing and pass
    // green. Every build job's Dockerfile carries several sources (measured
    // 172 parsed across the 23 jobs when the check was introduced; the seen
    // count judges vacuity because the evaluated count excludes the sources
    // legitimately skipped — ARG-substituted, unportable, empty-selection).
    expect(report.copySourcesSeen).toBeGreaterThan(100);
    // The repo-scale guard on the evaluated count stays: a regression that
    // made every selection collapse to empty (checked = 0) must not pass
    // under the seen pin alone (measured 169 evaluated on the repo today).
    expect(report.copySourcesChecked).toBeGreaterThan(100);
  });

  test('the parity check is not vacuous', () => {
    // Every positive rule of every tracked .gitignore has a probe, and git
    // confirms every probe as ignored. The rules are read from the files as
    // git reads them, so an unrelated .gitignore edit keeps this green,
    // while a file or rule the validator stops reading is named here.
    const probed = new Set(report.probes.map((probe) => `${probe.base}\0${probe.pattern}`));
    const files = trackedFiles().filter((file) => path.posix.basename(file) === '.gitignore');
    let positiveRules = 0;
    const unprobed = [];
    for (const file of files) {
      const base = path.posix.dirname(file);
      for (const raw of fs.readFileSync(path.join(ROOT, file), 'utf8').split('\n')) {
        // A comment only in column 1; trailing unescaped spaces dropped.
        const line = raw.replace(/(?<!\\)[ \r]+$/, '');
        if (!line || line.startsWith('#') || line.startsWith('!')) continue;
        // A pattern made only of slashes and `**` matches nothing to probe.
        const rest = line
          .replace(/\/+$/, '')
          .replace(/^\/+/, '')
          .replace(/^\*\*\//, '');
        if (rest === '') continue;
        positiveRules += 1;
        const rule = line.replace(/^\\([#!])/, '$1');
        if (!probed.has(`${base === '.' ? '' : base}\0${rule}`)) unprobed.push(`${file}: ${line}`);
      }
    }
    expect(positiveRules).toBeGreaterThan(400);
    expect(unprobed).toEqual([]);
    expect(report.uncoveredProbes).toEqual([]);
    expect(report.candidatesChecked).toBeGreaterThanOrEqual(report.probes.length);
  });

  test('config:validate runs when a Dockerfile or an ignore file changes', () => {
    const changes = parseGitlabCiJobChanges(CI_FILE, ['config:validate']).get('config:validate');
    for (const trigger of ['**/Dockerfile*', '**/.dockerignore', '.gitignore', '**/.gitignore', '.gitlab-ci.yml']) {
      expect(changes).toContain(trigger);
    }
  });
});

describe('the name-rule parity block is identical across .dockerignore files (#3250)', () => {
  test('every file carrying the block carries the same rule list', () => {
    // The parity block (the `# Name-rule parity` comment through its rule
    // list, ended structurally at the first blank line after the marker)
    // is duplicated in every tracked .dockerignore; two files carry
    // `**/google-credentials*.json` before the block instead of inside it,
    // and the root context appends its own sections after the blank line.
    // What must not drift is the rule list itself: each file's block is
    // written by copy, so a rule edited in one copy and not the others
    // silently narrowed one build context's parity. The blank line is the
    // boundary on purpose — a rule appended after `**/certs` but before it
    // is inside the block and must be caught, which a sentinel anchored on
    // `**/certs` would miss. Rules are read with parseDockerignore (the
    // parser under test, so the comparison cannot disagree with what
    // Docker reads); only `**/` patterns are compared, minus the
    // credentials glob (its own gate — credentials-ignore-parity — pins
    // where it sits).
    const files = trackedFiles().filter((file) => file.endsWith('.dockerignore'));
    const blocks = [];
    for (const file of files) {
      const content = fs.readFileSync(path.join(ROOT, file), 'utf8');
      const start = content.indexOf('# Name-rule parity');
      if (start === -1) continue;
      const blockEnd = content.indexOf('\n\n', start);
      const blockText = blockEnd === -1 ? content.slice(start) : content.slice(start, blockEnd);
      blocks.push({
        file,
        rules: parseDockerignore(blockText)
          .map((rule) => rule.pattern)
          .filter((pattern) => pattern.startsWith('**/') && pattern !== '**/google-credentials*.json')
      });
    }
    // Every tracked .dockerignore carries the block: a new context file
    // that omits it names itself here.
    expect(blocks.map((block) => block.file)).toEqual(files);
    const [first, ...rest] = blocks;
    // Vacuity guard: the block carries ~45 rules; a parser change that
    // stopped reading the block would make every file compare equal to
    // every other at zero rules, a green test over no comparison.
    expect(first.rules.length).toBeGreaterThan(40);
    for (const block of rest) {
      expect(block.rules).toEqual(first.rules);
    }
  });
});
