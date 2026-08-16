# =============================================================================
# dsh-better-sidebar one-click installer (official CLI path, Windows PowerShell 5.1+ / pwsh)
#
# Installs the npm package and mounts it via the official DSH plugin command:
#   dsh plugin --profile web add dsh-better-sidebar@<version>
#
# The package ships dsh.bundle.patch (cordis.patch.yml): the CLI's bundle
# coordination adds it to the profile's dsh.profile.bundles automatically, so
# it mounts on next start -- no manual cordis.patch.yml mount line needed.
# Repo hard constraint honored: never patch DSH source; the plugin is always
# an independent package referenced by the profile.
#
# NOTE: keep this file ASCII-only (UTF-8 without BOM):
#   - `irm | iex` breaks on a UTF-8 BOM (the BOM becomes a bogus first token
#     and the param() block stops being the first statement).
#   - Windows PowerShell 5.1 reads BOM-less files as the system ANSI codepage,
#     so any non-ASCII content would be mojibake'd and fail to parse.
#
# Usage (pick one):
#   # latest (default)
#   irm https://raw.githubusercontent.com/omdsh-dev/DSH-better-sidebar/main/scripts/install.ps1 | iex
#   # pinned version / restart afterwards
#   & ([scriptblock]::Create((irm 'https://raw.githubusercontent.com/omdsh-dev/DSH-better-sidebar/main/scripts/install.ps1'))) -Version 0.10.2 -Restart
#   # save locally then run
#   powershell -ExecutionPolicy Bypass -File install.ps1 -Version 0.10.2 -DryRun
#
# Parameters:
#   -Version    npm version/range; defaults to latest (resolved to the newest).
#   -Restart    try `pm2 restart dsh-web` afterwards (hint only without pm2).
#               Note: restarting drops current DSH page sessions.
#   -DryRun     print planned actions only; write nothing.
#
# Environment variables (all optional):
#   DSH_HOME    defaults to %USERPROFILE%\.dsh
#   REGISTRY    defaults to the registry configured for npm
#               (npm config get registry), falling back to
#               https://registry.npmjs.org
#   DSH_CMD     defaults to `dsh` on PATH, falling back to
#               npx -y --package @deepseek-ai/dsh
#
# Notes:
# - The dsh CLI installs plugin dependencies with pnpm inside the profile
#   directory, so pnpm must be on PATH (checked upfront).
# - pnpm 11 strict-dep-builds blocks node-pty/protobufjs build scripts and
#   makes `dsh plugin add` exit non-zero. The script pre-writes both build
#   allowances into the profile's pnpm-workspace.yaml (idempotent).
# - pnpm 11 minimumReleaseAge rejects versions published <24h ago. The script
#   pre-writes minimumReleaseAgeExclude (idempotent) to exempt this plugin.
# - Windows Notepad etc. save the profile's package.json with a UTF-8 BOM;
#   the CLI's readProfileManifest calls JSON.parse directly and crashes on a
#   BOM (SyntaxError: Unexpected token). The script strips it (idempotent).
# - Old releases (<0.10.2) used a manual mount line; once the bundle channel
#   is active it must be removed or the plugin mounts twice. The script
#   removes the better-sidebar mount line idempotently.
# =============================================================================
param(
  [string]$Version = '',
  [switch]$Restart,
  [switch]$DryRun
)

$PKG = 'dsh-better-sidebar'
# registry: REGISTRY env var > npm's configured registry > npmjs.org
# (used only to resolve the latest version; dependency install follows pnpm's
# own configuration)
if ($env:REGISTRY) {
  $REGISTRY = $env:REGISTRY
} else {
  $REGISTRY = $null
  if (Get-Command npm -ErrorAction SilentlyContinue) {
    $REGISTRY = (npm config get registry 2>$null | Select-Object -Last 1)
    if ($REGISTRY) { $REGISTRY = ([string]$REGISTRY).Trim() }
  }
  if (-not $REGISTRY) { $REGISTRY = 'https://registry.npmjs.org' }
}

# DSH_HOME: DSH_HOME env var > %USERPROFILE% > $HOME
if ($env:DSH_HOME) {
  $DSH_HOME = $env:DSH_HOME
} elseif ($env:USERPROFILE) {
  $DSH_HOME = Join-Path $env:USERPROFILE '.dsh'
} else {
  $DSH_HOME = Join-Path $HOME '.dsh'
}
$PROFILE_DIR = Join-Path $DSH_HOME 'profiles\web'
$WS_YML = Join-Path $PROFILE_DIR 'pnpm-workspace.yaml'
$PATCH_YML = Join-Path $PROFILE_DIR 'cordis.patch.yml'

function Say([string]$m)  { Write-Host "[install] $m" -ForegroundColor Green }
function Warn([string]$m) { Write-Host "[warn] $m" -ForegroundColor Yellow }
function Die([string]$m)  { Write-Host "[error] $m" -ForegroundColor Red; exit 1 }

# Resolve version -> npm spec ("x.y.z" / "^x.y.z" / latest)
function Resolve-Spec {
  param([string]$Given)
  if ([string]::IsNullOrWhiteSpace($Given) -or $Given -eq 'latest') {
    $v = $null
    foreach ($tool in @('npm', 'pnpm')) {
      if (Get-Command $tool -ErrorAction SilentlyContinue) {
        $out = (& $tool view $PKG version "--registry=$REGISTRY" 2>$null | Select-Object -Last 1)
        # Only accept semver-shaped output. When `npm view` fails, garbage may
        # leak into stdout (e.g. "npm help ..."); without this check it would
        # be spliced into the add command and the latest-fallback below would
        # never run.
        if ($out -and ("$out".Trim() -match '^\d+\.\d+\.\d+')) { $v = "$out".Trim(); break }
      }
    }
    if ($v) { return $v }
    Warn 'Could not resolve the latest version online (npm/pnpm query failed); falling back to latest (pnpm will resolve it).'
    Warn 'If you know the version, pass it explicitly: -Version 0.10.2'
    return 'latest'
  }
  return $Given
}

# Assemble dsh CLI: prefer `dsh` on PATH, else npx with the official package
function Get-DshCli {
  if ($env:DSH_CMD) { return $env:DSH_CMD }
  if (Get-Command dsh -ErrorAction SilentlyContinue) { return 'dsh' }
  if (Get-Command npx -ErrorAction SilentlyContinue) { return 'npx' }
  return $null
}

# Upfront checks
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Die 'node not found (DSH requires Node.js >= 20). Install Node.js and add it to PATH.'
}
if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) {
  Die 'pnpm not found (the dsh CLI installs plugin deps with pnpm). Install it first: npm install -g pnpm'
}
if (-not (Test-Path $PROFILE_DIR)) {
  Die "Profile directory not found: $PROFILE_DIR (run 'dsh web' once first)"
}
if (-not (Test-Path $WS_YML)) {
  Die "Missing $WS_YML (initialize the web profile first)"
}

$SPEC = Resolve-Spec $Version
$CLI = Get-DshCli
if (-not $CLI) {
  Die 'Neither dsh nor npx found. Install DSH first (Node/npm required), or set DSH_CMD.'
}
Say "Target: $CLI plugin --profile web add $PKG@$SPEC (profile: $PROFILE_DIR)"

if ($DryRun) {
  Say "[dry-run] Step 1: ensure $WS_YML has allowBuilds (node-pty/protobufjs: true) and minimumReleaseAgeExclude ($PKG)"
  Say "[dry-run] Step 1.5: strip the UTF-8 BOM from the profile's package.json if present (the CLI's JSON.parse crashes on it)"
  Say "[dry-run] Step 2: run $CLI plugin --profile web add $PKG@$SPEC (install + bundle auto-registration)"
  Say "[dry-run] Step 3: verify dsh.profile.bundles contains $PKG"
  Say "[dry-run] Step 4: idempotently remove the old better-sidebar manual mount line from $PATCH_YML (avoid double mount)"
  if ($Restart) { Say '[dry-run] Step 5: pm2 restart dsh-web' } else { Say '[dry-run] Step 5: prompt the user to restart DSH manually' }
  exit 0
}

# Step 1: pre-write workspace settings (idempotent) so pnpm does not block
# builds or reject this plugin's freshly published versions
$wsScript = @'
const fs = require("fs");
const p = process.argv[2];
let t = fs.readFileSync(p, "utf8");
const before = t;
t = t.replace(/^(\s*)(node-pty|protobufjs):.*$/gm, "$1$2: true");
if (!/^\s*allowBuilds:\s*$/m.test(t)) {
  t += "\nallowBuilds:\n  node-pty: true\n  protobufjs: true\n";
} else {
  for (const k of ["node-pty", "protobufjs"]) {
    if (!new RegExp("^\\s*" + k + ":\\s*true\\s*$", "m").test(t)) {
      t = t.replace(/^(\s*allowBuilds:\s*)$/m, "$1\n  " + k + ": true");
    }
  }
}
if (!/^\s*-\s+dsh-better-sidebar\s*$/m.test(t)) {
  if (/^\s*minimumReleaseAgeExclude:\s*$/m.test(t)) {
    t = t.replace(/^(\s*minimumReleaseAgeExclude:\s*)$/m, "$1\n  - dsh-better-sidebar");
  } else {
    t += "\nminimumReleaseAgeExclude:\n  - dsh-better-sidebar\n";
  }
}
if (t !== before) fs.writeFileSync(p, t);
console.log(t === before ? "unchanged" : "updated");
'@
# PowerShell 5.1 mangles multi-line JS with embedded double quotes when passed
# as arguments to `node -e` (the Windows command-line parser eats the quotes,
# causing JS syntax errors). Use a temp file instead -- works on PS 5.1 and pwsh 7.
$wsJs = Join-Path $env:TEMP ("dshbs-ws-" + [guid]::NewGuid().ToString("N") + ".js")
Set-Content -LiteralPath $wsJs -Value $wsScript -Encoding UTF8
$wsOut = node $wsJs "$WS_YML" 2>&1
$wsCode = $LASTEXITCODE
Remove-Item -LiteralPath $wsJs -Force -ErrorAction SilentlyContinue
$wsResult = (($wsOut | Out-String)).Trim()
if ($wsCode -ne 0) { Die "Failed to process $WS_YML (node exit code $wsCode): $wsResult" }
if ($wsResult -eq 'updated') {
  Say "Ensured ${WS_YML}: allowBuilds (node-pty/protobufjs: true) + minimumReleaseAgeExclude ($PKG)"
} else {
  Say 'Workspace settings already in place, skipping'
}

# Step 1.5: strip the UTF-8 BOM from the profile's package.json (idempotent).
# Windows Notepad etc. save files with a BOM; the CLI's readProfileManifest
# calls JSON.parse directly and throws SyntaxError on a BOM.
$bomScript = @'
const fs = require("fs");
const p = process.argv[2];
if (!fs.existsSync(p)) { console.log("none"); process.exit(0); }
const t = fs.readFileSync(p, "utf8");
if (t.charCodeAt(0) === 0xFEFF) { fs.writeFileSync(p, t.slice(1)); console.log("removed"); }
else console.log("none");
'@
$bomJs = Join-Path $env:TEMP ("dshbs-bom-" + [guid]::NewGuid().ToString("N") + ".js")
Set-Content -LiteralPath $bomJs -Value $bomScript -Encoding UTF8
$bomOut = node $bomJs (Join-Path $PROFILE_DIR 'package.json') 2>&1
$bomCode = $LASTEXITCODE
Remove-Item -LiteralPath $bomJs -Force -ErrorAction SilentlyContinue
$bomResult = (($bomOut | Out-String)).Trim()
if ($bomCode -ne 0) {
  Warn "Failed to process the package.json BOM (node exit code $bomCode): $bomResult"
} elseif ($bomResult -eq 'removed') {
  Say "Stripped the UTF-8 BOM from the profile's package.json (avoids CLI JSON.parse crash)"
}

# Step 2: official CLI install + bundle auto-registration (mounting)
if ($CLI -eq 'dsh') {
  $cliArgs = @('plugin', '--profile', 'web', 'add', "$PKG@$SPEC")
} else {
  $cliArgs = @('-y', '--package', '@deepseek-ai/dsh', 'dsh', 'plugin', '--profile', 'web', 'add', "$PKG@$SPEC")
}
Say "Running $CLI plugin --profile web add $PKG@$SPEC ..."
$addOut = & $CLI @cliArgs 2>&1
$addCode = $LASTEXITCODE
$addOut | ForEach-Object { $_ }
if ($addCode -ne 0) {
  Warn 'dsh plugin add failed. allowBuilds and minimumReleaseAgeExclude were pre-written; remaining causes:'
  Warn '  - Network/login: npm registry unreachable or auth required.'
  Warn "  - Dependency conflicts: retry manually with cd $PROFILE_DIR; pnpm install."
  exit 1
}

# Step 3: verify the bundle is registered (the mount-taking-effect criterion)
$pkgJson = Get-Content -Raw (Join-Path $PROFILE_DIR 'package.json') | ConvertFrom-Json
$bundles = $pkgJson.dsh.profile.bundles
if ($bundles -notcontains $PKG) {
  Warn "dsh-better-sidebar is missing from dsh.profile.bundles -- mount not registered."
  Warn "If pnpm above printed 'ignored build scripts', check allowBuilds in $WS_YML and re-run this script."
  exit 1
}
Say "Bundle registered: dsh.profile.bundles contains $PKG (auto-mounts on next start)"

# Step 4: idempotently remove the old manual mount line (avoid double mount)
$mountScript = @'
const fs = require("fs");
const p = process.argv[2];
const lines = fs.readFileSync(p, "utf8").split("\n");
const out = [];
let i = 0;
let removed = false;
while (i < lines.length) {
  const line = lines[i];
  if (/^[ \t]*- insert:\s*$/.test(line)) {
    const block = [line];
    let j = i + 1;
    while (j < lines.length && lines[j].trim() !== "" && !/^-\s/.test(lines[j])) {
      block.push(lines[j]);
      j++;
    }
    if (block.some((l) => /id:\s*better-sidebar\b/.test(l))) {
      while (out.length && /^[ \t]*#/.test(out[out.length - 1])) out.pop();
      i = j;
      removed = true;
      continue;
    }
  }
  out.push(line);
  i++;
}
if (!removed) {
  console.log("none");
} else {
  const t = out.join("\n").replace(/\n{3,}/g, "\n\n");
  fs.writeFileSync(p, t);
  console.log("removed");
}
'@
$mountJs = Join-Path $env:TEMP ("dshbs-mount-" + [guid]::NewGuid().ToString("N") + ".js")
Set-Content -LiteralPath $mountJs -Value $mountScript -Encoding UTF8
$mountOut = node $mountJs "$PATCH_YML" 2>&1
$mountCode = $LASTEXITCODE
Remove-Item -LiteralPath $mountJs -Force -ErrorAction SilentlyContinue
$mountResult = (($mountOut | Out-String)).Trim()
if ($mountCode -ne 0) { Die "Failed to process $PATCH_YML (node exit code $mountCode): $mountResult" }
if ($mountResult -eq 'removed') {
  Say "Removed the old better-sidebar manual mount line from $PATCH_YML (bundle channel now owns mounting)"
} else {
  Say 'No old manual mount line, skipping'
}

Say "Install complete: $PKG@$SPEC"

# Step 5: restart hint
if ($Restart) {
  if (Get-Command pm2 -ErrorAction SilentlyContinue) {
    Say 'Restarting dsh-web (pm2)...'
    pm2 restart dsh-web
    if ($LASTEXITCODE -ne 0) { Warn 'pm2 restart failed; please restart DSH manually' }
  } else {
    Warn 'pm2 not found; please restart DSH manually (e.g. pm2 restart dsh-web, or dsh web)'
  }
} else {
  Say 'Next: restart DSH and hard-refresh (Ctrl+Shift+R / Cmd+Shift+R) to activate the new copy.'
  if (Get-Command pm2 -ErrorAction SilentlyContinue) {
    Say 'pm2 available here: pm2 restart dsh-web (briefly drops current page sessions)'
  }
}
