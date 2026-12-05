#!/usr/bin/env node
// Builds the `public` branch: the tree of a source branch (default master) minus the files that stay
// private, as one new commit on top of the previous public one (the first is a root commit, or sits on --onto, so none of
// the private history goes with it). Touches no working tree, index or other branch; pushing is a
// separate, deliberate step:  git push <remote> public:main
//
// Usage: node scripts/publish-public.mjs [-m "message"] [--from <branch>] [--onto <commit>]
//   --onto: for the first public commit, a commit to build on (e.g. the repository's own first commit on GitHub)
// The public commits are signed with git config cee.publicName / cee.publicEmail when set (e.g. GitHub's
// no-reply address), so this repository's own author line never goes public.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Kept out of the public repository (owner, 2026-12-05).
export const PRIVATE_PATHS = ['CLAUDE.md', 'reference', 'docs/setup-notes.md', 'docs/spec.md'];
const BRANCH = 'refs/heads/public';

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const from = opt('--from') ?? 'master';
const onto = opt('--onto');

const dir = mkdtempSync(join(tmpdir(), 'cee-public-'));
const env = { ...process.env, GIT_INDEX_FILE: join(dir, 'index') };
const git = (a, e = process.env) => execFileSync('git', a, { env: e, encoding: 'utf8' }).trim();
const tryGit = (a) => { try { return git(a); } catch { return ''; } };

try {
  const src = git(['rev-parse', '--verify', `${from}^{commit}`]);
  git(['read-tree', src], env);
  git(['rm', '--cached', '-r', '--quiet', '--ignore-unmatch', '--', ...PRIVATE_PATHS], env);
  const tree = git(['write-tree'], env);
  const parent = tryGit(['rev-parse', '--verify', '-q', BRANCH]) || (onto ? git(['rev-parse', '--verify', `${onto}^{commit}`]) : '');
  const name = tryGit(['config', 'cee.publicName']);
  const email = tryGit(['config', 'cee.publicEmail']);
  const who = { ...process.env, ...(name ? { GIT_AUTHOR_NAME: name, GIT_COMMITTER_NAME: name } : {}),
    ...(email ? { GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_EMAIL: email } : {}) };
  if (parent && git(['rev-parse', `${parent}^{tree}`]) === tree) {
    console.log(`public is already up to date with ${from} (${src.slice(0, 7)})`);
    process.exit(0);
  }
  const first = !tryGit(['rev-parse', '--verify', '-q', BRANCH]);
  const msg = opt('-m') ?? (first ? 'CEE: first public release' : `Update from ${from} ${src.slice(0, 7)}`);
  const commit = git(['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', msg], who);
  git(['update-ref', BRANCH, commit, ...(parent && !first ? [parent] : [])]);
  const files = git(['ls-tree', '-r', '--name-only', commit]).split('\n').length;
  console.log(`public → ${commit.slice(0, 7)} (${files} files, from ${from} ${src.slice(0, 7)}; left out: ${PRIVATE_PATHS.join(', ')})`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
