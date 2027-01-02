$ErrorActionPreference = "Stop"
$env:FREEHAND_HOME = Join-Path $PWD ".freehand-demo"
foreach ($event in @("on_session_start", "status_line", "on_session_end")) {
  @{ event = $event; session = "demo"; cwd = "$PWD" } | ConvertTo-Json -Compress | node hooks/freehand-adapter.mjs
}
