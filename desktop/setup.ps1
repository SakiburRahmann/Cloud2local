param(
  [switch]$Build,
  [switch]$SkipRun
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

function Write-Step([string]$msg) {
  Write-Host "`n==> $msg" -ForegroundColor Cyan
}

function Test-Cmd([string]$name) {
  return [bool](Get-Command $name -ErrorAction SilentlyContinue)
}

function Refresh-Path {
  $machine = [System.Environment]::GetEnvironmentVariable("Path", "Machine")
  $user = [System.Environment]::GetEnvironmentVariable("Path", "User")
  $env:Path = "$machine;$user"
  $cargoBin = Join-Path $env:USERPROFILE ".cargo\bin"
  if ((Test-Path $cargoBin) -and ($env:Path -notlike "*$cargoBin*")) {
    $env:Path = "$cargoBin;$env:Path"
  }
}

function Install-WithWinget([string]$id, [string]$label, [string[]]$extraArgs = @()) {
  if (-not (Test-Cmd "winget")) {
    throw "winget is not available on this Windows machine. Please install $label manually, then re-run setup.ps1."
  }
  Write-Host "Installing $label ($id)..." -ForegroundColor Yellow
  $argsList = @("install", "--id", $id, "-e", "--source", "winget", "--accept-package-agreements", "--accept-source-agreements") + $extraArgs
  & winget @argsList
  if ($LASTEXITCODE -ne 0) {
    Write-Host "Note: winget exited with code $LASTEXITCODE for $label (it may already be installed or require a reboot)." -ForegroundColor DarkYellow
  }
  Refresh-Path
}

function Test-VcTools {
  $vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
  if (-not (Test-Path $vswhere)) { return $false }
  $path = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
  return -not [string]::IsNullOrWhiteSpace($path)
}

function Test-WebView2 {
  $keys = @(
    "HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}",
    "HKCU:\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
  )
  foreach ($k in $keys) {
    if (Test-Path $k) {
      $pv = (Get-ItemProperty -Path $k -ErrorAction SilentlyContinue).pv
      if ($pv -and $pv -ne "0.0.0.0") { return $true }
    }
  }
  return $false
}

function Ensure-PlaceholderIcon([string]$rootDir) {
  $icoPath = Join-Path $rootDir "src-tauri\icons\icon.ico"
  if (Test-Path $icoPath) { return }

  Write-Step "Generating default Deskline app icons"
  Add-Type -AssemblyName System.Drawing
  $pngPath = Join-Path $rootDir "src-tauri\app-icon.png"
  $bmp = New-Object System.Drawing.Bitmap 512, 512
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.Clear([System.Drawing.Color]::FromArgb(255, 37, 99, 235))
  $pen = New-Object System.Drawing.Pen ([System.Drawing.Color]::White), 36
  $g.DrawRectangle($pen, 116, 136, 280, 200)
  $g.DrawLine($pen, 176, 376, 336, 376)
  $pen.Dispose()
  $g.Dispose()
  $bmp.Save($pngPath, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()

  Push-Location $rootDir
  try {
    & npx tauri icon $pngPath
  } finally {
    Pop-Location
    Remove-Item $pngPath -ErrorAction SilentlyContinue
  }
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $scriptDir
Refresh-Path

Write-Step "Checking Node.js"
if (-not (Test-Cmd "node") -or -not (Test-Cmd "npm")) {
  Install-WithWinget "OpenJS.NodeJS.LTS" "Node.js LTS"
}
Write-Host "Node: $(node -v)" -ForegroundColor Green

Write-Step "Checking Rust toolchain (rustup / cargo)"
if (-not (Test-Cmd "cargo")) {
  if (Test-Cmd "winget") {
    Install-WithWinget "Rustlang.Rustup" "Rustup"
  } else {
    $rustupExe = Join-Path $env:TEMP "rustup-init.exe"
    Write-Host "Downloading rustup-init.exe..." -ForegroundColor Yellow
    Invoke-WebRequest -Uri "https://win.rustup.rs/x86_64" -OutFile $rustupExe -UseBasicParsing
    & $rustupExe -y --default-toolchain stable
    Remove-Item $rustupExe -ErrorAction SilentlyContinue
    Refresh-Path
  }
}
if (Test-Cmd "rustup") {
  & rustup default stable | Out-Null
}
Write-Host "Cargo: $(cargo --version)" -ForegroundColor Green

Write-Step "Checking Microsoft C++ Build Tools"
if (-not (Test-VcTools)) {
  Install-WithWinget "Microsoft.VisualStudio.2022.BuildTools" "Visual Studio 2022 C++ Build Tools" @(
    "--override",
    "--wait --norestart --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
  )
} else {
  Write-Host "Microsoft C++ Build Tools detected." -ForegroundColor Green
}

Write-Step "Checking WebView2 Runtime"
if (-not (Test-WebView2)) {
  Install-WithWinget "Microsoft.EdgeWebView2Runtime" "Microsoft Edge WebView2 Runtime"
} else {
  Write-Host "WebView2 Runtime detected." -ForegroundColor Green
}

Write-Step "Installing npm dependencies"
& npm install
if ($LASTEXITCODE -ne 0) { throw "npm install failed." }

Ensure-PlaceholderIcon $scriptDir

if ($SkipRun) {
  Write-Step "Setup complete! Run 'npm run dev' or 'npm run build' in $scriptDir."
  exit 0
}

if ($Build) {
  Write-Step "Building native Deskline Desktop installer (.msi / .exe)"
  & npm run build
} else {
  Write-Step "Launching Deskline Desktop Host"
  & npm run dev
}
