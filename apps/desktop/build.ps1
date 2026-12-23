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

Write-Step "Build complete"
Get-Item $exePath, $portableZip, $installerPath | Select-Object FullName, @{Name = "SizeMB"; Expression = { [math]::Round($_.Length / 1MB, 2) } } | Format-Table -AutoSize
