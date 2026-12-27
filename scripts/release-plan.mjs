// What the release workflow should release next: the newest commit of main that passed its checks and changes something
// people install. Prints `sha=`, `version=` and `previous=` lines for $GITHUB_OUTPUT, or says on stderr why there is nothing.
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

/** The checks main's branch rules require; a release needs both on main's own commit. */
export const CHECKS = ['ci-ok', 'xray'];
/** A change to these alone reaches nobody who installs flow-review, so it waits for the next release. */
export const NOT_SHIPPED = ['.agents', '.github', 'test', 'docs', 'AGENTS.md', 'CONTRIBUTING.md', 'README.md', 'upstream-sources.lock.json', 'scripts/release-plan.mjs'];

const parse = (v) => /^v?(\d+)\.(\d+)\.(\d+)$/.exec(v)?.slice(1).map(Number);
const newer = (a, b) => { const i = a.findIndex((n, k) => n !== b[k]); return i >= 0 && a[i] > b[i]; };

/** The next patch after the newest release, or package.json's version when somebody raised it past that. */
export function nextVersion(latestTag, packageVersion) {
  const latest = parse(latestTag);
  const asked = parse(packageVersion);
  return (newer(asked, latest) ? asked : [latest[0], latest[1], latest[2] + 1]).join('.');
}

/** `git(...args)` returns a command's output; `passed(sha)` says whether every one of CHECKS passed on that commit. */
export async function plan({ git, passed, main = 'origin/main' }) {
  const previous = git('tag', '--list', 'v*').split('\n').filter(parse).sort((a, b) => (newer(parse(a), parse(b)) ? -1 : 1))[0];
  if (!previous) throw new Error('no release tag (v1.2.3) to count from');
  // A release's tag is one commit off main (its version), so what it released is where the two part.
  const released = git('merge-base', previous, main);
  const workflows = git('rev-parse', `${main}:.github/workflows`);
  for (const sha of git('rev-list', '--first-parent', `${released}..${main}`).split('\n').filter(Boolean)) {
    if (!git('diff', '--name-only', released, sha, '--', '.', ...NOT_SHIPPED.map((p) => `:(exclude)${p}`))) {
      // main is back to what was released (a revert, say), so nothing older is wanted either.
      if (await passed(sha)) break;
      continue;
    }
    // GitHub refuses a workflow's push of a commit whose workflow files no branch has.
    if (git('rev-parse', `${sha}:.github/workflows`) !== workflows) return { why: `main's workflow files changed after ${sha}; the commit that changed them is next, once its checks pass` };
    if (await passed(sha)) return { sha, previous, version: nextVersion(previous, JSON.parse(git('show', `${sha}:package.json`)).version) };
  }
  return { why: `nothing people install has changed since ${previous} on a commit whose checks (${CHECKS.join(', ')}) passed` };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8' }).trim();
  const passed = (sha) => CHECKS.every((name) => {
    const runs = JSON.parse(run('gh', ['api', `repos/${process.env.GITHUB_REPOSITORY}/commits/${sha}/check-runs?check_name=${name}&filter=latest`])).check_runs;
    return runs.sort((a, b) => b.id - a.id)[0]?.conclusion === 'success';
  });
  const { why, ...next } = await plan({ git: (...args) => run('git', args), passed });
  if (why) console.error(`Nothing to release: ${why}.`);
  else for (const [k, v] of Object.entries(next)) console.log(`${k}=${v}`);
}
