# dsh-git-branch-dock

Composer-dock git branch chip for the DeepSeek Harness Web GUI: the current branch
of the session's working directory sits right above the input box, and clicking it
lists local branches so you can switch without leaving the chat.

- **Chip** — branch name (or `HEAD · <sha>` when detached), `↑ahead`, `↓behind`,
  `●tracked` and `✚untracked` counts, plus a warm badge while the repository is
  mid-merge/rebase/cherry-pick/revert/bisect.
- **Popover** — filter, refresh, pick a local branch to switch, click a
  remote-tracking branch to check it out locally (fast-forwards a matching local
  branch, otherwise creates one tracking it), jump back to the previous checkout
  with `← <branch>`, create a new branch from the current `HEAD` **or any local /
  remote start point**, and fetch remotes explicitly with `⇣`. Rename a local
  branch inline with `✎` (`git branch -m`) or delete it with `⌫` after an inline
  confirmation (`git branch -d`; only an unmerged branch gets a second, red
  `强制删除` step that runs `git branch -D`, never for the checked-out branch or a
  configured protected name).
  Push the current branch with `⇡` (`git push` to its upstream); a rejected
  non-fast-forward push offers a second, confirmed `强制推送` step
  (`git push --force-with-lease`) that is never offered for a protected branch.
  Pull the upstream with `⇊` (`git pull --ff-only`); when local and remote
  diverged, the popover offers an explicitly confirmed `merge` or `rebase`
  instead.
  An unfinished operation is announced up front; refusals are classified (dirty
  overwrite, branch in a worktree, mid-merge, invalid name, fetch / push auth or
  network, rejected push, unmerged or in-use branch, …) and shown as one
  readable sentence.
- **Multiple repositories** — the repository name in the popover header opens a
  switcher: type any absolute path (it must be a registered workspace) or pick
  one of the recently opened repositories, which are remembered in the browser
  under `dsh-git-branch-dock:repos` (capped at 8). The chip then names the
  repository it shows, and `↩` returns to the Session directory. Nothing is
  written outside this page's localStorage.
- **Nested repositories** — the workspace directory is sniffed two levels deep
  (hidden directories, `node_modules` and symlinks are skipped, and a repository
  is never descended into), and every git repository found gets its own chip
  next to the Session repository: branch or detached `HEAD · sha`, ahead/behind,
  tracked/untracked counts and an unfinished-operation badge. Clicking a sibling
  chip opens that repository's own switcher directly (the primary chip keeps
  showing the Session repository, so the row does not shift under the cursor).
  The depth and the number of repositories are capped by `scanDepth` and
  `scanRepos`.
- **Keyboard & narrow screens** — the filter input is a combobox: `↑`/`↓` move
  the highlighted row (wrapping around local then remote rows), `Home`/`End`
  jump to the ends, `Enter` picks the highlighted row or the first row, and
  `aria-activedescendant` + `role=menuitem` rows expose the same state to
  assistive tech. Below 640px wide the popover becomes a bottom sheet with a
  drag-handle bar and safe-area padding.
- **Scope** — only the Session's own directory and only when it is a registered
  workspace; the browser half never runs git itself.
- **Alignment** — the chip's wrapper rides the composer card's own horizontal
  band (`--dsh-composer-card-max-width`, minus the shared side clearance, centered
  with `margin-inline: auto`), so on a wide PC window it sits flush with the input
  card's left edge instead of the column edge; on narrow windows the two boxes
  shrink together and stay flush.

## Host routes

Every verb is `POST` with a JSON body, served under the `/git-branch`
prefix of the Web carrier and gated to loopback requests with the Session cookie
fence.

| Route | Body | Answer |
| --- | --- | --- |
| `/git-branch/state` | `{ path }` | `{ repo, root, name, sha, detached, ahead, behind, dirty, modified, untracked, operation, previous, upstream, branches[], truncated, hasRemote, remotes[], remotesTruncated }` or `{ repo: false }` |
| `/git-branch/scan` | `{ path }` | `{ repos: [{ root, name, branch, detached, sha, upstream, ahead, behind, modified, untracked, operation }], truncated }` |
| `/git-branch/switch` | `{ path, branch, create?, startPoint? }` | the fresh snapshot, or a classified error |
| `/git-branch/fetch` | `{ path }` | the fresh snapshot after `git fetch --prune`, or a classified error |
| `/git-branch/push` | `{ path, force? }` | the fresh snapshot after `git push` (or `--force-with-lease`), or a classified error |
| `/git-branch/pull` | `{ path, strategy? }` | the fresh snapshot after `git pull --ff-only` (or `merge` / `rebase`), or a classified error |
| `/git-branch/rename` | `{ path, branch, newName }` | the fresh snapshot after `git branch -m`, or a classified error |
| `/git-branch/delete` | `{ path, branch, force? }` | the fresh snapshot after `git branch -d` (or `-D` with `force: true`), or a classified error |

Refusals come back as `{ ok: false, error: { code, message, command?, output? } }`
with `400` invalid branch name (git's own `check-ref-format` grammar decides what
a new name may contain), `403` outside the workspace / not loopback, `404`
unknown branch, `409` dirty overwrite, branch-in-use (deleting the checked-out
branch → `branch-current`), branch-exists, unmerged branch, protected branch
(`branch-protected`) or in-progress operation.

`dirty`/`modified` count tracked paths only; `untracked` counts `?` records from
the same `git status --porcelain=v2 --branch` call that supplies the branch,
upstream divergence and both counts — one process instead of five. `operation`
is `null`, `merge`, `rebase`, `cherry-pick`, `revert` or `bisect`, read from the
git directory. `previous` is the tip recorded by `@{ -1 }` (null when there is
none). `remotes` groups remote-tracking refs by the longest matching remote name
(`team/origin/dev` belongs to remote `team/origin`, never `origin`), skips
symbolic `*/HEAD` entries, and caps at `maxRemotes` newest rows (default 500)
with `remotesTruncated`. `hasRemote` is true when the repository has at least one
configured remote, even before any fetch has created tracking branches. A
branch list longer than `maxBranches` rows is *not* treated as authoritative: the switch
is deferred to git instead of answering a false 404.

`/switch` start points: with `create: true`, `startPoint` may be a local branch
or a remote-tracking ref (`origin/feature`). A remote start point runs
`git switch --track --create <branch> <startPoint>` so the new branch tracks
it; a local one runs `--no-track`. `startPoint` without `create` is a
`400 bad-request`, an unknown start point is `404 unknown-start-point`, and a
start point that fails the ref grammar / starts with `-` is
`400 invalid-start-point`.

`/fetch` runs `git fetch --prune` with a 60 s timeout and one in-flight write
per repository. Failures are classified: no configured remote →
`409 no-remote` (reported before git runs, since `git fetch` with no remote is a
successful no-op), timeout → `fetch-timeout`, auth → `fetch-auth`, network →
`fetch-network`, URL/repo problems → `fetch-remote`, otherwise `fetch-failed`.
Fetching is always explicit — nothing is fetched automatically when the popover
opens or the chip refreshes.

`/push` resolves the current branch's upstream first: no upstream → `409
no-upstream` before git runs. `git push` then runs under the same per-repository
lock with a 60 s timeout; `force: true` uses `--force-with-lease` and is refused
with `409 push-protected` when the branch matches `protectedBranches`. Rejection
→ `push-rejected`, auth → `push-auth`, network → `push-network`, timeout →
`push-timeout`, otherwise `push-failed`. Pushing is always explicit.

`/pull` also requires an upstream and refuses while a merge/rebase is unfinished
(`409 operation-in-progress`). `strategy` defaults to `ff-only`
(`git pull --ff-only`); `merge` runs `git pull --no-rebase --no-edit` and
`rebase` runs `git pull --rebase`, both only after the popover's second
confirmation. Divergence → `not-fast-forward` (nothing changed), conflicts →
`pull-conflict` (the tree is left mid-operation; resolve or abort in a terminal),
dirty tree → `dirty-overwrite`, auth / network → `pull-auth` / `pull-network`.
Pulling is always explicit.

## Config

The host plugin exports a Schemastery `Config`; client-only layout fields are
`volatile()` and synced to the browser as refs:

| Field | Default | Meaning |
| --- | --- | --- |
| `activeClass` | `gbd-row-active` | Extra class added to the current branch's row |
| `staleMs` | `5000` | Minimum interval between focus-triggered state refreshes |
| `maxBranches` | `500` | Local branch list cap (newest first); over the cap is `truncated: true` |
| `maxRemotes` | `500` | Remote-tracking branch cap; over the cap is `remotesTruncated: true` |
| `scanDepth` | `2` | Directory levels below the workspace searched for nested repositories (0–4) |
| `scanRepos` | `12` | Maximum nested repositories listed as sibling chips (over the cap adds a `…` note) |
| `protectedBranches` | `["main", "master"]` | Names or globs (`release/*`, `rel-?`) that can never be force-deleted (`409 branch-protected`); the popover marks matching rows with 🔒 |

The snapshot carries `limits: { maxBranches, maxRemotes, scanDepth, scanRepos,
protectedBranches }` so truncation notes show the real cap and the popover can
badge protected rows.

## Limits

- Branch operations are limited to `switch`, creating from a start point, an
  explicit `fetch --prune`, explicit `push` / `pull`, rename (`git branch -m`), safe delete
  (`git branch -d`) and a second-step force delete (`git branch -D`) that skips
  the checked-out branch and `protectedBranches`; never reset or stash.
- Local and remote-tracking branch lists are capped at `maxBranches` /
  `maxRemotes` entries (default 500), newest commit first.
- Nested repository scans are capped at `scanDepth` levels (default 2) and
  `scanRepos` repositories (default 12); the scan only reads directories and
  runs one `git status` per repository found.
- Git runs with `LC_ALL=C` so failure classification is locale-independent, with a
  15 s timeout per invocation (60 s for fetch / push / pull) and one in-flight write per
  repository. The child environment drops `GIT_DIR`, `GIT_WORK_TREE`,
  `GIT_INDEX_FILE` and friends so a launcher that exported them cannot redirect
  `git -C` at another checkout.

## Layout

```
index.js          host half: routes, workspace gate, git verbs, classifiers
client.js         browser half: dock seat, chip, popover, dictionaries
cordis.patch.yml  loader insert for the bundle
locale/{zh,en}.json  marketplace metadata
tests/            node:test suites for both halves
```

## Tests

```sh
node --test tests/host.test.mjs    # temp repos, trust fence, workspace gate
node --test tests/client.test.mjs  # pure helpers + server-rendered chip + config/keyboard logic
```
