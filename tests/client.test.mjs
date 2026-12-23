/**
 * Client-half self test: module contract, slot registration, pure helpers and a
 * server-rendered smoke test of the chip against the real React from the DSH
 * checkout (never bundled, resolved at runtime as the plugin expects).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const checkout = process.env.DSH_CHECKOUT ?? '/Users/byt/deepseek-harness'
const checkoutRequire = createRequire(resolve(checkout, 'apps/web/package.json'))

let react = null
let renderToStaticMarkup = null
try {
  react = checkoutRequire('react')
  renderToStaticMarkup = checkoutRequire('react-dom/server').renderToStaticMarkup
} catch (error) {
  console.log('client tests: React unavailable from the checkout, SSR part skipped:', error.message)
}

/** Registered module definition captured from the loader shim. */
let definition = null
globalThis.window = {
  __ModuleLoader__: {
    load(candidate) {
      definition = candidate
    },
  },
}

await import('../client.js')

if (definition === null) throw new Error('client bundle did not call window.__ModuleLoader__.load')
if (react === null) throw new Error('client bundle needs React from the checkout to build its factory')

const shimRequire = (id) => {
  if (id === 'react') return react
  if (id === 'react-dom') return checkoutRequire('react-dom')
  if (id === 'react-dom/server') return checkoutRequire('react-dom/server')
  throw new Error('unexpected require from the client bundle: ' + id)
}

const plugin = definition.factory(shimRequire)
const {
  selectDirectory, describeSnapshot, describeSummary, scanChips, relativeTime, filterBranches, repoLabel, operationLabel,
  remoteEntries, visibleRemoteGroups, localNameForRemote,
  selectableRows, moveActiveIndex, truncationText, readConfigField,
  matchBranchPattern, isProtectedBranch, canOfferForcePush, pullOptions, parseRecentRepos, addRecentRepo, removeRecentRepo, MAX_RECENTS,
  errorText, DICT, NS, ROUTE, DOCK, installStyles, CSS,
} = plugin.__test

/** Build a fake client context, recording what the plugin asks for. */
function makeClientContext() {
  const record = { dicts: [], injected: [], slotSeat: null, registered: [], warns: [], effects: 0 }
  const ctx = {
    effect(run, label) {
      record.effects += 1
      record.effectLabel = label
      return run()
    },
    locale: {
      register(namespace, dictionaries) {
        record.dicts.push({ namespace, dictionaries })
        return () => {}
      },
      subscribe() {
        return () => {}
      },
      getLocale() {
        return { active: 'zh', revision: 7 }
      },
    },
    inject(dependencies, callback) {
      record.injected.push(dependencies)
      return callback({
        slots: {
          inject(key, make) {
            record.slotSeat = key
            return make()
          },
          register(options, component) {
            record.registered.push({ options, component })
            return () => {}
          },
        },
      })
    },
  }
  const originalWarn = console.warn
  console.warn = (...args) => {
    record.warns.push(args)
  }
  record.restore = () => {
    console.warn = originalWarn
  }
  return { ctx, record }
}

test('client: module identity and dependency list', () => {
  assert.equal(definition.id, 'dsh-git-branch-dock')
  assert.deepEqual(plugin.inject, ['slots', 'locale'])
  assert.equal(NS, 'git-branch-dock')
  assert.equal(ROUTE, 'git-branch')
  assert.equal(DOCK, 'conversation.input.dock')
  for (const locale of ['zh', 'en']) {
    for (const key of ['branches', 'loadingLabel', 'notReady', 'filterPlaceholder', 'switchFailed']) {
      assert.equal(typeof DICT[locale][key], 'string', locale + '.' + key)
    }
  }
})

test('client: apply registers dictionaries and claims the composer dock seat', () => {
  const { ctx, record } = makeClientContext()
  try {
    plugin.apply(ctx)
  } finally {
    record.restore()
  }
  assert.equal(record.effects, 1)
  assert.equal(record.dicts.length, 1)
  assert.equal(record.dicts[0].namespace, 'git-branch-dock')
  assert.equal(typeof record.dicts[0].dictionaries.zh.branches, 'string')
  assert.deepEqual(record.injected, [['conversation']])
  assert.equal(record.slotSeat, 'conversation.input.dock')
  assert.equal(record.registered.length, 1)
  assert.deepEqual(record.registered[0].options, {
    name: 'conversation.input.dock',
    id: 'git-branch-dock',
    order: 90,
    locale: 'git-branch-dock',
  })
  assert.equal(typeof record.registered[0].component, 'function')
})

test('client: session directory picks projection, then projection values, then cwd', () => {
  const state = {
    projectionsBySession: new Map([
      ['a', { values: { workingDirectory: '/repo/a' } }],
      ['b', {}],
      ['c', null],
    ]),
    byId: {
      a: { cwd: '/repo/a-cwd' },
      b: { projectionValues: { workingDirectory: '/repo/b' }, cwd: '/repo/b-cwd' },
      c: { cwd: '/repo/c' },
      d: { cwd: '/repo/d' },
    },
  }
  assert.equal(selectDirectory(state, 'a'), '/repo/a')
  assert.equal(selectDirectory(state, 'b'), '/repo/b')
  assert.equal(selectDirectory(state, 'c'), '/repo/c')
  assert.equal(selectDirectory(state, 'd'), '/repo/d')
  assert.equal(selectDirectory(state, 'missing'), '')
  assert.equal(selectDirectory({}, 'a'), '')
  assert.equal(selectDirectory({ byId: { e: {} } }, 'e'), '')
})

test('client: relative time and branch filtering', () => {
  const now = 1_700_000_000
  assert.equal(relativeTime(now, now, true), '刚刚')
  assert.equal(relativeTime(now - 120, now, true), '2 分钟前')
  assert.equal(relativeTime(now - 5 * 3_600, now, false), '5h ago')
  assert.equal(relativeTime(now - 3 * 86_400, now, false), '3d ago')
  assert.equal(relativeTime(null, now, true), '')

  const branches = [
    { name: 'main', at: 10 },
    { name: 'feat/Login', at: 20 },
    { name: 'feat/logout', at: 5 },
  ]
  assert.deepEqual(filterBranches(branches, ''), branches)
  assert.deepEqual(filterBranches(branches, '  '), branches)
  assert.deepEqual(filterBranches(branches, 'login').map((b) => b.name), ['feat/Login'])
  assert.deepEqual(filterBranches(branches, 'logout').map((b) => b.name), ['feat/logout'])
  assert.deepEqual(filterBranches(branches, 'zzz'), [])
  assert.deepEqual(filterBranches(undefined, 'x'), [])
})

test('client: failure text stays readable for known and unknown codes', () => {
  assert.match(errorText({ code: 'dirty-overwrite' }, true), /未提交|覆盖/)
  assert.match(errorText({ code: 'dirty-overwrite' }, false), /uncommitted|overwritten/i)
  assert.match(errorText({ code: 'git-unavailable' }, true), /git/)
  assert.equal(errorText({ code: 'splat', message: 'boom' }, true), 'boom')
  assert.equal(errorText(null, true), '操作失败。')
})

test('client: remote groups flatten, filter and derive the local branch name', () => {
  const remotes = [
    { name: 'origin', branches: [{ name: 'origin/main', at: 10 }, { name: 'origin/feat/x', at: 20 }] },
    { name: 'team/origin', branches: [{ name: 'team/origin/dev', at: 30 }] },
    { name: 'empty', branches: [] },
    null,
  ]
  assert.deepEqual(remoteEntries(remotes), [
    { name: 'origin/main', at: 10, remote: 'origin' },
    { name: 'origin/feat/x', at: 20, remote: 'origin' },
    { name: 'team/origin/dev', at: 30, remote: 'team/origin' },
  ])
  assert.deepEqual(remoteEntries(undefined), [])
  assert.deepEqual(remoteEntries([{ name: 'origin', branches: [null, { name: '' }, { name: 'origin/main' }] }]), [
    { name: 'origin/main', at: null, remote: 'origin' },
  ])

  assert.deepEqual(visibleRemoteGroups(remotes, '').map((group) => [group.name, group.branches.length]), [['origin', 2], ['team/origin', 1]])
  assert.deepEqual(visibleRemoteGroups(remotes, 'FEAT').map((group) => group.branches.map((entry) => entry.name)), [['origin/feat/x']])
  assert.deepEqual(visibleRemoteGroups(remotes, 'zzz'), [])
  assert.deepEqual(visibleRemoteGroups(undefined, ''), [])

  assert.equal(localNameForRemote('origin', { name: 'origin/main' }), 'main')
  assert.equal(localNameForRemote('team/origin', { name: 'team/origin/dev' }), 'dev')
  assert.equal(localNameForRemote('origin', { name: 'weird' }), 'weird')
})

test('client: fetch, pull and start-point failures have localized copy in both locales', () => {
  for (const code of ['fetch-timeout', 'no-remote', 'fetch-auth', 'fetch-network', 'fetch-remote', 'fetch-failed', 'pull-timeout', 'pull-conflict', 'not-fast-forward', 'unrelated-histories', 'pull-auth', 'pull-network', 'pull-remote', 'pull-failed', 'unknown-start-point', 'invalid-start-point', 'not-found', 'bad-request']) {
    assert.equal(typeof DICT.zh.error[code], 'string', code)
    assert.equal(typeof DICT.en.error[code], 'string', code)
    assert.match(errorText({ code }, true), /[\u4e00-\u9fff]/, code + ' zh')
    assert.match(errorText({ code }, false), /[a-z]/i, code + ' en')
  }
  for (const key of ['fetch', 'fetching', 'fetched', 'pull', 'pulling', 'pulled', 'pullMerge', 'pullMergeConfirm', 'pullRebase', 'pullRebaseConfirm', 'pullOfferNote', 'startPoint', 'startPointHead', 'localGroup', 'remoteGroup', 'remoteBranches', 'remotesTruncated']) {
    assert.equal(typeof DICT.zh[key], 'string', key)
    assert.equal(typeof DICT.en[key], 'string', key)
  }
})

test('client: merge and rebase are only offered after a fast-forward refusal', () => {
  assert.deepEqual(pullOptions({ code: 'not-fast-forward' }), ['merge', 'rebase'])
  assert.deepEqual(pullOptions({ code: 'pull-conflict' }), [])
  assert.deepEqual(pullOptions({ code: 'pull-auth' }), [])
  assert.deepEqual(pullOptions({ code: 'dirty-overwrite' }), [])
  assert.deepEqual(pullOptions(null), [])
})

test('client: describeSnapshot covers ready, detached, loading and not-a-repo', () => {
  const t = (key) => DICT.zh[key]
  assert.deepEqual(describeSnapshot({ repo: false }, { t }), { hidden: true })

  const loading = describeSnapshot(null, { loading: true, t })
  assert.equal(loading.hidden, false)
  assert.equal(loading.label, DICT.zh.loadingLabel)
  assert.equal(loading.state, 'idle')
  assert.deepEqual(loading.metrics, [])

  const failed = describeSnapshot(null, { loading: false, failure: { code: 'x' }, t })
  assert.equal(failed.state, 'error')
  assert.equal(failed.label, DICT.zh.notReady)

  const ready = describeSnapshot({
    repo: true,
    name: 'feat/x',
    detached: false,
    sha: 'abc1234',
    root: '/repo',
    ahead: 2,
    behind: 1,
    dirty: 3,
  }, { t })
  assert.equal(ready.hidden, false)
  assert.equal(ready.label, 'feat/x')
  assert.equal(ready.state, 'ready')
  assert.equal(ready.current, 'feat/x')
  assert.deepEqual(ready.metrics.map((m) => m.kind), ['ahead', 'behind', 'dirty'])
  assert.deepEqual(ready.metrics.map((m) => m.text), ['↑2', '↓1', '●3'])

  const detached = describeSnapshot({ repo: true, detached: true, sha: 'deadbee', ahead: 0, behind: 0, dirty: 0 }, { t })
  assert.equal(detached.label, 'HEAD · deadbee')
  assert.equal(detached.state, 'detached')
  assert.equal(detached.current, null)
})

test('client: describeSummary mirrors the chip for nested repository summaries', () => {
  const t = (key) => DICT.zh[key]
  assert.equal(describeSummary(null, { t }).label, DICT.zh.notReady)

  const ready = describeSummary(
    { root: '/w/api', name: 'api', branch: 'main', detached: false, sha: 'abc1234', ahead: 2, behind: 1, modified: 3, untracked: 4, operation: null },
    { t },
  )
  assert.equal(ready.label, 'main')
  assert.deepEqual(ready.metrics.map((metric) => metric.text), ['↑2', '↓1', '●3', '✚4'])
  assert.equal(ready.state, 'ready')
  assert.equal(ready.metrics[0].title, DICT.zh.aheadTitle)

  const busy = describeSummary(
    { root: '/w/api', name: 'api', branch: 'main', detached: false, sha: 'abc1234', ahead: 0, behind: 0, modified: 0, untracked: 0, operation: 'merge' },
    { t },
  )
  assert.equal(busy.state, 'busy')
  assert.equal(busy.metrics[0].text, DICT.zh.opMerge)

  const detached = describeSummary(
    { root: '/w/x', name: 'x', branch: null, detached: true, sha: 'deadbee', ahead: 0, behind: 0, modified: 0, untracked: 0, operation: null },
    { t },
  )
  assert.equal(detached.label, 'HEAD · deadbee')
  assert.equal(detached.state, 'detached')
})

test('client: scanChips dedupes roots and drops the focused repository', () => {
  const scan = {
    repos: [
      { root: '/w/a', name: 'a' },
      { root: '/w/b', name: 'b' },
      { root: '/w/a', name: 'a-again' },
      { root: 42 },
      null,
    ],
  }
  assert.deepEqual(scanChips(scan, '/w/b').map((entry) => entry.name), ['a'])
  assert.deepEqual(scanChips(null, '/w/a'), [])
})

test('client: stylesheet lays the repository chips out side by side', () => {
  assert.match(CSS, /\.gbd-chips \{[^}]*display: flex/)
  assert.match(CSS, /\.gbd-chips \{[^}]*flex-wrap: wrap/)
})

test('client: untracked files, an unfinished operation and the previous branch reach the view model', () => {
  const t = (key) => DICT.zh[key]
  const view = describeSnapshot({
    repo: true,
    name: 'main',
    detached: false,
    sha: 'abc1234',
    root: '/repo',
    ahead: 0,
    behind: 0,
    dirty: 0,
    modified: 0,
    untracked: 4,
    operation: 'rebase',
    previous: 'feat/x',
  }, { t })

  assert.equal(view.state, 'busy')
  assert.equal(view.operation, 'rebase')
  assert.equal(view.previous, 'feat/x')
  assert.deepEqual(view.metrics.map((m) => m.kind), ['untracked', 'operation'])
  assert.deepEqual(view.metrics.map((m) => m.text), ['✚4', DICT.zh.opRebase])
  assert.equal(view.metrics[0].title, DICT.zh.untrackedTitle)
  assert.equal(view.metrics[1].title, DICT.zh.operationNote)

  const plain = describeSnapshot({ repo: true, name: 'main', detached: false, sha: 'abc1234', dirty: 2, untracked: 0, operation: null, previous: null }, { t })
  assert.equal(plain.state, 'ready')
  assert.equal(plain.operation, null)
  assert.equal(plain.previous, null)
  assert.deepEqual(plain.metrics.map((m) => m.kind), ['dirty'])

  assert.equal(operationLabel('merge', t), DICT.zh.opMerge)
  assert.equal(operationLabel('cherry-pick', t), DICT.zh.opCherryPick)
  assert.equal(operationLabel('species', t), 'species', 'unknown kinds fall through verbatim')
  const en = (key) => DICT.en[key]
  assert.equal(operationLabel('merge', en), DICT.en.opMerge)
})

test('client: both locales carry the same dictionary keys', () => {
  const zh = Object.keys(DICT.zh).sort()
  const en = Object.keys(DICT.en).sort()
  assert.deepEqual(zh, en)
  const zhErrors = Object.keys(DICT.zh.error).sort()
  const enErrors = Object.keys(DICT.en.error).sort()
  assert.deepEqual(zhErrors, enErrors)
})

test('client: the dock wrapper rides the composer card band, so the chip lines up with the input', () => {
  const block = plugin.__test.CSS.match(/\.gbd-wrap\s*\{([^}]*)\}/)
  assert.ok(block, 'stylesheet declares .gbd-wrap')
  const rule = block[1]
  // Same horizontal band as InputBar `.card`: card max width, the shared side
  // clearance on both edges, and auto margins to center it in a wide column.
  assert.match(rule, /max-width:\s*var\(--dsh-composer-card-max-width/)
  assert.match(rule, /margin-inline:\s*auto/)
  const width = rule.match(/width:\s*calc\(([^;]*)\)/)
  assert.ok(width, '.gbd-wrap sets a calc width')
  assert.equal(width[1].match(/--dsh-composer-side-clearance/g)?.length, 2, 'subtracts the clearance twice')
})

test('client: a hot-reloaded bundle refreshes the installed stylesheet in place', () => {
  const head = { children: [], appendChild(node) { this.children.push(node); node.parent = this } }
  const document = {
    head,
    getElementById(id) {
      return head.children.find(node => node.id === id) ?? null
    },
    createElement(tag) {
      return { tagName: tag, id: '', textContent: '' }
    },
  }
  const previous = globalThis.document
  globalThis.document = document
  try {
    installStyles()
    installStyles()
    assert.equal(head.children.length, 1, 'one sheet per document')
    const sheet = head.children[0]
    assert.equal(sheet.id, 'dsh-git-branch-dock-styles')
    assert.equal(sheet.textContent, CSS)

    // A hot reload replaces the bundle but leaves the seat's sheet mounted; the
    // second mount must carry the new CSS instead of keeping the stale text.
    sheet.textContent = '.gbd-wrap { display: inline-flex; }'
    installStyles()
    assert.equal(head.children.length, 1)
    assert.equal(sheet.textContent, CSS)
    assert.match(sheet.textContent, /composer-card-max-width/)
  } finally {
    if (previous === undefined) delete globalThis.document
    else globalThis.document = previous
  }
})

test('client: repoLabel prefers the directory basename', () => {
  assert.equal(repoLabel('/Users/byt/projects/demo'), 'demo')
  assert.equal(repoLabel('/Users/byt/projects/demo/'), 'demo')
  assert.equal(repoLabel(''), '')
  assert.equal(repoLabel(null), '')
})

test('client: server render shows the chip above the composer', { skip: renderToStaticMarkup === null }, () => {
  const { ctx, record } = makeClientContext()
  try {
    plugin.apply(ctx)
  } finally {
    record.restore()
  }
  const component = record.registered[0].component
  const sessionState = {
    projectionsBySession: new Map([['s1', { values: { workingDirectory: '/repo/demo' } }]]),
    byId: { s1: { cwd: '/repo/demo' } },
  }
  const html = renderToStaticMarkup(react.createElement(component, {
    sessionId: 's1',
    useSessions: (selector) => selector(sessionState),
  }))
  assert.match(html, /class="gbd-chip"/)
  assert.match(html, /读取分支|分支不可用/)
  assert.match(html, /aria-haspopup="dialog"/)

  const blank = renderToStaticMarkup(react.createElement(component, {
    sessionId: 'nope',
    useSessions: (selector) => selector({ projectionsBySession: new Map(), byId: {} }),
  }))
  assert.equal(blank, '')
})

test('client: keyboard order flattens local then remote rows and wraps around', () => {
  const visibleLocal = [{ name: 'main' }, { name: 'feat' }]
  const visibleRemotes = [
    { name: 'origin', branches: [{ name: 'origin/main' }, { name: 'origin/dev' }] },
    { name: 'upstream', branches: [{ name: 'upstream/next' }] },
  ]
  const rows = selectableRows(visibleLocal, visibleRemotes)
  assert.deepEqual(rows.map((row) => row.kind + ':' + row.name), [
    'local:main', 'local:feat', 'remote:origin/main', 'remote:origin/dev', 'remote:upstream/next',
  ])
  assert.equal(rows[2].remote, 'origin')
  assert.equal(moveActiveIndex(-1, 1, 5), 0)
  assert.equal(moveActiveIndex(-1, -1, 5), 4)
  assert.equal(moveActiveIndex(4, 1, 5), 0)
  assert.equal(moveActiveIndex(0, -1, 5), 4)
  assert.equal(moveActiveIndex(0, 1, 0), -1)
  assert.equal(moveActiveIndex(-1, 1, 0), -1)
})

test('client: truncation notes follow the configured list caps', () => {
  const repo = { limits: { maxBranches: 20, maxRemotes: 30 } }
  assert.equal(truncationText('仅显示最近 {max} 个分支', repo, 'branches'), '仅显示最近 20 个分支')
  assert.equal(truncationText('仅显示最近 {max} 个远端跟踪分支', repo, 'remotes'), '仅显示最近 30 个远端跟踪分支')
  assert.equal(truncationText('仅显示最近 {max} 个分支', null, 'branches'), '仅显示最近 500 个分支')
})

test('client: synced config reads refs with type-checked fallbacks', () => {
  const { ctx, record } = makeClientContext()
  try {
    plugin.apply(ctx, {
      activeClass: { get: () => 'custom-current', subscribe: () => () => {} },
      staleMs: { get: () => 1200, subscribe: () => () => {} },
    })
  } finally {
    record.restore()
  }
  assert.equal(readConfigField('activeClass', 'gbd-row-active', (value) => typeof value === 'string'), 'custom-current')
  assert.equal(readConfigField('staleMs', 5000, (value) => typeof value === 'number' && value >= 0), 1200)
  assert.equal(readConfigField('missing', 'fallback', () => true), 'fallback')
  try {
    plugin.apply(ctx, { staleMs: { get: () => 'not-a-number' } })
  } finally {
    record.restore()
  }
  assert.equal(readConfigField('staleMs', 5000, (value) => typeof value === 'number'), 5000)
  try {
    plugin.apply(ctx)
  } finally {
    record.restore()
  }
  assert.equal(readConfigField('activeClass', 'gbd-row-active', () => true), 'gbd-row-active')
})

test('client: new styles cover active row, row actions and the narrow-screen sheet', () => {
  for (const fragment of ['.gbd-row-actions', '.gbd-row-act', '.gbd-confirm-row', '.gbd-rename-form', '.gbd-panel[data-sheet="true"]', '.gbd-row[data-active="true"]']) {
    assert.equal(CSS.includes(fragment), true, fragment)
  }
})

test('client: protection patterns mirror the host glob rules', () => {
  assert.equal(matchBranchPattern('release/1.2', 'release/*'), true)
  assert.equal(matchBranchPattern('release/1.2/hotfix', 'release/*'), true)
  assert.equal(matchBranchPattern('hotfix/release/1.2', 'release/*'), false)
  assert.equal(matchBranchPattern('main', 'main'), true)
  assert.equal(matchBranchPattern('main', ''), false)
  assert.equal(matchBranchPattern('rel-1.2', 'rel-?.*'), true)
  assert.equal(isProtectedBranch('main', ['main', 'release/*']), true)
  assert.equal(isProtectedBranch('release/2', ['main', 'release/*']), true)
  assert.equal(isProtectedBranch('feat', ['main']), false)
  assert.equal(isProtectedBranch('feat', undefined), false)
})

test('client: force push is only offered after a rejection on an unprotected branch', () => {
  assert.equal(canOfferForcePush({ code: 'push-rejected' }, 'feat', ['main']), true)
  assert.equal(canOfferForcePush({ code: 'push-rejected' }, 'main', ['main']), false)
  assert.equal(canOfferForcePush({ code: 'push-rejected' }, null, ['main']), false)
  assert.equal(canOfferForcePush({ code: 'push-auth' }, 'feat', ['main']), false)
  assert.equal(canOfferForcePush(null, 'feat', ['main']), false)
})

test('client: recent repositories round-trip, dedupe and cap', () => {
  assert.deepEqual(parseRecentRepos(null), [])
  assert.deepEqual(parseRecentRepos('not json'), [])
  assert.deepEqual(parseRecentRepos('{"a":1}'), [])
  assert.deepEqual(parseRecentRepos(JSON.stringify([
    { path: '/a/one', name: 'one' },
    { path: 'relative', name: 'bad' },
    { path: '/a/one', name: 'dup' },
    { path: '/a/two' },
  ])), [{ path: '/a/one', name: 'one' }, { path: '/a/two', name: 'two' }])

  let list = []
  for (let index = 0; index < MAX_RECENTS + 3; index += 1) list = addRecentRepo(list, { path: '/r/' + index })
  assert.equal(list.length, MAX_RECENTS)
  assert.equal(list[0].path, '/r/' + (MAX_RECENTS + 2))
  list = addRecentRepo(list, { path: '/r/5' })
  assert.equal(list[0].path, '/r/5')
  assert.equal(list.filter((item) => item.path === '/r/5').length, 1)
  assert.equal(addRecentRepo(list, { path: 'relative' }).length, MAX_RECENTS)
  assert.deepEqual(removeRecentRepo(list, '/r/5').some((item) => item.path === '/r/5'), false)
  assert.deepEqual(removeRecentRepo(undefined, '/x'), [])
})

test('client: repository switcher styles are installed with the bundle', () => {
  for (const fragment of ['.gbd-repo-menu', '.gbd-repo-row', '.gbd-repo-path', '.gbd-repo-btn', '.gbd-lock']) {
    assert.equal(CSS.includes(fragment), true, fragment)
  }
})
