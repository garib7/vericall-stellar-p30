$ErrorActionPreference = "Stop"
$rawUrl = if ($env:ORBIT_URL) { $env:ORBIT_URL.TrimEnd("/") } else { "https://orbit-escrow-stellar.vercel.app" }
$uri = [Uri]$rawUrl
if ($uri.Scheme -ne "http" -and $uri.Scheme -ne "https") {
  throw "ORBIT_URL must use http:// or https:// scheme (got: $rawUrl)"
}
$baseUrl = $uri.GetLeftPart([UriPartial]::Authority)
$logPath = Join-Path $PSScriptRoot "..\e2e.log"
$out = @()
$failures = 0

function Check($label, $condition, $detail) {
  if ($condition) {
    $script:out += "[PASS] $label -> $detail"
  } else {
    $script:out += "[FAIL] $label -> $detail"
    $script:failures += 1
  }
}

# 1. OpenGraph image must return HTTP 200 image/png
try {
  $og = Invoke-WebRequest -UseBasicParsing -Uri "$baseUrl/opengraph-image" -TimeoutSec 20
  Check "GET /opengraph-image" ($og.StatusCode -eq 200 -and $og.Headers["Content-Type"] -match "image/png") "status=$($og.StatusCode) type=$($og.Headers['Content-Type'])"
} catch {
  Check "GET /opengraph-image" $false $_.Exception.Message
}

# 2. x402 manifest & HTTP 402 challenge
try {
  $m = Invoke-RestMethod -Uri "$baseUrl/.well-known/x402" -TimeoutSec 20
  Check "GET /.well-known/x402" ($m.version -eq "2.3.0") "version=$($m.version) contract=$($m.contractId)"
} catch {
  Check "GET /.well-known/x402" $false $_.Exception.Message
}

# 3. Core 5 /api/run scenarios
$cases = @(
  @{ p = "oracle"; f = "none"; expectState = "Released"; expectRej = $false },
  @{ p = "weather"; f = "none"; expectState = "Released"; expectRej = $false },
  @{ p = "oracle"; f = "slow"; expectState = "Refunded"; expectRej = $false },
  @{ p = "weather"; f = "drift"; expectState = "Refunded"; expectRej = $false },
  @{ p = "oracle"; f = "forge"; expectState = "Open"; expectRej = $true }
)
foreach ($c in $cases) {
  try {
    $body = @{ provider = $c.p; fault = $c.f } | ConvertTo-Json -Compress
    $o = Invoke-RestMethod -Method POST -Uri "$baseUrl/api/run" -ContentType "application/json" -Body $body -TimeoutSec 120
    $ok = ($o.state -eq $c.expectState) -and ([bool]$o.rejected -eq $c.expectRej)
    Check "POST /api/run $($c.p)/$($c.f)" $ok "#$($o.escrowId) state=$($o.state) rejected=$($o.rejected) lat=$($o.latencyMs)ms"
    if ($o.steps) {
      foreach ($s in $o.steps) { $out += "    - $($s.step) | $($s.detail) | $($s.tx)" }
    }
  } catch {
    Check "POST /api/run $($c.p)/$($c.f)" $false $_.Exception.Message
  }
}

[IO.File]::WriteAllLines($logPath, $out, [Text.UTF8Encoding]::new($false))
$out
if ($failures -gt 0) {
  Write-Error "E2E finished with $failures failure(s)."
  exit 1
}
exit 0
