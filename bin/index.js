#!/usr/bin/env node
/**
 * dsh-better-sidebar — dev 分支一键安装 CLI（官方 bundle 通道）。
 *
 * 设计：纯 Node、零依赖、可 --dry-run。
 * 差异：本插件是 TypeScript 源码 + 需构建（tsc + tsdown），所以 `install --local`
 * 会先在 checkout 里构建（pnpm install + pnpm build），再把构建产物持久化到
 * profile 下，通过官方 CLI 的 file: 目录通道挂载：
 *
 *   dsh plugin --profile <name> add file:<profile>/plugins/dsh-better-sidebar
 *
 * 用 file: 而不是 link: 是有意的：pnpm 对 link: 依赖只建符号链接、**不会安装被
 * 链接包自己的依赖**——持久化副本是 pack 解包（无 node_modules），启动时会报
 * `Cannot find package 'schemastery'` 导致整个插件树加载失败。file: 目录依赖会
 * 把包的 dependencies 装进 profile 的依赖图（DSH profile 模板 nodeLinker: hoisted，
 * 全部 hoist 到 <profile>/node_modules 顶层），持久化副本沿 node_modules 向上查找
 * 即可解析——与官方 `dsh plugin add dsh-better-sidebar@latest` 以及 CI 的
 * `file:<tarball>` 通道行为一致。每次重跑 install 都会重新解析（pnpm 按目录内容
 * 校验 file: 依赖），新版本增减的依赖无需手工动 lockfile。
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
 * - 持久化副本的 package.json 会摘掉 prepare/prepublishOnly 脚本：pnpm 对
 *   file: 目录依赖会执行其生命周期脚本，prepare 在无 devDeps 的副本里跑 tsdown
 *   会失败；摘掉后安装行为与注册表安装一致（不重构建）。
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
 * Persist the packed content under the profile (file: targets must outlive the
 * fetch). Extracting the npm tarball — rather than copying the whole checkout —
 * persists exactly what a published install would contain (package.json, lib/,
 * icons/, src/, scripts/… and no repo junk like tests/ or local builds).
 */
function persistLocalPackage(checkout, dest, tarball) {
  rmSync(dest, { recursive: true, force: true })
  mkdirSync(dest, { recursive: true })
  run('tar', ['-xzf', tarball, '-C', dest, '--strip-components=1'])
  neutralizePersistedManifest(dest)
  return dest
}

/**
 * Drop lifecycle scripts from the persisted manifest. pnpm runs the
 * `prepare` script of file:-linked directory dependencies while installing
 * them into the profile graph — with no devDependencies in this pack-extracted
 * copy, `prepare: tsdown` would fail the install. Removing it makes the
 * file: install behave like a registry install (no rebuild on install).
 */
function neutralizePersistedManifest(dest) {
  const manifestPath = join(dest, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (manifest.scripts === undefined || typeof manifest.scripts !== 'object') return
  let changed = false
  for (const name of ['prepare', 'prepublishOnly']) {
    if (name in manifest.scripts) {
      delete manifest.scripts[name]
      changed = true
    }
  }
  if (changed) {
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
    log(`已从持久化副本摘除生命周期脚本 prepare/prepublishOnly（file: 安装不再触发构建）`)
  }
}

/**
 * Upgrade transition: a previous install may have left `dependencies[PKG]` as a
 * `file:` spec pointing at a tarball that no longer exists (replaced by a newer
 * build). `dsh plugin add` forwards to `pnpm add`, which re-resolves every
 * existing dependency and would fail on the missing tarball. Rewrite such a
 * stale `file:` entry to the intended target before adding.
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
  manifest.dependencies[PKG] = `file:${dest}`
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  log(`升级过渡：${display(manifestPath)} 里失效的 file: 依赖已改写为 file:${display(dest)}`)
  return true
}

/**
 * Verify the plugin's prod dependencies landed in the profile's hoisted
 * node_modules. DSH's profile template uses `nodeLinker: hoisted`, so a
 * file:-installed package's dependencies sit at <profile>/node_modules and the
 * persisted copy resolves them by walking up. If this probe fails, boot dies
 * with `Cannot find package 'schemastery'` — fail fast here instead.
 */
function verifyProfileDeps(profileDir, probe = 'schemastery') {
  const probeDir = join(profileDir, 'node_modules', probe)
  if (existsSync(join(probeDir, 'package.json'))) {
    log(`依赖就绪：${display(probeDir)} 存在（插件运行依赖已装入 profile 依赖图）`)
    return
  }
  throw new Error(
    `插件运行依赖没有装进 profile：${display(join(profileDir, 'node_modules'))} 下找不到 ${probe}。`
    + '请检查上方 pnpm 输出（网络 / 代理 / 构建脚本拦截），修正后重跑安装。',
  )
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
    say(`[dry-run] 步骤 4/5：解包构建产物到 ${display(persistedDir(profileDir))}（file: 目标，`
      + '摘除 prepare 脚本），并幂等改写失效的 file: 依赖、确保 pnpm-workspace.yaml 放行构建')
    say(`[dry-run] 步骤 5/5：dsh plugin --profile ${profile} add file:<持久化目录>（依赖随`
      + 'file: 安装装入 profile 依赖图），然后校验 dsh.profile.bundles 含 '
      + `${PKG}、schemastery 可解析、旧 manual 挂载行已移除`)
    return
  }
  buildCheckout(checkout)
  const tarball = packCheckout(checkout)
  const dest = persistedDir(profileDir)
  log(`[4/5] 解包构建产物到 ${display(dest)}...`)
  persistLocalPackage(checkout, dest, tarball)
  say(`构建产物已持久化：${display(dest)}（file: 挂载目标，v${versionOf(dest)}）`)

  // -- upgrade transition + workspace pre-write --
  normalizeStaleDependency(profileDir, dest)
  ensureWorkspaceSettings(wsYml)

  // -- official CLI channel: file: dir spec. pnpm installs the package's
  //    dependencies into the profile graph (link: never did — the boot used to
  //    die with `Cannot find package 'schemastery'`) and re-resolves the dir
  //    by content on every run, so updated dev builds pick up dependency
  //    changes without touching the profile lockfile. --
  const spec = `file:${dest}`
  say(`执行 dsh plugin --profile ${profile} add ${spec} ...`)
  runDshPlugin(profile, ['add', spec])

  // -- verify the plugin's prod deps landed in the profile (hoisted layout) --
  verifyProfileDeps(profileDir)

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
  say(`安装完成：${PKG}@${versionOf(dest)}（dev 构建，file: 挂载到 ${profile} profile，依赖已装入 profile）`)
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
  log(`副本:            ${persisted ? 'yes' : 'no'}（${display(dest)}）`)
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
  log('  --local <path>  源码 checkout 路径（build + file: 挂载，依赖装进 profile）')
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