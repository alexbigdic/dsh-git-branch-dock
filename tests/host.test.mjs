/**
 * Host-half self test: the trust fence, the workspace gate, the two verbs and
 * the failure classifiers, all against throwaway repositories in a temp dir.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, appendFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  apply,
  Config,
  classifyMutateFailure,
  classifyFetchFailure,
  classifyPullFailure,
  classifyPushFailure,
  classifySwitchFailure,
  createRequestHandler,
  groupRemoteRefs,
  isSwitchableBranchName,
  matchBranchPattern,
  parseBranchList,
  parsePorcelainV2,
  parseRemoteRefs,
  planSwitch,
  readOperation,
  readRepoState,
  resolveWorkspacePath,
  scanRepositories,
} from '../index.js'

const git = (cwd, ...args) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()

/** Build a repository with one commit on its default branch. */
function makeRepo(root) {
  execFileSync('git', ['init', root], { stdio: 'ignore' })
  git(root, 'config', 'user.email', 'dock@example.test')
  git(root, 'config', 'user.name', 'Dock Test')
  writeFileSync(join(root, 'a.txt'), 'one\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-m', 'init')
  return git(root, 'rev-parse', '--abbrev-ref', 'HEAD')
}

/** One fake incoming request with a lazily emitted body. */
function makeRequest({ method = 'POST', url, headers = {}, body = null, remoteAddress = '127.0.0.1' }) {
  const listeners = new Map()
  const request = {
    method,
    url,
    headers: { host: '127.0.0.1:3080', 'content-type': 'application/json', ...headers },
    socket: { remoteAddress },
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(handler)
      return request
    },
    destroy() {},
  }
  if (body !== null) {
    const text = typeof body === 'string' ? body : JSON.stringify(body)
    queueMicrotask(() => {
      for (const handler of listeners.get('data') ?? []) handler(Buffer.from(text))
      for (const handler of listeners.get('end') ?? []) handler()
    })
  }
  return request
}

/** One fake response whose `end` resolves the call promise. */
function makeResponse() {
  const response = {
    statusCode: 0,
    headers: {},
    body: '',
    headersSent: false,
    setHeader(name, value) {
      response.headers[name.toLowerCase()] = value
    },
    end(chunk) {
      if (chunk !== undefined) response.body += chunk
      response.resolve()
    },
  }
  response.promise = new Promise((resolve) => {
    response.resolve = resolve
  })
  return response
}

async function call(handler, options) {
  const request = makeRequest(options)
  const response = makeResponse()
  void handler(request, response)
  await response.promise
  return {
    status: response.statusCode,
    headers: response.headers,
    json: response.body.length > 0 ? JSON.parse(response.body) : null,
  }
}

function makeContext(workspaces) {
  const routes = []
  const ctx = {
    workspaceRegistry: { list: () => workspaces.map((path) => ({ path })) },
    webServer: { register: (route) => {
      routes.push(route)
      return () => {}
    } },
    effect: (run) => run(),
  }
  return { ctx, routes }
}

test('host: registers one prefix route on the web carrier', () => {
  const { ctx, routes } = makeContext([tmpdir()])
  apply(ctx)
  assert.equal(routes.length, 1)
  assert.equal(routes[0].kind, 'prefix')
  assert.equal(routes[0].path, '/git-branch')
  assert.equal(typeof routes[0].handler, 'function')
})

test('host: trust fence, method and content-type gates', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gbd-gate-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { ctx } = makeContext([root])
  const handler = createRequestHandler(ctx)

  const proxied = await call(handler, {
    url: '/git-branch/state',
    body: { path: root },
    headers: { 'x-forwarded-for': '10.0.0.9' },
  })
  assert.equal(proxied.status, 403)
  assert.equal(proxied.json.ok, false)
  assert.equal(proxied.json.error.code, 'forbidden')

  const remote = await call(handler, {
    url: '/git-branch/state',
    body: { path: root },
    remoteAddress: '192.168.1.20',
  })
  assert.equal(remote.status, 403)

  const crossed = await call(handler, {
    url: '/git-branch/state',
    body: { path: root },
    headers: { 'sec-fetch-site': 'cross-site' },
  })
  assert.equal(crossed.status, 403)

  const get = await call(handler, { method: 'GET', url: '/git-branch/state' })
  assert.equal(get.status, 405)
  assert.equal(get.headers.allow, 'POST')

  const wrongType = await call(handler, {
    url: '/git-branch/state',
    body: '{}',
    headers: { 'content-type': 'text/plain' },
  })
  assert.equal(wrongType.status, 415)

  const broken = await call(handler, { url: '/git-branch/state', body: '{not json' })
  assert.equal(broken.status, 400)
})

test('host: workspace gate refuses unregistered and non-canonical paths', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gbd-path-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const inside = join(root, 'workspace')
  mkdirSync(inside)
  const { ctx } = makeContext([inside])
  const handler = createRequestHandler(ctx)

  assert.equal(await resolveWorkspacePath(ctx, inside), realpathSync(inside))
  assert.equal(await resolveWorkspacePath(ctx, join(inside, 'nested')), null)
  assert.equal(await resolveWorkspacePath(ctx, root), null)
  assert.equal(await resolveWorkspacePath(ctx, 'relative/path'), null)
  assert.equal(await resolveWorkspacePath(ctx, inside + '/'), realpathSync(inside))

  const refused = await call(handler, { url: '/git-branch/state', body: { path: root } })
  assert.equal(refused.status, 403)
  assert.equal(refused.json.error.code, 'workspace-not-allowed')

  const subdir = join(inside, 'nested')
  mkdirSync(subdir)
  assert.equal(await resolveWorkspacePath(ctx, subdir), realpathSync(subdir))
})

test('host: state reports a non-repository workspace as repo:false', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gbd-plain-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { ctx } = makeContext([root])
  const handler = createRequestHandler(ctx)
  const result = await call(handler, { url: '/git-branch/state', body: { path: root } })
  assert.equal(result.status, 200)
  assert.deepEqual(result.json, { ok: true, value: { repo: false } })
})

test('host: scan route lists nested repositories inside the workspace', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gbd-scan-route-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'child'))
  makeRepo(join(root, 'child'))
  const { ctx } = makeContext([root])
  const handler = createRequestHandler(ctx)

  const result = await call(handler, { url: '/git-branch/scan', body: { path: root } })
  assert.equal(result.status, 200)
  assert.equal(result.json.ok, true)
  assert.deepEqual(result.json.value.repos.map((entry) => entry.name), ['child'])
  assert.equal(result.json.value.truncated, false)
  assert.equal(result.json.value.repos[0].root, realpathSync(join(root, 'child')))
})

test('host: state reads branch, branches, dirty count and upstream', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gbd-state-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const branch = makeRepo(root)
  git(root, 'branch', 'feature')
  const { ctx } = makeContext([root])
  const handler = createRequestHandler(ctx)

  const clean = await call(handler, { url: '/git-branch/state', body: { path: root } })
  assert.equal(clean.status, 200)
  const state = clean.json.value
  assert.equal(state.repo, true)
  assert.equal(state.root, realpathSync(root))
  assert.equal(state.name, branch)
  assert.equal(state.detached, false)
  assert.match(state.sha, /^[0-9a-f]{4,}$/)
  assert.equal(state.dirty, 0)
  assert.equal(state.upstream, null)
  assert.equal(state.ahead, 0)
  assert.equal(state.behind, 0)
  assert.equal(state.truncated, false)
  const names = state.branches.map((entry) => entry.name)
  assert.deepEqual(names.sort(), [branch, 'feature'].sort())
  assert.equal(typeof state.branches[0].at, 'number')

  appendFileSync(join(root, 'a.txt'), 'dirty\n')
  const dirty = await call(handler, { url: '/git-branch/state', body: { path: root } })
  assert.equal(dirty.json.value.dirty, 1)
})

test('host: switch moves the working copy and answers with fresh state', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gbd-switch-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const branch = makeRepo(root)
  git(root, 'branch', 'feature')
  const { ctx } = makeContext([root])
  const handler = createRequestHandler(ctx)

  const switched = await call(handler, { url: '/git-branch/switch', body: { path: root, branch: 'feature' } })
  assert.equal(switched.status, 200)
  assert.equal(switched.json.ok, true)
  assert.equal(switched.json.value.name, 'feature')
  assert.equal(git(root, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feature')

  const back = await call(handler, { url: '/git-branch/switch', body: { path: root, branch } })
  assert.equal(back.status, 200)
  assert.equal(back.json.value.name, branch)

  const again = await call(handler, { url: '/git-branch/switch', body: { path: root, branch } })
  assert.equal(again.status, 200)
  assert.equal(again.json.note, null)
})

test('host: switch classifies refusals and rejects unusable branch names', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gbd-refuse-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const main = makeRepo(root)
  git(root, 'switch', '--create', 'other')
  writeFileSync(join(root, 'a.txt'), 'two\n')
  git(root, 'commit', '-am', 'other content')
  git(root, 'switch', main)
  writeFileSync(join(root, 'a.txt'), 'uncommitted\n')
  const { ctx } = makeContext([root])
  const handler = createRequestHandler(ctx)

  const blocked = await call(handler, { url: '/git-branch/switch', body: { path: root, branch: 'other' } })
  assert.equal(blocked.status, 409)
  assert.equal(blocked.json.ok, false)
  assert.equal(blocked.json.error.code, 'dirty-overwrite')
  assert.equal(git(root, 'rev-parse', '--abbrev-ref', 'HEAD'), main)

  for (const branch of ['--force', 'a b', 'x..y', 'x@{1}', '', 'trailing/']) {
    const rejected = await call(handler, { url: '/git-branch/switch', body: { path: root, branch } })
    assert.equal(rejected.status, 400, 'expected 400 for ' + JSON.stringify(branch))
    assert.equal(rejected.json.error.code, 'invalid-branch')
  }

  const missing = await call(handler, { url: '/git-branch/switch', body: { path: root, branch: 'nope' } })
  assert.equal(missing.status, 404)
  assert.equal(missing.json.error.code, 'unknown-branch')

  git(root, 'checkout', '--', 'a.txt')
  const created = await call(handler, { url: '/git-branch/switch', body: { path: root, branch: 'topic', create: true } })
  assert.equal(created.status, 200)
  assert.equal(created.json.value.name, 'topic')
  assert.ok(created.json.value.branches.some((entry) => entry.name === 'topic'))
  assert.equal(git(root, 'rev-parse', '--abbrev-ref', 'HEAD'), 'topic')

  const duplicate = await call(handler, { url: '/git-branch/switch', body: { path: root, branch: 'topic', create: true } })
  assert.equal(duplicate.status, 409)
  assert.equal(duplicate.json.error.code, 'branch-exists')
})

test('host: unknown route and read-only repo state helpers', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gbd-misc-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  makeRepo(root)
  const { ctx } = makeContext([root])
  const handler = createRequestHandler(ctx)

  const missingRoute = await call(handler, { url: '/git-branch/nope', body: { path: root } })
  assert.equal(missingRoute.status, 404)
  assert.equal(missingRoute.json.error.code, 'not-found')

  git(root, 'checkout', '--detach', 'HEAD')
  const detached = await readRepoState(root)
  assert.equal(detached.detached, true)
  assert.equal(detached.name, detached.sha)
})

test('host: branch list parsing and switch failure classification', () => {
  assert.deepEqual(
    parseBranchList('main\t1700000000\nfeat/x\t1700000100\n'),
    [{ name: 'main', at: 1700000000 }, { name: 'feat/x', at: 1700000100 }],
  )
  assert.deepEqual(parseBranchList(''), [])
  assert.deepEqual(parseBranchList('broken-line'), [])

  assert.equal(classifySwitchFailure('error: Your local changes to the following files would be overwritten by checkout', 1).code, 'dirty-overwrite')
  assert.equal(classifySwitchFailure("fatal: 'x' is already used by worktree at '/tmp/x'", 128).code, 'branch-in-use')
  assert.equal(classifySwitchFailure('error: cannot switch branch while merging', 128).code, 'operation-in-progress')
  assert.equal(classifySwitchFailure('', 127).code, 'git-unavailable')
  const generic = classifySwitchFailure('fatal: something odd happened', 128)
  assert.equal(generic.code, 'switch-failed')
  assert.equal(generic.message, 'fatal: something odd happened')

  for (const name of ['main', 'feat/x', 'release-1.2', '中文分支']) {
    assert.equal(isSwitchableBranchName(name), true, name)
  }
  for (const name of ['-x', '', 'a b', 'x..y', 'x\ny', 'x@{1}', 42, null]) {
    assert.equal(isSwitchableBranchName(name), false, String(name))
  }
})

test('host: porcelain v2 parsing separates tracked changes from untracked files', () => {
  const oid = 'a'.repeat(40)
  const text = [
    '# branch.oid ' + oid,
    '# branch.head main',
    '# branch.upstream origin/main',
    '# branch.ab +2 -3',
    '1 .M N... 100644 100644 100644 abcdef abcdef a.txt',
    '2 R. N... 100644 100644 100644 abcdef abcdef R100 new.txt\told.txt',
    '? notes/untracked.txt',
    '? another.txt',
    '',
  ].join('\n')

  const facts = parsePorcelainV2(text)
  assert.equal(facts.oid, oid)
  assert.equal(facts.head, 'main')
  assert.equal(facts.upstream, 'origin/main')
  assert.equal(facts.ahead, 2)
  assert.equal(facts.behind, 3)
  assert.equal(facts.modified, 2, 'ordinary and rename records are tracked changes')
  assert.equal(facts.untracked, 2)

  const unborn = parsePorcelainV2('# branch.oid (initial)\n# branch.head main\n')
  assert.equal(unborn.oid, null)
  assert.equal(unborn.head, 'main')

  const detached = parsePorcelainV2('# branch.oid ' + oid + '\n# branch.head (detached)\n')
  assert.equal(detached.oid, oid)
  assert.equal(detached.head, null, 'detached HEAD is not a branch name')
})

test('host: state reports untracked files, previous branch and unfinished operations', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gbd-facts-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const main = makeRepo(root)
  git(root, 'switch', '--create', 'feature')
  git(root, 'switch', main)

  const clean = await readRepoState(root)
  assert.equal(clean.dirty, 0)
  assert.equal(clean.modified, 0)
  assert.equal(clean.untracked, 0)
  assert.equal(clean.operation, null)
  assert.equal(clean.previous, 'feature', 'the last checkout is remembered')
  assert.equal(clean.sha.length, 7)

  writeFileSync(join(root, 'fresh.txt'), 'new\n')
  const untracked = await readRepoState(root)
  assert.equal(untracked.untracked, 1)
  assert.equal(untracked.modified, 0)
  assert.equal(untracked.dirty, 0, 'untracked files are not tracked changes')

  appendFileSync(join(root, 'a.txt'), 'changed\n')
  const modified = await readRepoState(root)
  assert.equal(modified.modified, 1)
  assert.equal(modified.dirty, 1)
  assert.equal(modified.untracked, 1)

  mkdirSync(join(root, '.git', 'rebase-merge'))
  assert.equal(readOperation(root), 'rebase')
  assert.equal((await readRepoState(root)).operation, 'rebase')
  rmSync(join(root, '.git', 'rebase-merge'), { recursive: true, force: true })

  writeFileSync(join(root, '.git', 'MERGE_HEAD'), 'deadbeef\n')
  assert.equal(readOperation(root), 'merge')
  rmSync(join(root, '.git', 'MERGE_HEAD'))
  assert.equal(readOperation(root), null)
})

test('host: inherited GIT_DIR cannot redirect git away from the workspace', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gbd-env-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const branch = makeRepo(root)

  const previous = process.env.GIT_DIR
  process.env.GIT_DIR = join(root, 'does-not-exist')
  try {
    const state = await readRepoState(root)
    assert.equal(state.repo, true)
    assert.equal(state.name, branch)
    assert.equal(state.root, realpathSync(root))
  } finally {
    if (previous === undefined) delete process.env.GIT_DIR
    else process.env.GIT_DIR = previous
  }
})

test('host: switch plan defers a truncated list to git instead of a false 404', () => {
  assert.equal(planSwitch({ create: false, known: true, truncated: false, sameBranch: false }), 'switch')
  assert.equal(planSwitch({ create: false, known: true, truncated: true, sameBranch: false }), 'switch')
  assert.equal(planSwitch({ create: false, known: false, truncated: false, sameBranch: false }), 'unknown')
  assert.equal(planSwitch({ create: false, known: false, truncated: true, sameBranch: false }), 'switch')
  assert.equal(planSwitch({ create: true, known: true, truncated: false, sameBranch: false }), 'exists')
  assert.equal(planSwitch({ create: true, known: true, truncated: true, sameBranch: false }), 'switch')
  assert.equal(planSwitch({ create: true, known: false, truncated: false, sameBranch: false }), 'switch')
  assert.equal(planSwitch({ create: false, known: true, truncated: false, sameBranch: true }), 'noop')
})

test('host: create validates the ref grammar and reports git conflicts as stable codes', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gbd-create-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  makeRepo(root)
  const { ctx } = makeContext([root])
  const handler = createRequestHandler(ctx)

  for (const branch of ['feat~1', 'feat:1', 'feat?', 'feat*', 'feat[1]', 'feat\\1', 'feat^']) {
    const rejected = await call(handler, { url: '/git-branch/switch', body: { path: root, branch, create: true } })
    assert.equal(rejected.status, 400, 'expected 400 for ' + JSON.stringify(branch))
    assert.equal(rejected.json.error.code, 'invalid-branch')
  }

  const created = await call(handler, { url: '/git-branch/switch', body: { path: root, branch: 'feat-1', create: true } })
  assert.equal(created.status, 200)

  const duplicate = await call(handler, { url: '/git-branch/switch', body: { path: root, branch: 'feat-1', create: true } })
  assert.equal(duplicate.status, 409)
  assert.equal(duplicate.json.error.code, 'branch-exists')
})

test('host: switch classification covers missing refs and existing branches', () => {
  assert.equal(classifySwitchFailure('fatal: invalid reference: nope', 128).code, 'unknown-branch')
  assert.equal(classifySwitchFailure("error: pathspec 'nope' did not match any file(s) known to git", 1).code, 'unknown-branch')
  assert.equal(classifySwitchFailure("fatal: a branch named 'topic' already exists", 128).code, 'branch-exists')
})

test('host: remote refs parse, skip HEAD and group by the longest remote name', () => {
  const text = [
    'refs/remotes/origin/HEAD\trefs/remotes/origin/main\t1700000000',
    'refs/remotes/origin/main\t\t1700000200',
    'refs/remotes/origin/feature/x\t\t1700000100',
    'refs/remotes/team/origin/dev\t\t1700000300',
    'refs/remotes/upstream/main\t\t1700000400',
    'refs/heads/local\t\t1700000500',
    'refs/remotes/stray/thing\t\t1700000600',
    '',
  ].join('\n')
  const rows = parseRemoteRefs(text, ['origin', 'team/origin', 'upstream'])
  assert.deepEqual(rows, [
    { remote: 'origin', name: 'origin/main', at: 1700000200 },
    { remote: 'origin', name: 'origin/feature/x', at: 1700000100 },
    { remote: 'team/origin', name: 'team/origin/dev', at: 1700000300 },
    { remote: 'upstream', name: 'upstream/main', at: 1700000400 },
  ])
  const grouped = groupRemoteRefs(rows, 3)
  assert.equal(grouped.truncated, true)
  assert.deepEqual(grouped.groups.map((group) => group.name), ['origin', 'team/origin'])
  assert.equal(grouped.groups[0].branches.length, 2)
  assert.deepEqual(groupRemoteRefs([], 3), { groups: [], truncated: false })
})

test('host: fetch failure classification covers timeouts, auth, network and missing remotes', () => {
  assert.equal(classifyFetchFailure('', 128, true).code, 'fetch-timeout')
  assert.equal(classifyFetchFailure('', 127).code, 'git-unavailable')
  assert.equal(classifyFetchFailure('fatal: No remote repository specified. Please, specify either a URL or a remote name', 128).code, 'no-remote')
  assert.equal(classifyFetchFailure("fatal: Authentication failed for 'https://example.test/x.git/'", 128).code, 'fetch-auth')
  assert.equal(classifyFetchFailure("fatal: could not read Username for 'https://example.test': terminal prompts disabled", 128).code, 'fetch-auth')
  assert.equal(classifyFetchFailure("fatal: unable to access 'https://example.test/x.git/': Could not resolve host: example.test", 128).code, 'fetch-network')
  assert.equal(classifyFetchFailure("fatal: 'origin' does not appear to be a git repository", 128).code, 'fetch-remote')
  const generic = classifyFetchFailure('fatal: something odd happened', 128)
  assert.equal(generic.code, 'fetch-failed')
  assert.equal(generic.message, 'fatal: something odd happened')
})

/** Repository plus bare remote with origin/<default> and origin/feature. */
function makeRemotePair(base) {
  const remote = join(base, 'remote.git')
  execFileSync('git', ['init', '--bare', '-q', remote], { stdio: 'ignore' })
  const root = join(base, 'repo')
  mkdirSync(root)
  const main = makeRepo(root)
  git(root, 'remote', 'add', 'origin', remote)
  git(root, 'push', '-q', 'origin', main)
  git(root, 'symbolic-ref', '-q', 'HEAD', 'refs/heads/' + main)
  git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/' + main)
  git(root, 'branch', 'feature')
  git(root, 'push', '-q', 'origin', 'feature')
  git(root, 'branch', '-q', '-d', 'feature')
  git(root, 'fetch', '-q', '--prune', 'origin')
  git(root, 'remote', 'set-head', 'origin', '--auto')
  return { root, main, remote }
}

test('host: state reports remote-tracking branches and fetch brings in new ones', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'gbd-remote-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const { root, main, remote } = makeRemotePair(base)
  const { ctx } = makeContext([root])
  const handler = createRequestHandler(ctx)

  const state = await call(handler, { url: '/git-branch/state', body: { path: root } })
  assert.equal(state.status, 200)
  assert.equal(state.json.value.truncated, false)
  assert.equal(state.json.value.remotesTruncated, false)
  assert.equal(state.json.value.hasRemote, true)
  assert.equal(state.json.value.remotes.length, 1)
  assert.equal(state.json.value.remotes[0].name, 'origin')
  assert.deepEqual(
    state.json.value.remotes[0].branches.map((entry) => entry.name).sort(),
    ['origin/feature', 'origin/' + main].sort(),
    'origin/HEAD is a symbolic ref and is skipped',
  )
  assert.equal(state.json.value.remotes[0].branches.every((entry) => typeof entry.at === 'number'), true)

  const other = join(base, 'other')
  execFileSync('git', ['clone', '-q', remote, other], { stdio: 'ignore' })
  git(other, 'config', 'user.email', 'dock@example.test')
  git(other, 'config', 'user.name', 'Dock Test')
  git(other, 'switch', '-q', '--create', 'fresh')
  writeFileSync(join(other, 'b.txt'), 'b\n')
  git(other, 'add', '-A')
  git(other, 'commit', '-q', '-m', 'fresh')
  git(other, 'push', '-q', 'origin', 'fresh')

  const before = await readRepoState(root)
  assert.equal(before.remotes[0].branches.some((entry) => entry.name === 'origin/fresh'), false)

  const fetched = await call(handler, { url: '/git-branch/fetch', body: { path: root } })
  assert.equal(fetched.status, 200)
  assert.equal(fetched.json.ok, true)
  assert.equal(fetched.json.note, null)
  assert.equal(fetched.json.value.remotes[0].branches.some((entry) => entry.name === 'origin/fresh'), true)

  const plain = join(base, 'plain')
  mkdirSync(plain)
  makeRepo(plain)
  const plainHandler = createRequestHandler(makeContext([plain]).ctx)
  const plainState = await call(plainHandler, { url: '/git-branch/state', body: { path: plain } })
  assert.equal(plainState.json.value.hasRemote, false)
  assert.deepEqual(plainState.json.value.remotes, [])
  const noRemote = await call(plainHandler, { url: '/git-branch/fetch', body: { path: plain } })
  assert.equal(noRemote.status, 409)
  assert.equal(noRemote.json.error.code, 'no-remote')
})

test('host: create honours local and remote start points and rejects bad ones', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'gbd-start-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const { root, main } = makeRemotePair(base)
  const { ctx } = makeContext([root])
  const handler = createRequestHandler(ctx)

  const fromRemote = await call(handler, {
    url: '/git-branch/switch',
    body: { path: root, branch: 'tracked', create: true, startPoint: 'origin/feature' },
  })
  assert.equal(fromRemote.status, 200)
  assert.equal(fromRemote.json.value.name, 'tracked')
  assert.equal(fromRemote.json.value.upstream, 'origin/feature')
  assert.equal(git(root, 'rev-parse', '--abbrev-ref', 'tracked@{u}'), 'origin/feature')

  git(root, 'branch', 'base-branch', main)
  const fromLocal = await call(handler, {
    url: '/git-branch/switch',
    body: { path: root, branch: 'from-local', create: true, startPoint: 'base-branch' },
  })
  assert.equal(fromLocal.status, 200)
  assert.equal(fromLocal.json.value.name, 'from-local')
  assert.equal(fromLocal.json.value.upstream, null, 'a local start point sets no upstream')
  assert.equal(git(root, 'rev-parse', '--abbrev-ref', 'HEAD'), 'from-local')

  const withoutCreate = await call(handler, {
    url: '/git-branch/switch',
    body: { path: root, branch: main, startPoint: 'origin/feature' },
  })
  assert.equal(withoutCreate.status, 400)
  assert.equal(withoutCreate.json.error.code, 'bad-request')

  const unknown = await call(handler, {
    url: '/git-branch/switch',
    body: { path: root, branch: 'x-new', create: true, startPoint: 'origin/nope' },
  })
  assert.equal(unknown.status, 404)
  assert.equal(unknown.json.error.code, 'unknown-start-point')

  const invalid = await call(handler, {
    url: '/git-branch/switch',
    body: { path: root, branch: 'y-new', create: true, startPoint: '--force' },
  })
  assert.equal(invalid.status, 400)
  assert.equal(invalid.json.error.code, 'invalid-start-point')
})

test('host: config schema defaults and volatile client fields', () => {
  const config = Config({})
  assert.equal(config.maxBranches, 500)
  assert.equal(config.maxRemotes, 500)
  assert.equal(typeof config.activeClass.get, 'function')
  assert.equal(typeof config.staleMs.get, 'function')
  assert.equal(config.activeClass.get(), 'gbd-row-active')
  assert.equal(config.staleMs.get(), 5000)
  const custom = Config({ activeClass: 'my-current', staleMs: 1200, maxBranches: 20, maxRemotes: 30 })
  assert.equal(custom.activeClass.get(), 'my-current')
  assert.equal(custom.staleMs.get(), 1200)
  assert.equal(custom.maxBranches, 20)
  assert.equal(custom.maxRemotes, 30)
  assert.throws(() => Config({ staleMs: -1 }))
})

test('host: configured list caps truncate local and remote branches', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'gbd-caps-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const { root } = makeRemotePair(base)
  for (let index = 0; index < 5; index += 1) git(root, 'branch', 'local-' + index)
  const state = await readRepoState(root, { maxBranches: 2, maxRemotes: 1 })
  assert.equal(state.truncated, true)
  assert.equal(state.branches.length, 2)
  assert.equal(state.remotesTruncated, true)
  assert.equal(state.remotes.flatMap((group) => group.branches).length, 1)
  assert.deepEqual(state.limits, {
    maxBranches: 2,
    maxRemotes: 1,
    scanDepth: 2,
    scanRepos: 12,
    protectedBranches: [],
  })
})

test('host: scan finds nested repositories two levels deep and stops at a repository root', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'gbd-scan-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  // depth 1
  mkdirSync(join(base, 'alpha'))
  makeRepo(join(base, 'alpha'))
  // depth 2 through a plain directory
  mkdirSync(join(base, 'beta', 'gamma'), { recursive: true })
  makeRepo(join(base, 'beta', 'gamma'))
  // depth 3: beyond the default
  mkdirSync(join(base, 'beta', 'gamma', 'delta'))
  makeRepo(join(base, 'beta', 'gamma', 'delta'))
  // skipped: node_modules and hidden directories
  mkdirSync(join(base, 'node_modules', 'vendored'), { recursive: true })
  makeRepo(join(base, 'node_modules', 'vendored'))
  mkdirSync(join(base, '.hidden', 'inner'), { recursive: true })
  makeRepo(join(base, '.hidden', 'inner'))
  // a repository nested inside another repository is not descended into
  mkdirSync(join(base, 'alpha', 'vendor', 'thing'), { recursive: true })
  makeRepo(join(base, 'alpha', 'vendor', 'thing'))
  writeFileSync(join(base, 'notes.txt'), 'plain\n')

  const scan = await scanRepositories(base)
  assert.deepEqual(scan.repos.map((entry) => entry.name).sort(), ['alpha', 'gamma'])
  assert.equal(scan.truncated, false)
  const alpha = scan.repos.find((entry) => entry.name === 'alpha')
  assert.equal(alpha.root, join(base, 'alpha'))
  assert.equal(typeof alpha.branch, 'string')
  assert.equal(alpha.detached, false)
  assert.equal(alpha.operation, null)
  assert.equal(alpha.modified, 0)
  // The nested repository under alpha/vendor is untracked, but never listed
  // as its own entry: the walk stops at alpha's root.
  assert.equal(alpha.untracked, 1)
})

test('host: scan honours depth and repository caps', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'gbd-scan-caps-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  mkdirSync(join(base, 'one'))
  makeRepo(join(base, 'one'))
  mkdirSync(join(base, 'two'))
  makeRepo(join(base, 'two'))

  // Depth 0 keeps only the scanned directory itself (not a repository here).
  const shallow = await scanRepositories(base, { scanDepth: 0 })
  assert.deepEqual(shallow.repos, [])

  // Depth 1 reaches direct children only.
  const oneLevel = await scanRepositories(base, { scanDepth: 1 })
  assert.deepEqual(oneLevel.repos.map((entry) => entry.name).sort(), ['one', 'two'])

  // A repository cap stops the walk and reports truncation.
  const capped = await scanRepositories(base, { scanDepth: 2, scanRepos: 1 })
  assert.equal(capped.repos.length, 1)
  assert.equal(capped.truncated, true)
})

test('host: push updates the upstream and reports a fresh snapshot', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'gbd-push-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const { root, main, remote } = makeRemotePair(base)
  git(root, 'branch', '--set-upstream-to=origin/' + main, main)
  writeFileSync(join(root, 'b.txt'), 'two\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'second')
  const { ctx } = makeContext([root])
  const handler = createRequestHandler(ctx)

  const pushed = await call(handler, { url: '/git-branch/push', body: { path: root } })
  assert.equal(pushed.status, 200)
  assert.equal(pushed.json.ok, true)
  assert.equal(pushed.json.value.ahead, 0)
  assert.equal(pushed.json.value.behind, 0)
  assert.equal(git(remote, 'rev-parse', main), git(root, 'rev-parse', 'HEAD'))
})

test('host: push without an upstream is refused before git runs', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gbd-push-noup-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  makeRepo(root)
  const { ctx } = makeContext([root])
  const handler = createRequestHandler(ctx)

  const refused = await call(handler, { url: '/git-branch/push', body: { path: root } })
  assert.equal(refused.status, 409)
  assert.equal(refused.json.error.code, 'no-upstream')
})

test('host: push of a diverged branch is rejected and force push honours protection', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'gbd-push-reject-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const { root, main, remote } = makeRemotePair(base)
  git(root, 'branch', '--set-upstream-to=origin/' + main, main)
  // Another clone moves the remote forward, so the local branch diverges.
  const other = join(base, 'other')
  execFileSync('git', ['clone', '-q', remote, other], { stdio: 'ignore' })
  git(other, 'config', 'user.email', 'dock@example.test')
  git(other, 'config', 'user.name', 'Dock Test')
  writeFileSync(join(other, 'c.txt'), 'three\n')
  git(other, 'add', '-A')
  git(other, 'commit', '-q', '-m', 'remote work')
  git(other, 'push', '-q', 'origin', main)
  writeFileSync(join(root, 'b.txt'), 'two\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'local work')

  const { ctx } = makeContext([root])
  const handler = createRequestHandler(ctx)
  const rejected = await call(handler, { url: '/git-branch/push', body: { path: root } })
  assert.equal(rejected.status, 409)
  assert.equal(rejected.json.error.code, 'push-rejected')

  const guarded = createRequestHandler(ctx, { protectedBranches: [main] })
  const forced = await call(guarded, { url: '/git-branch/push', body: { path: root, force: true } })
  assert.equal(forced.status, 409)
  assert.equal(forced.json.error.code, 'push-protected')
})

test('host: push failure classifier covers upstream, rejection, auth, network and timeout', () => {
  assert.equal(classifyPushFailure('fatal: The current branch x has no upstream branch', 128).code, 'no-upstream')
  assert.equal(classifyPushFailure(' ! [rejected] main -> main (non-fast-forward)', 1).code, 'push-rejected')
  assert.equal(classifyPushFailure('remote: Permission to x denied\nfatal: Authentication failed', 128).code, 'push-auth')
  assert.equal(classifyPushFailure('fatal: unable to access https://x: Could not resolve host: x', 128).code, 'push-network')
  assert.equal(classifyPushFailure('', 124, true).code, 'push-timeout')
  assert.equal(classifyPushFailure('something odd', 1).code, 'push-failed')
})

test('host: rename and delete move local branches with safe refusal codes', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'gbd-mutate-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'repo')
  mkdirSync(root)
  const main = makeRepo(root)
  git(root, 'branch', 'feature')
  git(root, 'switch', '-q', 'feature')
  writeFileSync(join(root, 'f.txt'), 'f\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'feature work')
  git(root, 'switch', '-q', main)
  const { ctx } = makeContext([root])
  const handler = createRequestHandler(ctx)

  const renamed = await call(handler, {
    url: '/git-branch/rename',
    body: { path: root, branch: 'feature', newName: 'feature-2' },
  })
  assert.equal(renamed.status, 200)
  assert.equal(renamed.json.value.branches.some((entry) => entry.name === 'feature-2'), true)
  assert.equal(renamed.json.value.branches.some((entry) => entry.name === 'feature'), false)
  assert.equal(renamed.json.value.name, main)

  const bad = await call(handler, {
    url: '/git-branch/rename',
    body: { path: root, branch: 'feature-2', newName: 'bad~name' },
  })
  assert.equal(bad.status, 400)
  assert.equal(bad.json.error.code, 'invalid-branch')

  const missing = await call(handler, {
    url: '/git-branch/rename',
    body: { path: root, branch: 'nope', newName: 'other' },
  })
  assert.equal(missing.status, 404)
  assert.equal(missing.json.error.code, 'unknown-branch')

  const exists = await call(handler, {
    url: '/git-branch/rename',
    body: { path: root, branch: 'feature-2', newName: main },
  })
  assert.equal(exists.status, 409)
  assert.equal(exists.json.error.code, 'branch-exists')

  const deleteCurrent = await call(handler, {
    url: '/git-branch/delete',
    body: { path: root, branch: main },
  })
  assert.equal(deleteCurrent.status, 409)
  assert.equal(deleteCurrent.json.error.code, 'branch-current')

  git(root, 'switch', '-q', 'feature-2')
  git(root, 'switch', '-q', main)
  git(root, 'branch', 'merged-done', main)
  const deleted = await call(handler, {
    url: '/git-branch/delete',
    body: { path: root, branch: 'merged-done' },
  })
  assert.equal(deleted.status, 200)
  assert.equal(deleted.json.value.branches.some((entry) => entry.name === 'merged-done'), false)

  const unmerged = await call(handler, {
    url: '/git-branch/delete',
    body: { path: root, branch: 'feature-2' },
  })
  assert.equal(unmerged.status, 409)
  assert.equal(unmerged.json.error.code, 'branch-unmerged')

  const inUse = await call(handler, {
    url: '/git-branch/rename',
    body: { path: root, branch: 'feature-2', newName: 'feature-3' },
  })
  assert.equal(inUse.status, 200, 'rename works on a non-checked-out branch')
  const renameCurrent = await call(handler, {
    url: '/git-branch/rename',
    body: { path: root, branch: main, newName: 'main-renamed' },
  })
  assert.equal(renameCurrent.status, 200)
  assert.equal(renameCurrent.json.value.name, 'main-renamed')
})

test('host: mutation failure classifier covers merge, worktree and unknown errors', () => {
  assert.equal(classifyMutateFailure('delete', "error: The branch 'x' is not fully merged.", 1).code, 'branch-unmerged')
  assert.equal(classifyMutateFailure('rename', "fatal: a branch named 'x' already exists", 1).code, 'branch-exists')
  assert.equal(classifyMutateFailure('delete', "error: Cannot delete branch 'x' checked out at '/tmp/w'", 1).code, 'branch-in-use')
  assert.equal(classifyMutateFailure('rename', "error: refname refs/heads/x not found", 1).code, 'unknown-branch')
  assert.equal(classifyMutateFailure('rename', 'fatal: invalid reference: x', 1).code, 'invalid-branch')
  assert.equal(classifyMutateFailure('delete', 'something odd', 1).code, 'delete-failed')
  assert.equal(classifyMutateFailure('rename', '', 127).code, 'git-unavailable')
})

test('host: force delete is a second explicit step and protected names stay', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'gbd-force-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'repo')
  mkdirSync(root)
  const main = makeRepo(root)
  git(root, 'branch', 'unmerged-x')
  git(root, 'switch', '-q', 'unmerged-x')
  writeFileSync(join(root, 'x.txt'), 'x\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'unmerged work')
  git(root, 'switch', '-q', main)
  git(root, 'branch', 'prod')
  const { ctx } = makeContext([root])
  const handler = createRequestHandler(ctx, { protectedBranches: ['prod', 'rel-*'] })

  const refused = await call(handler, {
    url: '/git-branch/delete',
    body: { path: root, branch: 'unmerged-x' },
  })
  assert.equal(refused.status, 409)
  assert.equal(refused.json.error.code, 'branch-unmerged')

  const forced = await call(handler, {
    url: '/git-branch/delete',
    body: { path: root, branch: 'unmerged-x', force: true },
  })
  assert.equal(forced.status, 200)
  assert.equal(forced.json.value.branches.some((entry) => entry.name === 'unmerged-x'), false)

  const protectedRefusal = await call(handler, {
    url: '/git-branch/delete',
    body: { path: root, branch: 'prod', force: true },
  })
  assert.equal(protectedRefusal.status, 409)
  assert.equal(protectedRefusal.json.error.code, 'branch-protected')

  git(root, 'branch', 'rel-1.2')
  const globRefusal = await call(handler, {
    url: '/git-branch/delete',
    body: { path: root, branch: 'rel-1.2', force: true },
  })
  assert.equal(globRefusal.status, 409)
  assert.equal(globRefusal.json.error.code, 'branch-protected')
  const stateWithPatterns = await call(handler, { url: '/git-branch/state', body: { path: root } })
  assert.deepEqual(stateWithPatterns.json.value.limits.protectedBranches, ['prod', 'rel-*'])
  assert.equal(matchBranchPattern('release/1.2', 'release/*'), true)
  assert.equal(matchBranchPattern('hotfix/release/1.2', 'release/*'), false)
  assert.equal(matchBranchPattern('rel-1.2', 'rel-?.*'), true)
  assert.equal(matchBranchPattern('relx1.2', 'rel-?.*'), false)
  assert.equal(matchBranchPattern('main', ''), false)

  const currentForce = await call(handler, {
    url: '/git-branch/delete',
    body: { path: root, branch: main, force: true },
  })
  assert.equal(currentForce.status, 409)
  assert.equal(currentForce.json.error.code, 'branch-current')
  assert.equal((await call(handler, { url: '/git-branch/state', body: { path: root } })).json.value.branches.some((entry) => entry.name === 'prod'), true)
})

/** A second clone of the pair's remote, used to move the remote forward. */
function cloneRemote(base, remote, name) {
  const other = join(base, name)
  execFileSync('git', ['clone', '-q', remote, other], { stdio: 'ignore' })
  git(other, 'config', 'user.email', 'dock@example.test')
  git(other, 'config', 'user.name', 'Dock Test')
  return other
}

test('host: pull fast-forwards a behind branch and reports the fresh snapshot', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'gbd-pull-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const { root, main, remote } = makeRemotePair(base)
  git(root, 'branch', '--set-upstream-to=origin/' + main, main)
  const other = cloneRemote(base, remote, 'other')
  writeFileSync(join(other, 'b.txt'), 'two\n')
  git(other, 'add', '-A')
  git(other, 'commit', '-q', '-m', 'remote work')
  git(other, 'push', '-q', 'origin', main)

  const { ctx } = makeContext([root])
  const handler = createRequestHandler(ctx)
  const pulled = await call(handler, { url: '/git-branch/pull', body: { path: root } })
  assert.equal(pulled.status, 200)
  assert.equal(pulled.json.ok, true)
  assert.equal(pulled.json.value.ahead, 0)
  assert.equal(pulled.json.value.behind, 0)
  assert.equal(existsSync(join(root, 'b.txt')), true)
})

test('host: pull refuses divergence, then integrates with an explicit merge or rebase', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'gbd-pull-diverge-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const { root, main, remote } = makeRemotePair(base)
  git(root, 'branch', '--set-upstream-to=origin/' + main, main)
  const other = cloneRemote(base, remote, 'other')
  writeFileSync(join(other, 'remote.txt'), 'r\n')
  git(other, 'add', '-A')
  git(other, 'commit', '-q', '-m', 'remote work')
  git(other, 'push', '-q', 'origin', main)
  writeFileSync(join(root, 'local.txt'), 'l\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'local work')

  const { ctx } = makeContext([root])
  const handler = createRequestHandler(ctx)
  const refused = await call(handler, { url: '/git-branch/pull', body: { path: root } })
  assert.equal(refused.status, 409)
  assert.equal(refused.json.error.code, 'not-fast-forward')
  assert.equal(existsSync(join(root, 'remote.txt')), false, 'a fast-forward refusal changes nothing')

  const merged = await call(handler, { url: '/git-branch/pull', body: { path: root, strategy: 'merge' } })
  assert.equal(merged.status, 200)
  assert.equal(existsSync(join(root, 'remote.txt')), true)
  assert.equal(Number(git(root, 'rev-list', '--merges', '--count', 'HEAD')) >= 1, true)

  // Rebasing a second divergence keeps history linear.
  writeFileSync(join(other, 'remote2.txt'), 'r2\n')
  git(other, 'add', '-A')
  git(other, 'commit', '-q', '-m', 'remote work 2')
  git(other, 'push', '-q', 'origin', main)
  writeFileSync(join(root, 'local2.txt'), 'l2\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'local work 2')
  const rebased = await call(handler, { url: '/git-branch/pull', body: { path: root, strategy: 'rebase' } })
  assert.equal(rebased.status, 200)
  assert.equal(git(root, 'rev-list', '--merges', '--count', 'origin/' + main + '..HEAD'), '0', 'rebase keeps history linear')
  assert.equal(existsSync(join(root, 'remote2.txt')), true)
  const top = git(root, 'log', '-1', '--format=%s')
  assert.equal(top, 'local work 2', 'rebase replays local commits on top')
})

test('host: pull reports no upstream, dirty trees, conflicts and pending operations', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'gbd-pull-refuse-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const { root, main, remote } = makeRemotePair(base)
  const { ctx } = makeContext([root])
  const handler = createRequestHandler(ctx)

  const noUpstream = await call(handler, { url: '/git-branch/pull', body: { path: root } })
  assert.equal(noUpstream.status, 409)
  assert.equal(noUpstream.json.error.code, 'no-upstream')

  git(root, 'branch', '--set-upstream-to=origin/' + main, main)
  const other = cloneRemote(base, remote, 'other')
  writeFileSync(join(other, 'a.txt'), 'remote\n')
  git(other, 'commit', '-qam', 'remote change')
  git(other, 'push', '-q', 'origin', main)
  writeFileSync(join(root, 'a.txt'), 'local uncommitted\n')
  const dirty = await call(handler, { url: '/git-branch/pull', body: { path: root } })
  assert.equal(dirty.status, 409)
  assert.equal(dirty.json.error.code, 'dirty-overwrite')
  git(root, 'checkout', '--', 'a.txt')

  writeFileSync(join(root, 'a.txt'), 'local committed\n')
  git(root, 'commit', '-qam', 'local change')
  const conflicted = await call(handler, { url: '/git-branch/pull', body: { path: root, strategy: 'merge' } })
  assert.equal(conflicted.status, 409)
  assert.equal(conflicted.json.error.code, 'pull-conflict')
  const midMerge = await call(handler, { url: '/git-branch/state', body: { path: root } })
  assert.equal(midMerge.json.value.operation, 'merge')
  const blocked = await call(handler, { url: '/git-branch/pull', body: { path: root } })
  assert.equal(blocked.status, 409)
  assert.equal(blocked.json.error.code, 'operation-in-progress')
  git(root, 'merge', '--abort')

  const badStrategy = await call(handler, { url: '/git-branch/pull', body: { path: root, strategy: 'octopus' } })
  assert.equal(badStrategy.status, 400)
  assert.equal(badStrategy.json.error.code, 'bad-request')
})

test('host: pull failure classifier covers divergence, conflict, dirty, auth and timeout', () => {
  assert.equal(classifyPullFailure('fatal: Not possible to fast-forward, aborting.', 1).code, 'not-fast-forward')
  assert.equal(classifyPullFailure('CONFLICT (content): Merge conflict in a.txt\nAutomatic merge failed; fix conflicts and then commit the result.', 1).code, 'pull-conflict')
  assert.equal(classifyPullFailure('error: Your local changes to the following files would be overwritten by merge:', 1).code, 'dirty-overwrite')
  assert.equal(classifyPullFailure('fatal: refusing to merge unrelated histories', 1).code, 'unrelated-histories')
  assert.equal(classifyPullFailure("fatal: couldn't find remote ref main", 128).code, 'no-upstream')
  assert.equal(classifyPullFailure('fatal: Authentication failed for https://x', 128).code, 'pull-auth')
  assert.equal(classifyPullFailure('fatal: unable to access https://x: Could not resolve host: x', 128).code, 'pull-network')
  assert.equal(classifyPullFailure('', 124, true).code, 'pull-timeout')
  assert.equal(classifyPullFailure('something odd', 1).code, 'pull-failed')
})
