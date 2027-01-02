param([string]$Business = (Get-Location).Path, [string]$Companion = "$env:TEMP\opelia-native-canary-companion")
$env:APERTURE_BUSINESS = $Business
$env:APERTURE_COMPANION = $Companion
$env:APERTURE_SESSION = "opelia-canary-demo"
$env:APERTURE_HOOK_EVENT = "PreCompact"
('{"hook":"PreCompact","session_id":"opelia-canary-demo","prompt":"before compression"}' | node (Join-Path $PSScriptRoot "..\hooks\opelia-native-canary.mjs"))
$env:APERTURE_HOOK_EVENT = "SessionStart"
node (Join-Path $PSScriptRoot "..\hooks\opelia-native-canary.mjs")
