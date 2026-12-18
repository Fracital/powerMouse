# Self-contained Windows PowerShell (5.1+ and 7+) installer for the stomp CLI (@sysce/stomp).
# Usage:
#   irm https://raw.githubusercontent.com/Fracital/powerMouse/master/install.ps1 | iex
#   irm https://stomp.fracit.al/install.ps1 | iex
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# Ensure TLS 1.2 on Windows PowerShell 5.1 before any HTTPS request.
try {
	[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {
	[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
}

$StompPackage = '@sysce/stomp'
$StompVersion = if ($env:STOMP_VERSION) { $env:STOMP_VERSION } else { 'nightly' }
$StompNodeVersion = if ($env:STOMP_NODE_VERSION) { $env:STOMP_NODE_VERSION } else { 'v22.14.0' }
if (-not $StompNodeVersion.StartsWith('v')) {
	$StompNodeVersion = "v$StompNodeVersion"
}
$StompNodeMirror = if ($env:STOMP_NODE_MIRROR) { $env:STOMP_NODE_MIRROR.TrimEnd('/') } else { 'https://nodejs.org/dist' }
$StompStandaloneNode = ($env:STOMP_STANDALONE_NODE -eq '1')
$StompNoCompletions = ($env:STOMP_NO_COMPLETIONS -eq '1')

$LocalAppData = if ($env:LOCALAPPDATA) {
	$env:LOCALAPPDATA
} elseif ($HOME) {
	Join-Path (Join-Path $HOME 'AppData') 'Local'
} else {
	[Environment]::GetFolderPath('LocalApplicationData')
}

$StompRoot = if ($env:STOMP_HOME) { $env:STOMP_HOME } else { Join-Path $LocalAppData 'stomp' }
$RuntimeDir = Join-Path $StompRoot 'runtime'
$AppDir = Join-Path $StompRoot 'app'
$BinDir = if ($env:STOMP_INSTALL_DIR) { $env:STOMP_INSTALL_DIR } else { Join-Path $StompRoot 'bin' }

function Write-StompLog {
	param([string]$Message)
	Write-Host "[stomp] $Message"
}

function Write-StompWarn {
	param([string]$Message)
	Write-Warning "[stomp] $Message"
}

function Get-StompWindowsArch {
	$rawArch = $null
	try {
		$rawArch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
	} catch {
		$rawArch = $null
	}
	if (-not $rawArch) {
		if ($env:PROCESSOR_ARCHITEW6432) {
			$rawArch = $env:PROCESSOR_ARCHITEW6432
		} else {
			$rawArch = $env:PROCESSOR_ARCHITECTURE
		}
	}
	$upper = if ($rawArch) { $rawArch.ToUpperInvariant() } else { '' }
	switch ($upper) {
		'X64' { return 'x64' }
		'AMD64' { return 'x64' }
		'ARM64' { return 'arm64' }
		default { throw "Unsupported Windows architecture: $rawArch (expected x64 or ARM64)" }
	}
}

function Test-NodeSupportsStomp {
	param([string]$NodeExe)
	if (-not $NodeExe -or -not (Test-Path -LiteralPath $NodeExe)) {
		return $false
	}
	try {
		& $NodeExe -e "process.exit(typeof process.getBuiltinModule === 'function' ? 0 : 1)" *> $null
		return ($LASTEXITCODE -eq 0)
	} catch {
		return $false
	}
}

function Invoke-StompDownload {
	param(
		[string]$Uri,
		[string]$OutFile
	)
	if ($PSVersionTable.PSVersion.Major -lt 6) {
		Invoke-WebRequest -UseBasicParsing -Uri $Uri -OutFile $OutFile
	} else {
		Invoke-WebRequest -Uri $Uri -OutFile $OutFile
	}
}

function Get-PinnedNodeSha256 {
	param([string]$ArchiveName)
	$table = @{
		'node-v22.14.0-win-x64.zip'   = '55b639295920b219bb2acbcfa00f90393a2789095b7323f79475c9f34795f217'
		'node-v22.14.0-win-arm64.zip' = '2d71f5f9b2fffa33baa108c07d74b0d24e0c3dd8f441d567772ae0e3dd4b1a22'
	}
	if ($table.ContainsKey($ArchiveName)) {
		return $table[$ArchiveName]
	}
	return $null
}

function Install-PortableNodeRuntime {
	param(
		[string]$Arch,
		[string]$TempRoot
	)
	$distStem = "node-$StompNodeVersion-win-$Arch"
	$archiveName = "$distStem.zip"
	$baseUrl = "$StompNodeMirror/$StompNodeVersion"
	$archiveUrl = "$baseUrl/$archiveName"
	$zipPath = Join-Path $TempRoot $archiveName

	Write-StompLog "Downloading portable Node.js $StompNodeVersion (win-$Arch)..."
	Invoke-StompDownload -Uri $archiveUrl -OutFile $zipPath

	$expectedSha = $null
	if ($StompNodeMirror -eq 'https://nodejs.org/dist') {
		$expectedSha = Get-PinnedNodeSha256 -ArchiveName $archiveName
	}
	if (-not $expectedSha) {
		$shasumsPath = Join-Path $TempRoot 'SHASUMS256.txt'
		Invoke-StompDownload -Uri "$baseUrl/SHASUMS256.txt" -OutFile $shasumsPath
		foreach ($line in (Get-Content -LiteralPath $shasumsPath)) {
			if ($line -match '^\s*([0-9a-fA-F]{64})\s+\*?(.+?)\s*$') {
				if ($Matches[2] -eq $archiveName) {
					$expectedSha = $Matches[1].ToLowerInvariant()
					break
				}
			}
		}
	}
	if (-not $expectedSha) {
		throw "Could not determine expected SHA-256 for $archiveName"
	}

	$actualSha = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
	if ($actualSha -ne $expectedSha) {
		throw "SHA-256 mismatch for $archiveName (expected $expectedSha, got $actualSha)"
	}

	$extractDir = Join-Path $TempRoot 'node-extract'
	New-Item -ItemType Directory -Force -Path $extractDir | Out-Null
	Expand-Archive -LiteralPath $zipPath -DestinationPath $extractDir -Force

	$extractedRoot = Join-Path $extractDir $distStem
	$extractedNode = Join-Path $extractedRoot 'node.exe'
	if (-not (Test-Path -LiteralPath $extractedNode)) {
		throw "Extracted Node.js archive did not contain node.exe at $extractedNode"
	}

	if (-not (Test-Path -LiteralPath $StompRoot)) {
		New-Item -ItemType Directory -Force -Path $StompRoot | Out-Null
	}
	$runtimeStage = Join-Path $StompRoot ".runtime.staging.$PID"
	if (Test-Path -LiteralPath $runtimeStage) {
		Remove-Item -LiteralPath $runtimeStage -Recurse -Force
	}
	Move-Item -LiteralPath $extractedRoot -Destination $runtimeStage
	if (Test-Path -LiteralPath $RuntimeDir) {
		Remove-Item -LiteralPath $RuntimeDir -Recurse -Force
	}
	Move-Item -LiteralPath $runtimeStage -Destination $RuntimeDir

	$finalNode = Join-Path $RuntimeDir 'node.exe'
	if (-not (Test-NodeSupportsStomp -NodeExe $finalNode)) {
		throw "Bootstrapped Node.js at $finalNode failed runtime check"
	}
	return $finalNode
}

function Resolve-NodeAndNpm {
	param(
		[string]$Arch,
		[string]$TempRoot
	)
	if (-not $StompStandaloneNode) {
		$sysNodeCmd = Get-Command node -ErrorAction SilentlyContinue
		if ($sysNodeCmd -and (Test-NodeSupportsStomp -NodeExe $sysNodeCmd.Source)) {
			$sysNpmCmd = Get-Command npm.cmd -ErrorAction SilentlyContinue
			if (-not $sysNpmCmd) {
				$sysNpmCmd = Get-Command npm -ErrorAction SilentlyContinue
			}
			if ($sysNpmCmd) {
				return @{
					NodeExe  = $sysNodeCmd.Source
					NpmCmd   = $sysNpmCmd.Source
					Portable = $false
				}
			}
		}
	}

	$privateNode = Join-Path $RuntimeDir 'node.exe'
	if (Test-NodeSupportsStomp -NodeExe $privateNode) {
		$currentVer = ''
		try {
			$currentVer = (& $privateNode -p "process.version" 2>$null).Trim()
		} catch {
			$currentVer = ''
		}
		if (-not $StompStandaloneNode -or $currentVer -eq $StompNodeVersion) {
			return @{
				NodeExe  = $privateNode
				NpmCmd   = (Join-Path $RuntimeDir 'npm.cmd')
				Portable = $true
			}
		}
	}

	$bootstrapped = Install-PortableNodeRuntime -Arch $Arch -TempRoot $TempRoot
	return @{
		NodeExe  = $bootstrapped
		NpmCmd   = (Join-Path $RuntimeDir 'npm.cmd')
		Portable = $true
	}
}

function Upsert-MarkedFileBlock {
	param(
		[string]$FilePath,
		[string]$StartMarker,
		[string]$EndMarker,
		[string]$BlockBody
	)
	$parent = Split-Path -Parent $FilePath
	if ($parent -and -not (Test-Path -LiteralPath $parent)) {
		New-Item -ItemType Directory -Force -Path $parent | Out-Null
	}
	$existing = ''
	if (Test-Path -LiteralPath $FilePath) {
		$existing = Get-Content -LiteralPath $FilePath -Raw -Encoding UTF8
		if ($null -eq $existing) { $existing = '' }
	}
	$fullBlock = "$StartMarker`r`n$BlockBody`r`n$EndMarker"
	$startIdx = $existing.IndexOf($StartMarker)
	$endIdx = if ($startIdx -ge 0) { $existing.IndexOf($EndMarker, $startIdx) } else { -1 }

	if ($startIdx -ge 0 -and $endIdx -ge 0) {
		$before = $existing.Substring(0, $startIdx)
		$after = $existing.Substring($endIdx + $EndMarker.Length)
		$nextContent = "$before$fullBlock$after"
	} else {
		$sep = if ($existing.Length -eq 0) { '' } elseif ($existing.EndsWith("`n")) { "`r`n" } else { "`r`n`r`n" }
		$nextContent = "$existing$sep$fullBlock`r`n"
	}

	if ($nextContent -ne $existing) {
		[System.IO.File]::WriteAllText($FilePath, $nextContent, (New-Object System.Text.UTF8Encoding($false)))
		return $true
	}
	return $false
}

function Add-DirectoryToUserPath {
	param([string]$TargetDir)
	$normalizedTarget = $TargetDir.TrimEnd('\')
	$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
	$entries = @()
	if ($userPath) {
		$entries = $userPath.Split(';') | Where-Object { $_ -and $_.Trim().Length -gt 0 }
	}
	$alreadyUser = $false
	foreach ($entry in $entries) {
		if ($entry.Trim().TrimEnd('\').Equals($normalizedTarget, [System.StringComparison]::OrdinalIgnoreCase)) {
			$alreadyUser = $true
			break
		}
	}
	if (-not $alreadyUser) {
		$updatedEntries = $entries + @($TargetDir)
		$nextUserPath = ($updatedEntries -join ';')
		[Environment]::SetEnvironmentVariable('Path', $nextUserPath, 'User')
		Write-StompLog "Added $TargetDir to User PATH"
	}

	$sessionEntries = @()
	if ($env:Path) {
		$sessionEntries = $env:Path.Split(';') | Where-Object { $_ -and $_.Trim().Length -gt 0 }
	}
	$alreadySession = $false
	foreach ($entry in $sessionEntries) {
		if ($entry.Trim().TrimEnd('\').Equals($normalizedTarget, [System.StringComparison]::OrdinalIgnoreCase)) {
			$alreadySession = $true
			break
		}
	}
	if (-not $alreadySession) {
		if ($env:Path -and -not $env:Path.EndsWith(';')) {
			$env:Path = "$env:Path;$TargetDir"
		} else {
			$env:Path = "$env:Path$TargetDir"
		}
	}
}

$arch = Get-StompWindowsArch
$tempWork = Join-Path ([System.IO.Path]::GetTempPath()) ("stomp-install-" + [Guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Force -Path $tempWork | Out-Null

try {
	$runtimeInfo = Resolve-NodeAndNpm -Arch $arch -TempRoot $tempWork
	$nodeExe = $runtimeInfo.NodeExe
	$npmCmd = $runtimeInfo.NpmCmd
	$runtimeDirForPath = Split-Path -Parent $nodeExe

	if (-not (Test-Path -LiteralPath $StompRoot)) {
		New-Item -ItemType Directory -Force -Path $StompRoot | Out-Null
	}

	$appStage = Join-Path $StompRoot ".app.staging.$PID"
	if (Test-Path -LiteralPath $appStage) {
		Remove-Item -LiteralPath $appStage -Recurse -Force
	}
	New-Item -ItemType Directory -Force -Path $appStage | Out-Null

	$prevPath = $env:Path
	$env:Path = "$runtimeDirForPath;$env:Path"
	try {
		$targetVersion = $StompVersion
		Write-StompLog "Installing $StompPackage@$targetVersion into $AppDir..."
		& $npmCmd install --prefix $appStage --no-audit --no-fund --loglevel=error "$StompPackage@$targetVersion"
		if ($LASTEXITCODE -ne 0 -and $targetVersion -eq 'nightly') {
			Write-StompWarn 'nightly tag unavailable; falling back to latest'
			$targetVersion = 'latest'
			& $npmCmd install --prefix $appStage --no-audit --no-fund --loglevel=error "$StompPackage@$targetVersion"
		}
		if ($LASTEXITCODE -ne 0) {
			throw "npm install failed with exit code $LASTEXITCODE"
		}
	} finally {
		$env:Path = $prevPath
	}

	$stagedEntry = Join-Path (Join-Path (Join-Path (Join-Path $appStage 'node_modules') '@sysce') 'stomp') 'dist'
	$stagedEntry = Join-Path $stagedEntry 'stomp-cli.mjs'
	if (-not (Test-Path -LiteralPath $stagedEntry)) {
		throw "Installed package is missing dist/stomp-cli.mjs"
	}

	if (Test-Path -LiteralPath $AppDir) {
		Remove-Item -LiteralPath $AppDir -Recurse -Force
	}
	Move-Item -LiteralPath $appStage -Destination $AppDir

	$cliEntry = Join-Path (Join-Path (Join-Path (Join-Path $AppDir 'node_modules') '@sysce') 'stomp') 'dist'
	$cliEntry = Join-Path $cliEntry 'stomp-cli.mjs'

	if (-not (Test-Path -LiteralPath $BinDir)) {
		New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
	}

	$stompCmd = Join-Path $BinDir 'stomp.cmd'
	$stompPs1 = Join-Path $BinDir 'stomp.ps1'

	$cmdBody = "@echo off`r`n`"$nodeExe`" `"$cliEntry`" %*`r`n"
	[System.IO.File]::WriteAllText($stompCmd, $cmdBody, [System.Text.Encoding]::ASCII)

	$escapedNode = $nodeExe.Replace("'", "''")
	$escapedCli = $cliEntry.Replace("'", "''")
	$ps1Body = "#!/usr/bin/env pwsh`r`n& '$escapedNode' '$escapedCli' @args`r`nexit `$LASTEXITCODE`r`n"
	[System.IO.File]::WriteAllText($stompPs1, $ps1Body, (New-Object System.Text.UTF8Encoding($false)))

	Add-DirectoryToUserPath -TargetDir $BinDir

	if (-not $StompNoCompletions) {
		$completionsDir = Join-Path $StompRoot 'completions'
		New-Item -ItemType Directory -Force -Path $completionsDir | Out-Null
		$psCompletionFile = Join-Path $completionsDir 'stomp.ps1'
		$psScript = & $nodeExe $cliEntry completion powershell
		if ($LASTEXITCODE -eq 0 -and $psScript) {
			[System.IO.File]::WriteAllText($psCompletionFile, ($psScript -join "`r`n"), (New-Object System.Text.UTF8Encoding($false)))
			if ($PROFILE) {
				$escapedComp = $psCompletionFile.Replace("'", "''")
				$profileBlock = "if (Test-Path -LiteralPath '$escapedComp') { . '$escapedComp' }"
				$updatedProfile = Upsert-MarkedFileBlock -FilePath $PROFILE -StartMarker '# >>> stomp powershell completion >>>' -EndMarker '# <<< stomp powershell completion <<<' -BlockBody $profileBlock
				if ($updatedProfile) {
					Write-StompLog "Updated PowerShell profile: $PROFILE"
				}
				Write-StompLog "PowerShell tab-completion installed to $psCompletionFile"
			}
		}

		$bashCmd = Get-Command bash -ErrorAction SilentlyContinue
		if ($bashCmd) {
			try {
				& $nodeExe $cliEntry completion bash --install *> $null
				if ($LASTEXITCODE -eq 0) {
					Write-StompLog 'Bash tab-completion also installed for Git Bash/MSYS2'
				}
			} catch {
				# Best-effort bash completion on Windows.
			}
		}
	}

	$installedVersion = (& $stompCmd --version 2>$null | Out-String).Trim()
	if (-not $installedVersion) {
		throw "Self-verification failed: $stompCmd --version returned empty output"
	}

	Write-StompLog "Installed stomp $installedVersion to $stompCmd"
	if ($runtimeInfo.Portable) {
		Write-StompLog "Node runtime: $nodeExe (portable)"
	} else {
		Write-StompLog "Node runtime: $nodeExe"
	}
	Write-StompLog 'Open a new terminal (or reload $PROFILE) to use stomp and tab-completion.'
} finally {
	if (Test-Path -LiteralPath $tempWork) {
		Remove-Item -LiteralPath $tempWork -Recurse -Force -ErrorAction SilentlyContinue
	}
}
