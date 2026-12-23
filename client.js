/**
 * Browser half of the git-branch dock: a compact branch chip that mounts on
 * the composer input dock (the row directly above the input box) and a small
 * upward popover that switches local branches in place.
 *
 * The chip renders only when the Session's working directory is a git
 * repository. Every git fact arrives through this package's host
 * `/git-branch/*` routes; all mutating verbs run host-side.
 *
 * Module contract for DSH client plugins:
 * - the package declares `exports["./client"]` and registers nothing itself;
 * - this script only calls `window.__ModuleLoader__.load({...})`;
 * - React, ReactDOM and the Cordis client runtime come from the module table;
 * - browser assets are relative URLs on purpose (the served `index.html`
 *   declares `<base href="./">`, so a root-absolute path breaks under a
 *   sub-path deployment).
 *
 * @module dsh-git-branch-dock/client
 */
window.__ModuleLoader__.load({
  id: 'dsh-git-branch-dock',
  factory(require) {
    const React = require('react')
    const {
      Fragment,
      useCallback,
      useEffect,
      useRef,
      useState,
      useSyncExternalStore,
    } = React
    const h = React.createElement

    /** ReactDOM portal, when the module table exposes it. */
    let createPortal = null
    try {
      const ReactDOM = require('react-dom')
      createPortal = typeof ReactDOM.createPortal === 'function' ? ReactDOM.createPortal : null
    } catch {
      createPortal = null
    }

    /** Dictionary namespace owned by this plugin. */
    const NS = 'git-branch-dock'
    /** Host route prefix; relative so `base href` deployments keep working. */
    const ROUTE = 'git-branch'
    /** Slot this chip mounts into: the dock row above the composer. */
    const DOCK = 'conversation.input.dock'
    /** Style element id used to install the stylesheet exactly once. */
    const STYLE_ID = 'dsh-git-branch-dock-styles'

    /** Copy for the chip, the popover and every classified failure. */
    const DICT = {
      zh: {
        loadingLabel: '读取分支…',
        notReady: '分支不可用',
        branches: '分支',
        refresh: '刷新',
        close: '关闭',
        filterPlaceholder: '筛选分支…',
        noBranches: '没有本地分支',
        noMatch: '没有匹配的分支',
        current: '当前',
        detachedNote: '当前处于游离 HEAD，不在任何分支上。',
        aheadTitle: '本地领先上游的提交数',
        behindTitle: '本地落后上游的提交数',
        dirtyTitle: '未提交的已跟踪文件改动',
        untrackedTitle: '未跟踪的新文件',
        operationNote: '仓库有未完成的操作，git 可能拒绝切换；请先完成或中止。',
        opMerge: '合并中',
        opRebase: '变基中',
        opCherryPick: '拣选中',
        opRevert: '还原中',
        opBisect: '二分中',
        backTo: '回到 {name}',
        switchFailed: '切换失败',
        newBranch: '新建分支',
        newBranchPlaceholder: '新分支名',
        startPoint: '起点',
        startPointHead: 'HEAD（当前提交）',
        create: '创建',
        cancel: '取消',
        localBranches: '个本地分支',
        localGroup: '本地分支',
        remoteGroup: '远端跟踪分支',
        remoteBranches: '个远端分支',
        remotesTruncated: '仅显示最近 {max} 个远端跟踪分支',
        truncated: '仅显示最近 {max} 个分支',
        reposTruncated: '仅显示前 {max} 个子仓库',
        fetch: '获取远端更新（fetch）',
        fetching: '获取中…',
        fetched: '已 fetch',
        push: '推送当前分支（push）',
        pushing: '推送中…',
        pushed: '已推送',
        forcePushOffer: '强制推送',
        forcePush: '确认强制推送',
        forcePushBody: '会用 --force-with-lease 覆盖远端分支，先二次确认；受保护分支永不允许。',
        pull: '拉取当前分支（pull）',
        pulling: '拉取中…',
        pulled: '已拉取',
        pullMerge: '改用 merge',
        pullMergeConfirm: '确认 merge',
        pullRebase: '改用 rebase',
        pullRebaseConfirm: '确认 rebase',
        pullOfferNote: '本地与远端已分叉：merge 会生成合并提交，rebase 会重写本地提交。',
        rename: '重命名分支',
        renamePlaceholder: '新分支名',
        renameConfirm: '重命名',
        delete: '删除分支',
        deleteConfirmTitle: '删除分支「{name}」？',
        deleteConfirmBody: '只会删除已完全合并的分支（git branch -d）。',
        deleteConfirm: '确认删除',
        forceDelete: '强制删除',
        forceDeleteBody: '该分支有未合并提交，强制删除后无法恢复。',
        keyboardHint: '↑↓ 选择 · Enter 切换 · Esc 关闭',
        switchRepo: '切换仓库',
        repoPathPlaceholder: '仓库路径（绝对路径）',
        openRepo: '打开',
        noRecentRepos: '还没有打开过其他仓库',
        forgetRepo: '从列表移除',
        backToSessionRepo: '回到会话目录',
        protectedBranch: '受保护分支（不可强制删除）',
        error: {
          dirty: '工作区有未提交改动，切到该分支会覆盖这些文件。请先提交或 stash。',
          'dirty-overwrite': '工作区有未提交改动，切到该分支会覆盖这些文件。请先提交或 stash。',
          'branch-in-use': '该分支已在另一个 worktree 检出，请先在那里切换或移除。',
          'operation-in-progress': '仓库正处于 merge / rebase 等未完成操作，请先完成或中止。',
          'git-unavailable': '找不到 git 可执行文件。',
          'unknown-branch': '本地没有这个分支。',
          'unknown-start-point': '作为起点的分支已不存在。',
          'invalid-start-point': '起点分支名不合法。',
          'branch-exists': '同名本地分支已存在。',
          'invalid-branch': '分支名不合法。',
          'branch-current': '不能删除当前检出的分支。',
          'branch-unmerged': '该分支尚未完全合并，已拒绝删除；请先合并或变基。',
          'branch-protected': '这是受保护分支，不能强制删除。',
          'rename-failed': 'git 拒绝重命名，详见宿主信息。',
          'delete-failed': 'git 拒绝删除，详见宿主信息。',
          'not-a-repo': '当前目录不是 git 仓库。',
          'workspace-not-allowed': '当前目录不在已注册的工作区内，已拒绝操作。',
          forbidden: '只允许本机访问。',
          'not-found': '宿主不认识这个请求。',
          'bad-request': '请求格式不正确。',
          'fetch-timeout': 'git fetch 超时，请检查网络或远端后重试。',
          'no-remote': '当前仓库没有可拉取的远端。',
          'fetch-auth': '远端拒绝了认证，请检查凭据、SSH 密钥或权限。',
          'fetch-network': '无法连接远端，请检查网络或远端地址。',
          'fetch-remote': '无法读取远端仓库，请检查地址、凭据与权限。',
          'fetch-failed': 'git fetch 失败，详见宿主信息。',
          'no-upstream': '当前分支没有 upstream，请先在终端用 git push -u 建立跟踪。',
          'push-timeout': 'git push 超时，请检查网络或远端后重试。',
          'push-rejected': '远端有本地没有的提交，请先 fetch 并合并/变基；强制推送需单独确认。',
          'push-auth': '远端拒绝了认证，请检查凭据、SSH 密钥或权限。',
          'push-network': '无法连接远端，请检查网络或远端地址。',
          'push-protected': '远端拒绝更新：该分支受保护。',
          'push-failed': 'git push 失败，详见宿主信息。',
          'pull-timeout': 'git pull 超时，请检查网络或远端后重试。',
          'pull-conflict': '拉取遇到冲突，仓库停在 merge/rebase 状态，请在终端解决冲突或中止。',
          'not-fast-forward': '本地与远端已分叉，可改用 merge 或 rebase。',
          'unrelated-histories': '两个分支历史无关，请在终端显式合并。',
          'pull-auth': '远端拒绝了认证，请检查凭据、SSH 密钥或权限。',
          'pull-network': '无法连接远端，请检查网络或远端地址。',
          'pull-remote': '无法读取远端仓库，请检查地址、凭据与权限。',
          'pull-failed': 'git pull 失败，详见宿主信息。',
          'switch-failed': 'git 拒绝切换，详见下方信息。',
          unreachable: '无法连接宿主路由，请确认 DSH 仍在运行。',
          'bad-response': '宿主返回了无法识别的响应。',
          internal: '宿主内部错误。',
        },
      },
      en: {
        loadingLabel: 'Reading branch…',
        notReady: 'Branch unavailable',
        branches: 'Branches',
        refresh: 'Refresh',
        close: 'Close',
        filterPlaceholder: 'Filter branches…',
        noBranches: 'No local branches',
        noMatch: 'No matching branch',
        current: 'Current',
        detachedNote: 'HEAD is detached — no branch is checked out.',
        aheadTitle: 'Commits ahead of upstream',
        behindTitle: 'Commits behind upstream',
        dirtyTitle: 'Uncommitted tracked changes',
        untrackedTitle: 'Untracked files',
        operationNote: 'An operation is unfinished, so git may refuse the switch. Finish or abort it first.',
        opMerge: 'merging',
        opRebase: 'rebasing',
        opCherryPick: 'cherry-picking',
        opRevert: 'reverting',
        opBisect: 'bisecting',
        backTo: 'Back to {name}',
        switchFailed: 'Switch failed',
        newBranch: 'New branch',
        newBranchPlaceholder: 'New branch name',
        startPoint: 'Start from',
        startPointHead: 'HEAD (current commit)',
        create: 'Create',
        cancel: 'Cancel',
        localBranches: 'local branches',
        localGroup: 'Local branches',
        remoteGroup: 'Remote-tracking branches',
        remoteBranches: 'remote branches',
        remotesTruncated: 'Showing the {max} most recent remote-tracking branches',
        truncated: 'Showing the {max} most recent branches',
        reposTruncated: 'Showing the first {max} nested repositories',
        fetch: 'Fetch remotes',
        fetching: 'Fetching…',
        fetched: 'Fetched',
        push: 'Push the current branch',
        pushing: 'Pushing…',
        pushed: 'Pushed',
        forcePushOffer: 'Force push',
        forcePush: 'Confirm force push',
        forcePushBody: 'Overwrites the remote branch with --force-with-lease after a second confirmation; protected branches are never allowed.',
        pull: 'Pull the current branch',
        pulling: 'Pulling…',
        pulled: 'Pulled',
        pullMerge: 'Use merge',
        pullMergeConfirm: 'Confirm merge',
        pullRebase: 'Use rebase',
        pullRebaseConfirm: 'Confirm rebase',
        pullOfferNote: 'Local and remote diverged: merge creates a merge commit, rebase rewrites local commits.',
        rename: 'Rename branch',
        renamePlaceholder: 'New branch name',
        renameConfirm: 'Rename',
        delete: 'Delete branch',
        deleteConfirmTitle: 'Delete branch "{name}"?',
        deleteConfirmBody: 'Only a fully merged branch can be deleted (git branch -d).',
        deleteConfirm: 'Delete',
        forceDelete: 'Force delete',
        forceDeleteBody: 'That branch has unmerged commits; force deletion cannot be undone.',
        keyboardHint: '↑↓ select · Enter switch · Esc close',
        switchRepo: 'Switch repository',
        repoPathPlaceholder: 'Repository path (absolute)',
        openRepo: 'Open',
        noRecentRepos: 'No other repository opened yet',
        forgetRepo: 'Remove from list',
        backToSessionRepo: 'Back to session directory',
        protectedBranch: 'Protected branch (force delete disabled)',
        error: {
          dirty: 'Uncommitted changes would be overwritten by that branch. Commit or stash them first.',
          'dirty-overwrite': 'Uncommitted changes would be overwritten by that branch. Commit or stash them first.',
          'branch-in-use': 'That branch is already checked out in another worktree.',
          'operation-in-progress': 'The repository is mid-merge or mid-rebase; finish or abort it first.',
          'git-unavailable': 'The git executable is not available.',
          'unknown-branch': 'No local branch with that name.',
          'unknown-start-point': 'That start-point branch no longer exists.',
          'invalid-start-point': 'That start-point name is not valid.',
          'branch-exists': 'A local branch with that name already exists.',
          'invalid-branch': 'That branch name is not valid.',
          'branch-current': 'The checked-out branch cannot be deleted.',
          'branch-unmerged': 'That branch is not fully merged yet; merge or rebase it first.',
          'branch-protected': 'That branch is protected and cannot be force-deleted.',
          'rename-failed': 'git refused to rename; see the host message below.',
          'delete-failed': 'git refused to delete; see the host message below.',
          'not-a-repo': 'This directory is not a git repository.',
          'workspace-not-allowed': 'This directory is not a registered workspace; refused.',
          forbidden: 'Loopback access only.',
          'not-found': 'The host does not recognize this request.',
          'bad-request': 'The request was malformed.',
          'fetch-timeout': 'git fetch timed out; check the network or remote and retry.',
          'no-remote': 'This repository has no remote to fetch from.',
          'fetch-auth': 'The remote refused authentication; check credentials, SSH keys or permissions.',
          'fetch-network': 'Could not reach the remote; check the network or remote URL.',
          'fetch-remote': 'Could not read the remote repository; check its URL, credentials and permissions.',
          'fetch-failed': 'git fetch failed; see the host message below.',
          'no-upstream': 'The current branch has no upstream; push it once with git push -u in a terminal.',
          'push-timeout': 'git push timed out; check the network or remote and retry.',
          'push-rejected': 'The remote has commits you do not have. Fetch and integrate them first; force push needs its own confirmation.',
          'push-auth': 'The remote refused authentication; check credentials, SSH keys or permissions.',
          'push-network': 'Could not reach the remote; check the network or remote URL.',
          'push-protected': 'The remote refused the update: that branch is protected.',
          'push-failed': 'git push failed; see the host message below.',
          'pull-timeout': 'git pull timed out; check the network or remote and retry.',
          'pull-conflict': 'The pull hit conflicts and left the repository mid-merge/rebase. Resolve them or abort in a terminal.',
          'not-fast-forward': 'Local and remote diverged; you can integrate with merge or rebase.',
          'unrelated-histories': 'The branches have unrelated histories; merge them explicitly in a terminal.',
          'pull-auth': 'The remote refused authentication; check credentials, SSH keys or permissions.',
          'pull-network': 'Could not reach the remote; check the network or remote URL.',
          'pull-remote': 'Could not read the remote repository; check its URL, credentials and permissions.',
          'pull-failed': 'git pull failed; see the host message below.',
          'switch-failed': 'git refused to switch; see the message below.',
          unreachable: 'Cannot reach the host route; check that DSH is still running.',
          'bad-response': 'The host returned an unrecognized response.',
          internal: 'Internal host error.',
        },
      },
    }

    /** The chip stylesheet, installed once per document. */
    const CSS = `
/* Ride the composer card's own horizontal band so the chip sits exactly above
   the input card's left edge on wide (PC) windows instead of hugging the column
   edge: width = card band minus the shared side clearance, capped by the card
   max width, centered like the input card itself. */
.gbd-wrap {
  display: flex; align-items: center; min-width: 0;
  box-sizing: border-box;
  width: calc(100% - var(--dsh-composer-side-clearance, 16px) - var(--dsh-composer-side-clearance, 16px));
  max-width: var(--dsh-composer-card-max-width, 912px);
  margin-inline: auto;
}
.gbd-chips { display: flex; flex-wrap: wrap; align-items: center; gap: 2px; min-width: 0; }
.gbd-chip-more {
  flex: 0 0 auto; padding: 0 6px; font-size: 11px; line-height: 1;
  color: var(--dsw-alias-label-tertiary, #9ca3af);
}
.gbd-chip {
  display: inline-flex; align-items: center; gap: 6px;
  height: 24px; padding: 0 8px; border-radius: 999px;
  border: 1px solid transparent; background: transparent;
  color: var(--dsw-alias-label-secondary, #6b7280);
  font: inherit; font-size: 12px; line-height: 1; cursor: pointer;
  max-width: 100%; min-width: 0;
  transition: background-color .12s ease, color .12s ease;
}
.gbd-chip:hover { background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.12)); color: var(--dsw-alias-label-primary, #111827); }
.gbd-chip[data-open="true"] { background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.14)); color: var(--dsw-alias-label-primary, #111827); }
.gbd-chip[data-state="detached"] { color: var(--dsw-alias-state-warn-primary, #b45309); }
.gbd-chip[data-state="error"], .gbd-chip[data-state="busy"] { color: var(--dsw-alias-state-warn-primary, #b45309); }
.gbd-chip-icon { flex: 0 0 auto; display: inline-flex; opacity: .9; }
.gbd-chip-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 240px; font-variant-numeric: tabular-nums; }
.gbd-chip-metrics { display: inline-flex; align-items: center; gap: 6px; flex: 0 0 auto; color: var(--dsw-alias-label-secondary, #6b7280); font-variant-numeric: tabular-nums; font-size: 11px; }
.gbd-chip-metrics[data-kind="untracked"] { color: var(--dsw-alias-label-tertiary, #9ca3af); }
.gbd-chip-metrics[data-kind="operation"] { color: var(--dsw-alias-state-warn-primary, #b45309); font-weight: 600; }
.gbd-chip-caret { flex: 0 0 auto; opacity: .55; font-size: 10px; }
.gbd-panel {
  position: fixed; z-index: 2147483000; display: flex; flex-direction: column; gap: 6px;
  padding: 8px; border-radius: 12px;
  background: var(--dsw-alias-bg-overlay, #ffffff);
  border: 1px solid var(--dsw-alias-border-l1, rgba(15,23,42,.10));
  box-shadow: 0 18px 48px rgba(15,23,42,.22), 0 2px 8px rgba(15,23,42,.10);
  color: var(--dsw-alias-label-primary, #111827);
  font: inherit; font-size: 12px; overflow: hidden;
}
.gbd-panel-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 2px 4px; }
.gbd-panel-title { display: flex; align-items: baseline; gap: 8px; min-width: 0; font-weight: 600; }
.gbd-panel-repo { font-weight: 400; color: var(--dsw-alias-label-secondary, #6b7280); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.gbd-repo-btn {
  display: inline-flex; align-items: center; gap: 4px; max-width: 180px;
  padding: 1px 6px; border-radius: 6px; border: 1px solid transparent;
  background: transparent; font: inherit; font-weight: 400; cursor: pointer;
  color: var(--dsw-alias-label-secondary, #6b7280);
}
.gbd-repo-btn:hover { background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.12)); }
.gbd-repo-caret { flex: 0 0 auto; font-size: 10px; opacity: .7; }
.gbd-repo-menu {
  display: flex; flex-direction: column; gap: 6px; padding: 6px 2px 8px;
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(15,23,42,.08));
}
.gbd-repo-form { display: flex; gap: 6px; align-items: center; }
.gbd-repo-form .gbd-input { flex: 1 1 auto; min-width: 0; }
.gbd-repo-list { display: flex; flex-direction: column; gap: 2px; max-height: 132px; overflow: auto; }
.gbd-repo-row { display: flex; align-items: center; gap: 4px; min-width: 0; }
.gbd-repo-open {
  flex: 1 1 auto; min-width: 0; display: flex; align-items: baseline; gap: 6px;
  padding: 3px 6px; border-radius: 6px; border: 0; background: transparent;
  color: inherit; font: inherit; text-align: left; cursor: pointer;
}
.gbd-repo-open:hover { background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.12)); }
.gbd-repo-name { flex: 0 0 auto; font-weight: 500; }
.gbd-repo-path {
  flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis;
  white-space: nowrap; direction: rtl; text-align: left;
  color: var(--dsw-alias-label-tertiary, #9ca3af); font-size: 11px;
}
.gbd-lock { flex: 0 0 auto; font-size: 10px; opacity: .8; }
.gbd-head-actions { display: inline-flex; gap: 2px; flex: 0 0 auto; }
.gbd-icon-btn {
  display: inline-flex; align-items: center; justify-content: center;
  width: 22px; height: 22px; border: 0; border-radius: 6px; background: transparent;
  color: inherit; font: inherit; font-size: 13px; line-height: 1; cursor: pointer; opacity: .75;
}
.gbd-icon-btn:hover { background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.14)); opacity: 1; }
.gbd-icon-btn:disabled { opacity: .4; cursor: default; }
.gbd-note {
  margin: 0 2px; padding: 6px 8px; border-radius: 8px; font-size: 11px;
  color: var(--dsw-alias-state-warn-primary, #b45309);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #b45309) 12%, transparent);
}
.gbd-note-op { line-height: 1.45; }
.gbd-input {
  width: 100%; box-sizing: border-box; height: 28px; padding: 0 8px;
  border-radius: 8px; border: 1px solid var(--dsw-alias-border-l1, rgba(15,23,42,.12));
  background: var(--dsw-alias-bg-base, transparent); color: inherit; font: inherit; outline: none;
}
.gbd-input:focus { border-color: var(--dsw-alias-brand-primary, #2563eb); }
.gbd-list { display: flex; flex-direction: column; gap: 1px; min-height: 0; overflow: auto; padding-right: 2px; }
.gbd-row {
  display: flex; align-items: center; gap: 6px; width: 100%; height: 28px; padding: 0 6px;
  border: 0; border-radius: 7px; background: transparent; color: inherit; font: inherit;
  text-align: left; cursor: pointer;
}
.gbd-row:hover { background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.14)); }
.gbd-row[data-current="true"] { color: var(--dsw-alias-brand-primary, #2563eb); font-weight: 600; }
.gbd-row:disabled { opacity: .6; cursor: default; }
.gbd-row.gbd-row-active { box-shadow: inset 2px 0 0 var(--dsw-alias-brand-primary, #2563eb); }
.gbd-row[data-active="true"] { background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.14)); outline: 1px solid var(--dsw-alias-brand-primary, #2563eb); outline-offset: -1px; }
.gbd-row-wrap { display: flex; align-items: center; gap: 2px; min-width: 0; }
.gbd-row-wrap > .gbd-row { flex: 1 1 auto; min-width: 0; }
.gbd-row-actions { display: inline-flex; align-items: center; gap: 1px; flex: 0 0 auto; opacity: 0; transition: opacity .1s ease; }
.gbd-row-wrap:hover .gbd-row-actions, .gbd-row-wrap:focus-within .gbd-row-actions, .gbd-row-wrap[data-active-row="true"] .gbd-row-actions { opacity: 1; }
.gbd-row-act {
  display: inline-flex; align-items: center; justify-content: center;
  width: 20px; height: 20px; border: 0; border-radius: 5px; background: transparent;
  color: var(--dsw-alias-label-secondary, #6b7280); font: inherit; font-size: 11px; cursor: pointer;
}
.gbd-row-act:hover { background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.16)); color: var(--dsw-alias-label-primary, #111827); }
.gbd-row-act:disabled { opacity: .4; cursor: default; }
.gbd-row-act-danger:hover { color: var(--dsw-alias-state-error-primary, #b91c1c); }
.gbd-confirm-row {
  display: flex; align-items: center; flex-wrap: wrap; gap: 6px; padding: 6px;
  border-radius: 8px; background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #b91c1c) 8%, transparent);
  font-size: 11px;
}
.gbd-confirm-row .gbd-confirm-text { flex: 1 1 100%; line-height: 1.4; }
.gbd-confirm-row .gbd-confirm-actions { display: inline-flex; gap: 6px; margin-left: auto; }
.gbd-rename-form { display: flex; align-items: center; gap: 6px; flex: 1 1 auto; min-width: 0; padding: 2px; }
.gbd-rename-form .gbd-input { flex: 1 1 120px; min-width: 80px; }
.gbd-sheet-bar { display: none; }
.gbd-panel[data-sheet="true"] {
  left: 0 !important; right: 0 !important; bottom: 0 !important; top: auto !important;
  width: auto !important; max-width: none !important; max-height: min(72vh, 560px) !important;
  border-radius: 16px 16px 0 0; border-left: 0; border-right: 0; border-bottom: 0;
  padding-bottom: calc(8px + env(safe-area-inset-bottom, 0px));
  box-shadow: 0 -12px 36px rgba(15,23,42,.28);
}
.gbd-panel[data-sheet="true"] .gbd-sheet-bar {
  display: block; align-self: center; width: 36px; height: 4px; border-radius: 999px;
  background: var(--dsw-alias-border-l1, rgba(15,23,42,.18)); margin: 0 0 2px;
}
.gbd-panel[data-sheet="true"] .gbd-row,
.gbd-panel[data-sheet="true"] .gbd-input,
.gbd-panel[data-sheet="true"] .gbd-select,
.gbd-panel[data-sheet="true"] .gbd-primary { min-height: 36px; }
.gbd-panel[data-sheet="true"] .gbd-row-act { width: 28px; height: 28px; }
.gbd-row-remote .gbd-branch { color: var(--dsw-alias-label-secondary, #6b7280); }
.gbd-row-remote:hover .gbd-branch { color: var(--dsw-alias-label-primary, #111827); }
.gbd-group {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 4px 6px 2px; color: var(--dsw-alias-label-secondary, #6b7280);
  font-size: 11px; font-weight: 600;
}
.gbd-check { flex: 0 0 12px; width: 12px; text-align: center; }
.gbd-branch { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.gbd-age { flex: 0 0 auto; color: var(--dsw-alias-label-secondary, #6b7280); font-size: 11px; }
.gbd-empty { padding: 10px 6px; color: var(--dsw-alias-label-secondary, #6b7280); }
.gbd-error {
  margin: 0 2px; padding: 6px 8px; border-radius: 8px; font-size: 11px; line-height: 1.45;
  color: var(--dsw-alias-state-error-primary, #b91c1c);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #b91c1c) 10%, transparent);
}
.gbd-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 4px 4px 0; border-top: 1px solid var(--dsw-alias-border-l1, rgba(15,23,42,.08)); }
.gbd-link { border: 0; background: transparent; color: var(--dsw-alias-brand-primary, #2563eb); font: inherit; cursor: pointer; padding: 2px 4px; border-radius: 6px; }
.gbd-link:hover { background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.14)); }
.gbd-prev { flex: 0 1 auto; min-width: 0; max-width: 52%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: left; }
.gbd-prev:disabled { opacity: .55; cursor: default; }
.gbd-foot-note { color: var(--dsw-alias-label-secondary, #6b7280); font-size: 11px; white-space: nowrap; }
.gbd-create { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; flex: 1 1 auto; min-width: 0; }
.gbd-create .gbd-input { flex: 1 1 120px; width: auto; min-width: 100px; }
.gbd-select {
  flex: 0 1 auto; min-width: 0; max-width: 100%; height: 26px; padding: 0 4px;
  border-radius: 7px; border: 1px solid var(--dsw-alias-border-l1, rgba(15,23,42,.12));
  background: var(--dsw-alias-bg-base, transparent); color: inherit; font: inherit;
}
.gbd-primary {
  flex: 0 0 auto; height: 26px; padding: 0 10px; border-radius: 7px; border: 1px solid var(--dsw-alias-brand-primary, #2563eb);
  background: var(--dsw-alias-brand-primary, #2563eb); color: #fff; font: inherit; cursor: pointer;
}
.gbd-primary:disabled { opacity: .55; cursor: default; }
.gbd-danger {
  flex: 0 0 auto; height: 26px; padding: 0 10px; border-radius: 7px;
  border: 1px solid var(--dsw-alias-danger, #dc2626);
  background: transparent; color: var(--dsw-alias-danger, #dc2626);
  font: inherit; cursor: pointer;
}
.gbd-danger:disabled { opacity: .55; cursor: default; }
`

    /**
     * Install the stylesheet once per document, keeping an already-installed
     * sheet in step with this build: a hot reload replaces the bundle without a
     * page refresh, and the seat's style element survives that swap.
     * @returns {void}
     */
    function installStyles() {
      if (typeof document === 'undefined') return
      const installed = document.getElementById(STYLE_ID)
      if (installed !== null) {
        if (installed.textContent !== CSS) installed.textContent = CSS
        return
      }
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = CSS
      document.head.appendChild(style)
    }

    /**
     * Read a Session's directory from a sessions list snapshot, preferring the
     * projected `workingDirectory` over the header `cwd`.
     * @param {object} state - the sessions list snapshot.
     * @param {string} sessionId - the Session whose directory is read.
     * @returns {string} the directory, or `''` when unknown.
     */
    function selectDirectory(state, sessionId) {
      if (state === null || state === undefined || typeof sessionId !== 'string') return ''
      const projected = readEntry(state.projectionsBySession, sessionId)?.values
      const fromProjection = projected === undefined ? undefined : projected.workingDirectory
      if (typeof fromProjection === 'string' && fromProjection.length > 0) return fromProjection
      const row = readEntry(state.byId, sessionId)
      if (row === undefined || row === null) return ''
      const rowProjection = row.projectionValues?.workingDirectory
      if (typeof rowProjection === 'string' && rowProjection.length > 0) return rowProjection
      return typeof row.cwd === 'string' ? row.cwd : ''
    }

    /**
     * Read one key from a map-like or record-like snapshot container, since the
     * sessions snapshot may hand over either shape depending on host version.
     * @param {Map<string, unknown> | Record<string, unknown> | null | undefined} container - container.
     * @param {string} key - entry key.
     * @returns {unknown} the entry, or undefined.
     */
    function readEntry(container, key) {
      if (container === null || container === undefined) return undefined
      if (typeof container.get === 'function') return container.get(key)
      return container[key]
    }

    /**
     * Human distance from a commit time.
     * @param {number | null} at - unix seconds.
     * @param {number} now - current unix seconds.
     * @param {boolean} zh - whether to answer in Chinese.
     * @returns {string} relative label, or `''` without a timestamp.
     */
    function relativeTime(at, now, zh) {
      if (typeof at !== 'number' || !Number.isFinite(at)) return ''
      const seconds = Math.max(0, now - at)
      if (seconds < 60) return zh ? '刚刚' : 'just now'
      const minutes = Math.floor(seconds / 60)
      if (minutes < 60) return zh ? minutes + ' 分钟前' : minutes + 'm ago'
      const hours = Math.floor(minutes / 60)
      if (hours < 24) return zh ? hours + ' 小时前' : hours + 'h ago'
      const days = Math.floor(hours / 24)
      if (days < 30) return zh ? days + ' 天前' : days + 'd ago'
      const months = Math.floor(days / 30)
      if (months < 12) return zh ? months + ' 个月前' : months + 'mo ago'
      return zh ? Math.floor(months / 12) + ' 年前' : Math.floor(months / 12) + 'y ago'
    }

    /**
     * Case-insensitive substring filter over branch names.
     * @param {{ name: string }[]} branches - listed branches.
     * @param {string} query - filter text.
     * @returns {{ name: string }[]} matching branches in their original order.
     */
    function filterBranches(branches, query) {
      if (!Array.isArray(branches)) return []
      const needle = String(query ?? '').trim().toLowerCase()
      if (needle.length === 0) return branches
      return branches.filter((entry) => entry.name.toLowerCase().includes(needle))
    }

    /**
     * Flatten the host's remote groups into one row list, keeping git's order.
     * Defensive against an older host that does not send `remotes` yet.
     * @param {unknown} remotes - host `remotes` snapshot field.
     * @returns {{ name: string, at: number | null, remote: string }[]} flat rows.
     */
    function remoteEntries(remotes) {
      const groups = Array.isArray(remotes) ? remotes : []
      const rows = []
      for (const group of groups) {
        if (group === null || typeof group !== 'object') continue
        const remote = typeof group.name === 'string' ? group.name : ''
        const branches = Array.isArray(group.branches) ? group.branches : []
        for (const entry of branches) {
          if (entry === null || typeof entry !== 'object' || typeof entry.name !== 'string') continue
          if (entry.name.length === 0) continue
          rows.push({ name: entry.name, at: typeof entry.at === 'number' ? entry.at : null, remote })
        }
      }
      return rows
    }

    /**
     * Filter remote groups by the same substring as local branches. Empty
     * groups are dropped once the user has typed something.
     * @param {unknown} remotes - host `remotes` snapshot field.
     * @param {string} query - filter text.
     * @returns {{ name: string, branches: { name: string, at: number | null }[] }[]} visible groups.
     */
    function visibleRemoteGroups(remotes, query) {
      const groups = Array.isArray(remotes) ? remotes : []
      const needle = String(query ?? '').trim().toLowerCase()
      const visible = []
      for (const group of groups) {
        if (group === null || typeof group !== 'object') continue
        const branches = Array.isArray(group.branches) ? group.branches : []
        const matching = branches.filter((entry) => {
          if (entry === null || typeof entry !== 'object' || typeof entry.name !== 'string') return false
          return needle.length === 0 || entry.name.toLowerCase().includes(needle)
        })
        if (matching.length === 0) continue
        visible.push({ name: typeof group.name === 'string' ? group.name : '', branches: matching })
      }
      return visible
    }

    /**
     * Local branch name that checking out `remote/<short>` would create.
     * @param {string} remote - remote name as reported by the host.
     * @param {{ name: string }} entry - remote-tracking branch row.
     * @returns {string} the local branch name.
     */
    function localNameForRemote(remote, entry) {
      const prefix = remote + '/'
      if (typeof entry.name === 'string' && entry.name.startsWith(prefix)) {
        return entry.name.slice(prefix.length)
      }
      return entry.name
    }

    /**
     * Repository display name.
     * @param {string} root - repository root path.
     * @returns {string} last path segment.
     */
    function repoLabel(root) {
      if (typeof root !== 'string') return ''
      const parts = root.split('/').filter((part) => part.length > 0)
      return parts.length > 0 ? parts[parts.length - 1] : root
    }

    /**
     * Match one branch name against a protection pattern, mirroring the host
     * rules: `*` matches any run (including `/`), `?` exactly one, anchored.
     * @param {string} name - branch name.
     * @param {string} pattern - configured protection pattern.
     * @returns {boolean} true when the pattern covers the name.
     */
    function matchBranchPattern(name, pattern) {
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
     * Whether a branch is covered by any configured protection pattern.
     * @param {string} name - branch name.
     * @param {string[] | undefined} patterns - `limits.protectedBranches`.
     * @returns {boolean} true when force deletion is forbidden.
     */
    function isProtectedBranch(name, patterns) {
      if (!Array.isArray(patterns)) return false
      return patterns.some((pattern) => matchBranchPattern(name, pattern))
    }

    /**
     * Whether the second, confirmed force-push step may be offered. A rejected
     * push is the only trigger, and a protected branch never qualifies.
     * @param {{ code?: string } | null} failure - last push failure.
     * @param {string | null} branch - checked-out branch, null when detached.
     * @param {string[] | undefined} patterns - `limits.protectedBranches`.
     * @returns {boolean} true when the offer should be rendered.
     */
    function canOfferForcePush(failure, branch, patterns) {
      if (failure === null || typeof failure !== 'object' || failure.code !== 'push-rejected') return false
      if (branch === null) return false
      return !isProtectedBranch(branch, patterns)
    }

    /**
     * Integration strategies to offer after a failed fast-forward-only pull.
     * Both rewrite nothing until the user confirms, and a conflicted tree
     * offers none: it must be resolved or aborted first.
     * @param {{ code?: string } | null} failure - last pull failure.
     * @returns {('merge' | 'rebase')[]} offered strategies, in display order.
     */
    function pullOptions(failure) {
      if (failure === null || typeof failure !== 'object') return []
      if (failure.code !== 'not-fast-forward') return []
      return ['merge', 'rebase']
    }

    /** localStorage key holding the recently opened repositories. */
    const RECENTS_KEY = 'dsh-git-branch-dock:repos'
    /** Maximum remembered repositories. */
    const MAX_RECENTS = 8

    /**
     * Sanitize a persisted recents payload.
     * @param {string | null} raw - JSON text from localStorage.
     * @returns {Array<{ path: string, name: string }>} valid entries, newest first.
     */
    function parseRecentRepos(raw) {
      if (typeof raw !== 'string' || raw.length === 0) return []
      let value
      try {
        value = JSON.parse(raw)
      } catch {
        return []
      }
      if (!Array.isArray(value)) return []
      const out = []
      for (const entry of value) {
        if (entry === null || typeof entry !== 'object') continue
        if (typeof entry.path !== 'string' || !entry.path.startsWith('/')) continue
        const name = typeof entry.name === 'string' && entry.name.length > 0 ? entry.name : repoLabel(entry.path)
        if (out.some((item) => item.path === entry.path)) continue
        out.push({ path: entry.path, name })
        if (out.length >= MAX_RECENTS) break
      }
      return out
    }

    /**
     * Add (or move to the front) one repository in the recents list.
     * @param {Array<{ path: string, name: string }>} list - current entries.
     * @param {{ path: string, name?: string }} entry - repository to remember.
     * @returns {Array<{ path: string, name: string }>} a new capped list.
     */
    function addRecentRepo(list, entry) {
      if (entry === null || typeof entry !== 'object' || typeof entry.path !== 'string' || !entry.path.startsWith('/')) {
        return Array.isArray(list) ? list : []
      }
      const name = typeof entry.name === 'string' && entry.name.length > 0 ? entry.name : repoLabel(entry.path)
      const rest = (Array.isArray(list) ? list : []).filter((item) => item.path !== entry.path)
      return [{ path: entry.path, name }, ...rest].slice(0, MAX_RECENTS)
    }

    /**
     * Remove one repository from the recents list.
     * @param {Array<{ path: string, name: string }>} list - current entries.
     * @param {string} path - repository root to forget.
     * @returns {Array<{ path: string, name: string }>} a new list.
     */
    function removeRecentRepo(list, path) {
      return (Array.isArray(list) ? list : []).filter((item) => item.path !== path)
    }

    /**
     * Read the persisted recents. Falls back to an empty list when storage is
     * unavailable (server render, privacy mode) or the payload is corrupt.
     * @returns {Array<{ path: string, name: string }>} remembered repositories.
     */
    function readRecentRepos() {
      try {
        if (typeof localStorage === 'undefined') return []
        return parseRecentRepos(localStorage.getItem(RECENTS_KEY))
      } catch {
        return []
      }
    }

    /**
     * Persist the recents list, ignoring unavailable storage.
     * @param {Array<{ path: string, name: string }>} list - entries to save.
     * @returns {void}
     */
    function writeRecentRepos(list) {
      try {
        if (typeof localStorage === 'undefined') return
        localStorage.setItem(RECENTS_KEY, JSON.stringify(list))
      } catch {
        /* storage full or blocked: recents stay in memory for this page */
      }
    }

    /** Operation kinds the host reports, and the dictionary key of each label. */
    const OPERATION_LABEL_KEYS = {
      merge: 'opMerge',
      rebase: 'opRebase',
      'cherry-pick': 'opCherryPick',
      revert: 'opRevert',
      bisect: 'opBisect',
    }

    /**
     * Localized short label for an unfinished operation kind.
     * @param {string} kind - host operation kind.
     * @param {(key: string) => string} t - translator.
     * @returns {string} localized label, or the raw kind when unknown.
     */
    function operationLabel(kind, t) {
      const key = OPERATION_LABEL_KEYS[kind]
      return key === undefined ? String(kind) : t(key)
    }

    /**
     * Flatten the visible branch rows into the popover's keyboard order:
     * local branches first, then remote-tracking branches by group.
     * @param {{ name: string }[]} visibleLocal - filtered local branches.
     * @param {{ name: string, branches: { name: string }[] }[]} visibleRemotes - filtered remote groups.
     * @returns {{ kind: 'local' | 'remote', key: string, name: string, remote?: string }[]} selectable rows.
     */
    function selectableRows(visibleLocal, visibleRemotes) {
      const rows = []
      for (const entry of visibleLocal) {
        rows.push({ kind: 'local', key: 'local:' + entry.name, name: entry.name })
      }
      for (const group of visibleRemotes) {
        for (const entry of group.branches) {
          rows.push({ kind: 'remote', key: 'remote:' + entry.name, name: entry.name, remote: group.name })
        }
      }
      return rows
    }

    /**
     * Move a keyboard highlight by one step, wrapping at both ends.
     * @param {number} current - current index, or -1 when nothing is active.
     * @param {number} delta - +1 (down) or -1 (up).
     * @param {number} length - number of selectable rows.
     * @returns {number} next index, or -1 when there is nothing to select.
     */
    function moveActiveIndex(current, delta, length) {
      if (!Number.isInteger(length) || length <= 0) return -1
      if (!Number.isInteger(current) || current < 0) return delta > 0 ? 0 : length - 1
      return ((current + delta) % length + length) % length
    }

    /**
     * Fill a `{max}` template with the snapshot's configured list cap.
     * @param {string} template - localized template.
     * @param {object} repo - host snapshot, whose `limits.maxBranches`/`maxRemotes` may be present.
     * @param {'branches' | 'remotes'} kind - which cap to use.
     * @returns {string} note text.
     */
    function truncationText(template, repo, kind) {
      const limits = repo !== null && repo !== undefined && repo.limits !== null && typeof repo.limits === 'object' ? repo.limits : null
      const fallback = 500
      const value = limits !== null
        ? (kind === 'remotes' ? limits.maxRemotes : limits.maxBranches)
        : undefined
      const max = Number.isInteger(value) && value > 0 ? value : fallback
      return template.replace('{max}', String(max))
    }

    /**
     * Derive the chip's view model from the latest snapshot, so the render path
     * and the tests share one decision about visibility, label and metrics.
     * @param {object | null} snapshot - host repository snapshot, or null while loading.
     * @param {{ loading?: boolean, failure?: object | null, t: (key: string) => string }} options - render state.
     * @returns {{ hidden: boolean, label?: string, state?: string, metrics?: object[], current?: string | null, operation?: string | null, previous?: string | null }} view model.
     */
    function describeSnapshot(snapshot, options) {
      const t = options.t
      const failure = options.failure ?? null
      if (snapshot !== null && snapshot !== undefined && snapshot.repo === false) return { hidden: true }
      const repo = snapshot !== null && snapshot !== undefined && snapshot.repo === true ? snapshot : null
      if (repo === null) {
        return {
          hidden: false,
          label: options.loading === true ? t('loadingLabel') : t('notReady'),
          state: failure !== null ? 'error' : 'idle',
          metrics: [],
          current: null,
          operation: null,
          previous: null,
        }
      }
      const metrics = []
      if (repo.ahead > 0) metrics.push({ kind: 'ahead', text: '↑' + repo.ahead, title: t('aheadTitle') })
      if (repo.behind > 0) metrics.push({ kind: 'behind', text: '↓' + repo.behind, title: t('behindTitle') })
      if (repo.dirty > 0) metrics.push({ kind: 'dirty', text: '●' + repo.dirty, title: t('dirtyTitle') })
      if (repo.untracked > 0) metrics.push({ kind: 'untracked', text: '✚' + repo.untracked, title: t('untrackedTitle') })
      const operation = typeof repo.operation === 'string' && repo.operation.length > 0 ? repo.operation : null
      if (operation !== null) {
        metrics.push({ kind: 'operation', text: operationLabel(operation, t), title: t('operationNote') })
      }
      return {
        hidden: false,
        label: repo.detached ? 'HEAD · ' + (repo.sha || '?') : repo.name,
        state: operation !== null ? 'busy' : repo.detached ? 'detached' : 'ready',
        metrics,
        current: repo.detached ? null : repo.name,
        operation,
        previous: typeof repo.previous === 'string' && repo.previous.length > 0 ? repo.previous : null,
      }
    }

    /**
     * Derive one nested repository chip's view model from a scan summary.
     * Mirrors {@link describeSnapshot} for the compact host payload, which has
     * no branch or remote lists.
     * @param {object | null} summary - one `scan` entry, or null while unavailable.
     * @param {{ t: (key: string) => string }} options - render state.
     * @returns {{ label: string, metrics: object[], state: string, operation: string | null, branch: string | null }} view model.
     */
    function describeSummary(summary, options) {
      const t = options.t
      if (summary === null || summary === undefined || typeof summary !== 'object') {
        return { label: t('notReady'), metrics: [], state: 'idle', operation: null, branch: null }
      }
      const detached = summary.detached === true
      const branch = typeof summary.branch === 'string' && summary.branch.length > 0 ? summary.branch : null
      const metrics = []
      if (Number(summary.ahead) > 0) metrics.push({ kind: 'ahead', text: '↑' + summary.ahead, title: t('aheadTitle') })
      if (Number(summary.behind) > 0) metrics.push({ kind: 'behind', text: '↓' + summary.behind, title: t('behindTitle') })
      if (Number(summary.modified) > 0) metrics.push({ kind: 'dirty', text: '●' + summary.modified, title: t('dirtyTitle') })
      if (Number(summary.untracked) > 0) metrics.push({ kind: 'untracked', text: '✚' + summary.untracked, title: t('untrackedTitle') })
      const operation = typeof summary.operation === 'string' && summary.operation.length > 0 ? summary.operation : null
      if (operation !== null) {
        metrics.push({ kind: 'operation', text: operationLabel(operation, t), title: t('operationNote') })
      }
      return {
        label: detached ? 'HEAD · ' + (typeof summary.sha === 'string' && summary.sha.length > 0 ? summary.sha : '?') : branch ?? 'HEAD',
        metrics,
        state: operation !== null ? 'busy' : detached ? 'detached' : 'ready',
        operation,
        branch: detached ? null : branch,
      }
    }

    /**
     * Keep the nested repositories worth a sibling chip: valid roots, in scan
     * order, without the repository the primary chip already shows.
     * @param {{ repos?: object[] } | null} scan - host scan payload.
     * @param {string | null} excludeRoot - repository root rendered by the primary chip.
     * @returns {object[]} sibling summaries.
     */
    function scanChips(scan, excludeRoot) {
      const repos = scan !== null && scan !== undefined && Array.isArray(scan.repos) ? scan.repos : []
      const seen = new Set()
      const out = []
      for (const entry of repos) {
        if (entry === null || typeof entry !== 'object') continue
        if (typeof entry.root !== 'string' || entry.root.length === 0) continue
        if (entry.root === excludeRoot) continue
        if (seen.has(entry.root)) continue
        seen.add(entry.root)
        out.push(entry)
      }
      return out
    }

    /**
     * Localized text for one classified host failure.
     * @param {{ code?: string, message?: string } | null} error - host error.
     * @param {boolean} zh - whether to answer in Chinese.
     * @returns {string} localized description.
     */
    function errorText(error, zh) {
      const dict = zh ? DICT.zh : DICT.en
      const code = error !== null && error !== undefined && typeof error.code === 'string' ? error.code : ''
      const known = dict.error[code]
      if (known !== undefined) return known
      if (error !== null && error !== undefined && typeof error.message === 'string' && error.message.length > 0) {
        return error.message
      }
      return zh ? '操作失败。' : 'The operation failed.'
    }

    /**
     * POST one JSON verb on this plugin's host prefix.
     * @param {string} verb - host route verb (`state`, `scan`, `switch`, `create`, `fetch`, `push`, `rename`, `delete`).
     * @param {object} body - request JSON.
     * @returns {Promise<object>} `{ ok: true, value, note }` or `{ ok: false, error }`.
     */
    async function post(verb, body) {
      let response
      try {
        response = await fetch(ROUTE + '/' + verb, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify(body),
        })
      } catch (error) {
        return { ok: false, error: { code: 'unreachable', message: String(error && error.message ? error.message : error) } }
      }
      let payload = null
      try {
        payload = await response.json()
      } catch {
        payload = null
      }
      if (payload !== null && typeof payload === 'object' && typeof payload.ok === 'boolean') {
        if (payload.ok === true) {
          return { ok: true, value: payload.value, note: typeof payload.note === 'string' ? payload.note : null }
        }
        const failure = payload.error !== null && typeof payload.error === 'object' ? payload.error : {}
        return {
          ok: false,
          error: {
            code: typeof failure.code === 'string' ? failure.code : 'internal',
            message: typeof failure.message === 'string' ? failure.message : '',
          },
        }
      }
      return { ok: false, error: { code: 'bad-response', message: 'HTTP ' + response.status } }
    }

    /** The branch glyph drawn inside the chip. */
    function BranchIcon() {
      return h(
        'svg',
        {
          width: 12,
          height: 12,
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinecap: 'round',
          'aria-hidden': 'true',
        },
        h('circle', { cx: 4, cy: 3, r: 1.5, key: 'a' }),
        h('circle', { cx: 4, cy: 13, r: 1.5, key: 'b' }),
        h('circle', { cx: 12, cy: 6, r: 1.5, key: 'c' }),
        h('path', { d: 'M4 4.6v6.8', key: 'd' }),
        h('path', { d: 'M4 8c0-2 1.7-3 4-3h2.4', key: 'e' }),
      )
    }

    /** Synced host config refs, bound once when the client plugin activates. */
    let syncedConfig = null

    /** Config type guards, kept module-stable so subscriptions do not churn. */
    const acceptNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0
    const acceptNonNegativeNumber = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0

    /**
     * Read one synced config field from its ref, tolerating a missing or foreign host value.
     * @param {string} field - top-level config field.
     * @param {*} fallback - value used when the field is absent or has the wrong type.
     * @param {(value: *) => boolean} accept - type guard for a usable value.
     * @returns {*} resolved value.
     */
    function readConfigField(field, fallback, accept) {
      const ref = syncedConfig === null || syncedConfig === undefined ? null : syncedConfig[field]
      if (ref === null || ref === undefined) return fallback
      let value
      try {
        value = typeof ref.get === 'function' ? ref.get() : ref
      } catch {
        return fallback
      }
      return accept(value) ? value : fallback
    }

    /**
     * Subscribe a component to one synced config field.
     * @param {string} field - top-level config field.
     * @param {*} fallback - value used when the field is absent.
     * @param {(value: *) => boolean} accept - type guard for a usable value.
     * @returns {*} current value, re-rendering on change.
     */
    function useConfigField(field, fallback, accept) {
      const subscribe = useCallback((onChange) => {
        const ref = syncedConfig === null || syncedConfig === undefined ? null : syncedConfig[field]
        if (ref === null || ref === undefined || typeof ref.subscribe !== 'function') return () => {}
        return ref.subscribe(onChange)
      }, [field])
      const read = useCallback(() => readConfigField(field, fallback, accept), [field, fallback, accept])
      return useSyncExternalStore(subscribe, read, () => fallback)
    }

    /**
     * The dock entry: chip plus (when open) the branch switcher popover.
     * @param {object} props - composed slot props; the dock provides
     * `sessionId`, `session`, `useSessions`, and `t` for this namespace.
     */
    function BranchBar(props) {
      const sessionId = props.sessionId
      const zh = readLocaleId().toLowerCase().startsWith('zh')
      const dict = zh ? DICT.zh : DICT.en
      const t = typeof props.t === 'function' ? props.t : (key) => dict[key] ?? key
      useLocaleRevision()

      const sessionDirectory = props.useSessions((state) => selectDirectory(state, sessionId) ?? '')
      // The chip follows the Session's directory until the user opens another
      // repository from the popover; the override lives for this page only.
      const [repoOverride, setRepoOverride] = useState(null)
      const directory = repoOverride ?? sessionDirectory
      const [recentRepos, setRecentRepos] = useState(() => readRecentRepos())
      const [repoOpen, setRepoOpen] = useState(false)
      const [repoInput, setRepoInput] = useState('')

      // Nested repositories found under the scanned directory, shown as
      // sibling chips. The focused repository (`directory`) is excluded from
      // the siblings because the primary chip already renders it.
      const [scan, setScan] = useState(null)
      const [scanRoot, setScanRoot] = useState(sessionDirectory)

      const [snapshot, setSnapshot] = useState(null)
      const [loading, setLoading] = useState(false)
      const [failure, setFailure] = useState(null)
      // The switcher can target a nested repository without moving the primary
      // chip: `panelRepo` is that path (null means the primary repository) and
      // `panelSnapshot` its own state, so the chip and the popover never share
      // one snapshot.
      const [panelRepo, setPanelRepo] = useState(null)
      const [panelSnapshot, setPanelSnapshot] = useState(null)
      const [panelLoading, setPanelLoading] = useState(false)
      const [panelFailure, setPanelFailure] = useState(null)
      const [open, setOpen] = useState(false)
      const [query, setQuery] = useState('')
      const [switching, setSwitching] = useState(null)
      const [creating, setCreating] = useState(false)
      const [createOpen, setCreateOpen] = useState(false)
      const [newName, setNewName] = useState('')
      const [createFailure, setCreateFailure] = useState(null)
      const [fetching, setFetching] = useState(false)
      const [fetchFailure, setFetchFailure] = useState(null)
      const [fetchDone, setFetchDone] = useState(false)
      const [pushing, setPushing] = useState(false)
      const [pushFailure, setPushFailure] = useState(null)
      const [pushDone, setPushDone] = useState(false)
      const [forcePushArmed, setForcePushArmed] = useState(false)
      const [pulling, setPulling] = useState(false)
      const [pullFailure, setPullFailure] = useState(null)
      const [pullDone, setPullDone] = useState(false)
      const [pullArmed, setPullArmed] = useState(null)
      const [startPoint, setStartPoint] = useState('')
      const [pos, setPos] = useState(null)
      const [activeIndex, setActiveIndex] = useState(-1)
      const [actionFailure, setActionFailure] = useState(null)
      const [renaming, setRenaming] = useState(null)
      const [renameValue, setRenameValue] = useState('')
      const [renamingBusy, setRenamingBusy] = useState(false)
      const [deleting, setDeleting] = useState(null)
      const [deletingBusy, setDeletingBusy] = useState(false)
      const [forceBranch, setForceBranch] = useState(null)
      const anchorRef = useRef(null)
      const panelRef = useRef(null)
      const filterRef = useRef(null)
      const requestRef = useRef(0)
      const scanRequestRef = useRef(0)
      const panelRequestRef = useRef(0)
      const activeClass = useConfigField('activeClass', 'gbd-row-active', acceptNonEmptyString)
      const staleMs = useConfigField('staleMs', 5000, acceptNonNegativeNumber)

      const load = useCallback(async () => {
        if (directory === '') {
          setSnapshot(null)
          return
        }
        const id = requestRef.current + 1
        requestRef.current = id
        setLoading(true)
        const result = await post('state', { path: directory })
        if (requestRef.current !== id) return
        setLoading(false)
        if (!result.ok) {
          setFailure(result.error)
          return
        }
        setFailure(null)
        setSnapshot(result.value)
        if (result.value.repo === true && typeof result.value.root === 'string') {
          setRecentRepos((current) => {
            const next = addRecentRepo(current, { path: result.value.root })
            const same = next.length === current.length
              && next.every((item, index) => item.path === current[index].path)
            if (same) return current
            writeRecentRepos(next)
            return next
          })
        }
      }, [directory])

      const loadScan = useCallback(async () => {
        if (scanRoot === '') {
          setScan(null)
          return
        }
        const id = scanRequestRef.current + 1
        scanRequestRef.current = id
        const result = await post('scan', { path: scanRoot })
        if (scanRequestRef.current !== id) return
        setScan(result.ok ? result.value : null)
      }, [scanRoot])

      // Popover target: the nested repository selected from a sibling chip, or
      // the primary repository when no sibling is active.
      const panelPath = panelRepo ?? directory
      const panelSource = panelRepo !== null ? panelSnapshot : snapshot

      const loadPanel = useCallback(async () => {
        if (panelRepo === null) {
          setPanelSnapshot(null)
          setPanelFailure(null)
          return
        }
        const id = panelRequestRef.current + 1
        panelRequestRef.current = id
        setPanelLoading(true)
        const result = await post('state', { path: panelRepo })
        if (panelRequestRef.current !== id) return
        setPanelLoading(false)
        if (!result.ok) {
          setPanelFailure(result.error)
          return
        }
        setPanelFailure(null)
        setPanelSnapshot(result.value)
      }, [panelRepo])

      // Writes that target the popover's repository land in its own snapshot.
      const applyPanelSnapshot = (value) => {
        if (panelRepo !== null) setPanelSnapshot(value)
        else setSnapshot(value)
      }

      // New directory: drop the previous repository's facts before the round trip.
      useEffect(() => {
        setSnapshot(null)
        setFailure(null)
        setOpen(false)
        setPanelRepo(null)
        setPanelSnapshot(null)
        setPanelFailure(null)
      }, [directory])

      // A new Session directory wins over a page-local repository override.
      useEffect(() => {
        setRepoOverride(null)
        setRepoOpen(false)
        setRepoInput('')
        setScanRoot(sessionDirectory)
        setScan(null)
      }, [sessionDirectory])

      useEffect(() => {
        void load()
      }, [load])

      useEffect(() => {
        void loadScan()
      }, [loadScan])

      // A sibling chip opened the switcher: read that repository's own state.
      useEffect(() => {
        if (!open || panelRepo === null) return
        // Never show the previous target's rows while the new one loads.
        setPanelSnapshot(null)
        setPanelFailure(null)
        void loadPanel()
      }, [open, panelRepo, loadPanel])

      // Closing forgets the popover's target; the next open starts at the chip.
      useEffect(() => {
        if (open) return
        setPanelRepo(null)
        setPanelSnapshot(null)
        setPanelFailure(null)
      }, [open])

      // Stale facts refresh on returning focus, throttled by the configured interval.
      useEffect(() => {
        let last = 0
        const onFocus = () => {
          const now = Date.now()
          if (now - last < staleMs) return
          last = now
          void load()
        }
        window.addEventListener('focus', onFocus)
        return () => window.removeEventListener('focus', onFocus)
      }, [load, staleMs])

      const openRepoPath = (path) => {
        const next = typeof path === 'string' ? path.trim() : ''
        if (next.length === 0) return
        setRepoOpen(false)
        setRepoInput('')
        if (next === directory) return
        setRepoOverride(next)
        setScanRoot(next)
      }

      const backToSessionRepo = () => {
        setRepoOverride(null)
        setRepoOpen(false)
        setRepoInput('')
        setScanRoot(sessionDirectory)
      }

      const forgetRepo = (path) => {
        setRecentRepos((current) => {
          const next = removeRecentRepo(current, path)
          writeRecentRepos(next)
          return next
        })
      }

      // Repo switcher body, shared by the normal popover and the recovery
      // panel that appears when an override path is not a git repository.
      const repoMenuContent = () => [
        h(
          'form',
          {
            className: 'gbd-repo-form',
            key: 'repo-form',
            onSubmit: (event) => {
              event.preventDefault()
              openRepoPath(repoInput)
            },
          },
          h('input', {
            className: 'gbd-input',
            value: repoInput,
            placeholder: t('repoPathPlaceholder'),
            'aria-label': t('repoPathPlaceholder'),
            onChange: (event) => setRepoInput(event.target.value),
          }),
          h('button', { type: 'submit', className: 'gbd-primary', disabled: repoInput.trim().length === 0 }, t('openRepo')),
        ),
        recentRepos.length > 0
          ? h(
            'div',
            { className: 'gbd-repo-list', key: 'repo-list' },
            ...recentRepos.map((entry) => h(
              'div',
              { className: 'gbd-repo-row', key: entry.path },
              h(
                'button',
                {
                  type: 'button',
                  className: 'gbd-repo-open',
                  title: entry.path,
                  onClick: () => openRepoPath(entry.path),
                },
                h('span', { className: 'gbd-repo-name', key: 'name' }, entry.name),
                h('span', { className: 'gbd-repo-path', key: 'path' }, entry.path),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'gbd-icon-btn',
                  title: t('forgetRepo'),
                  'aria-label': t('forgetRepo') + ': ' + entry.name,
                  onClick: () => forgetRepo(entry.path),
                },
                '×',
              ),
            )),
          )
          : h('div', { className: 'gbd-foot-note', key: 'repo-empty' }, t('noRecentRepos')),
        repoOverride !== null
          ? h(
            'button',
            { type: 'button', className: 'gbd-link', key: 'repo-back', onClick: backToSessionRepo },
            '↩ ' + t('backToSessionRepo'),
          )
          : null,
      ]

      const choose = async (branch) => {
        if (switching !== null || creating) return
        setSwitching(branch)
        setFailure(null)
        const result = await post('switch', { path: panelPath, branch })
        setSwitching(null)
        if (!result.ok) {
          setFailure(result.error)
          return
        }
        applyPanelSnapshot(result.value)
        setOpen(false)
        void loadScan()
      }

      const createBranch = async () => {
        const name = newName.trim()
        if (name.length === 0 || creating) return
        setCreating(true)
        setCreateFailure(null)
        const payload = { path: panelPath, branch: name, create: true }
        if (startPoint !== '') payload.startPoint = startPoint
        const result = await post('switch', payload)
        setCreating(false)
        if (!result.ok) {
          setCreateFailure(result.error)
          return
        }
        applyPanelSnapshot(result.value)
        setNewName('')
        void loadScan()
        setStartPoint('')
        setCreateOpen(false)
        setOpen(false)
      }

      const fetchRemote = async () => {
        if (fetching || switching !== null || creating) return
        setFetching(true)
        setFetchFailure(null)
        setFetchDone(false)
        setPullFailure(null)
        setPullDone(false)
        setPullArmed(null)
        setPushFailure(null)
        setPushDone(false)
        setForcePushArmed(false)
        const result = await post('fetch', { path: panelPath })
        setFetching(false)
        if (!result.ok) {
          setFetchFailure(result.error)
          return
        }
        setFailure(null)
        applyPanelSnapshot(result.value)
        setFetchDone(true)
        void loadScan()
      }

      const pushRemote = async (force = false) => {
        if (pushing || fetching || switching !== null || creating) return
        setPushing(true)
        setPushFailure(null)
        setPushDone(false)
        setForcePushArmed(false)
        const result = await post('push', { path: panelPath, force: force === true })
        setPushing(false)
        if (!result.ok) {
          setPushFailure(result.error)
          return
        }
        setFailure(null)
        applyPanelSnapshot(result.value)
        setPushDone(true)
        void loadScan()
      }

      const pullRemote = async (strategy) => {
        if (pulling || pushing || fetching || switching !== null || creating) return
        setPulling(true)
        setPullFailure(null)
        setPullDone(false)
        setPullArmed(null)
        const payload = { path: panelPath }
        if (strategy !== undefined && strategy !== null) payload.strategy = strategy
        const result = await post('pull', payload)
        setPulling(false)
        if (!result.ok) {
          setPullFailure(result.error)
          // A conflicted pull leaves the tree mid-merge: refresh so the
          // operation badge and the disabled switch rows appear at once.
          if (result.error !== null && result.error.code === 'pull-conflict') void loadPanel()
          return
        }
        setFailure(null)
        applyPanelSnapshot(result.value)
        setPullDone(true)
        void loadScan()
      }

      const submitRename = async () => {
        if (renaming === null || renamingBusy) return
        const next = renameValue.trim()
        if (next.length === 0) return
        setRenamingBusy(true)
        setActionFailure(null)
        const result = await post('rename', { path: panelPath, branch: renaming, newName: next })
        setRenamingBusy(false)
        if (!result.ok) {
          setActionFailure(result.error)
          return
        }
        applyPanelSnapshot(result.value)
        setRenaming(null)
        void loadScan()
        setRenameValue('')
        setDeleting(null)
      }

      const confirmDelete = async (branch, force = false) => {
        if (deletingBusy) return
        setDeletingBusy(true)
        setActionFailure(null)
        const result = await post('delete', { path: panelPath, branch, force })
        setDeletingBusy(false)
        if (!result.ok) {
          setActionFailure(result.error)
          // `git branch -d` refuses unmerged branches; offer the explicit second
          // step instead of silently doing nothing.
          setForceBranch(result.error !== null && result.error.code === 'branch-unmerged' ? branch : null)
          return
        }
        applyPanelSnapshot(result.value)
        setDeleting(null)
        void loadScan()
        setRenaming(null)
        setForceBranch(null)
      }

      // Checking out a remote-tracking branch either switches to the local
      // branch that already owns its name, or creates one tracking that remote.
      const chooseRemote = (remote, entry) => {
        if (switching !== null || creating || fetching) return
        const localName = localNameForRemote(remote, entry)
        const localExists = panelSource !== null && panelSource.repo === true && Array.isArray(panelSource.branches)
          && panelSource.branches.some((item) => item.name === localName)
        if (localExists) {
          void choose(localName)
          return
        }
        void (async () => {
          setSwitching(entry.name)
          setFailure(null)
          const result = await post('switch', {
            path: panelPath,
            branch: localName,
            create: true,
            startPoint: entry.name,
          })
          setSwitching(null)
          if (!result.ok) {
            setFailure(result.error)
            return
          }
          applyPanelSnapshot(result.value)
          setOpen(false)
          void loadScan()
        })()
      }

      const place = useCallback(() => {
        const element = anchorRef.current
        if (element === null) return
        if (window.innerWidth < 640) {
          setPos({ sheet: true })
          return
        }
        const rect = element.getBoundingClientRect()
        const width = Math.round(Math.min(420, Math.max(300, window.innerWidth * 0.3)))
        const margin = 8
        const left = Math.min(Math.max(margin, rect.left), Math.max(margin, window.innerWidth - width - margin))
        const gap = 8
        const room = Math.max(160, rect.top - gap - 12)
        setPos({
          sheet: false,
          left,
          width,
          bottom: Math.max(12, window.innerHeight - rect.top + gap),
          maxHeight: Math.min(room, 420),
        })
      }, [])

      // Anchor bookkeeping while the popover is open.
      useEffect(() => {
        if (!open) {
          setPos(null)
          return undefined
        }
        place()
        window.addEventListener('resize', place)
        window.addEventListener('scroll', place, true)
        return () => {
          window.removeEventListener('resize', place)
          window.removeEventListener('scroll', place, true)
        }
      }, [open, place])

      // Fresh copy and a focused filter every time the popover opens.
      useEffect(() => {
        if (!open) return
        setQuery('')
        setFailure(null)
        setFetchFailure(null)
        setFetchDone(false)
        setStartPoint('')
        setCreateOpen(false)
        setCreateFailure(null)
        setActiveIndex(-1)
        setActionFailure(null)
        setRenaming(null)
        setRenameValue('')
        setDeleting(null)
        void load()
        const timer = setTimeout(() => {
          if (filterRef.current !== null) filterRef.current.focus()
        }, 0)
        return () => clearTimeout(timer)
        // `load` intentionally excluded: opening refreshes, but a directory
        // change must not re-run this reset.
      }, [open])

      // Dismissal: outside pointer, or Escape.
      useEffect(() => {
        if (!open) return undefined
        const onPointerDown = (event) => {
          const target = event.target
          if (target instanceof Node) {
            if (anchorRef.current !== null && anchorRef.current.contains(target)) return
            if (panelRef.current !== null && panelRef.current.contains(target)) return
          }
          setOpen(false)
        }
        const onKeyDown = (event) => {
          if (event.key === 'Escape') setOpen(false)
        }
        document.addEventListener('mousedown', onPointerDown, true)
        document.addEventListener('keydown', onKeyDown)
        return () => {
          document.removeEventListener('mousedown', onPointerDown, true)
          document.removeEventListener('keydown', onKeyDown)
        }
      }, [open])

      // Keep the keyboard-highlighted row visible as the selection moves.
      useEffect(() => {
        if (!open || activeIndex < 0 || typeof document === 'undefined') return
        const element = document.getElementById('gbd-opt-' + activeIndex)
        if (element !== null && typeof element.scrollIntoView === 'function') {
          element.scrollIntoView({ block: 'nearest' })
        }
      }, [open, activeIndex])

      if (directory === '') return null

      const repo = snapshot !== null && snapshot.repo === true ? snapshot : null
      const nonRepo = snapshot !== null && snapshot.repo === false
      const effectiveFailure = failure ?? (nonRepo ? { code: 'not-a-repo' } : null)

      const view = describeSnapshot(snapshot, { loading, failure: effectiveFailure, t })
      // Nested repositories found under the scanned directory, minus the one
      // the primary chip already shows. They keep the dock visible even when
      // the Session directory itself is not a repository.
      const siblingRepos = scanChips(scan, repo !== null ? repo.root : directory)
      if (nonRepo && repoOverride === null && siblingRepos.length === 0) return null
      // A plain workspace only needs its nested chips; the primary chip returns
      // when an explicit override has to offer the recovery panel.
      const primaryHidden = nonRepo && repoOverride === null
      // Outside the Session directory the chip names the repository it shows.
      const label = view.hidden
        ? repoLabel(directory)
        : repoOverride !== null
          ? repoLabel(directory) + ' · ' + view.label
          : view.label
      const metrics = (view.hidden ? [] : view.metrics).map((metric) => h(
        'span',
        { className: 'gbd-chip-metrics', title: metric.title, key: metric.kind, 'data-kind': metric.kind },
        metric.text,
      ))
      const scanLimit = repo !== null && repo.limits !== null && typeof repo.limits === 'object'
        && Number.isInteger(repo.limits.scanRepos) && repo.limits.scanRepos > 0
        ? repo.limits.scanRepos
        : 12
      const scanTruncated = scan !== null && scan.truncated === true

      // The popover reads its own target: a sibling repository chip opens the
      // switcher for that repository without moving the primary chip.
      const panelView = panelRepo !== null
        ? describeSnapshot(panelSource, { loading: panelLoading, failure: panelFailure, t })
        : view
      const currentBranch = panelView.hidden ? null : panelView.current
      const previousBranch = panelView.hidden ? null : panelView.previous
      const panelRepoState = panelSource !== null && panelSource.repo === true ? panelSource : null
      const panelError = panelRepo !== null ? panelFailure : failure
      const panelEffectiveFailure = panelRepo !== null ? panelFailure : effectiveFailure
      const refreshPanel = () => {
        if (panelRepo !== null) void loadPanel()
        else void load()
      }

      const chip = primaryHidden ? null : h(
        'button',
        {
          type: 'button',
          key: 'primary',
          className: 'gbd-chip',
          'data-open': open && panelRepo === null ? 'true' : undefined,
          'data-state': view.hidden ? 'idle' : view.state,
          title: view.hidden
            ? directory
            : repo !== null
              ? repo.root
                + (repo.upstream !== null ? '\n↑' + repo.ahead + ' ↓' + repo.behind + ' · ' + repo.upstream : '')
                + (repo.untracked > 0 ? '\n' + t('untrackedTitle') + ': ' + repo.untracked : '')
                + (view.operation !== null ? '\n' + t('operationNote') : '')
              : label,
          'aria-haspopup': 'dialog',
          'aria-expanded': open && panelRepo === null ? 'true' : 'false',
          'aria-label': t('branches') + ': ' + label,
          onClick: () => {
            if (failure !== null) void load()
            if (open && panelRepo !== null) {
              setPanelRepo(null)
              void load()
              return
            }
            setOpen((value) => !value)
          },
          ref: anchorRef,
        },
        h('span', { className: 'gbd-chip-icon', key: 'icon' }, h(BranchIcon)),
        h('span', { className: 'gbd-chip-label', key: 'label' }, label),
        metrics,
        h('span', { className: 'gbd-chip-caret', key: 'caret' }, '▾'),
      )

      const siblingChips = siblingRepos.map((entry, index) => {
        const summaryView = describeSummary(entry, { t })
        const entryName = typeof entry.name === 'string' && entry.name.length > 0 ? entry.name : repoLabel(entry.root)
        const siblingMetrics = summaryView.metrics.map((metric) => h(
          'span',
          { className: 'gbd-chip-metrics', title: metric.title, key: metric.kind, 'data-kind': metric.kind },
          metric.text,
        ))
        return h(
          'button',
          {
            type: 'button',
            key: entry.root,
            className: 'gbd-chip gbd-chip-sibling',
            'data-repo': 'true',
            'data-state': summaryView.state,
            'data-open': open && panelRepo === entry.root ? 'true' : undefined,
            title: entry.root
              + (typeof entry.upstream === 'string' && entry.upstream.length > 0 ? '\n↑' + entry.ahead + ' ↓' + entry.behind + ' · ' + entry.upstream : '')
              + (Number(entry.untracked) > 0 ? '\n' + t('untrackedTitle') + ': ' + entry.untracked : '')
              + (summaryView.operation !== null ? '\n' + t('operationNote') : ''),
            'aria-haspopup': 'dialog',
            'aria-expanded': open && panelRepo === entry.root ? 'true' : 'false',
            'aria-label': t('branches') + ': ' + entryName + ' · ' + summaryView.label,
            onClick: () => {
              setPanelRepo(entry.root)
              setOpen(true)
            },
            ref: primaryHidden && index === 0 ? anchorRef : undefined,
          },
          h('span', { className: 'gbd-chip-icon', key: 'icon' }, h(BranchIcon)),
          h('span', { className: 'gbd-chip-label', key: 'label' }, entryName + ' · ' + summaryView.label),
          siblingMetrics,
          h('span', { className: 'gbd-chip-caret', key: 'caret' }, '▾'),
        )
      })
      const scanNote = scanTruncated
        ? h(
          'span',
          {
            className: 'gbd-chip-more',
            key: 'scan-more',
            title: t('reposTruncated').replace('{max}', String(scanLimit)),
          },
          '…',
        )
        : null

      let panel = null
      if (open && panelRepoState !== null && pos !== null) {
        const now = Math.floor(Date.now() / 1000)
        const branches = Array.isArray(panelRepoState.branches) ? panelRepoState.branches : []
        const visible = filterBranches(branches, query)
        const remoteGroups = Array.isArray(panelRepoState.remotes) ? panelRepoState.remotes : []
        const visibleRemotes = visibleRemoteGroups(remoteGroups, query)
        const flatRemotes = remoteEntries(remoteGroups)
        const remoteCount = flatRemotes.length
        const protectedPatterns = panelRepoState.limits !== null && typeof panelRepoState.limits === 'object'
          ? panelRepoState.limits.protectedBranches
          : undefined

        const selectable = selectableRows(visible, visibleRemotes)
        const busyAny = switching !== null || creating || fetching || pushing || pulling || renamingBusy || deletingBusy
        const rows = visible.map((entry, index) => {
          const isCurrent = currentBranch !== null && entry.name === currentBranch
          const busy = switching === entry.name
          const key = 'local:' + entry.name
          if (renaming === entry.name) {
            return h(
              'form',
              {
                className: 'gbd-rename-form',
                key,
                onSubmit: (event) => {
                  event.preventDefault()
                  void submitRename()
                },
              },
              h('input', {
                className: 'gbd-input',
                value: renameValue,
                autoFocus: true,
                placeholder: t('renamePlaceholder'),
                'aria-label': t('rename'),
                onChange: (event) => setRenameValue(event.target.value),
                onKeyDown: (event) => {
                  if (event.key !== 'Escape') return
                  event.stopPropagation()
                  setRenaming(null)
                },
              }),
              h('button', { type: 'submit', className: 'gbd-primary', disabled: renamingBusy || renameValue.trim().length === 0 }, renamingBusy ? '…' : t('renameConfirm')),
              h('button', { type: 'button', className: 'gbd-link', onClick: () => setRenaming(null) }, t('cancel')),
            )
          }
          if (deleting === entry.name) {
            return h(
              'div',
              { className: 'gbd-confirm-row', key, role: 'group', 'aria-label': t('delete') },
              h('span', { className: 'gbd-confirm-text', key: 'text' }, t('deleteConfirmTitle').replace('{name}', entry.name) + ' ' + t('deleteConfirmBody')),
              h(
                'span',
                { className: 'gbd-confirm-actions', key: 'actions' },
                h('button', { type: 'button', className: 'gbd-primary', disabled: deletingBusy, onClick: () => void confirmDelete(entry.name) }, deletingBusy ? '…' : t('deleteConfirm')),
                forceBranch === entry.name && !isProtectedBranch(entry.name, protectedPatterns)
                  ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'gbd-danger',
                      disabled: deletingBusy,
                      title: t('forceDeleteBody'),
                      onClick: () => void confirmDelete(entry.name, true),
                    },
                    t('forceDelete'),
                  )
                  : null,
                h('button', { type: 'button', className: 'gbd-link', onClick: () => { setDeleting(null); setForceBranch(null) } }, t('cancel')),
              ),
            )
          }
          return h(
            'div',
            {
              className: 'gbd-row-wrap',
              key,
              'data-active-row': activeIndex === index ? 'true' : undefined,
            },
            h(
              'button',
              {
                type: 'button',
                role: 'menuitem',
                id: 'gbd-opt-' + index,
                className: 'gbd-row' + (isCurrent && activeClass !== '' ? ' ' + activeClass : ''),
                'data-current': isCurrent ? 'true' : undefined,
                'data-active': activeIndex === index ? 'true' : undefined,
                disabled: busyAny,
                title: entry.name,
                onClick: () => {
                  if (isCurrent) {
                    setOpen(false)
                    return
                  }
                  void choose(entry.name)
                },
              },
              h('span', { className: 'gbd-check', key: 'check' }, busy ? '…' : isCurrent ? '✓' : ''),
              h('span', { className: 'gbd-branch', key: 'name' }, entry.name),
              isProtectedBranch(entry.name, protectedPatterns)
                ? h('span', { className: 'gbd-lock', key: 'lock', title: t('protectedBranch') }, '🔒')
                : null,
              h('span', { className: 'gbd-age', key: 'age' }, relativeTime(entry.at, now, zh)),
            ),
            h(
              'span',
              { className: 'gbd-row-actions', key: 'actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'gbd-row-act',
                  title: t('rename'),
                  'aria-label': t('rename') + ': ' + entry.name,
                  disabled: busyAny,
                  onClick: () => {
                    setActionFailure(null)
                    setDeleting(null)
                    setRenaming(entry.name)
                    setRenameValue(entry.name)
                    setActiveIndex(-1)
                  },
                },
                '✎',
              ),
              isCurrent
                ? null
                : h(
                  'button',
                  {
                    type: 'button',
                    className: 'gbd-row-act gbd-row-act-danger',
                    title: t('delete'),
                    'aria-label': t('delete') + ': ' + entry.name,
                    disabled: busyAny,
                    onClick: () => {
                      setActionFailure(null)
                      setRenaming(null)
                      setDeleting(entry.name)
                      setForceBranch(null)
                      setActiveIndex(-1)
                    },
                  },
                  '⌫',
                ),
            ),
          )
        })

        const remoteNodes = []
        let remoteIndex = visible.length
        for (const group of visibleRemotes) {
          remoteNodes.push(h(
            'div',
            { className: 'gbd-group', key: 'group:' + group.name, title: t('remoteGroup') + ': ' + group.name },
            h('span', { key: 'gname' }, group.name),
            h('span', { key: 'gcount' }, String(group.branches.length)),
          ))
          for (const entry of group.branches) {
            const busy = switching === entry.name
            const index = remoteIndex
            remoteIndex += 1
            const node = h(
              'button',
              {
                type: 'button',
                role: 'menuitem',
                id: 'gbd-opt-' + index,
                key: 'remote:' + entry.name,
                className: 'gbd-row gbd-row-remote',
                'data-active': activeIndex === index ? 'true' : undefined,
                disabled: busyAny,
                title: entry.name,
                onClick: () => chooseRemote(group.name, entry),
              },
              h('span', { className: 'gbd-check', key: 'check' }, busy ? '…' : ''),
              h('span', { className: 'gbd-branch', key: 'name' }, entry.name),
              h('span', { className: 'gbd-age', key: 'age' }, relativeTime(entry.at, now, zh)),
            )
            remoteNodes.push(node)
          }
        }

        const listChildren = []
        if (rows.length > 0) {
          listChildren.push(h(
            'div',
            { className: 'gbd-group', key: 'group:local', title: t('localGroup') },
            h('span', { key: 'gname' }, t('localGroup')),
            h('span', { key: 'gcount' }, String(rows.length)),
          ))
          for (const row of rows) listChildren.push(row)
        }
        for (const node of remoteNodes) listChildren.push(node)
        if (listChildren.length === 0) {
          listChildren.push(h('div', { className: 'gbd-empty', key: 'empty' }, query.trim().length > 0 ? t('noMatch') : t('noBranches')))
        }

        const banner = panelError !== null
          ? h('div', { className: 'gbd-error', key: 'error' }, t('switchFailed') + ': ' + errorText(panelError, zh))
          : fetchFailure !== null
            ? h('div', { className: 'gbd-error', key: 'fetch-error' }, errorText(fetchFailure, zh))
          : pushFailure !== null
            ? h('div', { className: 'gbd-error', key: 'push-error' }, errorText(pushFailure, zh))
          : pullFailure !== null
            ? h('div', { className: 'gbd-error', key: 'pull-error' }, errorText(pullFailure, zh))
          : createFailure !== null
            ? h('div', { className: 'gbd-error', key: 'create-error' }, errorText(createFailure, zh))
            : actionFailure !== null
              ? h('div', { className: 'gbd-error', key: 'action-error' }, errorText(actionFailure, zh))
              : null

        const footer = createOpen
          ? h(
            'div',
            { className: 'gbd-foot', key: 'foot' },
            h(
              'form',
              {
                className: 'gbd-create',
                onSubmit: (event) => {
                  event.preventDefault()
                  void createBranch()
                },
              },
              h('input', {
                className: 'gbd-input',
                value: newName,
                autoFocus: true,
                placeholder: t('newBranchPlaceholder'),
                'aria-label': t('newBranch'),
                onChange: (event) => setNewName(event.target.value),
              }),
              h(
                'select',
                {
                  className: 'gbd-select',
                  value: startPoint,
                  title: t('startPoint'),
                  'aria-label': t('startPoint'),
                  onChange: (event) => setStartPoint(event.target.value),
                },
                h('option', { value: '', key: 'head' }, t('startPointHead')),
                ...branches.map((entry) => h('option', { value: entry.name, key: 'local:' + entry.name }, entry.name)),
                ...flatRemotes.map((entry) => h('option', { value: entry.name, key: 'remote:' + entry.name }, entry.name)),
              ),
              h('button', { type: 'submit', className: 'gbd-primary', disabled: creating || newName.trim().length === 0 }, creating ? '…' : t('create')),
              h(
                'button',
                {
                  type: 'button',
                  className: 'gbd-link',
                  onClick: () => {
                    setCreateOpen(false)
                    setCreateFailure(null)
                  },
                },
                t('cancel'),
              ),
            ),
          )
          : h(
            'div',
            { className: 'gbd-foot', key: 'foot' },
            previousBranch !== null && previousBranch !== currentBranch
              ? h(
                'button',
                {
                  type: 'button',
                  className: 'gbd-link gbd-prev',
                  title: t('backTo').replace('{name}', previousBranch),
                  disabled: switching !== null || creating,
                  onClick: () => void choose(previousBranch),
                },
                '← ' + previousBranch,
              )
              : null,
            h(
              'button',
              {
                type: 'button',
                className: 'gbd-link',
                onClick: () => {
                  setCreateOpen(true)
                  setCreateFailure(null)
                },
              },
              '＋ ' + t('newBranch'),
            ),
            canOfferForcePush(pushFailure, currentBranch, protectedPatterns)
              ? h(
                'button',
                {
                  type: 'button',
                  className: forcePushArmed ? 'gbd-danger' : 'gbd-link',
                  title: t('forcePushBody'),
                  disabled: pushing || switching !== null || creating,
                  onClick: () => {
                    if (!forcePushArmed) {
                      setForcePushArmed(true)
                      return
                    }
                    void pushRemote(true)
                  },
                },
                forcePushArmed ? t('forcePush') : t('forcePushOffer'),
              )
              : null,
            pullOptions(pullFailure).map((strategy) => h(
              'button',
              {
                type: 'button',
                key: 'pull:' + strategy,
                className: pullArmed === strategy ? 'gbd-danger' : 'gbd-link',
                title: t('pullOfferNote'),
                disabled: pulling || pushing || switching !== null || creating,
                onClick: () => {
                  if (pullArmed !== strategy) {
                    setPullArmed(strategy)
                    return
                  }
                  void pullRemote(strategy)
                },
              },
              pullArmed === strategy
                ? t(strategy === 'merge' ? 'pullMergeConfirm' : 'pullRebaseConfirm')
                : t(strategy === 'merge' ? 'pullMerge' : 'pullRebase'),
            )),
            h(
              'span',
              { className: 'gbd-foot-note' },
              (fetchDone ? t('fetched') + ' · ' : '')
                + (pushDone ? t('pushed') + ' · ' : '')
                + (pullDone ? t('pulled') + ' · ' : '')
                + branches.length + ' ' + t('localBranches')
                + (remoteCount > 0 ? ' · ' + remoteCount + ' ' + t('remoteBranches') : ''),
            ),
          )

        panel = h(
          'div',
          {
            className: 'gbd-panel',
            ref: panelRef,
            role: 'dialog',
            'aria-label': t('branches'),
            'data-sheet': pos.sheet === true ? 'true' : undefined,
            style: pos.sheet === true
              ? undefined
              : { left: pos.left, width: pos.width, bottom: pos.bottom, maxHeight: pos.maxHeight },
          },
          pos.sheet === true ? h('div', { className: 'gbd-sheet-bar', key: 'sheet-bar', 'aria-hidden': 'true' }) : null,
          h(
            'div',
            { className: 'gbd-panel-head', key: 'head' },
            h(
              'div',
              { className: 'gbd-panel-title' },
              h('span', { key: 'title' }, t('branches')),
              h(
                'button',
                {
                  type: 'button',
                  className: 'gbd-panel-repo gbd-repo-btn',
                  title: panelRepoState.root + '\n' + t('switchRepo'),
                  'aria-expanded': repoOpen ? 'true' : 'false',
                  key: 'repo',
                  onClick: () => setRepoOpen((value) => !value),
                },
                h('span', { key: 'name' }, repoLabel(panelRepoState.root)),
                h('span', { className: 'gbd-repo-caret', key: 'caret' }, '⇄'),
              ),
            ),
            h(
              'div',
              { className: 'gbd-head-actions' },
              panelRepoState.hasRemote === true
                ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'gbd-icon-btn',
                    title: t('fetch'),
                    'aria-label': t('fetch'),
                    disabled: fetching || switching !== null || creating,
                    onClick: () => void fetchRemote(),
                  },
                  fetching ? '…' : '⇣',
                )
                : null,
              panelRepoState.hasRemote === true
                ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'gbd-icon-btn',
                    title: t('push'),
                    'aria-label': t('push'),
                    disabled: pushing || fetching || switching !== null || creating,
                    onClick: () => void pushRemote(false),
                  },
                  pushing ? '…' : '⇡',
                )
                : null,
              panelRepoState.hasRemote === true
                ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'gbd-icon-btn',
                    title: t('pull'),
                    'aria-label': t('pull'),
                    disabled: pulling || pushing || fetching || switching !== null || creating,
                    onClick: () => void pullRemote(),
                  },
                  pulling ? '…' : '⇊',
                )
                : null,
              h(
                'button',
                {
                  type: 'button',
                  className: 'gbd-icon-btn',
                  title: t('refresh'),
                  'aria-label': t('refresh'),
                  onClick: () => void load(),
                },
                '↻',
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'gbd-icon-btn',
                  title: t('close'),
                  'aria-label': t('close'),
                  onClick: () => setOpen(false),
                },
                '✕',
              ),
            ),
          ),
          repoOpen ? h('div', { className: 'gbd-repo-menu', key: 'repo-menu' }, repoMenuContent()) : null,
          panelRepoState.detached ? h('div', { className: 'gbd-note', key: 'note' }, t('detachedNote')) : null,
          panelView.operation !== null
            ? h('div', { className: 'gbd-note gbd-note-op', key: 'op' }, operationLabel(panelView.operation, t) + ' · ' + t('operationNote'))
            : null,
          h('input', {
            className: 'gbd-input',
            key: 'filter',
            ref: filterRef,
            value: query,
            role: 'combobox',
            'aria-expanded': 'true',
            'aria-autocomplete': 'list',
            'aria-controls': 'gbd-row-list',
            'aria-activedescendant': activeIndex >= 0 && activeIndex < selectable.length
              ? 'gbd-opt-' + activeIndex
              : undefined,
            placeholder: t('filterPlaceholder'),
            'aria-label': t('filterPlaceholder'),
            onChange: (event) => {
              setQuery(event.target.value)
              setActiveIndex(-1)
            },
            onKeyDown: (event) => {
              if (renaming !== null || deleting !== null) return
              if (event.key === 'ArrowDown') {
                event.preventDefault()
                setActiveIndex((current) => moveActiveIndex(current, 1, selectable.length))
                return
              }
              if (event.key === 'ArrowUp') {
                event.preventDefault()
                setActiveIndex((current) => moveActiveIndex(current, -1, selectable.length))
                return
              }
              if (event.key === 'Home') {
                event.preventDefault()
                setActiveIndex(selectable.length === 0 ? -1 : 0)
                return
              }
              if (event.key === 'End') {
                event.preventDefault()
                setActiveIndex(selectable.length === 0 ? -1 : selectable.length - 1)
                return
              }
              if (event.key !== 'Enter') return
              event.preventDefault()
              const target = activeIndex >= 0 && activeIndex < selectable.length
                ? selectable[activeIndex]
                : selectable[0]
              if (target === undefined) return
              if (target.kind === 'local') {
                if (currentBranch !== null && target.name === currentBranch) return
                void choose(target.name)
                return
              }
              const group = visibleRemotes.find((item) => item.name === target.remote)
              const entry = group === undefined ? undefined : group.branches.find((item) => item.name === target.name)
              if (group !== undefined && entry !== undefined) chooseRemote(group.name, entry)
            },
          }),
          banner,
          h(
            'div',
            { className: 'gbd-list', key: 'list', id: 'gbd-row-list', role: 'menu', 'aria-label': t('branches') },
            listChildren,
          ),
          h('div', { className: 'gbd-foot-note', key: 'hint' }, t('keyboardHint')),
          panelRepoState.truncated === true ? h('div', { className: 'gbd-foot-note', key: 'truncated' }, truncationText(t('truncated'), panelRepoState, 'branches')) : null,
          panelRepoState.remotesTruncated === true
            ? h('div', { className: 'gbd-foot-note', key: 'remotes-truncated' }, truncationText(t('remotesTruncated'), panelRepoState, 'remotes'))
            : null,
          footer,
        )
      }

      // Recovery panel: an override path that is not a git repository (or is
      // outside the workspace registry) must still offer a way back.
      if (panel === null && open && pos !== null && panelRepoState === null && panelPath !== '' && panelEffectiveFailure !== null) {
        panel = h(
          'div',
          {
            className: 'gbd-panel',
            ref: panelRef,
            role: 'dialog',
            'aria-label': t('switchRepo'),
            'data-sheet': pos.sheet === true ? 'true' : undefined,
            style: pos.sheet === true
              ? undefined
              : { left: pos.left, width: pos.width, bottom: pos.bottom, maxHeight: pos.maxHeight },
          },
          h(
            'div',
            { className: 'gbd-panel-head', key: 'head' },
            h(
              'div',
              { className: 'gbd-panel-title' },
              h('span', { key: 'title' }, t('switchRepo')),
              h('span', { className: 'gbd-panel-repo', title: panelPath, key: 'repo' }, repoLabel(panelPath)),
            ),
            h(
              'div',
              { className: 'gbd-head-actions' },
              h(
                'button',
                { type: 'button', className: 'gbd-icon-btn', title: t('refresh'), 'aria-label': t('refresh'), onClick: refreshPanel },
                '↻',
              ),
              h(
                'button',
                { type: 'button', className: 'gbd-icon-btn', title: t('close'), 'aria-label': t('close'), onClick: () => setOpen(false) },
                '✕',
              ),
            ),
          ),
          panelEffectiveFailure !== null
            ? h('div', { className: 'gbd-error', key: 'error' }, errorText(panelEffectiveFailure, zh))
            : null,
          h('div', { className: 'gbd-repo-menu', key: 'repo-menu' }, repoMenuContent()),
        )
      }

      const portaled = panel !== null && createPortal !== null && typeof document !== 'undefined'
        ? createPortal(panel, document.body)
        : panel

      return h(
        Fragment,
        null,
        h('div', { className: 'gbd-wrap' }, h('div', { className: 'gbd-chips' }, chip, ...siblingChips, scanNote)),
        portaled,
      )
    }

    BranchBar.displayName = 'GitBranchDockChip'

    /**
     * Active locale id, read live and re-rendered on change.
     * @returns {string} BCP 47-style locale id, or `''` when the service is absent.
     */
    function readLocaleId() {
      try {
        const snapshot = runtimeLocale()
        if (snapshot !== null && typeof snapshot.active === 'string') return snapshot.active
      } catch {
        // Fall through to the document language.
      }
      if (typeof document !== 'undefined' && typeof document.documentElement.lang === 'string') {
        return document.documentElement.lang
      }
      return ''
    }

    /** The plugin's live locale service, resolved lazily. */
    let localeRef = null

    /**
     * Bind the client locale service once.
     * @param {object} [scope] - client context providing `locale`.
     * @returns {void}
     */
    function bindLocale(scope) {
      if (scope !== undefined && scope !== null) localeRef = scope
    }

    /** Read the current locale snapshot from the bound service. */
    function runtimeLocale() {
      return localeRef === null ? null : localeRef.locale.getLocale()
    }

    /**
     * Subscribe the calling component to locale changes.
     * @returns {number} locale revision; a render dependency only.
     */
    function useLocaleRevision() {
      const subscribe = useCallback((onChange) => {
        if (localeRef === null) return () => {}
        return localeRef.locale.subscribe(onChange)
      }, [])
      const read = useCallback(() => {
        const snapshot = runtimeLocale()
        return snapshot !== null && typeof snapshot.revision === 'number' ? snapshot.revision : 0
      }, [])
      return useSyncExternalStore(subscribe, read, () => 0)
    }

    /** Slots and locale are the two services this half cannot run without. */
    const inject = ['slots', 'locale']

    /**
     * Plugin entry: install the stylesheet and claim the composer dock seat.
     * @param {object} ctx - client context.
     */
    function apply(ctx, config) {
      syncedConfig = config === undefined || config === null ? null : config
      bindLocale(ctx)
      installStyles()
      ctx.effect(() => ctx.locale.register(NS, { zh: DICT.zh, en: DICT.en }), 'git-branch-dock: dictionaries')
      ctx.inject(['conversation'], (scope) => {
        scope.slots.inject(DOCK, () => {
          try {
            return scope.slots.register({ name: DOCK, id: 'git-branch-dock', order: 90, locale: NS }, BranchBar)
          } catch (error) {
            console.warn('[git-branch-dock] dock seat unavailable:', error)
            return () => {}
          }
        })
      })
    }

    return {
      inject,
      apply,
      __test: {
        selectDirectory,
        describeSnapshot,
        describeSummary,
        scanChips,
        relativeTime,
        filterBranches,
        repoLabel,
        operationLabel,
        remoteEntries,
        visibleRemoteGroups,
        localNameForRemote,
        selectableRows,
        moveActiveIndex,
        truncationText,
        readConfigField,
        matchBranchPattern,
        isProtectedBranch,
        canOfferForcePush,
        pullOptions,
        parseRecentRepos,
        addRecentRepo,
        removeRecentRepo,
        RECENTS_KEY,
        MAX_RECENTS,
        errorText,
        post,
        CSS,
        installStyles,
        DICT,
        NS,
        ROUTE,
        DOCK,
      },
    }
  },
})
