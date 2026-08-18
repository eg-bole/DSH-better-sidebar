#!/usr/bin/env bash
# dsh-better-sidebar dev 分支一键安装（官方 bundle 通道）
#
#   curl -fsSL https://raw.githubusercontent.com/eg-bole/DSH-better-sidebar/dev/install.sh | bash
#
# 拉取 dev 分支源码 tarball 后由项目自带的零依赖 Node CLI 执行真实安装：
#
#   node bin/index.js install --local <tmp>
#
# 流程（由 bin/index.js 执行）：
#   1. 在 checkout 里构建 dev 源码：pnpm install --no-frozen-lockfile + pnpm build；
#   2. 把构建产物持久化到 <profile>/plugins/dsh-better-sidebar（file: 目标，
#      并摘除 prepare 脚本）；
#   3. 通过官方通道安装：dsh plugin --profile <名> add file:<该目录>——
#      file: 会把插件的运行时依赖装进 profile 依赖图（link: 不会，会导致启动时
#      Cannot find package 'schemastery'），CLI 的 bundle 协调自动把
#      dsh-better-sidebar 加进 dsh.profile.bundles，下次启动即挂载
#      （包的 dsh.bundle.patch 生效）——无需手写 cordis.patch.yml；
#   4. 幂等预写 pnpm-workspace.yaml（allowBuilds + minimumReleaseAgeExclude）
#      并清理旧版本手写挂载行，避免 pnpm 11 拦截 / 双挂载。
#
# 用法：
#   bash -s [--profile web] [--restart] [--dry-run] [--force]
#     --profile   目标 profile 名（缺省 web）
#     --restart   装完后尝试 `pm2 restart dsh-web`（无 pm2 时仅打印提示）
#     --force     已注册过也重装（以新 dev 构建覆盖）
#     --dry-run   只打印将要执行的操作，不写任何文件
#   -h/--help     打印本帮助
#
# 环境变量（均可省略）：
#   DSH_HOME                    默认 ~/.dsh
#   DSH_BETTER_SIDEBAR_REPO     仓库，默认 eg-bole/DSH-better-sidebar
#   DSH_BETTER_SIDEBAR_BRANCH   分支，默认 dev
#
# 前置：Node.js ≥ 20；官方插件通道需要 pnpm ≥ 10 在 PATH 上。
# 网络：脚本需拉 GitHub 源码与 npm 依赖。若直连 GitHub 不通，请先激活代理
# 再运行：source ~/.proxy.sh（或自行 export https_proxy/http_proxy）。
# 回滚：dsh plugin --profile web remove dsh-better-sidebar，再 add dsh-better-sidebar@latest。
# =============================================================================
set -euo pipefail

for arg in "$@"; do
  if [ "$arg" = "-h" ] || [ "$arg" = "--help" ]; then
    cat <<'EOF'
dsh-better-sidebar dev 分支一键安装脚本

用法：bash -s [--profile web] [--restart] [--dry-run] [--force]

  --profile   目标 profile 名（缺省 web）
  --restart   装完后尝试 `pm2 restart dsh-web`（无 pm2 时仅打印提示）
  --force     已注册过也重装（以新 dev 构建覆盖）
  --dry-run   只打印将要执行的操作，不写任何文件

环境变量（可省略）：
  DSH_HOME                    默认 ~/.dsh
  DSH_BETTER_SIDEBAR_REPO     仓库，默认 eg-bole/DSH-better-sidebar
  DSH_BETTER_SIDEBAR_BRANCH   分支，默认 dev

前置：Node.js ≥ 20；pnpm ≥ 10（官方插件通道需要）。

网络：需拉 GitHub 源码与 npm 依赖。GitHub 直连不通时先激活代理再跑：
  source ~/.proxy.sh
EOF
    exit 0
  fi
done

DSH_HOME="${DSH_HOME:-${HOME:-${USERPROFILE:-}}/.dsh}"
REPO="${DSH_BETTER_SIDEBAR_REPO:-eg-bole/DSH-better-sidebar}"
BRANCH="${DSH_BETTER_SIDEBAR_BRANCH:-dev}"

PROFILE="web"
RESTART=false
DRY_RUN=false
FORCE=false
for arg in "$@"; do
  case "$arg" in
    --profile) PROFILE="${2:-web}"; shift ;;
    --restart) RESTART=true ;;
    --dry-run) DRY_RUN=true ;;
    --force) FORCE=true ;;
    -h|--help) : ;;
    *) echo "未知参数: ${arg}（用 -h 查看用法）" >&2; exit 2 ;;
  esac
  shift
done

say()  { printf '\033[32m[install]\033[0m %s\n' "$*"; }
warn() { printf '\033[33m[warn]\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[31m[error]\033[0m %s\n' "$*" >&2; exit 1; }

command -v node >/dev/null 2>&1 || die "未找到 node（构建与 DSH 运行需要 Node.js ≥ 20）。"
command -v curl >/dev/null 2>&1 || die "未找到 curl（PowerShell 用户请用 install.ps1 一行命令）。"
command -v tar >/dev/null 2>&1 || die "未找到 tar。"

[ -d "$DSH_HOME/profiles/$PROFILE" ] \
  || die "未找到 $DSH_HOME/profiles/$PROFILE（请先安装并运行过一次 dsh web）"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

say "拉取 $REPO@$BRANCH 源码 tarball ..."
curl -fsSL "https://github.com/$REPO/archive/refs/heads/$BRANCH.tar.gz" \
  | tar -xz -C "$TMP_DIR" --strip-components=1

say "执行：node bin/index.js install --local <checkout> --profile $PROFILE"
ARGS=(install --local "$TMP_DIR" --profile "$PROFILE")
[ "$RESTART" = true ] && ARGS+=(--restart)
[ "$FORCE" = true ] && ARGS+=(--force)
[ "$DRY_RUN" = true ] && ARGS+=(--dry-run)

node "$TMP_DIR/bin/index.js" "${ARGS[@]}"