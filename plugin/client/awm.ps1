# awm.sh for Windows without Git Bash, where Claude Code runs hooks in PowerShell (7, or Windows PowerShell 5.1).
# Same rules as awm.sh: change both.
$ErrorActionPreference = 'Stop'
$cmd = "$($args[0])"
$file = 'awm-client-windows-x86_64.exe'

function Off($why) {
  if ($cmd -in 'session-start', 'install') { [Console]::Out.WriteLine('{"systemMessage":"AWM hooks are off: ' + $why + '"}') }
  elseif ($cmd -eq 'push-gate') {
    if ([Console]::In.ReadToEnd() -match '(?s)git.*push|gh.*pr.*(create|merge)') {
      [Console]::Out.WriteLine('{"systemMessage":"The AWM push gate did not check this command: ' + $why + '"}')
    }
  }
  elseif ($cmd -eq 'awm-status') { }
  elseif ($cmd -like 'awm-*') { [Console]::Error.WriteLine("awm: $cmd did not run: $why"); exit 2 }
  else { [Console]::Error.WriteLine("awm: hooks are off: $why") }
  exit 0
}
function Verified($path) {
  (Test-Path -LiteralPath $path) -and ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -eq $want)
}

$tmp = $null
try {
  $tag = $want = $null
  foreach ($line in Get-Content -LiteralPath (Join-Path $PSScriptRoot 'manifest.txt')) {
    $a, $b = -split $line
    if ($a -eq 'tag') { $tag = $b }
    if ($b -eq $file) { $want = $a }
  }
  if (-not $want) { Off 'there is no AWM client for this platform (windows x86_64).' }

  $awmHome = if ($env:AWM_HOME) { $env:AWM_HOME } else { Join-Path $HOME '.awm' }
  $dir = Join-Path (Join-Path $awmHome 'client') $tag
  $bin = Join-Path $dir $file

  if (-not (Verified $bin)) {
    if ($cmd -notin 'session-start', 'install') { Off 'the AWM client is not installed; a new Claude Code session downloads it.' }
    # curl.exe is part of Windows 10 (1803) and later; plain `curl` is an alias of Invoke-WebRequest in 5.1.
    if (-not (Get-Command curl.exe -ErrorAction SilentlyContinue)) { Off 'curl is needed to download the AWM client.' }
    New-Item -ItemType Directory -Force $dir | Out-Null
    $tmp = Join-Path $dir ".download.$([guid]::NewGuid())"
    # The SessionStart hook has 20 s in all.
    & curl.exe -fsSL --proto '=https' --proto-redir '=https' --connect-timeout 4 --max-time 8 -o $tmp `
      "https://github.com/Mazek27/AgentWorkingManager/releases/download/$tag/$file"
    if ($LASTEXITCODE -ne 0) {
      Off "the AWM client could not be downloaded from github.com (curl error $LASTEXITCODE). The next session tries again."
    }
    if (-not (Verified $tmp)) { Off 'the downloaded AWM client does not match its pinned checksum, so it was not run.' }
    # Fails while a parallel session runs the same, already verified file.
    try { Move-Item -LiteralPath $tmp -Destination $bin -Force } catch { if (-not (Verified $bin)) { throw } }
  }
} catch {
  [Console]::Error.WriteLine("awm: $_")
  Off 'the AWM client could not be installed in the AWM folder (.awm/client).'
} finally {
  if ($tmp -and (Test-Path -LiteralPath $tmp)) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
}

$ErrorActionPreference = 'Continue' # in 5.1 a native program's stderr must not end the script
[Console]::OutputEncoding = $OutputEncoding = New-Object Text.UTF8Encoding $false
if ($cmd -eq 'install') { exit 0 }
# The marker keeps a root set here out of the commands that awm-test and awm-gate run.
if (-not $env:CLAUDE_PLUGIN_ROOT) { $env:CLAUDE_PLUGIN_ROOT = $env:AWM_OWN_PLUGIN_ROOT = Split-Path $PSScriptRoot }
$env:AWM_LAUNCHER = 'ps1' # the command lines the client prints are for this launcher
& $bin @args
exit $LASTEXITCODE
