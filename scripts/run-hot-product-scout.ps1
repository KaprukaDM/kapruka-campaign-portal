$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $repo

$prompt = @'
Scout for unusual, useful or giftable products for Kapruka in Sri Lanka. Use scripts/hot-product-scan.mjs as the existing Daraz scanner. Run the scanner once with MAX_EVALS=12 and KEYWORDS_PER_RUN=5 if OPENAI_API_KEY is available in the environment. Its results go to the existing board and require human approval before becoming Hot. Never approve products yourself. If the scoring key is missing, run the scanner with --no-ai and present a shortlist with verified product links, prices and why each is worth reviewing. Report blockers or partial results honestly. Do not modify code, change configuration, or commit anything.
'@
# Let Codex select its default model instead of inheriting a user model override.
& codex exec --ignore-user-config --sandbox workspace-write $prompt
if ($LASTEXITCODE -ne 0) {
    Write-Warning "Codex exited with code $LASTEXITCODE. Check the terminal output above."
}
