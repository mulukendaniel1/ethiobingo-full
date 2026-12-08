# SAFE VERSION. Use this one instead of docs/physical-bingo/record-baseline.ps1.
# Difference: bun install runs with --frozen-lockfile, so it cannot rewrite a tracked lock file.
# Records the Git state and the baseline build/test results BEFORE the physical patch is applied.
# Run from the repository root in PowerShell. It only reads Git state and runs local builds.
# It never contacts production and never prints environment values.
$out = "physical-baseline.txt"
"Baseline recorded $(Get-Date -Format o)" | Set-Content $out

function Record($title, $block) {
  "`n=== $title ===" | Add-Content $out
  try { & $block 2>&1 | Out-String | Add-Content $out } catch { "ERROR: $($_.Exception.Message)" | Add-Content $out }
}

Record "git branch"       { git rev-parse --abbrev-ref HEAD }
Record "git commit"       { git rev-parse HEAD }
Record "git status"       { git status --porcelain=v1 --branch }
Record "untracked ignored env files (names only)" { git ls-files --others --ignored --exclude-standard | Where-Object { $_ -match '(^|/)\.env' } }

Record "adminportal: npm ci"              { Push-Location adminportal; npm ci; "exit=$LASTEXITCODE"; Pop-Location }
Record "adminportal: tsc --noEmit"        { Push-Location adminportal; npx tsc --noEmit; "exit=$LASTEXITCODE"; Pop-Location }
Record "adminportal: npm run build"       { Push-Location adminportal; npm run build; "exit=$LASTEXITCODE"; Pop-Location }
Record "botbackend: bun install"          { Push-Location botbackend; bun install --frozen-lockfile; "exit=$LASTEXITCODE"; Pop-Location }
Record "botbackend: type-check"           { Push-Location botbackend; bun run type-check; "exit=$LASTEXITCODE"; Pop-Location }
Record "botbackend: bun test"             { Push-Location botbackend; bun test --timeout 30000; "exit=$LASTEXITCODE"; Pop-Location }
Record "bingogame: bun install"           { Push-Location bingogame; bun install --frozen-lockfile; "exit=$LASTEXITCODE"; Pop-Location }
Record "bingogame engine: tsc --noEmit"   { Push-Location bingogame; bunx tsc --noEmit -p apps/bingo-game-engine; "exit=$LASTEXITCODE"; Pop-Location }
Record "bingogame frontend: build"        { Push-Location bingogame/apps/bingo-frontend; bun run build; "exit=$LASTEXITCODE"; Pop-Location }

Record "tracked files changed by the baseline run (must be empty)" { git status --porcelain=v1 | Where-Object { $_ -notmatch '^\?\?' } }
Write-Host "Done. Review $out before applying the patch. Do not commit it."
