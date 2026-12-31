$ErrorActionPreference = "Continue"
$baseUrl = if ($env:ORBIT_URL) { $env:ORBIT_URL.TrimEnd("/") } else { "https://orbit-escrow-stellar.vercel.app" }
$logPath = Join-Path $PSScriptRoot "..\e2e.log"
$out = @()
$cases = @(@("oracle","none"),@("weather","none"),@("oracle","slow"),@("weather","drift"),@("oracle","forge"))
foreach ($c in $cases) {
  $body = @{ provider = $c[0]; fault = $c[1] } | ConvertTo-Json -Compress
  $tmp = [IO.Path]::GetTempFileName()
  Set-Content -Path $tmp -Value $body -NoNewline
  $j = curl.exe -s -m 150 -X POST "$baseUrl/api/run" -H "content-type: application/json" --data-binary "@$tmp"
  Remove-Item $tmp
  try {
    $o = $j | ConvertFrom-Json
    $out += "$($c[0])/$($c[1]) -> #$($o.escrowId) state=$($o.state) rejected=$($o.rejected) lat=$($o.latencyMs) ok=$($o.ok) delta=$($o.agentDeltaStroops) err=$($o.error)"
    $o.steps | ForEach-Object { $out += "    - $($_.step) | $($_.detail) | $($_.tx)" }
  } catch { $out += "$($c -join '/') PARSE FAIL: $j" }
}
$out | Out-File -Encoding utf8 $logPath
$out
