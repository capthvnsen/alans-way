# vm-update.ps1 - Windows guest twin of vm-update.sh. The desktop app pipes
# this file over ssh stdin (via cmd so any sshd shell works) with the release
# tag in ALANS_WAY_VM_TAG, ALANS_WAY_VM_CHECK=1 for a read-only check, or
# ALANS_WAY_VM_PLUGINS=1 to update only the Hermes plugins.
#
# It only ever touches the checkout setup.sh created, that checkout's
# node_modules, the setup.sh Scheduled Task AlansWay_Browser, and the Hermes
# plugins it updates through `hermes -p <profile> plugins update <name>`.
# Recent hermes refuses the update while that profile's gateway runs; refused
# pairs are retried once after every profile's gateway stops, and the gateways
# that were running always come back up.
# Consent gates are never answered: hermes gets an empty stdin and those
# plugins come back as needs_approval. Installs recorded with a file://
# source re-clone it, so the alans-way-agents clone is first advanced to its
# browser release tag (newest only without a browser checkout) - forward only,
# never a branch tip, never over local changes.
# The last stdout line is one JSON result:
# {"ok":bool,"version":"x.y.z","restarted":bool,"error":"...",
#  "plugins":[...],"gatewayRestarted":bool}.
# Written for Windows PowerShell 5.1 (no ?? or ?:).
$ErrorActionPreference = 'Stop'
$script:Version = ''
$script:Restarted = $false
$script:Plugins = @()
$script:GatewayRestarted = $false
$script:StartTime = Get-Date
$script:HermesBin = ''
$script:Changed = $false
$script:Refused = @()
$script:GatewayNamed = @()

function Safe-Reason([string]$Text) {
    $Text = $Text -replace '([a-zA-Z][a-zA-Z0-9+.-]*://)[^/@\s]+@', '$1[redacted]@'
    return ($Text -replace '([a-zA-Z][a-zA-Z0-9+.-]*://[^?#\s]+)[?#][^\s]*', '$1[redacted]')
}

function Write-Result([bool]$Ok, [string]$Err) {
    @{ ok = $Ok; version = $script:Version; restarted = $script:Restarted; error = (Safe-Reason $Err);
       plugins = @($script:Plugins); gatewayRestarted = $script:GatewayRestarted } |
        ConvertTo-Json -Compress -Depth 4 | Write-Output
}
function Fail([string]$Err) { Write-Result $false $Err; exit 1 }
function EnvInt([string]$Name, [int]$Default) {
    $v = [Environment]::GetEnvironmentVariable($Name); if ($v) { return [int]$v } return $Default
}
function BudgetLeft {
    return [int]((EnvInt 'ALANS_WAY_VM_BUDGET' 270) - ((Get-Date) - $script:StartTime).TotalSeconds)
}

# --- Hermes plugins ---------------------------------------------------------
# Mirrors the POSIX twin: every profile's alans-way / alans-way-computer
# plugin updates through `hermes -p <profile> plugins update <name>` only.
function Find-Hermes {
    foreach ($n in @('hermes.exe', 'hermes.cmd', 'hermes.bat', 'hermes')) {
        $h = Get-Command $n -ErrorAction SilentlyContinue
        if ($h -and $h.CommandType -eq 'Application' -and $h.Source) { return $h.Source }
    }
    foreach ($c in @("$env:USERPROFILE\.local\bin\hermes.exe",
                     "$env:LOCALAPPDATA\Programs\hermes\hermes.exe")) {
        if (Test-Path $c) { return $c }
    }
    return $null
}

# One bounded hermes call: stdin is an empty file so a consent prompt can only
# ever read EOF ("no"), and the timeout keeps the call inside the run's
# remaining budget so the JSON result line is always reached.
function Invoke-Hermes([int]$Secs, [string[]]$HermesArgs) {
    $left = (BudgetLeft) - 8
    if ($left -le 0) { return @{ code = 124; out = '' } }
    if ($Secs -gt $left) { $Secs = $left }
    $out = [IO.Path]::GetTempFileName()
    $err = [IO.Path]::GetTempFileName()
    $inp = [IO.Path]::GetTempFileName()
    try {
        $exe = $script:HermesBin
        $argLine = $HermesArgs -join ' '
        if ($exe -match '\.(cmd|bat)$') { $argLine = "/d /c `"$exe`" $argLine"; $exe = if ($env:ComSpec) { $env:ComSpec } else { 'cmd.exe' } }
        $p = Start-Process -FilePath $exe -ArgumentList $argLine -NoNewWindow -PassThru `
            -RedirectStandardOutput $out -RedirectStandardError $err -RedirectStandardInput $inp
        # PowerShell 5.1 can lose ExitCode after a timed redirected wait unless
        # the process handle is retained (same fix as hermes-update.ps1).
        $processHandle = $p.Handle
        if ($p.WaitForExit($Secs * 1000)) { $code = $p.ExitCode }
        else { try { $p.Kill() } catch {}; $code = 124 }
        $text = [string](Get-Content $out -Raw -ErrorAction SilentlyContinue) + "`n" +
                [string](Get-Content $err -Raw -ErrorAction SilentlyContinue)
        return @{ code = $code; out = $text }
    } catch {
        return @{ code = 1; out = "$_" }
    } finally {
        Remove-Item $out, $err, $inp -Force -ErrorAction SilentlyContinue
    }
}

# The profiles hermes counts: the default home plus every profile dir with the
# canonical name grammar, an identity marker and no .deleted tombstone.
function Get-Profiles([string]$Hhome) {
    $list = @()
    if (Test-Path $Hhome) { $list += @{ name = 'default'; home = $Hhome } }
    $pdir = Join-Path $Hhome 'profiles'
    if (Test-Path $pdir) {
        foreach ($d in (Get-ChildItem $pdir -Directory -ErrorAction SilentlyContinue)) {
            $n = $d.Name
            if ($n -notmatch '^[a-z0-9][a-z0-9_-]{0,63}$') { continue }
            if (Test-Path (Join-Path $pdir ".deleted\$n")) { continue }
            $found = $false
            foreach ($m in @('config.yaml', '.env', 'SOUL.md', 'profile.yaml', 'auth.json', 'state.db')) {
                if (Test-Path (Join-Path $d.FullName $m)) { $found = $true; break }
            }
            if ($found) { $list += @{ name = $n; home = $d.FullName } }
        }
    }
    return ,$list
}

# Snapshot live standalone named gateways, then stop every profile. Modern
# Hermes has one atomic --all operation; older versions need one call each.
function Stop-EveryGateway([string]$Hhome) {
    $script:GatewayNamed = @()
    # Get-Profiles returns one array object; wrapping it again nests all profiles
    # and lets the default-profile check skip every named gateway in that bundle.
    $profiles = Get-Profiles $Hhome
    foreach ($prof in $profiles) {
        if ($prof.name -eq 'default') { continue }
        $gatewayPid = 0
        $pidPath = Join-Path $prof.home 'gateway.pid'
        if (Test-Path $pidPath) {
            $text = ([string](Get-Content $pidPath -Raw -ErrorAction SilentlyContinue)).Trim()
            if ($text -match '^\d+$') { $gatewayPid = [int]$text }
            else { try { $gatewayPid = [int]($text | ConvertFrom-Json -ErrorAction Stop).pid } catch {} }
        }
        if ($gatewayPid -gt 0 -and (Get-Process -Id $gatewayPid -ErrorAction SilentlyContinue)) {
            $script:GatewayNamed += $prof.name
        }
    }
    $help = Invoke-Hermes 30 @('gateway', 'stop', '--help')
    if ($help.out -match '--all') {
        return ((Invoke-Hermes 30 @('gateway', 'stop', '--all')).code -eq 0)
    }
    $stopped = $false
    foreach ($prof in $profiles) {
        if ($prof.name -eq 'default') { $stopArgs = @('gateway', 'stop') }
        else { $stopArgs = @('-p', $prof.name, 'gateway', 'stop') }
        if ((Invoke-Hermes 30 $stopArgs).code -eq 0) { $stopped = $true }
    }
    return $stopped
}

function Start-StoppedGateways {
    $failed = @()
    if ((Invoke-Hermes (EnvInt 'ALANS_WAY_VM_GATEWAY_TIMEOUT' 180) @('gateway', 'start')).code -ne 0) {
        $failed += 'hermes gateway start'
    }
    foreach ($name in $script:GatewayNamed) {
        if ((Invoke-Hermes (EnvInt 'ALANS_WAY_VM_GATEWAY_TIMEOUT' 180) @('-p', $name, 'gateway', 'start')).code -ne 0) {
            $failed += "hermes -p $name gateway start"
        }
    }
    return @{ ok = $failed.Count -eq 0; failed = @($failed) }
}

function Get-PluginVersion([string]$Dir) {
    $f = Join-Path $Dir 'plugin.yaml'
    if (-not (Test-Path $f)) { return '' }
    $m = Get-Content $f -ErrorAction SilentlyContinue |
        Select-String -Pattern '^version:\s*(.*)$' | Select-Object -First 1
    if ($m) {
        $v = ($m.Matches[0].Groups[1].Value -replace '\s+#.*$', '').Trim()
        $v = $v -replace '^[''"]|[''"]$', ''
        return ($v -replace '^v', '')
    }
    return ''
}

function Get-PluginMeta([string]$Pdir, [string]$Name) {
    $f = Join-Path $Pdir '.install-metadata.json'
    if (-not (Test-Path $f)) { return $null }
    try { $meta = Get-Content $f -Raw -ErrorAction Stop | ConvertFrom-Json } catch { return $null }
    if ($meta.PSObject.Properties.Name -contains $Name) { return $meta.$Name }
    return $null
}

# Advances the capthvnsen/alans-way-agents clone to the browser pin, forward only -
# the tag resolves as refs/tags/<tag>^{commit} so a branch can never stand in
# for it. Returns "moved|<ref>", "ahead|<ref>", "skipped|<reason>" for an unsafe source.
# Native stderr must be captured even under Windows PowerShell's Stop policy.
# Quote argv for the Windows native command line, including paths with spaces.
function Git-Argument([string]$Value) {
    return '"' + (($Value -replace '(\\*)"', '$1$1\"') -replace '(\\+)$', '$1$1') + '"'
}
function Invoke-Git([string[]]$GitArgs, [bool]$OriginIdentity = $false, [bool]$Unbudgeted = $false) {
    $secs = EnvInt 'ALANS_WAY_VM_GIT_TIMEOUT' 60
    # A rollback must be attempted even when the run budget is spent.
    if (-not $Unbudgeted) { $secs = [Math]::Min($secs, (BudgetLeft) - 1) }
    if ($secs -le 0) { return @{ code = 124; out = 'git timed out: VM time budget exhausted' } }
    $out = [IO.Path]::GetTempFileName(); $err = [IO.Path]::GetTempFileName()
    $inp = [IO.Path]::GetTempFileName()
    try {
        $exe = (Get-Command git -ErrorAction Stop).Source
        $argLine = ($GitArgs | ForEach-Object { Git-Argument $_ }) -join ' '
        $p = Start-Process -FilePath $exe -ArgumentList $argLine -NoNewWindow -PassThru `
            -WorkingDirectory (Get-Location).Path `
            -RedirectStandardOutput $out -RedirectStandardError $err -RedirectStandardInput $inp
        # Retain the handle before the timed wait so ExitCode stays available.
        $processHandle = $p.Handle
        if (-not $p.WaitForExit($secs * 1000)) {
            # /T includes Git's ssh, credential helpers and hooks.
            & taskkill.exe /PID $p.Id /T /F 2>$null | Out-Null
            if (-not $p.HasExited) { $p.Kill() }
            return @{ code = 124; out = "git timed out after ${secs}s" }
        }
        $p.WaitForExit()
        $stdout = [string](Get-Content $out -Raw -ErrorAction SilentlyContinue)
        $text = ($stdout + "`n" + [string](Get-Content $err -Raw -ErrorAction SilentlyContinue)).Trim()
        # Compare origin identity in memory; progress/results still redact errors.
        # Redacting ssh://git@ before comparison would reject the legitimate origin.
        if ($OriginIdentity -and $p.ExitCode -eq 0) { return @{ code = 0; out = $text; raw = $stdout } }
        return @{ code = $p.ExitCode; out = (Safe-Reason $text) }
    } catch {
        return @{ code = 1; out = (Safe-Reason $_.Exception.Message) }
    } finally { Remove-Item $out, $err, $inp -Force -ErrorAction SilentlyContinue }
}

function Update-Clone([string]$Dir) {
    if (-not (Test-Path "$Dir\.git")) { return 'skipped|file source is not a git clone' }
    if (-not (Get-Command git -ErrorAction SilentlyContinue)) { return 'skipped|git is not available' }
    # config --get returns the last URL, but fetch uses the first. Preserve
    # empty entries and require exactly one before inspecting Git's fetch URL.
    $r = Invoke-Git -GitArgs @('-C', $Dir, 'config', '--get-all', 'remote.origin.url') -OriginIdentity $true
    if ($r.code -eq 124) { return "skipped|$($r.out)" }
    if ($r.code -gt 1) { return "skipped|git origin inspection failed: $($r.out)" }
    $urls = @()
    if ($r.code -eq 0) { $urls = @(($r.raw -replace '\r?\n\z', '') -split '\r?\n') }
    if ($urls.Count -ne 1) { return 'skipped|ambiguous origin: source clone must have exactly one origin URL' }
    # get-url expands insteadOf for fetch, without consulting pushurl or
    # pushInsteadOf. Keep both identities in memory to retain redaction.
    $r = Invoke-Git -GitArgs @('-C', $Dir, 'remote', 'get-url', 'origin') -OriginIdentity $true
    if ($r.code -ne 0) { return "skipped|git origin inspection failed: $($r.out)" }
    foreach ($url in @($urls[0], ($r.raw -replace '\r?\n\z', ''))) {
        if ($url -cnotmatch '^(https://github\.com/|git@github\.com:|ssh://git@github\.com/)capthvnsen/alans-way-agents(\.git)?\z') {
            return 'skipped|source clone origin is not capthvnsen/alans-way-agents'
        }
    }
    $r = Invoke-Git @('-C', $Dir, 'status', '--porcelain')
    if ($r.code -ne 0) { return "skipped|git inspection failed: $($r.out)" }
    if ($r.out) { return "skipped|local changes; save, commit or stash them in $Dir before retrying" }
    $r = Invoke-Git @('-C', $Dir, 'fetch', '--tags', 'origin')
    if ($r.code -eq 124) { return "skipped|$($r.out)" }
    if ($r.code -ne 0) { $r = Invoke-Git @('-C', $Dir, 'fetch', '--unshallow', '--tags', 'origin') }
    if ($r.code -ne 0) { return "skipped|clone fetch failed: $($r.out)" }
    $r = Invoke-Git @('-C', $Dir, 'rev-parse', '--is-shallow-repository')
    if ($r.code -ne 0) { return "skipped|git inspection failed: $($r.out)" }
    if ($r.out -eq 'true') {
        $r = Invoke-Git @('-C', $Dir, 'fetch', '--unshallow', '--tags', 'origin')
        if ($r.code -ne 0) { return "skipped|shallow history could not be fetched: $($r.out)" }
    }
    $tag = $env:ALANS_WAY_VM_TAG
    if (-not $tag -and $script:Version) { $tag = "v$($script:Version)" }
    if (-not $tag) {
        $r = Invoke-Git @('-C', $Dir, 'tag', '-l', 'v*')
        if ($r.code -ne 0) { return "skipped|git inspection failed: $($r.out)" }
        $tag = $r.out -split '\r?\n' |
            Where-Object { $_ -match '^v\d+\.\d+\.\d+$' } |
            Sort-Object { [version]($_ -replace '^v', '') } | Select-Object -Last 1
    }
    if ($tag -notmatch '^v\d+\.\d+\.\d+$') { return 'skipped|no valid release tag for source clone' }
    $r = Invoke-Git @('-C', $Dir, 'rev-parse', '--verify', '-q', "refs/tags/${tag}^{commit}")
    if ($r.code -ne 0) { return "skipped|target tag $tag is not available in source clone: $($r.out)" }
    $want = $r.out
    $r = Invoke-Git @('-C', $Dir, 'rev-parse', 'HEAD')
    if ($r.code -ne 0) { return "skipped|git inspection failed: $($r.out)" }
    $head = $r.out
    if ($want -eq $head) { return "ahead|$tag" }
    $r = Invoke-Git @('-C', $Dir, 'merge-base', '--is-ancestor', $head, $want)
    if ($r.code -gt 1) { return "skipped|git ancestry check failed: $($r.out)" }
    if ($r.code -ne 0) { return "skipped|HEAD is not an ancestor of $tag; refusing a rollback or diverged source clone" }
    $r = Invoke-Git @('-C', $Dir, '-c', 'advice.detachedHead=false', 'checkout', '-q', "refs/tags/$tag")
    if ($r.code -eq 0 -and (Invoke-Git @('-C', $Dir, 'rev-parse', 'HEAD')).out -eq $want) { return "moved|$tag" }
    return "skipped|could not check out $tag`: $($r.out)"
}

function New-PluginEntry($profile, $name, $before, $after, $status, $err, $repoRef) {
    $e = [ordered]@{ profile = $profile; name = $name; before = $before; after = $after; status = $status }
    if ($err) { $e['error'] = Safe-Reason $err }
    if ($repoRef) { $e['repoRef'] = $repoRef }
    return $e
}

# One bounded `plugins update` try for $Prof/$Name. Classifies the answer,
# counts real movement toward $script:Changed, prints the say line and appends
# the plugin entry - except with $Collect a live-gateway refusal is recorded
# into $script:Refused instead, for the gateway-stop retry to replay. The
# refusal is its own "blocked" status, not "failed", and the whole message is
# kept: the last-two-lines cut dropped the "Cannot update" sentence and the
# dialog showed it starting mid-sentence.
function Invoke-PluginUpdate($Prof, $Name, $Before, $RepoRef, [bool]$Collect) {
    $pdir = Join-Path $Prof.home 'plugins'
    if ($Prof.name -eq 'default') { $updArgs = @('plugins', 'update', $Name) }
    else { $updArgs = @('-p', $Prof.name, 'plugins', 'update', $Name) }
    $r = Invoke-Hermes (EnvInt 'ALANS_WAY_VM_PLUGIN_TIMEOUT' 90) $updArgs
    $after = Get-PluginVersion (Join-Path $pdir $Name)
    $st = ''; $err = ''
    $full = ($r.out -replace '\r?\n', ' ').Trim()
    if ($r.code -eq 124) { $st = 'failed'; $err = 'the hermes update timed out' }
    elseif ($r.out.Contains('Cannot update plugin files while the messaging gateway is running')) {
        $st = 'blocked'; $err = $full
    }
    elseif ($r.out -match '(?i)not applied|declined|confirm to continue|fail.?closed|not granted|new capabilities') { $st = 'needs_approval'; $err = $full }
    elseif ($r.code -ne 0) { $st = 'failed'; $err = $full }
    elseif ($r.out -match '(?i)already (up to date|at catalog pin)') { $st = 'current'; $err = $full }
    else { $st = 'updated' }
    if ($st -eq 'updated') {
        $script:Changed = $true
        if (-not $after -or $after -eq $Before) {
            $st = 'current'; $err = "version unchanged or unverified: $full"
        }
    }
    elseif ($st -eq 'needs_approval' -and $r.out -match 'updated|Re-installed') {
        # The code moved but new capabilities stay ungranted until reviewed.
        $script:Changed = $true
    }
    elseif ($st -eq 'blocked' -and $Collect) {
        # Refused while the gateway runs: collect the pair, report it after
        # the stop-retry below (or as blocked when that never happens).
        $script:Refused += @{ prof = $Prof; name = $Name; before = $Before; repoRef = $RepoRef; err = $err }
        Write-Output "vm-update: plugin $Name ($($Prof.name)): blocked while the gateway runs"
        return
    }
    Write-Output "vm-update: plugin $Name ($($Prof.name)): $st"
    $script:Plugins += New-PluginEntry $Prof.name $Name $Before $after $st $err $RepoRef
}

function Update-HermesPlugins {
    $script:HermesBin = Find-Hermes
    if (-not $script:HermesBin) { Write-Output 'vm-update: no hermes CLI on this VM; skipping plugin updates'; return }
    $hhome = $env:HERMES_HOME
    if (-not $hhome) { $hhome = "$env:LOCALAPPDATA\hermes" }
    Write-Output 'vm-update: updating Hermes plugins'
    $clones = @{}
    $script:Changed = $false
    $script:Refused = @()
    $gwStopped = $false
    foreach ($prof in (Get-Profiles $hhome)) {
        $pdir = Join-Path $prof.home 'plugins'
        foreach ($name in @('alans-way', 'alans-way-computer')) {
            $pp = Join-Path $pdir $name
            if (-not (Test-Path $pp)) { continue }
            $meta = Get-PluginMeta $pdir $name
            $before = Get-PluginVersion $pp
            if ((BudgetLeft) -le 15) {
                Write-Output 'vm-update: plugin phase ran out of the time budget; remaining plugins will retry next update'
                $script:Plugins += New-PluginEntry $prof.name $name $before $before 'skipped' 'plugin phase ran out of the time budget; retry the update' ''
                continue
            }
            $repoRef = ''
            $src = ''
            # Catalog installs carry a "catalog" block (and a marker file):
            # their reviewed pin is moved by `plugins update`, never here.
            if ($meta -and -not $meta.catalog -and -not (Test-Path (Join-Path $pp '.hermes-catalog.json'))) {
                $src = [string]$meta.source
            }
            if ($src -like 'file://*') {
                $clone = ($src -replace '^file://', '') -split '#' | Select-Object -First 1
                if (-not $clones.ContainsKey($clone)) { $clones[$clone] = Update-Clone $clone }
                $oc = $clones[$clone] -split '\|', 2
                if ($oc[0] -eq 'moved' -or $oc[0] -eq 'ahead') { $repoRef = $oc[1] }
                elseif ($oc[0] -eq 'skipped') {
                    Write-Output "vm-update: plugin $name ($($prof.name)): clone left alone: $($oc[1])"
                    $script:Plugins += New-PluginEntry $prof.name $name $before $before 'skipped' $oc[1] ''
                    continue
                }
            }
            Invoke-PluginUpdate $prof $name $before $repoRef $true
        }
    }
    # A refusal only clears while the gateway is down. Stop every profile's
    # gateway, retry just the refused pairs, and restart the ones that ran.
    if ($script:Refused.Count -gt 0) {
        if ((BudgetLeft) -gt 25) {
            Write-Output 'vm-update: stopping the agent gateway so the refused plugin updates can run'
            if (Stop-EveryGateway $hhome) { $gwStopped = $true }
        } else {
            Write-Output 'vm-update: no time left to stop the gateway; the refused updates stay for the next run'
        }
        if ($gwStopped) {
            try {
                foreach ($f in $script:Refused) {
                    if ((BudgetLeft) -gt 15) {
                        Invoke-PluginUpdate $f.prof $f.name $f.before $f.repoRef $false
                    } else {
                        $fpdir = Join-Path $f.prof.home 'plugins'
                        $after = Get-PluginVersion (Join-Path $fpdir $f.name)
                        Write-Output "vm-update: plugin $($f.name) ($($f.prof.name)): blocked"
                        $script:Plugins += New-PluginEntry $f.prof.name $f.name $f.before $after 'blocked' $f.err $f.repoRef
                    }
                }
            } finally {
                # Every gateway that was running comes back up, whatever the
                # retries found - and even when one of them threw.
                $started = Start-StoppedGateways
                if ($started.ok) {
                    $script:GatewayRestarted = $true
                    Write-Output 'vm-update: agent gateway restarted'
                } else {
                    Write-Output "vm-update: could not start the gateway; on the VM run: $($started.failed -join '; ')"
                }
            }
            # A default-profile restart cannot recover a failed standalone
            # named-profile start; when only those failed, leave its exact
            # remediation and result intact.
            if (-not $started.ok -and $started.failed -notcontains 'hermes gateway start') { return }
        } else {
            # The gateway stayed up; every refused pair reports blocked with
            # the full refusal text so the dialog can quote it.
            foreach ($f in $script:Refused) {
                $script:Plugins += New-PluginEntry $f.prof.name $f.name $f.before $f.before 'blocked' $f.err $f.repoRef
            }
        }
    }
    # The gateway loads plugin code at start, so one drain-restart when
    # anything actually changed. Skipped when the bounce above already
    # restarted it; run even when nothing changed if that bounce left it down.
    if (-not $script:GatewayRestarted -and ($script:Changed -or $gwStopped)) {
        Write-Output 'vm-update: restarting the agent gateway'
        $r = Invoke-Hermes (EnvInt 'ALANS_WAY_VM_GATEWAY_TIMEOUT' 180) @('gateway', 'restart')
        if ($r.code -eq 0) { $script:GatewayRestarted = $true; Write-Output 'vm-update: agent gateway restarted' }
        else { Write-Output 'vm-update: gateway restart did not finish; on the VM run: hermes gateway restart' }
    }
}

# Restart the broker exactly the way setup.sh supervises it: the Scheduled
# Task. Chromium is left running so open tabs and sign-ins survive.
function Restart-Broker {
    $script:Restarted = $false
    try {
        $null = Get-ScheduledTask -TaskName 'AlansWay_Browser' -ErrorAction Stop
        Stop-ScheduledTask -TaskName 'AlansWay_Browser' -ErrorAction SilentlyContinue
        Start-ScheduledTask -TaskName 'AlansWay_Browser' -ErrorAction Stop
        $script:Restarted = $true
        Write-Output 'vm-update: browser host restarted'
    } catch {
        Write-Output 'vm-update: could not restart the broker; run: Start-ScheduledTask -TaskName AlansWay_Browser'
    }
}

# Twin of vm-update.sh's rollback: puts the checkout back on where it was
# before the switch (PrevRef) and reinstalls its dependencies, optionally
# restarting the broker on the old code. RollbackNote is the sentence
# appended to the failure, so every outcome is named.
$script:PrevHead = ''
$script:PrevRef = ''
$script:RollbackNote = ''
function Undo-Checkout([bool]$RestartBroker = $false) {
    $was = if ($script:Version) { "v$($script:Version)" } else { 'the previous version' }
    if (-not $script:PrevHead) { $script:RollbackNote = " Could not roll back automatically; review git status in $Checkout."; return }
    Write-Output "vm-update: rolling back to $was"
    $r = Invoke-Git @('-C', $Checkout, '-c', 'advice.detachedHead=false', 'checkout', '-q', $script:PrevRef) $false $true
    $now = Invoke-Git @('-C', $Checkout, 'rev-parse', 'HEAD') $false $true
    if ($r.code -ne 0 -or $now.out -ne $script:PrevHead) {
        $script:RollbackNote = " Could not roll back automatically; run: git -C $Checkout checkout $($script:PrevRef)"
        return
    }
    $installed = $false
    Push-Location "$Checkout\desktop"
    try { npm.cmd ci --omit=dev --ignore-scripts 2>&1 | Out-Null; $installed = ($LASTEXITCODE -eq 0) } catch {} finally { Pop-Location }
    if (-not $installed) {
        $script:RollbackNote = " The checkout is back on $was but its dependencies could not be reinstalled; run npm ci in $Checkout\desktop."
        return
    }
    if ($RestartBroker) {
        Restart-Broker
        if ($script:Restarted) {
            $script:RollbackNote = " Rolled back to $was and restarted the browser host."
        } else {
            $script:RollbackNote = " Rolled back to $was, but the browser host could not be restarted; run: Start-ScheduledTask -TaskName AlansWay_Browser."
        }
    } else {
        $script:RollbackNote = " Rolled back to $was."
    }
}

# Checkout discovery matches setup.sh: the app lives under the user's
# .local\share\hermes-alans-way\app (BROWSER_HOME on Windows is %USERPROFILE%).
$Checkout = $env:ALANS_WAY_DESKTOP_DIR
if (-not $Checkout) {
    foreach ($d in @("$env:USERPROFILE\.local\share\hermes-alans-way\app",
                     "$HOME\.local\share\hermes-alans-way\app")) {
        if ((Test-Path "$d\desktop\package.json") -and (Test-Path "$d\.git")) { $Checkout = $d; break }
    }
}
# An update needs the checkout; the check and the plugins-only run do not.
if (-not $Checkout -or -not (Test-Path "$Checkout\desktop\package.json") -or -not (Test-Path "$Checkout\.git")) {
    if ($env:ALANS_WAY_VM_CHECK -ne '1' -and $env:ALANS_WAY_VM_PLUGINS -ne '1') {
        Fail 'no browser host checkout found (expected %USERPROFILE%\.local\share\hermes-alans-way\app)'
    }
} else {
    $script:Version = [string](Get-Content "$Checkout\desktop\package.json" -Raw | ConvertFrom-Json).version
}

# The broker's loopback status url and bearer token come from its data dir.
# connection.json is authoritative: the broker writes its own url and token
# there, so a relocated port or token file still resolves.
function Get-Status {
    $data = $env:ALANS_WAY_VM_DATA
    if (-not $data) { $data = $env:HERMES_VPS_BROWSER_DATA }
    if (-not $data -or -not (Test-Path "$data\config.json")) {
        $data = "$env:USERPROFILE\.local\share\hermes-alans-way\browser"
        if (-not (Test-Path "$data\config.json")) { return $null }
    }
    $url = ''; $token = ''
    try { $conn = Get-Content "$data\connection.json" -Raw | ConvertFrom-Json
          $url = [string]$conn.url; $token = [string]$conn.token } catch {}
    if (-not $token) {
        $tf = "$data\app-token.json"
        if (-not (Test-Path $tf)) {
            try { $moved = [string](Get-Content "$data\config.json" -Raw | ConvertFrom-Json).appTokenFile } catch { $moved = '' }
            if ($moved) { $tf = $moved }
        }
        try { $token = [string](Get-Content $tf -Raw | ConvertFrom-Json).token } catch {}
    }
    if (-not $token) { return $null }
    if ($url -notmatch '^http://(127\.0\.0\.1|localhost|\[::1\]):') {
        $port = 0
        try { $port = [int](Get-Content "$data\config.json" -Raw | ConvertFrom-Json).port } catch {}
        if (-not $port) { $port = 9465 }
        $url = "http://127.0.0.1:$port"
    }
    try { return Invoke-RestMethod -Uri "$url/v1/status" -Headers @{ Authorization = "Bearer $token" } -TimeoutSec 4 }
    catch { return $null }
}

if ($env:ALANS_WAY_VM_CHECK -eq '1') {
    $s = Get-Status
    $hostVersion = ''; $busy = $false
    if ($s) { $hostVersion = [string]$s.version; $busy = [bool]$s.busy }
    # The Hermes half mirrors the POSIX twin's hermes_fields: raw text the app
    # parses, every managed plugin/profile version and the default gateway state.
    $hermesVersion = ''; $hermesCheck = ''; $pluginVersion = ''; $plugins = @(); $gatewayRunning = $null
    $hhome = $env:HERMES_HOME
    if (-not $hhome) { $hhome = "$env:LOCALAPPDATA\hermes" }
    $script:HermesBin = Find-Hermes
    if ($script:HermesBin) {
        $v = Invoke-Hermes 20 @('--version')
        $hermesVersion = [string](([string]$v.out -split "`n" | Where-Object { $_ -match 'Hermes Agent v' } | Select-Object -First 1))
        $c = Invoke-Hermes 45 @('update', '--check')
        $hermesCheck = (([string]$c.out -split "`n" | Where-Object { $_ -match '(?i)available|up to date|no newer release' } | Select-Object -First 3) -join ' ').Trim()
        $g = Invoke-Hermes 20 @('gateway', 'status')
        if ($g.out -match '(?i)gateway is running') { $gatewayRunning = $true } elseif ($g.out -match '(?i)not running') { $gatewayRunning = $false }
    }
    foreach ($prof in (Get-Profiles $hhome)) {
        foreach ($name in @('alans-way', 'alans-way-computer')) {
            $dir = Join-Path $prof.home "plugins\$name"
            if (-not (Test-Path -LiteralPath $dir -PathType Container)) { continue }
            $installed = Get-PluginVersion $dir
            if ($name -eq 'alans-way' -and -not $pluginVersion) { $pluginVersion = $installed }
            $plugins += @{ name = $name; profile = $prof.name; version = $installed }
        }
    }
    @{ ok = $true; version = $script:Version; hostVersion = $hostVersion; busy = $busy; error = '';
       hermesVersion = $hermesVersion.Trim(); hermesCheck = $hermesCheck; pluginVersion = $pluginVersion; plugins = @($plugins); gatewayRunning = $gatewayRunning } |
        ConvertTo-Json -Compress -Depth 4 | Write-Output
    exit 0
}

if ($env:ALANS_WAY_VM_PLUGINS -eq '1') {
    # Here the plugin phase is the whole run, so a throw is the run's failure.
    try { Update-HermesPlugins } catch { Fail "plugin update stopped: $($_.Exception.Message)" }
    Write-Result $true ''
    exit 0
}

$Tag = $env:ALANS_WAY_VM_TAG
if ($Tag -notmatch '^v\d+\.\d+\.\d+$') { Fail "refusing non-release tag '$Tag' (need vX.Y.Z)" }
Write-Output "vm-update: updating $Checkout to $Tag"

# Never swap code under a live agent action; wait briefly, then leave this VM.
$deadline = (Get-Date).AddSeconds((EnvInt 'ALANS_WAY_VM_BUSY_WAIT' 60))
$busyNow = $false
while ($true) {
    $s = Get-Status
    $busyNow = ($s -and $s.busy -eq $true)
    if (-not $busyNow) { break }
    if ((Get-Date) -gt $deadline) { Fail 'busy' }
    Start-Sleep -Seconds (EnvInt 'ALANS_WAY_VM_BUSY_POLL' 5)
}
$brokerWasUp = [bool]$s

Push-Location $Checkout
try {
    $fetch = Invoke-Git @('fetch', '--tags', 'origin')
    if ($fetch.code -eq 124) { Fail $fetch.out }
    if ($fetch.code -ne 0) { $fetch = Invoke-Git @('fetch', '--unshallow', '--tags', 'origin') }
    if ($fetch.code -eq 124) { Fail $fetch.out }
    if ($fetch.code -ne 0) { $fetch = Invoke-Git @('fetch', '--depth=1000000', '--tags', 'origin') }
    if ($fetch.code -eq 124) { Fail $fetch.out }
    if ($fetch.code -ne 0) { Write-Output 'vm-update: git fetch reported a problem; trying the objects already in the checkout' }
    $r = Invoke-Git @('rev-parse', '--is-shallow-repository')
    if ($r.code -ne 0) { Fail "git inspection failed: $($r.out)" }
    if ($r.out -eq 'true') {
        $fetch = Invoke-Git @('fetch', '--unshallow', '--tags', 'origin')
        if ($fetch.code -ne 0) { Fail "shallow history could not be fetched: $($fetch.out)" }
    }
    $r = Invoke-Git @('rev-parse', '--verify', '-q', "refs/tags/${Tag}^{commit}")
    if ($r.code -eq 124) { Fail $r.out }
    $want = if ($r.code -eq 0) { $r.out } else { '' }
    if (-not $want) {
        $fetch = Invoke-Git @('fetch', 'origin', "refs/tags/$Tag`:refs/tags/$Tag")
        if ($fetch.code -eq 124) { Fail $fetch.out }
        $r = Invoke-Git @('rev-parse', '--verify', '-q', "refs/tags/${Tag}^{commit}")
        if ($r.code -eq 124) { Fail $r.out }
        $want = if ($r.code -eq 0) { $r.out } else { '' }
    }
    if (-not $want) { Fail "tag $Tag is not in the checkout and could not be fetched: $($fetch.out)" }
    $r = Invoke-Git @('status', '--porcelain')
    if ($r.code -ne 0) { Fail "could not inspect checkout: $($r.out)" }
    $dirty = @($r.out -split '\r?\n' | Where-Object { $_ })
    if ($dirty.Count -gt 0) {
        $files = ($dirty | Select-Object -First 5 | ForEach-Object { $_.Substring(3) }) -join ', '
        Fail "checkout blocked by $($dirty.Count) local change(s): $files; save, commit or stash them in $Checkout, then retry $Tag"
    }
    $r = Invoke-Git @('merge-base', '--is-ancestor', 'HEAD', $want)
    if ($r.code -eq 124) { Fail $r.out }
    if ($r.code -ne 0) { Fail "checkout HEAD is not an ancestor of $Tag; refusing a rollback or divergent checkout. Review origin and local commits in $Checkout" }
    $r = Invoke-Git @('rev-parse', 'HEAD')
    if ($r.code -eq 0) { $script:PrevHead = $r.out }
    $r = Invoke-Git @('symbolic-ref', '-q', '--short', 'HEAD')
    $script:PrevRef = if ($r.code -eq 0 -and $r.out) { $r.out } else { $script:PrevHead }
    $r = Invoke-Git @('-c', 'advice.detachedHead=false', 'checkout', '-q', "refs/tags/$Tag")
    if ($r.code -ne 0) {
        $after = Invoke-Git @('rev-parse', 'HEAD') $false $true
        if ($after.code -eq 0 -and $after.out -ne $script:PrevHead) {
            Undo-Checkout
            Fail "could not check out $Tag`: $($r.out).$($script:RollbackNote)"
        }
        Fail "could not check out $Tag`: $($r.out); review git status in $Checkout"
    }
    $r = Invoke-Git @('rev-parse', 'HEAD')
    if ($r.code -ne 0) {
        Undo-Checkout
        Fail "git inspection failed: $($r.out).$($script:RollbackNote)"
    }
    $head = $r.out
    if ($head -ne $want) {
        Undo-Checkout
        Fail "checkout did not land on $Tag; refusing to run it.$($script:RollbackNote)"
    }
    Write-Output "vm-update: checkout pinned at $Tag"

    # Past the switch any failure, thrown or not, puts the old checkout back.
    try {
        Push-Location "$Checkout\desktop"
        try { npm.cmd ci --omit=dev --ignore-scripts 2>&1 | Out-Null; if ($LASTEXITCODE -ne 0) { throw 'npm ci failed' } }
        finally { Pop-Location }
        Write-Output 'vm-update: dependencies installed'

        $hook = "$Checkout\desktop\scripts\vm-post-update.ps1"
        if (Test-Path $hook) {
            & powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $hook $Tag 2>&1 | Out-Null
            if ($LASTEXITCODE -ne 0) { throw 'the post-update hook failed' }
        }
    } catch {
        Undo-Checkout
        Fail "$($_.Exception.Message).$($script:RollbackNote)"
    }
}
finally { Pop-Location }

Restart-Broker
if (-not $script:Restarted) {
    # A restart command that failed after stopping the task leaves the guest
    # worse than before the update even when the old broker process is gone.
    # Put the previous checkout and dependencies back, then make the start
    # part of the rollback before reporting the failure.
    Undo-Checkout $true
    Fail "the browser host could not be restarted on $Tag.$($script:RollbackNote)"
}

$deadline = (Get-Date).AddSeconds((EnvInt 'ALANS_WAY_VM_HEALTH_WAIT' 45))
$healthy = $false
$asked = $false
$wanted = $Tag -replace '^v', ''
while ((Get-Date) -lt $deadline) {
    $s = Get-Status
    if ($s) { $asked = $true }
    if ($s -and [string]$s.version -eq $wanted) { $healthy = $true; break }
    Start-Sleep -Seconds 2
}
if (-not $healthy) {
    # A restart that landed on the wrong version, or took a running broker down,
    # leaves the box worse than before; put the old code back and start it.
    if ($script:Restarted -and ($asked -or $brokerWasUp)) {
        Undo-Checkout $true
        if ($asked) { Fail "the browser host did not come back on $Tag.$($script:RollbackNote)" }
        Fail "the browser host stopped answering after the update.$($script:RollbackNote)"
    }
    if ($script:Restarted) { Fail "the browser host did not come back on $Tag" }
    Fail "updated but the broker did not report v$wanted; restart it with: Start-ScheduledTask -TaskName AlansWay_Browser"
}

# The app tools are already updated; a plugin error must stay a warning, never lose the result line.
$script:Version = $wanted
try { Update-HermesPlugins } catch { Write-Output "vm-update: plugin update stopped: $(Safe-Reason $_.Exception.Message)" }
Write-Result $true ''
