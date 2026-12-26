# Windows: powershell -File tools/dev.ps1 up|down|status
# Use Device pairing in the desktop app with WebUI address http://127.0.0.1:5181/
param([ValidateSet('up', 'down', 'status')][string]$Action = 'status')

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$web = Join-Path $root 'apps\web'
$vite = Join-Path $root 'node_modules\vite\bin\vite.js'
if (-not (Test-Path -LiteralPath $vite)) {
    $vite = Join-Path $web 'node_modules\vite\bin\vite.js'
}
$state = Join-Path $root 'node_modules\.aiomne-web-dev.json'
$url = 'http://127.0.0.1:5181/'

# Stop only the process started here, even if Windows has recycled its PID.
function Get-AIOmneWebDevServer {
    if (-not (Test-Path -LiteralPath $state)) { return }
    $record = Get-Content -LiteralPath $state -Raw | ConvertFrom-Json
    $proc = Get-Process -Id ([int]$record.id) -ErrorAction SilentlyContinue
    if ($proc -and $proc.ProcessName -eq 'node' -and
        $proc.StartTime.ToUniversalTime().Ticks.ToString() -eq $record.start) {
        $details = Get-CimInstance Win32_Process -Filter "ProcessId=$($proc.Id)"
        if ($details.CommandLine -and $details.CommandLine.Contains('"' + $vite + '"')) {
            return $proc
        }
    }
}

$server = Get-AIOmneWebDevServer
if ($Action -eq 'down') {
    if ($server) {
        Stop-Process -InputObject $server -ErrorAction Stop
        Write-Host "Stopped Web UI (PID $($server.Id))"
    } else { Write-Host 'No managed Web UI process' }
    if (Test-Path -LiteralPath $state) { Remove-Item -LiteralPath $state }
    return
}
if (-not $server -and $Action -eq 'up') {
    if (-not (Test-Path -LiteralPath $vite)) { throw 'Run npm install in the repository root first.' }
    $server = Start-Process -FilePath 'node.exe' -WorkingDirectory $web -WindowStyle Hidden -PassThru -ArgumentList @(
        ('"' + $vite + '"'), '--host', '127.0.0.1', '--port', '5181', '--strictPort'
    )
    $start = $server.StartTime.ToUniversalTime().Ticks.ToString()
    if ($server.WaitForExit(1500)) { throw 'Web UI failed to start. Check port 5181 or run npm run dev:web for details.' }
    @{ id = $server.Id; start = $start } | ConvertTo-Json | Set-Content -LiteralPath $state -Encoding Ascii
}
if ($server) { Write-Host "Web UI (PID $($server.Id)): $url" }
else { Write-Host 'No managed Web UI process' }
