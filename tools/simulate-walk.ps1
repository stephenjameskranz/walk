# Simulates a one-hour loop walk against a running API, posting points exactly
# the way the Overland iPhone app does. For testing only.
#
#   .\simulate-walk.ps1 -Api http://localhost:8787 -AdminToken <token>
param(
  [string]$Api = 'http://localhost:8787',
  [Parameter(Mandatory = $true)][string]$AdminToken,
  [double]$Lat = 21.2700,
  [double]$Lon = -157.8200
)
$ErrorActionPreference = 'Stop'
$auth = @{ Authorization = "Bearer $AdminToken" }
function Invoke-Api($method, $path, $body) {
  $params = @{ Method = $method; Uri = "$Api$path"; Headers = $auth; ContentType = 'application/json' }
  if ($body) { $params.Body = ($body | ConvertTo-Json -Depth 6 -Compress) }
  Invoke-RestMethod @params
}

# A leader with a phone token, and a friend.
$people = (Invoke-Api GET '/api/admin/people').people
$owner = $people | Where-Object { $_.owner } | Select-Object -First 1
if (-not $owner) { $owner = Invoke-Api POST '/api/admin/people' @{ name = 'Test Leader'; owner = $true } }

# Start a walk and pretend it began an hour ago. Uses the server's clock, not
# this computer's, so a wrong PC clock can't push the points into the future.
$serverDate = (Invoke-WebRequest "$Api/api/live" -UseBasicParsing).Headers['Date']
$nowMs = if ($serverDate) { [DateTimeOffset]::Parse($serverDate).ToUnixTimeMilliseconds() } else { [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }
$startMs = $nowMs - 3600 * 1000
$walk = Invoke-Api POST '/api/admin/walks' @{ title = 'Test loop around the park'; notes = 'Simulated walk.' }
Invoke-Api PATCH "/api/admin/walks/$($walk.id)" @{ started_at = $startMs } | Out-Null
Write-Host "Started walk $($walk.id)"

# 360 points, one every 10 s, around a ~1.8 km circle (about 1.1 miles in an hour).
$n = 360; $radius = 0.0026
$features = for ($i = 0; $i -lt $n; $i++) {
  $a = 2 * [Math]::PI * $i / ($n - 1)
  $jitter = (Get-Random -Minimum -30 -Maximum 30) / 1000000
  # Overland style timestamp: 2026-12-12T08:00:00-1000
  $ts = [DateTimeOffset]::FromUnixTimeMilliseconds($startMs + $i * 10000).ToOffset([TimeSpan]::FromHours(-10)).ToString("yyyy-MM-ddTHH:mm:ss") + '-1000'
  @{ type = 'Feature'
     geometry = @{ type = 'Point'; coordinates = @(($Lon + $radius * [Math]::Sin($a) + $jitter), ($Lat + $radius * (1 - [Math]::Cos($a)) * 0.95 + $jitter)) }
     properties = @{ timestamp = $ts; horizontal_accuracy = 8; altitude = 5; speed = 1.4; device_id = 'sim' } }
}

# Overland sends batches; do the same, and check it answers {"result":"ok"}.
for ($i = 0; $i -lt $n; $i += 100) {
  $batch = @{ locations = @($features[$i..([Math]::Min($i + 99, $n - 1))]) } | ConvertTo-Json -Depth 6 -Compress
  $r = Invoke-RestMethod -Method POST -Uri "$Api/api/ingest?token=$($owner.token)" -ContentType 'application/json' -Body $batch
  if ($r.result -ne 'ok') { throw "ingest did not answer ok: $($r | ConvertTo-Json)" }
}
Write-Host "Posted $n points"

# A friend joins after 15 min and leaves after 40; two moments along the way.
$j = Invoke-Api POST "/api/admin/walks/$($walk.id)/participants" @{ name = 'Test Friend'; ts = $startMs + 15 * 60000; lat = $Lat + 0.0026; lon = $Lon + 0.0026 }
Invoke-Api POST "/api/admin/participants/$($j.id)/leave" @{ ts = $startMs + 40 * 60000; lat = $Lat + 0.0049; lon = $Lon } | Out-Null
Invoke-Api POST "/api/admin/walks/$($walk.id)/events" @{ title = 'Sat with a stranger on a bench'; notes = 'Talked for twenty minutes.'; ts = $startMs + 25 * 60000; lat = $Lat + 0.0045; lon = $Lon + 0.0012 } | Out-Null
Invoke-Api POST "/api/admin/walks/$($walk.id)/events" @{ title = 'Handed out peace cards'; ts = $startMs + 50 * 60000 } | Out-Null

$d = Invoke-Api GET "/api/admin/walks/$($walk.id)"
Write-Host ("Live: {0:N2} miles, {1} moving min, {2} walkers, {3} moments" -f ($d.walk.distance_m / 1609.344), [int]($d.walk.moving_s / 60), $d.participants.Count, $d.events.Count)
Write-Host "Walk id: $($walk.id)"
