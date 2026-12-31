/**
 * `snapshot` — uplink (OPERATIONS.md §4.3, IMPLEMENTATION.md P7, D113).
 *
 * Two payload layouts are accepted:
 *  - legacy: `payload/files/` is the full tree (no snapshot.json); mirror
 *    clears the worktree, overlay overlays it; no baseline comparison.
 *  - v4: `payload/snapshot.json` carries the complete local file list and
 *    `payload/files/` only holds files that are new or changed relative to the
 *    last known remote snapshot.
 *      mirror  → delete remote files outside the list, keep listed files not
 *                in the payload, write payload files
 *      overlay → keep every remote file outside the list, keep listed files
 *                not in the payload, write payload files
 *    When `manifest.base` is present, the remote tip must equal it before any
 *    change; otherwise the task fails with `non_fast_forward` and leaves the
 *    remote untouched (conflict rollback).
 *
 * Deterministic commit: author, committer, message and date all come from the
 * manifest (`author`, `options.created_at`, `options.message`), never from the
 * wall clock — replaying an identical snapshot yields the identical commit SHA.
 * Relay v5: `options.addMasterBranch` first ensures an orphan master containing
 * only an empty README.md (when master does not already exist) before any
 * target-branch push.
 */

import fs from 'node:fs'
import path from 'node:path'
import { RelayError } from '../log.mjs'
import * as git from '../git.mjs'

export const name = 'snapshot'
const MASTER_REF = 'refs/heads/master'

function shortRef(ref) {
  return String(ref).replace(/^refs\/heads\//, '')
}

/** Recursively copy regular files/directories; symlinks are never followed. */
function copyTree(sourceDir, destDir, stats) {
  fs.mkdirSync(destDir, { recursive: true })
  for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
    const from = path.join(sourceDir, entry.name)
    const to = path.join(destDir, entry.name)
    if (entry.isDirectory()) {
      copyTree(from, to, stats)
    } else if (entry.isFile()) {
      fs.copyFileSync(from, to)
      stats.bytes += fs.statSync(to).size
      stats.files += 1
    }
    // symlinks / sockets / devices are intentionally skipped (D5: never run
    // target content, never let a snapshot smuggle a link out of the tree).
  }
}

function clearWorktree(workDir) {
  for (const entry of fs.readdirSync(workDir)) {
    if (entry === '.git') continue
    fs.rmSync(path.join(workDir, entry), { recursive: true, force: true })
  }
}

/** List every non-directory entry in a worktree, excluding the top `.git`. */
function listFiles(root) {
  const out = []
  function walk(dir, relative) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (relative === '' && entry.name === '.git') continue
      const rel = relative === '' ? entry.name : `${relative}/${entry.name}`
      if (entry.isDirectory()) walk(path.join(dir, entry.name), rel)
      else out.push(rel)
    }
  }
  walk(root, '')
  return out
}

function pruneEmptyDirs(dir, isRoot = true) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    if (isRoot && entry.name === '.git') continue
    const full = path.join(dir, entry.name)
    pruneEmptyDirs(full, false)
    try {
      if (fs.readdirSync(full).length === 0) fs.rmdirSync(full)
    } catch {
      // best effort; empty directories are not tracked by git
    }
  }
}

function safeSnapshotPath(value) {
  if (typeof value !== 'string' || value.length === 0) return null
  if (value.startsWith('/') || value.includes('\\')) return null
  const segments = value.split('/')
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) return null
  if (segments[0] === '.git' || segments[0] === '.yic') return null
  return value
}

function readSnapshotList(pkgDir) {
  const listPath = path.join(pkgDir, 'payload', 'snapshot.json')
  if (!fs.existsSync(listPath)) return null
  let raw
  try {
    raw = JSON.parse(fs.readFileSync(listPath, 'utf8'))
  } catch {
    throw new RelayError('package_corrupt', 'payload/snapshot.json is not valid JSON')
  }
  if (!raw || raw.schema !== 1 || !Array.isArray(raw.files)) {
    throw new RelayError('package_corrupt', 'payload/snapshot.json has an unsupported shape')
  }
  const paths = new Set()
  for (const entry of raw.files) {
    const value = entry && typeof entry === 'object' ? entry.path : null
    const safe = safeSnapshotPath(value)
    if (!safe) throw new RelayError('package_corrupt', 'snapshot file list contains an invalid path')
    if (paths.has(safe)) throw new RelayError('package_corrupt', 'snapshot file list contains a duplicate path')
    paths.add(safe)
  }
  return paths
}

function normalizeDate(value) {
  if (typeof value !== 'string' || value.length === 0) return '1970-01-01T00:00:00Z'
  const time = Date.parse(value)
  if (!Number.isFinite(time)) return '1970-01-01T00:00:00Z'
  return new Date(time).toISOString()
}

/**
 * Optional first phase: make sure master exists with only an empty README.md.
 * Existing master branches are never touched; the target branch is pushed only
 * after this push succeeds. A new empty repository therefore exposes master as
 * its first/default branch before the published branch appears.
 */
async function ensureMasterReadme({ manifest, options, configArgs, log, workDir }) {
  if (options.addMasterBranch !== true || manifest.target.ref === MASTER_REF) return
  const existing = await git.lsRemoteRef(manifest.target.url, MASTER_REF, { configArgs })
  if (existing) {
    log.detail('master already exists; leaving it unchanged')
    return
  }
  const masterWork = path.join(workDir, 'master-readme')
  await git.initWorktree(masterWork)
  await git.checkoutOrphan(masterWork, 'master')
  await git.remoteAdd(masterWork, 'origin', manifest.target.url)
  fs.writeFileSync(path.join(masterWork, 'README.md'), '', 'utf8')
  await git.addAll(masterWork)
  await git.commitDeterministic(masterWork, commitMessage(manifest), {
    author: manifest.author,
    date: normalizeDate(options.created_at)
  })
  await git.pushRef(masterWork, 'origin', 'HEAD', MASTER_REF, { configArgs })
  log.detail('created master with an empty README.md')
}

export async function run(ctx) {
  const manifest = ctx.manifest
  const log = ctx.log
  const targetRef = manifest.target.ref
  const branch = shortRef(targetRef)
  const options = manifest.options || {}
  const mode = options.mode === 'overlay' ? 'overlay' : 'mirror'
  const filesDir = path.join(ctx.pkgDir, 'payload', 'files')
  if (!fs.existsSync(filesDir) || !fs.statSync(filesDir).isDirectory()) {
    throw new RelayError('package_corrupt', 'task package has no payload/files/ directory')
  }
  const snapshotList = readSnapshotList(ctx.pkgDir)

  const credential = ctx.credential()
  const configArgs = git.credentialConfig(manifest.target.url, credential)
  const work = path.join(ctx.workDir, 'work')

  // Decide between "new history" and "commit on top" without guessing: an
  // empty repo and a missing branch both yield no ref from ls-remote, and both
  // want an orphan commit (publishing to a fresh gh-pages-style branch).
  const remoteTip = await git.lsRemoteRef(manifest.target.url, targetRef, { configArgs })
  if (snapshotList && typeof manifest.base === 'string' && manifest.base.length > 0 && remoteTip !== manifest.base) {
    // Conflict rollback: do not touch the remote when our known baseline is stale.
    throw new RelayError('non_fast_forward', 'remote target ref does not match the expected publish baseline')
  }
  if (snapshotList) {
    for (const payloadPath of listFiles(filesDir)) {
      if (!snapshotList.has(payloadPath)) {
        throw new RelayError('package_corrupt', 'payload file is not present in the snapshot list')
      }
    }
  }
  await ensureMasterReadme({ manifest, options, configArgs, log, workDir: ctx.workDir })
  let basedOnExisting = false
  if (remoteTip) {
    await git.cloneShallow(manifest.target.url, targetRef, work, { configArgs })
    basedOnExisting = true
  } else {
    log.detail('target ref does not exist yet: creating an orphan branch')
    await git.initWorktree(work)
    await git.checkoutOrphan(work, branch)
    await git.remoteAdd(work, 'origin', manifest.target.url)
  }

  const stats = { files: 0, bytes: 0 }
  if (snapshotList) {
    if (mode === 'mirror') {
      // Keep listed remote files that are not in the package; delete the rest.
      for (const workPath of listFiles(work)) {
        if (snapshotList.has(workPath)) continue
        fs.rmSync(path.join(work, ...workPath.split('/')), { force: true })
      }
      pruneEmptyDirs(work)
    }
    copyTree(filesDir, work, stats)
  } else {
    // Legacy (pre-D113 / old APP): payload/files is the full tree.
    if (mode === 'mirror') clearWorktree(work)
    copyTree(filesDir, work, stats)
  }
  await git.addAll(work)

  const head = basedOnExisting ? await git.tryRevParse(work, 'HEAD') : null
  let sha
  const hasChanges = await git.hasStagedChanges(work)
  if (!head) {
    // First commit of a new history: allow an empty tree so the branch exists
    // even when the snapshot has zero files.
    await git.commitDeterministic(work, commitMessage(manifest), {
      author: manifest.author,
      date: normalizeDate(options.created_at),
      allowEmpty: true
    })
    sha = await git.revParse(work, 'HEAD')
  } else if (hasChanges) {
    await git.commitDeterministic(work, commitMessage(manifest), {
      author: manifest.author,
      date: normalizeDate(options.created_at)
    })
    sha = await git.revParse(work, 'HEAD')
  } else {
    // Identical snapshot: keep the existing commit (same SHA, no duplicate).
    sha = head
  }

  await git.pushRef(work, 'origin', 'HEAD', targetRef, {
    leaseBase: options.force === true ? manifest.base || remoteTip : null,
    force: options.force === true && !(manifest.base || remoteTip),
    configArgs
  })

  return { sha, bytes: stats.bytes }
}

function commitMessage(manifest) {
  const message = manifest.options?.message
  return typeof message === 'string' && message.length > 0 ? message : 'snapshot'
}
