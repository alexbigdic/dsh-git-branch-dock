/**
 * Host half of the git-branch dock: a tiny JSON API over the local working
 * copy, mounted on the Web carrier so the browser half never touches git.
 *
 * Verbs, all POST and all scoped to a registered workspace:
 * - `/git-branch/state`  reads the repository snapshot (current branch, ahead/
 *   behind, tracked/untracked change counts, unfinished operation, previous
 *   branch, local branches and remote-tracking branches with commit times);
 * - `/git-branch/scan`   lists the git repositories nested up to two levels
 *   below a workspace directory, each with a compact status summary, so the
 *   dock can show several repositories side by side;
 * - `/git-branch/switch` checks out one existing local branch or creates one
 *   (optionally from a local or remote-tracking start point) and answers with
 *   the fresh snapshot;
 * - `/git-branch/fetch`  runs one explicit `git fetch --prune` behind the same
 *   per-repository lock and answers with the fresh snapshot. Nothing fetches
 *   automatically.
 * - `/git-branch/push`   runs one explicit `git push` (or `--force-with-lease`
 *   after a confirmed second step) for the current branch's upstream, behind
 *   the same per-repository lock. Nothing pushes automatically.
 * - `/git-branch/pull`   integrates the upstream with `git pull`: fast-forward
 *   only by default, or an explicitly requested merge/rebase. Nothing pulls
 *   automatically.
 * - `/git-branch/rename` renames one local branch (`git branch -m`);
 * - `/git-branch/delete` deletes one fully merged local branch (`git branch -d`).
 *
 * The routes follow the host plugin conventions: loopback trust fence, POST +
 * JSON content type, a bounded request body, and `{ ok, value }` /
 * `{ ok: false, error }` envelopes.
 *
 * @module dsh-git-branch-dock
 */

import { execFile } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { readdir, realpath } from 'node:fs/promises'
import { basename, join, resolve as resolvePath, sep } from 'node:path'
import Schema from '@deepseek-ai/schemastery'

/** Plugin identity used by the cordis loader and logs. */
export const name = 'git-branch-dock'

/** Host services this plugin cannot work without. */
export const inject = ['webServer', 'workspaceRegistry']

/** Named route prefix owning every verb below. */
const ROUTE = '/git-branch'

const GIT_TIMEOUT_MS = 15_000
const FETCH_TIMEOUT_MS = 60_000
const PUSH_TIMEOUT_MS = 60_000
const GIT_MAX_BUFFER = 4 * 1024 * 1024
const MAX_BODY_BYTES = 64 * 1024
const MAX_BRANCHES = 500
const MAX_REMOTES = 500
const MAX_SCAN_DEPTH = 2
const MAX_SCAN_REPOS = 12

/** Directory names never descended into while looking for nested repositories. */
const SCAN_SKIP_DIRS = new Set(['node_modules'])

/**
 * Plugin configuration. `activeClass` and `staleMs` are volatile, so the host
 * also projects them to the browser half through the synced client config.
 */
export const Config = Schema.object({
  activeClass: Schema.string()
    .default('gbd-row-active')
    .description('CSS class added to the current-branch row in the popover')
    .volatile(),
  staleMs: Schema.number()
    .min(0)
    .max(600_000)
    .default(5000)
    .description('Minimum interval between focus-triggered state refreshes')
    .volatile(),
  maxBranches: Schema.number()
    .min(1)
    .max(5000)
    .default(MAX_BRANCHES)
    .description('Maximum number of local branches listed'),
  maxRemotes: Schema.number()
    .min(1)
    .max(5000)
    .default(MAX_REMOTES)
    .description('Maximum number of remote-tracking branches listed'),
  scanDepth: Schema.number()
    .min(0)
    .max(4)
    .default(MAX_SCAN_DEPTH)
    .description('Directory levels below the workspace searched for nested git repositories'),
  scanRepos: Schema.number()
    .min(1)
    .max(64)
    .default(MAX_SCAN_REPOS)
    .description('Maximum nested repositories listed beside the Session repository'),
  protectedBranches: Schema.array(Schema.string())
    .default(['main', 'master'])
    .description('Branch names that may never be force-deleted'),
})

/**
 * Child environment for every git invocation. `LC_ALL=C` keeps git's prose
 * stable for classification, and the remaining flags keep a read-only status
 * call from taking optional locks or waiting on a credential prompt.
 */
const GIT_ENV = {
  LC_ALL: 'C',
  LANG: 'C',
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
}

/**
 * Inherited keys that would redirect `git -C <workspace>` at another checkout
 * (hooks and launchers sometimes export them). The user's own shell keeps them;
 * only the child git process is scrubbed.
 */
const GIT_UNSAFE_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_PREFIX',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
]

/**
 * Build the git child environment: the inherited process environment minus the
 * directory-override keys, plus the stable locale and no-prompt flags.
 * @returns {NodeJS.ProcessEnv} environment for one git invocation.
 */
function gitEnvironment() {
  const env = { ...process.env }
  for (const key of GIT_UNSAFE_ENV) delete env[key]
  return Object.assign(env, GIT_ENV)
}

/**
 * Run one git command through `execFile` (argv array, never a shell).
 * @param {string} cwd - directory handed to `git -C`.
 * @param {readonly string[]} args - git arguments after `-C <cwd>`.
 * @param {{ timeoutMs?: number }} [options] - per-call timeout override.
 * @returns {Promise<{ code: number, out: string, err: string, timedOut: boolean }>} exit facts.
 */
function runGit(cwd, args, options = {}) {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-C', cwd, ...args],
      {
        timeout: options.timeoutMs ?? GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
        windowsHide: true,
        env: gitEnvironment(),
      },
      (error, stdout, stderr) => {
        const out = typeof stdout === 'string' ? stdout : String(stdout ?? '')
        const err = typeof stderr === 'string' ? stderr : String(stderr ?? '')
        if (error === null || error === undefined) {
          resolve({ code: 0, out, err, timedOut: false })
          return
        }
        // A timeout kills the child; keep it distinct from a missing git binary.
        const killed = error.killed === true
        const rawCode = /** @type {unknown} */ (error.code)
        const code = killed ? 124 : typeof rawCode === 'number' ? rawCode : 127
        resolve({ code, out, err: err || String(error.message ?? ''), timedOut: killed })
      },
    )
  })
}

/**
 * Parse `for-each-ref --format=%(refname:short)%09%(committerdate:unix)`.
 * Ref names may not contain tabs, so the last tab separates the timestamp.
 * @param {string} stdout - raw for-each-ref output.
 * @returns {{ name: string, at: number | null }[]} branches in git's order.
 */
export function parseBranchList(stdout) {
  const rows = []
  for (const line of stdout.split('\n')) {
    if (line.length === 0) continue
    const tab = line.lastIndexOf('\t')
    if (tab <= 0) continue
    const branch = line.slice(0, tab).trim()
    if (branch.length === 0) continue
    const at = Number(line.slice(tab + 1).trim())
    rows.push({ name: branch, at: Number.isFinite(at) ? at : null })
  }
  return rows
}

/**
 * Parse `git for-each-ref --format=%(refname)%09%(symref)%09%(committerdate:unix)
 * refs/remotes` into remote-tracking rows. Symbolic refs such as `origin/HEAD`
 * are skipped, and the longest configured remote name decides which prefix
 * owns a ref (so a remote literally named `team/origin` still works).
 * @param {string} stdout - raw for-each-ref output.
 * @param {readonly string[]} remotes - remote names from `git remote`.
 * @returns {{ remote: string, name: string, at: number | null }[]} rows in git's order.
 */
export function parseRemoteRefs(stdout, remotes) {
  const prefixes = remotes
    .filter((name) => typeof name === 'string' && name.length > 0)
    .sort((left, right) => right.length - left.length)
  const rows = []
  for (const line of stdout.split('\n')) {
    if (line.length === 0) continue
    const parts = line.split('\t')
    if (parts.length < 3) continue
    const refname = parts[0]
    const symref = parts[1]
    if (!refname.startsWith('refs/remotes/')) continue
    if (symref.length > 0 || refname.endsWith('/HEAD')) continue
    const name = refname.slice('refs/remotes/'.length)
    const remote = prefixes.find((prefix) => name.startsWith(prefix + '/'))
    if (remote === undefined) continue
    const at = Number(parts[2])
    rows.push({ remote, name, at: Number.isFinite(at) ? at : null })
  }
  return rows
}

/**
 * Group remote-tracking rows by remote name, keeping git's order and capping
 * the total number of rows.
 * @param {{ remote: string, name: string, at: number | null }[]} rows - parsed rows.
 * @param {number} [limit] - maximum rows kept.
 * @returns {{ groups: { name: string, branches: { name: string, at: number | null }[] }[], truncated: boolean }} grouped rows.
 */
export function groupRemoteRefs(rows, limit = MAX_REMOTES) {
  const groups = []
  const byRemote = new Map()
  let kept = 0
  for (const row of rows) {
    if (kept >= limit) break
    kept += 1
    let group = byRemote.get(row.remote)
    if (group === undefined) {
      group = { name: row.remote, branches: [] }
      byRemote.set(row.remote, group)
      groups.push(group)
    }
    group.branches.push({ name: row.name, at: row.at })
  }
  return { groups, truncated: rows.length > limit }
}

/**
 * Parse `git status --porcelain=v2 --branch` output into the facts the chip
 * needs. Only line prefixes are classified, so file names are never parsed and
 * a name containing a newline cannot split a record (git quotes those).
 * @param {string} stdout - porcelain v2 output.
 * @returns {{ oid: string | null, head: string | null, upstream: string | null, ahead: number, behind: number, modified: number, untracked: number }} parsed facts.
 */
export function parsePorcelainV2(stdout) {
  const facts = {
    oid: null,
    head: null,
    upstream: null,
    ahead: 0,
    behind: 0,
    modified: 0,
    untracked: 0,
  }
  for (const line of stdout.split('\n')) {
    if (line.length === 0) continue
    if (line.startsWith('# branch.oid ')) {
      const oid = line.slice('# branch.oid '.length).trim()
      facts.oid = oid === '(initial)' ? null : oid
      continue
    }
    if (line.startsWith('# branch.head ')) {
      const head = line.slice('# branch.head '.length).trim()
      facts.head = head === '(detached)' ? null : head
      continue
    }
    if (line.startsWith('# branch.upstream ')) {
      const upstream = line.slice('# branch.upstream '.length).trim()
      facts.upstream = upstream.length > 0 ? upstream : null
      continue
    }
    if (line.startsWith('# branch.ab ')) {
      const match = /\+(\d+)\s+-(\d+)/.exec(line)
      if (match !== null) {
        facts.ahead = Number(match[1])
        facts.behind = Number(match[2])
      }
      continue
    }
    if (line.startsWith('? ')) {
      facts.untracked += 1
      continue
    }
    // Ordinary change (`1`), rename/copy (`2`) and unmerged (`u`) records each
    // report one tracked path.
    if (line.startsWith('1 ') || line.startsWith('2 ') || line.startsWith('u ')) {
      facts.modified += 1
    }
  }
  return facts
}

/**
 * Resolve the git directory of a working tree without spending a process.
 * Handles both a plain `.git` directory and a worktree's `gitdir:` file.
 * @param {string} root - repository root.
 * @returns {string | null} absolute git directory, or null when unreadable.
 */
export function resolveGitDir(root) {
  const dotGit = join(root, '.git')
  let stats
  try {
    stats = statSync(dotGit)
  } catch {
    return null
  }
  if (stats.isDirectory()) return dotGit
  if (!stats.isFile()) return null
  try {
    const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'))
    if (match === null) return null
    return resolvePath(root, match[1].trim())
  } catch {
    return null
  }
}

/** Unfinished operations, most specific first, and the marker file each leaves. */
const OPERATION_MARKERS = [
  ['rebase-merge', 'rebase'],
  ['rebase-apply', 'rebase'],
  ['MERGE_HEAD', 'merge'],
  ['CHERRY_PICK_HEAD', 'cherry-pick'],
  ['REVERT_HEAD', 'revert'],
  ['BISECT_LOG', 'bisect'],
]

/**
 * Detect an unfinished merge/rebase/cherry-pick/revert/bisect so the chip can
 * warn before a switch is refused. Reads the git directory only.
 * @param {string} root - repository root.
 * @returns {string | null} operation kind, or null when the tree is idle.
 */
export function readOperation(root) {
  const gitDir = resolveGitDir(root)
  if (gitDir === null) return null
  for (const [marker, kind] of OPERATION_MARKERS) {
    if (existsSync(join(gitDir, marker))) return kind
  }
  return null
}

/**
 * Read one repository snapshot.
 * @param {string} cwd - any directory inside (or a workspace containing) the repository.
 * @param {{ maxBranches?: number, maxRemotes?: number, scanDepth?: number, scanRepos?: number }} [limits] - list caps from config.
 * @returns {Promise<object>} `{ repo: false }` or the full snapshot.
 */
export async function readRepoState(cwd, limits = {}) {
  const maxBranches = Number.isInteger(limits.maxBranches) && limits.maxBranches > 0
    ? limits.maxBranches
    : MAX_BRANCHES
  const maxRemotes = Number.isInteger(limits.maxRemotes) && limits.maxRemotes > 0
    ? limits.maxRemotes
    : MAX_REMOTES
  const top = await runGit(cwd, ['rev-parse', '--show-toplevel'])
  if (top.code !== 0 || top.out.trim().length === 0) return { repo: false }
  const root = top.out.trim()

  // One status call now carries branch identity, upstream divergence and both
  // change counts, which replaced five separate git processes.
  const [status, refs, previousRef, remoteNames, remoteRefs] = await Promise.all([
    runGit(root, ['status', '--porcelain=v2', '--branch', '--untracked-files=normal', '--ignore-submodules=dirty']),
    runGit(root, ['for-each-ref', '--sort=-committerdate', '--format=%(refname:short)%09%(committerdate:unix)', 'refs/heads']),
    runGit(root, ['rev-parse', '--symbolic-full-name', '@{-1}']),
    runGit(root, ['remote']),
    runGit(root, ['for-each-ref', '--sort=-committerdate', '--format=%(refname)%09%(symref)%09%(committerdate:unix)', 'refs/remotes']),
  ])
  if (status.code !== 0) {
    throw new Error('git status failed: ' + (status.err.split('\n')[0] || 'unknown error'))
  }

  const facts = parsePorcelainV2(status.out)
  const sha = facts.oid === null ? '' : facts.oid.slice(0, 7)
  const detached = facts.head === null
  const name = detached ? sha || 'HEAD' : facts.head

  let previous = null
  if (previousRef.code === 0) {
    const ref = previousRef.out.trim()
    if (ref.startsWith('refs/heads/')) previous = ref.slice('refs/heads/'.length)
  }
  if (previous === facts.head) previous = null

  const all = parseBranchList(refs.code === 0 ? refs.out : '')
  const truncated = all.length > maxBranches
  const remoteList = remoteNames.code === 0
    ? remoteNames.out.split('\n').map((line) => line.trim()).filter((line) => line.length > 0)
    : []
  const remoteRows = parseRemoteRefs(remoteRefs.code === 0 ? remoteRefs.out : '', remoteList)
  const remoteGrouped = groupRemoteRefs(remoteRows, maxRemotes)

  return {
    repo: true,
    root,
    name,
    detached,
    sha,
    upstream: facts.upstream,
    ahead: facts.ahead,
    behind: facts.behind,
    dirty: facts.modified,
    modified: facts.modified,
    untracked: facts.untracked,
    operation: readOperation(root),
    previous,
    branches: truncated ? all.slice(0, maxBranches) : all,
    truncated,
    limits: {
      maxBranches,
      maxRemotes,
      scanDepth: Number.isInteger(limits.scanDepth) && limits.scanDepth >= 0 ? limits.scanDepth : MAX_SCAN_DEPTH,
      scanRepos: Number.isInteger(limits.scanRepos) && limits.scanRepos > 0 ? limits.scanRepos : MAX_SCAN_REPOS,
      protectedBranches: Array.isArray(limits.protectedBranches) ? limits.protectedBranches : [],
    },
    hasRemote: remoteList.length > 0,
    remotes: remoteGrouped.groups,
    remotesTruncated: remoteGrouped.truncated,
  }
}

/**
 * Compact status of one repository root: the facts the dock chip shows, without
 * the branch and remote lists the popover fetches on demand.
 * @param {string} root - repository root.
 * @returns {Promise<object | null>} summary, or null when git refuses the directory.
 */
async function readRepoSummary(root) {
  const status = await runGit(root, [
    'status',
    '--porcelain=v2',
    '--branch',
    '--untracked-files=normal',
    '--ignore-submodules=dirty',
  ])
  if (status.code !== 0) return null
  const facts = parsePorcelainV2(status.out)
  return {
    root,
    name: basename(root),
    branch: facts.head,
    detached: facts.head === null,
    sha: facts.oid === null ? '' : facts.oid.slice(0, 7),
    upstream: facts.upstream,
    ahead: facts.ahead,
    behind: facts.behind,
    modified: facts.modified,
    untracked: facts.untracked,
    operation: readOperation(root),
  }
}

/**
 * Find the git repositories nested below one workspace directory, at most
 * `scanDepth` levels deep, and summarize each. A directory that is itself a
 * repository root is recorded and never descended into, so a repository's own
 * subdirectories cannot be reported as separate repositories. Hidden
 * directories and `node_modules` are skipped, and symlinks are not followed.
 * @param {string} cwd - workspace directory to scan.
 * @param {{ scanDepth?: number, scanRepos?: number }} [limits] - scan caps from config.
 * @returns {Promise<{ repos: object[], truncated: boolean }>} summaries in path order.
 */
export async function scanRepositories(cwd, limits = {}) {
  const maxDepth = Number.isInteger(limits.scanDepth) && limits.scanDepth >= 0
    ? Math.min(limits.scanDepth, 4)
    : MAX_SCAN_DEPTH
  const maxRepos = Number.isInteger(limits.scanRepos) && limits.scanRepos > 0
    ? limits.scanRepos
    : MAX_SCAN_REPOS
  const roots = []
  let truncated = false

  const walk = async (dir, depth) => {
    if (roots.length >= maxRepos) {
      truncated = true
      return
    }
    if (resolveGitDir(dir) !== null) {
      roots.push(dir)
      return
    }
    if (depth >= maxDepth) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    for (const entry of entries) {
      if (roots.length >= maxRepos) {
        truncated = true
        return
      }
      if (!entry.isDirectory()) continue
      if (entry.name.startsWith('.') || SCAN_SKIP_DIRS.has(entry.name)) continue
      await walk(join(dir, entry.name), depth + 1)
    }
  }

  await walk(cwd, 0)
  const repos = []
  for (const root of roots) {
    const summary = await readRepoSummary(root)
    if (summary !== null) repos.push(summary)
  }
  return { repos, truncated }
}

/**
 * Map one failed `git switch` into a stable code plus a short message. The
 * client localizes the code and only shows the message for unknown failures.
 * @param {string} stderr - git's stderr.
 * @param {number} exitCode - git's exit code (127 means git itself was missing).
 * @returns {{ code: string, message: string }} classified failure.
 */
export function classifySwitchFailure(stderr, exitCode) {
  const text = stderr.trim()
  if (exitCode === 127) {
    return { code: 'git-unavailable', message: 'git executable is not available on PATH.' }
  }
  if (/would be overwritten|Please commit your changes or stash them|would be lost/i.test(text)) {
    return {
      code: 'dirty-overwrite',
      message: 'Uncommitted changes would be overwritten by switching to that branch. Commit or stash them first.',
    }
  }
  if (/is already used by worktree/i.test(text)) {
    return {
      code: 'branch-in-use',
      message: 'That branch is already checked out in another worktree. Switch or remove it there first.',
    }
  }
  if (/cannot switch branch while|You are in the middle of|unmerged files/i.test(text)) {
    return {
      code: 'operation-in-progress',
      message: 'The repository is in the middle of a merge, rebase or similar operation. Finish or abort it first.',
    }
  }
  if (/a branch named '.*' already exists/i.test(text)) {
    return {
      code: 'branch-exists',
      message: 'A local branch with that name already exists.',
    }
  }
  if (/invalid reference: |did not match any file\(s\) known to git|no such branch/i.test(text)) {
    return {
      code: 'unknown-branch',
      message: 'No local branch with that name.',
    }
  }
  const tail = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(-3)
    .join(' ')
  return { code: 'switch-failed', message: tail.slice(0, 400) || 'git switch failed.' }
}

/**
 * Map one failed `/fetch` into a stable code plus a short message, mirroring
 * `classifySwitchFailure`. Timeouts are their own code instead of a generic
 * failure because a hung network fetch is the common case.
 * @param {string} stderr - git's stderr.
 * @param {number} exitCode - git's exit code (127 means git itself was missing).
 * @param {boolean} [timedOut] - whether the invocation hit its deadline.
 * @returns {{ code: string, message: string }} classified failure.
 */
export function classifyFetchFailure(stderr, exitCode, timedOut = false) {
  const text = stderr.trim()
  if (timedOut) {
    return { code: 'fetch-timeout', message: 'git fetch did not finish before the timeout.' }
  }
  if (exitCode === 127) {
    return { code: 'git-unavailable', message: 'git executable is not available on PATH.' }
  }
  if (/No remote repository specified|No such remote/i.test(text)) {
    return { code: 'no-remote', message: 'This repository has no usable remote to fetch from.' }
  }
  if (/Authentication failed|could not read Username|terminal prompts disabled|Permission denied|access denied|Repository not found|publickey|Host key verification failed/i.test(text)) {
    return {
      code: 'fetch-auth',
      message: 'The remote refused authentication. Check credentials, SSH keys or access rights.',
    }
  }
  if (/Could not resolve host|unable to access|Failed to connect|Connection timed out|Network is unreachable|Could not connect|Temporary failure in name resolution|Operation timed out/i.test(text)) {
    return { code: 'fetch-network', message: 'Could not reach the remote. Check the network or the remote URL.' }
  }
  if (/does not appear to be a git repository|Could not read from remote repository|The requested URL returned error/i.test(text)) {
    return {
      code: 'fetch-remote',
      message: 'Could not read the remote repository: check its URL, credentials and access rights.',
    }
  }
  const tail = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(-3)
    .join(' ')
  return { code: 'fetch-failed', message: tail.slice(0, 400) || 'git fetch failed.' }
}

/**
 * Map one failed `git push` into a stable code plus a short message. Ordering
 * matters: a rejected non-fast-forward and an auth refusal both mention the
 * remote, so the specific phrases are matched before the network fallback.
 * @param {string} stderr - git's stderr.
 * @param {number} exitCode - git's exit code (127 means git itself was missing).
 * @param {boolean} [timedOut] - whether the invocation hit its deadline.
 * @returns {{ code: string, message: string }} classified failure.
 */
export function classifyPushFailure(stderr, exitCode, timedOut = false) {
  const text = stderr.trim()
  if (timedOut) {
    return { code: 'push-timeout', message: 'git push did not finish before the timeout.' }
  }
  if (exitCode === 127) {
    return { code: 'git-unavailable', message: 'git executable is not available on PATH.' }
  }
  if (/has no upstream branch|no upstream branch/i.test(text)) {
    return {
      code: 'no-upstream',
      message: 'The current branch has no upstream. Push it once with -u from a terminal first.',
    }
  }
  if (/\[rejected\]|non-fast-forward|fetch first|Updates were rejected/i.test(text)) {
    return {
      code: 'push-rejected',
      message: 'The remote has commits you do not have. Fetch and integrate them first; force push is a separate, confirmed step.',
    }
  }
  if (/protected branch|protected branch hook declined|GH006|pre-receive hook declined/i.test(text)) {
    return { code: 'push-protected', message: 'The remote refused the update because the branch is protected.' }
  }
  if (/Authentication failed|could not read Username|could not read Password|terminal prompts disabled|Permission denied|publickey|Host key verification failed|access denied/i.test(text)) {
    return {
      code: 'push-auth',
      message: 'The remote refused authentication. Check credentials, SSH keys or access rights.',
    }
  }
  if (/Could not resolve host|unable to access|Failed to connect|Connection timed out|Network is unreachable|Could not connect|Temporary failure in name resolution|Operation timed out/i.test(text)) {
    return { code: 'push-network', message: 'Could not reach the remote. Check the network or the remote URL.' }
  }
  const tail = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(-3)
    .join(' ')
  return { code: 'push-failed', message: tail.slice(0, 400) || 'git push failed.' }
}

/**
 * Map one failed `git pull` into a stable code plus a short message. Conflicts
 * are matched first because a conflicted merge/rebase also prints generic
 * "merge failed" prose; the message says the tree was left mid-operation.
 * @param {string} stderr - git's stderr.
 * @param {number} exitCode - git's exit code (127 means git itself was missing).
 * @param {boolean} [timedOut] - whether the invocation hit its deadline.
 * @returns {{ code: string, message: string }} classified failure.
 */
export function classifyPullFailure(stderr, exitCode, timedOut = false) {
  const text = stderr.trim()
  if (timedOut) {
    return { code: 'pull-timeout', message: 'git pull did not finish before the timeout.' }
  }
  if (exitCode === 127) {
    return { code: 'git-unavailable', message: 'git executable is not available on PATH.' }
  }
  if (/CONFLICT|Automatic merge failed|could not apply|Resolve all conflicts manually/i.test(text)) {
    return {
      code: 'pull-conflict',
      message: 'The pull stopped on conflicts and left the tree in the merge/rebase state. Resolve them or abort in a terminal.',
    }
  }
  if (/Not possible to fast-forward|diverging branches/i.test(text)) {
    return {
      code: 'not-fast-forward',
      message: 'Local and remote committed independently. Integrate them with a merge or a rebase.',
    }
  }
  if (/Need to specify how to reconcile/i.test(text)) {
    return {
      code: 'not-fast-forward',
      message: 'Local and remote committed independently. Integrate them with a merge or a rebase.',
    }
  }
  if (/refusing to merge unrelated histories/i.test(text)) {
    return {
      code: 'unrelated-histories',
      message: 'The branches have unrelated histories; merge them explicitly in a terminal.',
    }
  }
  if (/not possible because you have unmerged files|You have not concluded your merge|You are in the middle of|cannot pull with rebase: You are in the middle/i.test(text)) {
    return {
      code: 'operation-in-progress',
      message: 'An earlier merge, rebase or cherry-pick is unfinished. Finish or abort it first.',
    }
  }
  if (/would be overwritten|Please commit your changes or stash them|cannot pull with rebase|You have unstaged changes|Your index contains uncommitted changes/i.test(text)) {
    return {
      code: 'dirty-overwrite',
      message: 'Uncommitted changes block the pull. Commit or stash them first.',
    }
  }
  if (/has no upstream branch|no tracking information|There is no tracking information|couldn't find remote ref/i.test(text)) {
    return {
      code: 'no-upstream',
      message: 'The current branch has no upstream to pull from.',
    }
  }
  if (/Authentication failed|could not read Username|could not read Password|terminal prompts disabled|Permission denied|publickey|Host key verification failed|access denied/i.test(text)) {
    return {
      code: 'pull-auth',
      message: 'The remote refused authentication. Check credentials, SSH keys or access rights.',
    }
  }
  if (/Could not resolve host|unable to access|Failed to connect|Connection timed out|Network is unreachable|Could not connect|Temporary failure in name resolution|Operation timed out/i.test(text)) {
    return { code: 'pull-network', message: 'Could not reach the remote. Check the network or the remote URL.' }
  }
  if (/does not appear to be a git repository|Could not read from remote repository|The requested URL returned error/i.test(text)) {
    return {
      code: 'pull-remote',
      message: 'Could not read the remote repository: check its URL, credentials and access rights.',
    }
  }
  const tail = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(-3)
    .join(' ')
  return { code: 'pull-failed', message: tail.slice(0, 400) || 'git pull failed.' }
}

/**
 * Map one failed `git branch -m|-d` into a stable code plus a short message.
 * @param {'rename' | 'delete'} operation - the attempted mutation.
 * @param {string} stderr - git's stderr.
 * @param {number} exitCode - git's exit code (127 means git itself was missing).
 * @returns {{ code: string, message: string }} classified failure.
 */
export function classifyMutateFailure(operation, stderr, exitCode) {
  const text = stderr.trim()
  if (exitCode === 127) {
    return { code: 'git-unavailable', message: 'git executable is not available on PATH.' }
  }
  if (/not fully merged/i.test(text)) {
    return {
      code: 'branch-unmerged',
      message: 'That branch is not fully merged. Merge or rebase it before deleting.',
    }
  }
  if (/is already used by worktree|cannot rename branch|Cannot delete branch .*checked out at|cannot delete branch .*checkout at/i.test(text)) {
    return {
      code: 'branch-in-use',
      message: 'That branch is checked out in a worktree (or is the checked-out branch). Switch or remove it there first.',
    }
  }
  if (/already exists/i.test(text)) {
    return { code: 'branch-exists', message: 'A local branch with that name already exists.' }
  }
  if (/not found|no such branch|unknown revision/i.test(text)) {
    return { code: 'unknown-branch', message: 'No local branch with that name.' }
  }
  if (/invalid reference|not a valid branch name|check-ref-format/i.test(text)) {
    return { code: 'invalid-branch', message: 'That branch name is not valid.' }
  }
  const tail = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(-3)
    .join(' ')
  return {
    code: operation === 'rename' ? 'rename-failed' : 'delete-failed',
    message: tail.slice(0, 400) || ('git branch failed to ' + operation + '.').slice(0, 400),
  }
}

/**
 * Decide how `/switch` should proceed from the pre-read snapshot.
 *
 * A truncated branch list is not authoritative: the branch may simply sort
 * past the 500-row window, so membership is deferred to `git switch` (whose
 * refusal is classified) instead of being answered as a false 404.
 * @param {{ create: boolean, known: boolean, truncated: boolean, sameBranch: boolean }} facts - snapshot facts.
 * @returns {'noop' | 'unknown' | 'exists' | 'switch'} next step.
 */
export function planSwitch({ create, known, truncated, sameBranch }) {
  if (sameBranch) return 'noop'
  if (truncated) return 'switch'
  if (!create && !known) return 'unknown'
  if (create && known) return 'exists'
  return 'switch'
}

/**
 * Whether a caller-supplied branch name is a plausible plain local name. The
 * authoritative check is membership in the freshly listed branches; this only
 * rejects names git could never have created and argv-shaped names.
 * @param {unknown} value - candidate.
 * @returns {boolean} true when safe to hand to `git switch` as one argv entry.
 */
export function isSwitchableBranchName(value) {
  if (typeof value !== 'string') return false
  if (value.length === 0 || value.length > 255) return false
  if (value.startsWith('-')) return false
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\s]/.test(value)) return false
  if (value.includes('..') || value.includes('@{') || value.endsWith('/') || value.endsWith('.')) return false
  return true
}

/**
 * Match one branch name against a protection pattern. Patterns are plain
 * branch-name globs: `*` matches any run of characters (including `/`), `?`
 * matches exactly one, and everything else is literal. Matching is anchored,
 * so `release/*` protects `release/1.2` but not `hotfix/release/1.2`.
 * @param {string} name - branch name.
 * @param {string} pattern - configured protection pattern.
 * @returns {boolean} true when the pattern covers the name.
 */
export function matchBranchPattern(name, pattern) {
  if (typeof name !== 'string' || typeof pattern !== 'string' || pattern.length === 0) return false
  let source = ''
  for (const char of pattern) {
    if (char === '*') source += '.*'
    else if (char === '?') source += '.'
    else source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp('^' + source + '$', 's').test(name)
}

/**
 * Canonicalize the requested directory and require it to be a registered
 * workspace root or below one. Symlinked spellings collapse through realpath,
 * so the check compares canonical paths on both sides.
 * @param {object} ctx - host context carrying `workspaceRegistry`.
 * @param {unknown} raw - client-supplied path.
 * @returns {Promise<string | null>} canonical directory, or null when refused.
 */
export async function resolveWorkspacePath(ctx, raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 4096) return null
  if (raw.includes('\u0000') || !raw.startsWith('/')) return null
  let target
  try {
    target = await realpath(raw)
  } catch {
    return null
  }
  let roots
  try {
    roots = ctx.workspaceRegistry.list()
  } catch {
    return null
  }
  for (const entry of roots) {
    const declared = entry && typeof entry.path === 'string' ? entry.path : ''
    if (declared.length === 0) continue
    let root = declared
    try {
      root = await realpath(declared)
    } catch {
      // A registered workspace whose directory vanished still gates by its declared path.
    }
    if (target === root || target.startsWith(root + sep)) return target
  }
  return null
}

/** IPv4 127/8 predicate. */
function isIPv4Loopback(host) {
  const parts = host.split('.')
  if (parts.length !== 4 || parts[0] !== '127') return false
  return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}

/** Whether a socket peer address is loopback (127/8, ::1, IPv4-mapped). */
export function isLoopbackAddress(address) {
  if (typeof address !== 'string' || address.length === 0) return false
  const normalized = address.toLowerCase()
  if (normalized === '::1') return true
  if (normalized.startsWith('::ffff:')) return isIPv4Loopback(normalized.slice('::ffff:'.length))
  return isIPv4Loopback(normalized)
}

/**
 * Request trust fence: loopback socket, no forwarding hop, loopback Host
 * header, and same-origin browser markers. A forwarded request is refused
 * outright because the proxy, not the browser, would be the peer.
 * @param {import('node:http').IncomingMessage} request - incoming request.
 * @returns {boolean} true when the caller is the local browser.
 */
export function isTrustedRequest(request) {
  if (!isLoopbackAddress(request.socket?.remoteAddress)) return false
  if (request.headers['cf-connecting-ip'] !== undefined) return false
  if (request.headers['x-forwarded-for'] !== undefined) return false
  const host = request.headers.host
  if (typeof host !== 'string') return false
  let hostUrl
  try {
    hostUrl = new URL('http://' + host)
  } catch {
    return false
  }
  const hostname = hostUrl.hostname
  if (hostname !== 'localhost' && hostname !== '[::1]' && !isIPv4Loopback(hostname)) return false
  if (request.headers['sec-fetch-site'] === 'cross-site') return false
  const origin = request.headers.origin
  if (origin === undefined) return true
  try {
    return new URL(origin).host === hostUrl.host
  } catch {
    return false
  }
}

/**
 * Read and parse one JSON request body with a byte cap.
 * @param {import('node:http').IncomingMessage} request - incoming request.
 * @returns {Promise<Record<string, unknown>>} parsed body, or `{}` for an empty body.
 */
function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let settled = false
    const fail = (error) => {
      if (settled) return
      settled = true
      request.destroy()
      reject(error)
    }
    const timer = setTimeout(() => fail(new Error('body timeout')), 10_000)
    request.on('data', (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        clearTimeout(timer)
        fail(new Error('body too large'))
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text.length === 0) {
        resolve({})
        return
      }
      try {
        const parsed = JSON.parse(text)
        resolve(parsed && typeof parsed === 'object' ? parsed : {})
      } catch {
        reject(new Error('invalid JSON body'))
      }
    })
    request.on('error', (error) => {
      clearTimeout(timer)
      fail(error)
    })
  })
}

/**
 * Answer one route with a JSON envelope.
 * @param {import('node:http').ServerResponse} response - response to write.
 * @param {number} status - HTTP status.
 * @param {unknown} payload - envelope body.
 */
function sendJson(response, status, payload) {
  response.statusCode = status
  response.setHeader('content-type', 'application/json; charset=utf-8')
  response.setHeader('cache-control', 'no-store')
  response.end(JSON.stringify(payload))
}

/** Answer with the `{ ok: false, error }` envelope. */
function sendError(response, status, code, message) {
  sendJson(response, status, { ok: false, error: { code, message } })
}

/** Per-repository serialization so two quick switches cannot interleave. */
const repoLocks = new Map()

/**
 * Run one mutation after every earlier mutation for the same repository.
 * @param {string} root - canonical repository root.
 * @param {() => Promise<T>} operation - work to serialize.
 * @returns {Promise<T>} the operation result.
 * @template T
 */
function withRepoLock(root, operation) {
  const previous = repoLocks.get(root) ?? Promise.resolve()
  const current = previous.then(operation, operation)
  repoLocks.set(root, current.then(() => undefined, () => undefined))
  return current
}

/**
 * Build the prefix handler registered on the Web carrier.
 * @param {object} ctx - host context.
 * @returns {(request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => Promise<void>} handler.
 */
export function createRequestHandler(ctx, limits = {}) {
  const repoRead = (directory) => readRepoState(directory, limits)
  return async function handleGitBranch(request, response) {
    let pathname = ''
    try {
      pathname = new URL(request.url ?? '/', 'http://dsh.local').pathname
    } catch {
      sendError(response, 400, 'bad-request', 'malformed request URL')
      return
    }
    const route = pathname.slice(ROUTE.length)

    try {
      if (!isTrustedRequest(request)) {
        sendError(response, 403, 'forbidden', 'git-branch routes are loopback-only')
        return
      }
      if (request.method !== 'POST') {
        response.setHeader('allow', 'POST')
        sendError(response, 405, 'method-not-allowed', 'git-branch routes accept POST only')
        return
      }
      const contentType = String(request.headers['content-type'] ?? '').toLowerCase()
      if (!contentType.startsWith('application/json')) {
        sendError(response, 415, 'unsupported-media-type', 'content-type must be application/json')
        return
      }

      let body
      try {
        body = await readJsonBody(request)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        sendError(response, message === 'body too large' ? 413 : 400, 'bad-request', message)
        return
      }

      const cwd = await resolveWorkspacePath(ctx, body.path)
      if (cwd === null) {
        sendError(response, 403, 'workspace-not-allowed', 'path is not a registered workspace')
        return
      }

      if (route === '/state') {
        sendJson(response, 200, { ok: true, value: await repoRead(cwd) })
        return
      }

      if (route === '/scan') {
        sendJson(response, 200, { ok: true, value: await scanRepositories(cwd, limits) })
        return
      }

      if (route === '/switch') {
        const branch = body.branch
        const create = body.create === true
        const rawStart = body.startPoint
        let startPoint = null
        if (rawStart !== undefined && rawStart !== null && rawStart !== '') {
          if (!create) {
            sendError(response, 400, 'bad-request', 'startPoint is only accepted together with create')
            return
          }
          if (!isSwitchableBranchName(rawStart)) {
            sendError(response, 400, 'invalid-start-point', 'startPoint must be a plain branch ref name')
            return
          }
          startPoint = rawStart
        }
        if (!isSwitchableBranchName(branch)) {
          sendError(response, 400, 'invalid-branch', 'branch must be a plain local branch name')
          return
        }
        if (create) {
          // `check-ref-format` is the authoritative grammar; without it names
          // like `feat~1` reach git, which then fails as a generic switch error.
          const format = await runGit(cwd, ['check-ref-format', '--branch', branch])
          if (format.code !== 0) {
            sendError(response, 400, 'invalid-branch', 'git rejects that branch name')
            return
          }
        }
        const before = await repoRead(cwd)
        if (before.repo !== true) {
          sendError(response, 400, 'not-a-repo', 'that directory is not a git repository')
          return
        }
        let startKind = null
        if (startPoint !== null) {
          const localNames = new Set(before.branches.map((entry) => entry.name))
          const remoteNames = new Set(
            before.remotes.flatMap((group) => group.branches).map((entry) => entry.name),
          )
          if (remoteNames.has(startPoint)) startKind = 'remote'
          else if (localNames.has(startPoint)) startKind = 'local'
          else {
            sendError(
              response,
              404,
              'unknown-start-point',
              'no local or remote-tracking branch with that name',
            )
            return
          }
        }
        const known = before.branches.some((entry) => entry.name === branch)
        const sameBranch = create === false && before.detached === false && before.name === branch
        const plan = planSwitch({ create, known, truncated: before.truncated === true, sameBranch })
        if (plan === 'unknown') {
          sendError(response, 404, 'unknown-branch', 'no local branch with that name')
          return
        }
        if (plan === 'exists') {
          sendError(response, 409, 'branch-exists', 'a local branch with that name already exists')
          return
        }
        if (plan === 'noop') {
          sendJson(response, 200, { ok: true, value: before, note: null })
          return
        }
        // A remote start point always gets an upstream; a local start point
        // gets none (rather than depending on branch.autoSetupMerge).
        const args = create
          ? startKind === 'remote'
            ? ['switch', '--track', '--create', branch, startPoint]
            : startKind === 'local'
              ? ['switch', '--no-track', '--create', branch, startPoint]
              : ['switch', '--create', branch]
          : ['switch', branch]
        const result = await withRepoLock(before.root, () => runGit(before.root, args))
        if (result.code !== 0) {
          const failure = classifySwitchFailure(result.err, result.code)
          // A truncated list defers membership to git, so its "invalid
          // reference" answer keeps the same 404 contract as the pre-check.
          sendError(response, failure.code === 'unknown-branch' ? 404 : 409, failure.code, failure.message)
          return
        }
        const next = await repoRead(before.root)
        const note = result.err
          .split('\n')
          .map((line) => line.trim())
          .find((line) => line.length > 0) ?? null
        sendJson(response, 200, { ok: true, value: next, note })
        return
      }

      if (route === '/fetch') {
        const top = await runGit(cwd, ['rev-parse', '--show-toplevel'])
        if (top.code !== 0 || top.out.trim().length === 0) {
          sendError(response, 400, 'not-a-repo', 'that directory is not a git repository')
          return
        }
        const root = top.out.trim()
        const remoteList = await runGit(root, ['remote'])
        if (remoteList.code !== 0 || remoteList.out.trim().length === 0) {
          sendError(response, 409, 'no-remote', 'this repository has no remote to fetch from')
          return
        }
        const result = await withRepoLock(root, () =>
          runGit(root, ['fetch', '--prune'], { timeoutMs: FETCH_TIMEOUT_MS }),
        )
        if (result.code !== 0) {
          const failure = classifyFetchFailure(result.err, result.code, result.timedOut === true)
          sendError(response, 409, failure.code, failure.message)
          return
        }
        sendJson(response, 200, { ok: true, value: await repoRead(root), note: null })
        return
      }

      if (route === '/push') {
        const top = await runGit(cwd, ['rev-parse', '--show-toplevel'])
        if (top.code !== 0 || top.out.trim().length === 0) {
          sendError(response, 400, 'not-a-repo', 'that directory is not a git repository')
          return
        }
        const root = top.out.trim()
        const upstream = await runGit(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])
        if (upstream.code !== 0 || upstream.out.trim().length === 0) {
          sendError(
            response,
            409,
            'no-upstream',
            'the current branch has no upstream; push it once with -u from a terminal first',
          )
          return
        }
        const force = body.force === true
        if (force) {
          const head = await runGit(root, ['symbolic-ref', '--short', '-q', 'HEAD'])
          const branch = head.code === 0 ? head.out.trim() : ''
          const protectedNames = Array.isArray(limits.protectedBranches) ? limits.protectedBranches : []
          if (branch.length > 0 && protectedNames.some((pattern) => matchBranchPattern(branch, pattern))) {
            sendError(response, 409, 'push-protected', 'that branch is protected from force push')
            return
          }
        }
        const result = await withRepoLock(root, () =>
          runGit(root, force ? ['push', '--force-with-lease'] : ['push'], { timeoutMs: PUSH_TIMEOUT_MS }),
        )
        if (result.code !== 0) {
          const failure = classifyPushFailure(result.err, result.code, result.timedOut === true)
          sendError(response, 409, failure.code, failure.message)
          return
        }
        sendJson(response, 200, { ok: true, value: await repoRead(root), note: null })
        return
      }

      if (route === '/pull') {
        const strategy = body.strategy === undefined ? 'ff-only' : body.strategy
        if (strategy !== 'ff-only' && strategy !== 'merge' && strategy !== 'rebase') {
          sendError(response, 400, 'bad-request', 'strategy must be ff-only, merge or rebase')
          return
        }
        const top = await runGit(cwd, ['rev-parse', '--show-toplevel'])
        if (top.code !== 0 || top.out.trim().length === 0) {
          sendError(response, 400, 'not-a-repo', 'that directory is not a git repository')
          return
        }
        const root = top.out.trim()
        const op = readOperation(root)
        if (op !== null) {
          sendError(response, 409, 'operation-in-progress', 'an unfinished ' + op + ' blocks the pull')
          return
        }
        const upstream = await runGit(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])
        if (upstream.code !== 0 || upstream.out.trim().length === 0) {
          sendError(
            response,
            409,
            'no-upstream',
            'the current branch has no upstream; set one with push -u from a terminal first',
          )
          return
        }
        // `--no-edit` keeps a merge commit message from opening an editor that
        // would hang this non-interactive child.
        const args = strategy === 'merge'
          ? ['pull', '--no-rebase', '--no-edit']
          : strategy === 'rebase'
            ? ['pull', '--rebase']
            : ['pull', '--ff-only']
        const result = await withRepoLock(root, () =>
          runGit(root, args, { timeoutMs: FETCH_TIMEOUT_MS }),
        )
        if (result.code !== 0) {
          // git prints merge/rebase conflict prose mostly on stdout, so the
          // classifier reads both streams.
          const failure = classifyPullFailure(result.err + '\n' + result.out, result.code, result.timedOut === true)
          sendError(response, 409, failure.code, failure.message)
          return
        }
        sendJson(response, 200, { ok: true, value: await repoRead(root), note: null })
        return
      }

      if (route === '/rename') {
        const branch = body.branch
        const newName = body.newName
        if (!isSwitchableBranchName(branch)) {
          sendError(response, 400, 'invalid-branch', 'branch must be a plain local branch name')
          return
        }
        if (!isSwitchableBranchName(newName)) {
          sendError(response, 400, 'invalid-branch', 'newName must be a plain local branch name')
          return
        }
        const format = await runGit(cwd, ['check-ref-format', '--branch', newName])
        if (format.code !== 0) {
          sendError(response, 400, 'invalid-branch', 'git rejects that branch name')
          return
        }
        const before = await repoRead(cwd)
        if (before.repo !== true) {
          sendError(response, 400, 'not-a-repo', 'that directory is not a git repository')
          return
        }
        if (before.truncated !== true && !before.branches.some((entry) => entry.name === branch)) {
          sendError(response, 404, 'unknown-branch', 'no local branch with that name')
          return
        }
        if (branch === newName) {
          sendJson(response, 200, { ok: true, value: before, note: null })
          return
        }
        if (before.truncated !== true && before.branches.some((entry) => entry.name === newName)) {
          sendError(response, 409, 'branch-exists', 'a local branch with that name already exists')
          return
        }
        const result = await withRepoLock(before.root, () =>
          runGit(before.root, ['branch', '-m', branch, newName]),
        )
        if (result.code !== 0) {
          const failure = classifyMutateFailure('rename', result.err, result.code)
          const status = failure.code === 'unknown-branch' ? 404 : failure.code === 'invalid-branch' ? 400 : 409
          sendError(response, status, failure.code, failure.message)
          return
        }
        sendJson(response, 200, { ok: true, value: await repoRead(before.root), note: null })
        return
      }

      if (route === '/delete') {
        const branch = body.branch
        const force = body.force === true
        if (!isSwitchableBranchName(branch)) {
          sendError(response, 400, 'invalid-branch', 'branch must be a plain local branch name')
          return
        }
        const before = await repoRead(cwd)
        if (before.repo !== true) {
          sendError(response, 400, 'not-a-repo', 'that directory is not a git repository')
          return
        }
        if (before.detached === false && before.name === branch) {
          sendError(response, 409, 'branch-current', 'cannot delete the checked-out branch')
          return
        }
        if (before.truncated !== true && !before.branches.some((entry) => entry.name === branch)) {
          sendError(response, 404, 'unknown-branch', 'no local branch with that name')
          return
        }
        const protectedNames = Array.isArray(limits.protectedBranches) ? limits.protectedBranches : []
        if (force && protectedNames.some((pattern) => matchBranchPattern(branch, pattern))) {
          sendError(response, 409, 'branch-protected', 'that branch is protected from force deletion')
          return
        }
        // `-d` refuses an unmerged branch; `-D` runs only after an explicit second
        // confirmation in the popover and never for the configured protected names.
        const result = await withRepoLock(before.root, () =>
          runGit(before.root, ['branch', force ? '-D' : '-d', branch]),
        )
        if (result.code !== 0) {
          const failure = classifyMutateFailure('delete', result.err, result.code)
          sendError(response, failure.code === 'unknown-branch' ? 404 : 409, failure.code, failure.message)
          return
        }
        sendJson(response, 200, { ok: true, value: await repoRead(before.root), note: null })
        return
      }

      sendError(response, 404, 'not-found', 'unknown git-branch route')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!response.headersSent) sendError(response, 500, 'internal', message)
      else response.end()
    }
  }
}

/**
 * Plugin entry: claim the route prefix for as long as this fiber lives.
 * @param {object} ctx - host context with `webServer` and `workspaceRegistry`.
 */
export function apply(ctx, config) {
  const limits = {}
  if (config !== undefined && config !== null) {
    const maxBranches = Number(config.maxBranches)
    const maxRemotes = Number(config.maxRemotes)
    const scanDepth = Number(config.scanDepth)
    const scanRepos = Number(config.scanRepos)
    if (Number.isInteger(maxBranches) && maxBranches > 0) limits.maxBranches = maxBranches
    if (Number.isInteger(maxRemotes) && maxRemotes > 0) limits.maxRemotes = maxRemotes
    if (Number.isInteger(scanDepth) && scanDepth >= 0) limits.scanDepth = scanDepth
    if (Number.isInteger(scanRepos) && scanRepos > 0) limits.scanRepos = scanRepos
    if (Array.isArray(config.protectedBranches)) {
      limits.protectedBranches = config.protectedBranches.filter((name) => typeof name === 'string' && name.length > 0)
    }
  }
  const handler = createRequestHandler(ctx, limits)
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: ROUTE, handler }), 'git-branch-dock: http')
}
