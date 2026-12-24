param(
  [string]$Version = "0.1.0",
  [switch]$SkipWebBuild,
  [switch]$SkipInstaller
)

$ErrorActionPreference = "Stop"

$desktopDir = $PSScriptRoot
$repoRoot = (Resolve-Path (Join-Path $desktopDir "..\..")).Path
$cacheDir = Join-Path $desktopDir ".cache"
$appDir = Join-Path $desktopDir "build\app"
$releaseDir = Join-Path $desktopDir "release"
$sourceDir = Join-Path $desktopDir "OfflineMesh.Desktop"
$iconPath = Join-Path $desktopDir "assets\offlinemesh.ico"
$manifestPath = Join-Path $sourceDir "App.manifest"
$exeName = "OfflineMesh.exe"
$exePath = Join-Path $appDir $exeName

function Write-Step([string]$Message) {
  Write-Host ""
  Write-Host "==> $Message" -ForegroundColor Cyan
}

function Fail([string]$Message) {
  Write-Host "ERROR: $Message" -ForegroundColor Red
  exit 1
}

# Windows PowerShell 5 turns native stderr into a terminating error when
# $ErrorActionPreference is Stop, so native tools run with it temporarily off.
function Invoke-Native([string]$FilePath, [string[]]$Arguments, [string]$WorkingDirectory) {
  $previous = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  $code = 1
  Push-Location $WorkingDirectory
  try {
    & $FilePath @Arguments 2>&1 | ForEach-Object {
      if ($_ -is [System.Management.Automation.ErrorRecord]) {
        Write-Host $_.Exception.Message
      } else {
        Write-Host $_
      }
    }
    $code = $LASTEXITCODE
  } finally {
    Pop-Location
    $ErrorActionPreference = $previous
  }
  return $code
}

function Find-SignTool {
  $cmd = Get-Command signtool.exe -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  $roots = @(
    (Join-Path ${env:ProgramFiles(x86)} "Windows Kits\10\bin"),
    (Join-Path $env:ProgramFiles "Windows Kits\10\bin")
  )
  foreach ($root in $roots) {
    if (-not (Test-Path $root)) { continue }
    $candidates = Get-ChildItem -Path $root -Recurse -Filter signtool.exe -ErrorAction SilentlyContinue |
      Where-Object { $_.FullName -match '\\x64\\' } | Sort-Object FullName -Descending
    if ($candidates -and $candidates.Count -gt 0) { return $candidates[0].FullName }
  }
  return $null
}

function Get-CodeSignCertificate {
  # Production builds: provide a real Authenticode certificate through env vars.
  #   OFFLINEMESH_SIGN_PFX=<path to .pfx>
  #   OFFLINEMESH_SIGN_PASSWORD=<pfx password>
  # Local/dev builds: a self-signed code-signing cert is generated once into
  # apps/desktop/.cache/codesign (never committed). It makes the binaries
  # signed and tamper-evident, but SmartScreen still shows "Unknown publisher"
  # until the certificate is trusted / has reputation.
  $pfx = $env:OFFLINEMESH_SIGN_PFX
  $pwdPlain = $env:OFFLINEMESH_SIGN_PASSWORD
  if (-not [string]::IsNullOrWhiteSpace($pfx)) {
    if ($null -eq $pwdPlain) { $pwdPlain = "" }
    return @{ Pfx = $pfx; Password = $pwdPlain; IsDev = $false }
  }
  $signDir = Join-Path $cacheDir "codesign"
  New-Item -ItemType Directory -Force -Path $signDir | Out-Null
  $pfx = Join-Path $signDir "offlinemesh-dev.pfx"
  $pwdPlain = "offlinemesh-dev"
  if (-not (Test-Path $pfx)) {
    Write-Step "Generating self-signed code-signing certificate (dev)"
    try {
      $newCert = New-SelfSignedCertificate -Type CodeSigningCert -Subject "CN=OfflineMesh Dev Code Signing" `
        -FriendlyName "OfflineMesh Dev Code Signing" -CertStoreLocation "Cert:\CurrentUser\My" `
        -KeyUsage DigitalSignature -KeyLength 2048 -KeyAlgorithm RSA -HashAlgorithm SHA256 `
        -NotAfter (Get-Date).AddYears(3)
      $secure = ConvertTo-SecureString -String $pwdPlain -Force -AsPlainText
      Export-PfxCertificate -Cert $newCert -FilePath $pfx -Password $secure | Out-Null
      Export-Certificate -Cert $newCert -FilePath (Join-Path $signDir "offlinemesh-dev.cer") -Type CERT | Out-Null
    } catch {
      Write-Host "WARN: could not generate dev signing certificate: $($_.Exception.Message)" -ForegroundColor Yellow
    }
  }
  return @{ Pfx = $pfx; Password = $pwdPlain; IsDev = $true }
}

function Invoke-CodeSign([string]$FilePath, [string]$SignToolPath, [hashtable]$CertInfo) {
  if (-not $SignToolPath) {
    Write-Host "WARN: signtool.exe not found --- skipping code signing for $(Split-Path $FilePath -Leaf)" -ForegroundColor Yellow
    return
  }
  if (-not $CertInfo -or -not (Test-Path $CertInfo.Pfx)) {
    Write-Host "WARN: signing certificate not found --- skipping code signing for $(Split-Path $FilePath -Leaf)" -ForegroundColor Yellow
    return
  }
  $baseArgs = @("sign", "/fd", "SHA256", "/f", $CertInfo.Pfx)
  if (-not [string]::IsNullOrEmpty($CertInfo.Password)) {
    $baseArgs += @("/p", $CertInfo.Password)
  }
  $baseArgs += @("/d", "OfflineMesh")
  $timestamped = $baseArgs + @("/tr", "http://timestamp.digicert.com", "/td", "SHA256", $FilePath)
  $code = Invoke-Native $SignToolPath $timestamped $desktopDir
  if ($code -ne 0) {
    Write-Host "Timestamped signing failed (exit $code) --- retrying without timestamp (offline build)." -ForegroundColor Yellow
    $code = Invoke-Native $SignToolPath ($baseArgs + @($FilePath)) $desktopDir
  }
  if ($code -ne 0) {
    Write-Host "WARN: code signing failed for $(Split-Path $FilePath -Leaf) (exit $code)" -ForegroundColor Yellow
    return
  }
  try {
    $sig = Get-AuthenticodeSignature -FilePath $FilePath
    $subject = if ($sig.SignerCertificate) { $sig.SignerCertificate.Subject } else { "(no certificate)" }
    Write-Host ("Signed {0} --- {1} [{2}]" -f (Split-Path $FilePath -Leaf), $subject, $sig.Status)
  } catch {
    Write-Host "Signed $(Split-Path $FilePath -Leaf)"
  }
}

New-Item -ItemType Directory -Force -Path $cacheDir | Out-Null
New-Item -ItemType Directory -Force -Path $releaseDir | Out-Null

# 1. Build the React/TypeScript web IDE.
if (-not $SkipWebBuild) {
  Write-Step "Building @offlinemesh/web"
  $webExit = Invoke-Native "pnpm" @("--filter", "@offlinemesh/web", "build") $repoRoot
  if ($webExit -ne 0) { Fail "Web build failed (exit $webExit)." }
}

$webDist = Join-Path $repoRoot "apps\web\dist"
if (-not (Test-Path (Join-Path $webDist "index.html"))) {
  Fail "Missing $webDist\index.html. Run without -SkipWebBuild first."
}

# 2. Locate the .NET Framework C# compiler (ships with Windows).
$csc = Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (-not (Test-Path $csc)) {
  Fail "csc.exe was not found at $csc. Install .NET Framework 4.8 or run on Windows 10/11."
}
$frameworkDir = Split-Path $csc -Parent

# 3. Ensure the WebView2 SDK is cached locally.
$sdkDir = Join-Path $cacheDir "webview2"
$coreDll = Join-Path $sdkDir "lib\net462\Microsoft.Web.WebView2.Core.dll"
$winFormsDll = Join-Path $sdkDir "lib\net462\Microsoft.Web.WebView2.WinForms.dll"
$loaderDll = Join-Path $sdkDir "runtimes\win-x64\native\WebView2Loader.dll"
if (-not ((Test-Path $coreDll) -and (Test-Path $winFormsDll) -and (Test-Path $loaderDll))) {
  Write-Step "Downloading Microsoft.Web.WebView2 SDK"
  $zipPath = Join-Path $cacheDir "webview2-sdk.zip"
  try {
    Invoke-WebRequest -Uri "https://www.nuget.org/api/v2/package/Microsoft.Web.WebView2" -OutFile $zipPath -UseBasicParsing
  } catch {
    Fail "Could not download the WebView2 SDK: $($_.Exception.Message)"
  }
  if (Test-Path $sdkDir) { Remove-Item -Recurse -Force $sdkDir }
  Expand-Archive -Path $zipPath -DestinationPath $sdkDir -Force
}
if (-not ((Test-Path $coreDll) -and (Test-Path $winFormsDll) -and (Test-Path $loaderDll))) {
  Fail "WebView2 SDK extraction is incomplete in $sdkDir."
}

# 4. Ensure the WebView2 Evergreen bootstrapper is cached for the installer.
$bootstrapper = Join-Path $cacheDir "MicrosoftEdgeWebView2Setup.exe"
if (-not (Test-Path $bootstrapper)) {
  Write-Step "Downloading Microsoft Edge WebView2 bootstrapper"
  try {
    Invoke-WebRequest -Uri "https://go.microsoft.com/fwlink/p/?LinkId=2124703" -OutFile $bootstrapper -UseBasicParsing
  } catch {
    Fail "Could not download the WebView2 bootstrapper: $($_.Exception.Message)"
  }
}

# 5. Stage the portable app directory.
Write-Step "Staging portable app in $appDir"
if (Test-Path $appDir) { Remove-Item -Recurse -Force $appDir }
New-Item -ItemType Directory -Force -Path $appDir | Out-Null
$wwwDir = Join-Path $appDir "www"
New-Item -ItemType Directory -Force -Path $wwwDir | Out-Null
Copy-Item -Path (Join-Path $webDist "*") -Destination $wwwDir -Recurse -Force
$toolsDir = Join-Path $appDir "tools"
New-Item -ItemType Directory -Force -Path $toolsDir | Out-Null

# Bundle esbuild so TypeScript / TSX / JSX files compile & run offline.
$esbuildExe = $null
$esbuildStore = Join-Path $repoRoot "node_modules\.pnpm"
if (Test-Path $esbuildStore) {
  $esbuildExe = Get-ChildItem -Path $esbuildStore -Directory -Filter "@esbuild+win32-x64@*" -ErrorAction SilentlyContinue |
    Sort-Object Name -Descending |
    ForEach-Object { Join-Path $_.FullName "node_modules\@esbuild\win32-x64\esbuild.exe" } |
    Where-Object { Test-Path $_ } |
    Select-Object -First 1
}
if ($esbuildExe) {
  Copy-Item -Path $esbuildExe -Destination (Join-Path $toolsDir "esbuild.exe") -Force
} else {
  Write-Host "WARN: esbuild.exe was not found in node_modules; TSX/JSX will use tsx/npx fallback." -ForegroundColor Yellow
}

Copy-Item -Path $coreDll -Destination $appDir -Force
Copy-Item -Path $winFormsDll -Destination $appDir -Force
Copy-Item -Path $loaderDll -Destination $appDir -Force

# 6. Compile the C# WebView2 desktop shell.
Write-Step "Compiling OfflineMesh.exe"
$refs = @(
  (Join-Path $frameworkDir "System.dll"),
  (Join-Path $frameworkDir "System.Core.dll"),
  (Join-Path $frameworkDir "System.Drawing.dll"),
  (Join-Path $frameworkDir "System.Windows.Forms.dll"),
  (Join-Path $frameworkDir "System.Web.Extensions.dll"),
  $coreDll,
  $winFormsDll
)
$cscArgs = @(
  "/nologo",
  "/target:winexe",
  "/platform:x64",
  "/optimize+",
  "/out:$exePath",
  "/win32icon:$iconPath",
  "/win32manifest:$manifestPath"
)
foreach ($ref in $refs) { $cscArgs += "/r:$ref" }
$sources = Get-ChildItem -Path $sourceDir -Filter "*.cs" | ForEach-Object { $_.FullName }
$cscArgs += $sources

$compileExit = Invoke-Native $csc $cscArgs $desktopDir
if ($compileExit -ne 0) { Fail "C# compilation failed (exit $compileExit)." }
if (-not (Test-Path $exePath)) { Fail "Compilation finished without producing $exePath." }

# 6b. Code-sign the desktop shell before it is packaged into the portable ZIP
# and installer. Uses a real cert from OFFLINEMESH_SIGN_PFX or a local
# self-signed dev cert (see Get-CodeSignCertificate).
Write-Step "Signing OfflineMesh.exe"
$signTool = Find-SignTool
$signCert = Get-CodeSignCertificate
Invoke-CodeSign $exePath $signTool $signCert

# 7. Package a portable ZIP (no installation required).
$portableZip = Join-Path $releaseDir ("OfflineMesh-Portable-{0}.zip" -f $Version)
Write-Step "Creating portable archive"
if (Test-Path $portableZip) { Remove-Item -Force $portableZip }
Compress-Archive -Path (Join-Path $appDir "*") -DestinationPath $portableZip -CompressionLevel Optimal

if ($SkipInstaller) {
  Write-Step "Done (installer skipped)"
  Get-Item $exePath, $portableZip | Select-Object FullName, Length | Format-Table -AutoSize
  exit 0
}

# 8. Build the Inno Setup installer.
$isccCandidates = @(
  (Join-Path $env:LOCALAPPDATA "Programs\Inno Setup 6\ISCC.exe"),
  (Join-Path ${env:ProgramFiles(x86)} "Inno Setup 6\ISCC.exe"),
  (Join-Path $env:ProgramFiles "Inno Setup 6\ISCC.exe")
)
$iscc = $null
foreach ($candidate in $isccCandidates) {
  if (Test-Path $candidate) { $iscc = $candidate; break }
}
if (-not $iscc) {
  $cmd = Get-Command iscc.exe -ErrorAction SilentlyContinue
  if ($cmd) { $iscc = $cmd.Source }
}
if (-not $iscc) {
  Fail "Inno Setup 6 (ISCC.exe) was not found. Install it with: winget install --id JRSoftware.InnoSetup -e --scope user"
}

Write-Step "Building Inno Setup installer"
$issPath = Join-Path $desktopDir "installer\OfflineMesh.iss"
$isccExit = Invoke-Native $iscc @("/Qp", "/DAppVersion=$Version", $issPath) $desktopDir
if ($isccExit -ne 0) { Fail "Inno Setup compilation failed (exit $isccExit)." }

$installerPath = Join-Path $releaseDir ("OfflineMesh-Setup-{0}.exe" -f $Version)
if (-not (Test-Path $installerPath)) { Fail "Installer was not created at $installerPath." }

# 9. Code-sign the final installer.
Write-Step "Signing OfflineMesh-Setup-$Version.exe"
Invoke-CodeSign $installerPath $signTool $signCert

Write-Step "Build complete"
Get-Item $exePath, $portableZip, $installerPath | Select-Object FullName, @{Name = "SizeMB"; Expression = { [math]::Round($_.Length / 1MB, 2) } } | Format-Table -AutoSize
