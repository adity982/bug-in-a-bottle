# Saves the CreateOS key you just copied into .env, without displaying it.
$key = "$(Get-Clipboard -Raw)".Trim()
if ($key -notmatch '^[A-Za-z0-9._\-]{16,512}$') {
  Write-Host "The clipboard does not look like an API key. Copy the key, then run this again."
  exit 1
}
[IO.File]::WriteAllText((Join-Path $PSScriptRoot '.env'), "CREATEOS_SANDBOX_API_KEY=$key`n")
Set-Clipboard -Value ' '
Write-Host "Key saved to .env and removed from the clipboard."
