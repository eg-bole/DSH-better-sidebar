#!/usr/bin/env node
/**
 * dsh-better-sidebar — dev 分支一键安装 CLI（官方 bundle 通道）。
 *
 * 设计：纯 Node、零依赖、可 --dry-run。
 * 差异：本插件是 TypeScript 源码 + 需构建（tsc + tsdown），所以 `install --local`
 * 会先在 checkout 里构建（pnpm install + pnpm build），再把构建产物持久化到
 * profile 下，通过官方 CLI 的 link 通道挂载：
 *
 *   dsh plugin --profile <name> add link:<profile>/plugins/dsh-better-sidebar
 *
 * CLI 的 bundle 协调会把 dsh-better-sidebar 加进 dsh.profile.bundles，下次启动
 * 即挂载（包的 dsh.bundle.patch 生效）——无需手写 cordis.patch.yml。
 *
 * 用法：
 *   node bin/index.js install --local <checkout> [--profile <名>] [--dry-run] [--restart]
 *   node bin/index.js status [--profile <名>]
 *   node bin/index.js remove [--profile <名>] [--dry-run]  (通过官方通道卸载，保留 persist 副本)
 *   node bin/index.js help
 *
 * 选项（命令前后均可）：
 *   --local <path>  从该源码 checkout 构建并安装（bin/install.sh 拉取后传入临时目录）
 *   --profile <名>  目标 profile（缺省 web）
 *   --dry-run       只打印将执行的操作，不写任何文件
 *   --restart       装完后尝试 `pm2 restart dsh-web`（无 pm2 时仅提示）
 *   -q, --quiet     抑制常规输出
 *
 * 环境变量：
 *   DSH_HOME    默认 ~/.dsh（与 @deepseek-ai/dsh-home-paths 同款解析：非空 $DSH_HOME 优先）
 *
 * 说明：
 * - pnpm 11 的 strict-dep-builds 会拦截 node-pty/protobufjs 的构建脚本；
 *   minimumReleaseAge 会拒绝 <24h 新版本。安装前会幂等预写 profile 的
 *   pnpm-workspace.yaml（allowBuilds + minimumReleaseAgeExclude），与 scripts/install.sh 一致。
 * - 持久化副本放在 <profile>/plugins/dsh-better-sidebar。
 *   重跑 install 会重新构建并覆盖（更新 dev 版本）。
 * - 回滚：`node bin/index.js remove` 后 `dsh plugin --profile web add dsh-better-sidebar@latest`。
 * @module dsh-better-sidebar/bin
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PKG = 'dsh-better-sidebar'
const DSH_PACKAGE = '@deepseek-ai/dsh'
const VERSION = requireVersion()
const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')

const EXIT = { OK: 0, ERROR: 1, NOT_INSTALLED: 2 }

/** node:assert of the peer/package context — must keep in sync with package.json. */
function requireVersion() {
  try {
    const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
    return manifest.version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
}

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

/** Shorten a path for display by abbreviating the OS home to `~`. */
function display(path) {
  const home = homedir()
  return path.startsWith(home) ? `~${path.slice(home.length)}` : path
}

/** Expand a leading `~` against the OS home. */
function expandTilde(path) {
  if (path === '~') return homedir()
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2))
  return path
}

/** Resolve the harness home like @deepseek-ai/dsh-home-paths: non-empty $DSH_HOME wins. */
function resolveDshHome(home, env) {
  const fromEnv = env.DSH_HOME
  const selected = home ?? (fromEnv !== undefined && fromEnv.trim().length > 0 ? fromEnv : join(homedir(), '.dsh'))
  return resolve(expandTilde(selected))
}

// ---------------------------------------------------------------------------
// Profile helpers
// ---------------------------------------------------------------------------

/** Read a profile's package.json, or undefined when the profile is not initialized. */
function readProfileManifestSafe(profileDir) {
  try {
    return JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
  } catch {
    return undefined
  }
}

/** The profile's bundle stack (`dsh.profile.bundles`), defaulting to []. */
function bundlesOf(manifest) {
  return Array.isArray(manifest?.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : []
}

/** Whether a directory holds a dsh-better-sidebar checkout. */
function isCheckoutRoot(dir) {
  try {
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    return manifest.name === PKG
  } catch {
    return false
  }
}

/** Absolute path of the persisted (link-target) checkout under a profile. */
function persistedDir(profileDir) {
  return join(profileDir, 'plugins', PKG)
}

// ---------------------------------------------------------------------------
// workspace settings pre-write (idempotent; same logic as scripts/install.sh)
// pnpm 11 strict-dep-builds blocks node-pty/protobufjs build scripts and
// minimumReleaseAge rejects <24h publishes — pre-authorize both so the CLI's
// `dsh plugin add` never non-zero exits over them.
// ---------------------------------------------------------------------------

/** Ensure profile/pnpm-workspace.yaml carries allowBuilds + minimumReleaseAgeExclude. */
function ensureWorkspaceSettings(wsYml, dryRun) {
  if (dryRun) {
    log(`would ensure ${display(wsYml)}: allowBuilds (node-pty/protobufjs: true) + minimumReleaseAgeExclude (${PKG})`)
    return
  }
  const original = existsSync(wsYml) ? readFileSync(wsYml, 'utf8') : ''
  let t = original
  t = t.replace(/^(\s*)(node-pty|protobufjs):.*$/gm, '$1$2: true')
  if (!/^\s*allowBuilds:\s*$/m.test(t)) {
    t += '\nallowBuilds:\n  node-pty: true\n  protobufjs: true\n'
  } else {
    for (const k of ['node-pty', 'protobufjs']) {
      if (!new RegExp(`^\\s*${k}:\\s*true\\s*$`, 'm').test(t)) {
        t = t.replace(/^(\s*allowBuilds:\s*)$/m, `$1\n  ${k}: true`)
      }
    }
  }
  if (!/^\s*-\s+dsh-better-sidebar\s*$/m.test(t)) {
    if (/^\s*minimumReleaseAgeExclude:\s*$/m.test(t)) {
      t = t.replace(/^(\s*minimumReleaseAgeExclude:\s*)$/m, '$1\n  - dsh-better-sidebar')
    } else {
      t += '\nminimumReleaseAgeExclude:\n  - dsh-better-sidebar\n'
    }
  }
  if (t !== original) {
    mkdirSync(dirname(wsYml), { recursive: true })
    writeFileSync(wsYml, t)
    log(`workspace settings updated: ${display(wsYml)}`)
  } else {
    log(`workspace settings ready: ${display(wsYml)}`)
  }
}

// ---------------------------------------------------------------------------
// Legacy mount migration (idempotent; same algorithm as scripts/install.sh)
// Remove hand-written `- insert:` blocks whose row id is better-sidebar so the
// bundle channel owns the mount (no double mounting).
// ---------------------------------------------------------------------------

function migrateLegacyMounts(profileDir) {
  const patchPath = join(profileDir, 'cordis.patch.yml')
  if (!existsSync(patchPath)) return false
  const lines = readFileSync(patchPath, 'utf8').split('\n')
  const out = []
  let i = 0
  let removed = false
  while (i < lines.length) {
    const line = lines[i]
    if (/^[ \t]*- insert:\s*$/.test(line)) {
      const block = [line]
      let j = i + 1
      while (j < lines.length && lines[j].trim() !== '' && !/^-\s/.test(lines[j])) {
        block.push(lines[j])
        j += 1
      }
      if (block.some((l) => /id:\s*better-sidebar\b/.test(l))) {
        while (out.length && /^[ \t]*#/.test(out[out.length - 1])) out.pop()
        i = j
        removed = true
        continue
      }
    }
    out.push(line)
    i += 1
  }
  if (!removed) return false
  writeFileSync(patchPath, out.join('\n').replace(/\n{3,}/g, '\n\n'))
  return true
}

// ---------------------------------------------------------------------------
// Build + persist the checkout
// ---------------------------------------------------------------------------

/** Build the checkout (pnpm install + pnpm build), streaming output through. */
function buildCheckout(localDir) {
  const pnpm = commandExists('pnpm') ? 'pnpm' : undefined
  if (pnpm === undefined) {
    throw new Error('pnpm 不在 PATH 上（dev 源码构建需要 pnpm ≥ 10）。请先安装 pnpm 后重试。')
  }
  log(`[1/4] pnpm install --no-frozen-lockfile（${display(localDir)}）...`)
  run(pnpm, ['install', '--no-frozen-lockfile'], localDir)
  log('[2/4] pnpm build（tsc + tsdown → lib/）...')
  run(pnpm, ['build'], localDir)
}

/** Pack the build into the npm tarball (files whitelist), returning its path. */
function packCheckout(localDir) {
  log('[3/5] pnpm pack（files 白名单 → tarball）...')
  run('pnpm', ['pack'], localDir)
  const tarballs = readdirSync(localDir).filter((f) => /^dsh-better-sidebar-.+\.tgz$/.test(f))
  const latest = tarballs.sort().at(-1)
  if (latest === undefined) throw new Error('pnpm pack 未产出 tarball')
  return join(localDir, latest)
}

/**
 * Persist the packed content under the profile (link: targets must outlive the
 * fetch). Extracting the npm tarball — rather than copying the whole checkout —
 * persists exactly what a published install would contain (package.json, lib/,
 * icons/, src/, scripts/… and no repo junk like tests/ or local builds).
 */
function persistLocalPackage(checkout, dest, tarball) {
  rmSync(dest, { recursive: true, force: true })
  mkdirSync(dest, { recursive: true })
  run('tar', ['-xzf', tarball, '-C', dest, '--strip-components=1'])
  return dest
}

/**
 * Upgrade transition: a previous install may have left `dependencies[PKG]` as a
 * `file:` spec (a tarball that no longer exists — e.g. replaced by a newer
 * build). `dsh plugin add` forwards to `pnpm add`, which re-resolves every
 * existing dependency and would fail on the missing tarball. Rewrite such a
 * stale `file:` entry to the intended link target before adding.
 */
function normalizeStaleDependency(profileDir, dest) {
  const manifestPath = join(profileDir, 'package.json')
  if (!existsSync(manifestPath)) return false
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const current = manifest.dependencies?.[PKG]
  const stale = typeof current === 'string'
    && current.startsWith('file:')
    && !existsSync(current.replace(/^file:/, ''))
  if (!stale) return false
  manifest.dependencies[PKG] = `link:${dest}`
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  log(`升级过渡：${display(manifestPath)} 里失效的 file: 依赖已改写为 link:${display(dest)}`)
  return true
}

/**
 * Rebuild the profile lockfile against the (already-updated) manifest. A
 * normal `pnpm add` re-fetches an existing same-name dependency from its
 * recorded lockfile spec — so upgrading from an old file: install would still
 * try to read the deleted tarball. A plain `pnpm install` reconciles to the
 * manifest instead: it prunes the orphaned old spec and links the new one.
 */
function reconcileProfileInstall(profileDir) {
  log(`pnpm install（${display(profileDir)}，按更新后的 manifest 重建 lockfile）...`)
  run('pnpm', ['install'], profileDir)
}

// ---------------------------------------------------------------------------
// Official dsh CLI channel (`dsh plugin --profile <name> add|remove <spec>`)
// ---------------------------------------------------------------------------

/** Whether a command is resolvable on PATH. */
function commandExists(command) {
  try {
    const probe = process.platform === 'win32' ? 'where' : 'which'
    spawnSync(probe, [command], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

/** Run a child command, streaming output through; throws on non-zero. */
function run(exe, args, cwd) {
  const shell = process.platform === 'win32' && exe !== process.execPath
  const result = spawnSync(exe, args, { stdio: 'inherit', shell, cwd })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) {
    throw new Error(`\`${exe} ${args.join(' ')}\` 以退出码 ${result.status} 退出——见上方输出`)
  }
}

/** Run `dsh plugin --profile <profile> <args...>`, streaming output through. */
function runDshPlugin(profile, args) {
  const argv = commandExists('dsh')
    ? ['dsh', 'plugin', '--profile', profile, ...args]
    : ['npx', '-y', '--package', DSH_PACKAGE, 'dsh', 'plugin', '--profile', profile, ...args]
  run(argv[0], argv.slice(1))
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

function install(options) {
  const { localDir, home, profile, dryRun } = options
  if (localDir === undefined) {
    throw new Error('install 需要 --local <checkout 路径>（用 bin/install.sh 拉取，或指向已有 checkout）')
  }
  const checkout = resolve(localDir)
  if (!isCheckoutRoot(checkout)) {
    throw new Error(`--local ${checkout} 不是 dsh-better-sidebar 源码 checkout（package.json 的 name 不匹配）`)
  }
  const profileDir = join(home, 'profiles', profile)
  const wsYml = join(profileDir, 'pnpm-workspace.yaml')
  if (!existsSync(profileDir)) {
    throw new Error(`找不到 profile 目录：${display(profileDir)}（请先安装并运行过一次 dsh web）`)
  }
  if (!existsSync(wsYml)) {
    throw new Error(`找不到 ${display(wsYml)}（请先初始化 ${profile} profile）`)
  }

  // -- build the dev checkout --
  if (dryRun) {
    say('[dry-run] 步骤 1-2/5：pnpm install + pnpm build（dev 源码 → lib/）')
    say('[dry-run] 步骤 3/5：pnpm pack（npm 文件白名单 → tarball）')
    say(`[dry-run] 步骤 4/5：解包构建产物到 ${display(persistedDir(profileDir))}（link 目标），`
      + '并幂等改写失效的 file: 依赖、确保 pnpm-workspace.yaml 放行构建')
    say(`[dry-run] 步骤 5/5：dsh plugin --profile ${profile} add link:<持久化目录>，然后校验`
      + ` dsh.profile.bundles 含 ${PKG} 并移除旧 manual 挂载行`)
    return
  }
  buildCheckout(checkout)
  const tarball = packCheckout(checkout)
  const dest = persistedDir(profileDir)
  log(`[4/5] 解包构建产物到 ${display(dest)}...`)
  persistLocalPackage(checkout, dest, tarball)
  say(`构建产物已持久化：${display(dest)}（link 挂载目标，v${versionOf(dest)}）`)

  // -- upgrade transition + workspace pre-write --
  normalizeStaleDependency(profileDir, dest)
  ensureWorkspaceSettings(wsYml)
  // Rebuild manifest→lockfile→node_modules before the official add: a stale
  // `pnpm add` for an existing same-name dep refetches the OLD recorded spec
  // (a deleted file: tarball would ENOENT) — a plain install prunes it instead.
  reconcileProfileInstall(profileDir)

  // -- official CLI channel (bundle coordination always reconciles) --
  const spec = `link:${dest}`
  say(`执行 dsh plugin --profile ${profile} add ${spec} ...`)
  runDshPlugin(profile, ['add', spec])

  // -- verify the bundle registered (mount is then automatic) --
  const after = readProfileManifestSafe(profileDir)
  if (after === undefined || !bundlesOf(after).includes(PKG)) {
    throw new Error(`${PKG} 未出现在 dsh.profile.bundles 中——挂载未注册。若上面的 pnpm 输出提示 ignored build scripts，请确认 ${display(wsYml)} 的 allowBuilds 后重跑本 CLI。`)
  }
  say(`bundle 已注册：dsh.profile.bundles 包含 ${PKG}（下次启动自动挂载）`)

  // -- migrate legacy hand-written mounts --
  if (migrateLegacyMounts(profileDir)) {
    say(`已从 ${display(join(profileDir, 'cordis.patch.yml'))} 移除旧的 better-sidebar 手动挂载行（bundle 通道接管）`)
  } else {
    log('无旧手动挂载行，跳过')
  }

  log('')
  say(`安装完成：${PKG}@${versionOf(dest)}（dev 构建，link 挂载到 ${profile} profile）`)
  if (options.restart === true) maybeRestart()
  else suggestRestart()
}

function uninstall(options) {
  const { home, profile, dryRun } = options
  const profileDir = join(home, 'profiles', profile)
  const manifest = readProfileManifestSafe(profileDir)
  if (manifest === undefined || !bundlesOf(manifest).includes(PKG)) {
    warn(`${PKG} 不在 ${profile} profile 的 bundle 栈里——无需卸载（persist 副本保留在 ${display(persistedDir(profileDir))}）`)
    return
  }
  if (dryRun) {
    say(`[dry-run] dsh plugin --profile ${profile} remove ${PKG}`)
    say(`[dry-run] 保留 persist 副本：${display(persistedDir(profileDir))}`)
    return
  }
  runDshPlugin(profile, ['remove', PKG])
  say(`已卸载：${PKG}（dsh.profile.bundles 已移除）`)
  say(`persist 副本保留：${display(persistedDir(profileDir))}（再次 install 会覆盖重装）`)
}

function status(options) {
  const { home, profile } = options
  const profileDir = join(home, 'profiles', profile)
  const dest = persistedDir(profileDir)
  const manifest = readProfileManifestSafe(profileDir)
  const registered = manifest !== undefined && bundlesOf(manifest).includes(PKG)
  const persisted = existsSync(join(dest, 'package.json'))
  log(`profile:        ${profile}（${display(profileDir)}）`)
  log(`bundle 注册:     ${registered ? 'yes' : 'no'}`)
  log(`link 副本:       ${persisted ? 'yes' : 'no'}（${display(dest)}）`)
  if (persisted) log(`  构建版本:       ${join(dest, 'package.json')} → ${versionOf(dest)}`)
  const patchPath = join(profileDir, 'cordis.patch.yml')
  if (existsSync(patchPath)) {
    const legacy = /id:\s*better-sidebar\b/.test(readFileSync(patchPath, 'utf8'))
    if (legacy) log(`旧 manual 挂载行: present（可跑 install 迁移；通常早已被 bundle 通道清除）`)
  }
  log('')
  log(registered && persisted ? `${PKG}：已安装（dev 构建）` : `${PKG}：未安装`)
}

/** Version of a persisted package, or its checkout fallback. */
function versionOf(pkgRoot) {
  try {
    return JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')).version ?? '?'
  } catch {
    return '?'
  }
}

// ---------------------------------------------------------------------------
// Restart helpers
// ---------------------------------------------------------------------------

function maybeRestart() {
  if (commandExists('pm2')) {
    say('重启 dsh-web（pm2）...')
    try {
      run('pm2', ['restart', 'dsh-web'])
      return
    } catch (error) {
      warn(`pm2 restart 失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  warn('未找到 pm2，请手动重启 DSH（如：pm2 restart dsh-web 或 dsh web）')
}

function suggestRestart() {
  say('下一步：重启 DSH 并硬刷新（Cmd/Ctrl+Shift+R）使新副本生效。')
  if (commandExists('pm2')) say('本机可用：pm2 restart dsh-web（会短暂断开当前页面会话）')
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

/** Minimal stdout logger (silenced by --quiet). */
let quiet = false
function log(message) {
  if (!quiet) process.stdout.write(`${message}\n`)
}
function say(message) {
  log(`\x1b[32m[install]\x1b[0m ${message}`)
}
function warn(message) {
  process.stderr.write(`\x1b[33m[dsh-better-sidebar]\x1b[0m ${message}\n`)
}

function printHelp() {
  log(`dsh-better-sidebar v${VERSION} — dev 分支一键安装（官方 bundle 通道）`)
  log('')
  log('用法：dsh-better-sidebar <command> [options]')
  log('')
  log('命令：')
  log('  install    从本地 dev checkout 构建并安装（幂等）')
  log('  remove     通过官方通道卸载（保留 persist 副本）')
  log('  status     报告安装状态')
  log('  help       显示本帮助')
  log('')
  log('选项（命令前后均可）：')
  log('  --local <path>  源码 checkout 路径（build + link 挂载）')
  log('  --profile <名>  目标 profile（缺省 web）')
  log('  --force         即使 bundle 已注册也重装（更新 dev 构建）')
  log('  --dry-run       只打印将执行的操作，不写任何文件')
  log('  --restart       装完后尝试 pm2 restart dsh-web')
  log('  -q, --quiet     抑制常规输出')
  log('')
  log('示例：')
  log('  node bin/index.js install --local . --profile web        # 当前 checkout 装进 web')
  log('  node bin/index.js install --local /tmp/dev --dry-run     # 干跑')
  log('  node bin/index.js status --profile web')
}

function fail(message, code = EXIT.ERROR) {
  process.stderr.write(`dsh-better-sidebar: ${message}\n`)
  process.exit(code)
}

function parseArgs(argv) {
  const parsed = { command: 'help', force: false, dryRun: false, restart: false, quiet: false }
  const positional = []
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    switch (arg) {
      case '--local': {
        const value = argv[++i]
        if (value === undefined) fail('--local 需要一个路径')
        parsed.local = value
        break
      }
      case '--profile': {
        const value = argv[++i]
        if (value === undefined) fail('--profile 需要一个名字')
        parsed.profile = value
        break
      }
      case '--force':
        parsed.force = true
        break
      case '--dry-run':
        parsed.dryRun = true
        break
      case '--restart':
        parsed.restart = true
        break
      case '-q':
      case '--quiet':
        parsed.quiet = true
        break
      case '-h':
      case '--help':
        parsed.command = 'help'
        break
      default:
        if (arg.startsWith('-')) fail(`未知选项 ${arg}（见 help）`)
        positional.push(arg)
    }
  }
  if (positional.length > 0) parsed.command = positional[0]
  return parsed
}

function main() {
  const parsed = parseArgs(process.argv.slice(2))
  quiet = parsed.quiet
  if (parsed.command === 'help') {
    printHelp()
    return
  }
  if (!['install', 'remove', 'status'].includes(parsed.command)) {
    fail(`未知命令 ${JSON.stringify(parsed.command)}（见 help）`)
  }
  const home = resolveDshHome(undefined, process.env)
  // The official `dsh plugin` child reads DSH_HOME from the environment.
  process.env.DSH_HOME = home
  const profile = parsed.profile ?? 'web'
  const common = { home, profile, dryRun: parsed.dryRun }
  try {
    if (parsed.command === 'install') {
      install({ ...common, localDir: parsed.local, force: parsed.force, restart: parsed.restart })
    } else if (parsed.command === 'remove') {
      uninstall(common)
    } else {
      status(common)
    }
  } catch (error) {
    process.stderr.write(`dsh-better-sidebar: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(EXIT.ERROR)
  }
}

main()