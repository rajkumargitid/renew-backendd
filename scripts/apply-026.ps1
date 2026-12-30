<#
.SYNOPSIS
Safely backs up the local 'aminoweb' database, verifies schema state, and applies migration 026.

.DESCRIPTION
What this script does:
- Validates preflight checks (backend folder, MySQL80 service, MySQL CLI tools, backup directory, migration 026 file, target DB guard).
- Prompts interactively for MySQL admin username and password (SecureString).
- Takes a pre-migration mysqldump backup to D:\AminoWeb-backups and verifies it.
- Runs npm run db:verify and confirms only 026_seller_ratings_and_reviews.sql is pending.
- Requires typing APPLY before running npm run migrate.
- Verifies post-migration db:verify and MySQL object counts (4 tables, 2 columns, 2 triggers).

What this script never does:
- Never prints, logs, or stores passwords or secrets, and never uses Start-Transcript.
- Never passes passwords on the command line (uses a restricted temporary option file deleted in finally).
- Never retries automatically on failure or targets any database other than local 'aminoweb'.
#>

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$TargetDb = 'aminoweb'
$MigrationFile = '026_seller_ratings_and_reviews.sql'
$MigrationPath = Join-Path (Get-Location).Path "database\migrations\$MigrationFile"
$BackupDir = 'D:\AminoWeb-backups'
$DefaultMysqlBin = 'C:\Program Files\MySQL\MySQL Server 8.0\bin'
$Timestamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$BackupPath = Join-Path $BackupDir "aminoweb-before-026-$Timestamp.sql"
$RollbackHint = '.\scripts\rollback-026.ps1 -ConfirmDrop'

$TempOptFile = $null
$Bstr = [IntPtr]::Zero
$PlainPass = $null
$BackupTaken = $false

function Write-Step {
    param([string]$Message)
    Write-Host "[apply-026] $Message"
}

function Invoke-DbVerify {
    $prevPref = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $rawLines = & npm run db:verify 2>&1 | ForEach-Object { $_.ToString() }
        $exitCode = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevPref
    }

    $jsonObjects = @()
    $buffer = @()
    $depth = 0
    foreach ($line in $rawLines) {
        $trimmed = $line.Trim()
        if ($depth -eq 0) {
            if ($trimmed.StartsWith('{')) {
                $buffer = @($line)
                $depth = ([regex]::Matches($line, '\{')).Count - ([regex]::Matches($line, '\}')).Count
                if ($depth -le 0) {
                    $jsonObjects += (($buffer -join "`n") | ConvertFrom-Json)
                    $buffer = @()
                    $depth = 0
                }
            }
        } else {
            $buffer += $line
            $depth += ([regex]::Matches($line, '\{')).Count - ([regex]::Matches($line, '\}')).Count
            if ($depth -le 0) {
                $jsonObjects += (($buffer -join "`n") | ConvertFrom-Json)
                $buffer = @()
                $depth = 0
            }
        }
    }

    $failureReport = $jsonObjects | Where-Object { $_.PSObject.Properties['schemaReady'] -and $_.schemaReady -eq $false } | Select-Object -First 1
    $summaryReport = $jsonObjects | Where-Object { $_.PSObject.Properties['sellerReviewSchemaReady'] } | Select-Object -Last 1

    return @{
        ExitCode = $exitCode
        Failure = $failureReport
        Summary = $summaryReport
        RawText = ($rawLines -join "`n")
    }
}

function New-TempMysqlOptionFile {
    param(
        [string]$User,
        [string]$Password
    )
    $fileName = "aminoweb-my-$PID-$([guid]::NewGuid().ToString('N')).cnf"
    $path = Join-Path $env:TEMP $fileName
    $escapedPass = $Password.Replace('\', '\\').Replace('"', '\"')
    $escapedUser = $User.Replace('\', '\\').Replace('"', '\"')
    $content = @(
        '[client]'
        "user=`"$escapedUser`""
        "password=`"$escapedPass`""
        'host=127.0.0.1'
        'port=3306'
    ) -join "`r`n"

    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($path, $content, $utf8NoBom)

    $acl = New-Object System.Security.AccessControl.FileSecurity
    $acl.SetAccessRuleProtection($true, $false)
    $currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($currentUser, 'FullControl', 'Allow')
    $acl.SetAccessRule($rule)
    Set-Acl -Path $path -AclObject $acl
    return $path
}

try {
    Write-Step 'Step 1/7: Running preflight checks...'

    if (-not (Test-Path '.\package.json') -or -not (Test-Path '.\src\db\migrate.js')) {
        throw 'Please run this script from the backend folder (D:\Ecommerce\AminoWeb-Backup\backend).'
    }
    if (-not (Test-Path $MigrationPath)) {
        throw "Migration file not found: $MigrationPath"
    }
    if (-not (Test-Path $BackupDir)) {
        throw "Backup directory does not exist: $BackupDir"
    }

    foreach ($envVarName in @('DB_NAME', 'TEST_DB_NAME')) {
        $val = [Environment]::GetEnvironmentVariable($envVarName)
        if (-not [string]::IsNullOrWhiteSpace($val) -and $val.Trim() -ne $TargetDb) {
            throw "Refusing to continue: environment variable $envVarName is set to '$val' (must be empty or '$TargetDb')."
        }
    }

    $svc = Get-Service -Name 'MySQL80' -ErrorAction SilentlyContinue
    if (-not $svc -or $svc.Status -ne 'Running') {
        throw 'MySQL80 service is not running.'
    }

    if (-not (Get-Command 'mysql.exe' -ErrorAction SilentlyContinue) -or -not (Get-Command 'mysqldump.exe' -ErrorAction SilentlyContinue)) {
        if (Test-Path $DefaultMysqlBin) {
            $env:PATH = "$DefaultMysqlBin;$env:PATH"
        }
    }
    $mysqlCmd = Get-Command 'mysql.exe' -ErrorAction SilentlyContinue
    $mysqldumpCmd = Get-Command 'mysqldump.exe' -ErrorAction SilentlyContinue
    if (-not $mysqlCmd -or -not $mysqldumpCmd) {
        throw "mysql.exe or mysqldump.exe not found in PATH or $DefaultMysqlBin."
    }
    Write-Step 'Preflight checks PASSED.'

    Write-Step 'Step 2/7: Reading MySQL admin credentials...'
    $AdminUser = Read-Host 'Enter MySQL admin username'
    if ([string]::IsNullOrWhiteSpace($AdminUser)) {
        throw 'MySQL admin username cannot be empty.'
    }
    $SecurePass = Read-Host 'Enter MySQL admin password' -AsSecureString
    $Bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($SecurePass)
    $PlainPass = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($Bstr)
    if ([string]::IsNullOrEmpty($PlainPass)) {
        throw 'MySQL admin password cannot be empty.'
    }

    $TempOptFile = New-TempMysqlOptionFile -User $AdminUser -Password $PlainPass

    Write-Step "Step 3/7: Taking backup to $BackupPath..."
    & $mysqldumpCmd.Source "--defaults-extra-file=$TempOptFile" --single-transaction --routines --triggers "--result-file=$BackupPath" $TargetDb
    if ($LASTEXITCODE -ne 0) {
        throw "mysqldump failed with exit code $LASTEXITCODE."
    }
    if (-not (Test-Path $BackupPath)) {
        throw "Backup file was not created: $BackupPath"
    }
    $backupSize = (Get-Item $BackupPath).Length
    if ($backupSize -lt 1024) {
        throw "Backup file is unexpectedly small ($backupSize bytes): $BackupPath"
    }
    $tailText = (Get-Content -Path $BackupPath -Tail 5) -join "`n"
    if ($tailText -notmatch 'Dump completed') {
        throw "Backup verification failed: 'Dump completed' marker missing in $BackupPath"
    }
    $BackupTaken = $true
    Write-Step "Backup verified ($backupSize bytes)."

    Write-Step 'Step 4/7: Checking pre-migration schema state via npm run db:verify...'
    $preVerify = Invoke-DbVerify
    if ($null -eq $preVerify.Failure) {
        throw 'Expected migration 026 to be pending, but db:verify reported no missing migrations.'
    }
    $missingMigs = @($preVerify.Failure.missingMigrations)
    $otherMissingTables = @($preVerify.Failure.missingTables)
    $checksumMismatches = @($preVerify.Failure.checksumMismatches)
    if ($checksumMismatches.Count -gt 0) {
        throw "Aborting: checksum mismatches detected: $($checksumMismatches -join ', ')"
    }
    if ($otherMissingTables.Count -gt 0) {
        throw "Aborting: unexpected missing base tables: $($otherMissingTables -join ', ')"
    }
    if ($missingMigs.Count -ne 1 -or $missingMigs[0] -ne $MigrationFile) {
        throw "Aborting: expected ONLY '$MigrationFile' missing, but found: $($missingMigs -join ', ')"
    }
    Write-Step "Pre-migration check PASSED: only $MigrationFile is pending."

    Write-Step 'Step 5/7: Confirmation required.'
    $confirm = Read-Host "Type APPLY to execute migration $MigrationFile on local '$TargetDb'"
    if ($confirm -ne 'APPLY') {
        Write-Step 'Aborted by user (did not type APPLY).'
        exit 0
    }

    Write-Step "Step 6/7: Running npm run migrate..."
    $env:MIGRATION_DB_USER = $AdminUser
    $env:MIGRATION_DB_PASSWORD = $PlainPass
    try {
        & npm run migrate
        if ($LASTEXITCODE -ne 0) {
            throw "npm run migrate failed with exit code $LASTEXITCODE."
        }
    } finally {
        Remove-Item Env:MIGRATION_DB_USER -ErrorAction SilentlyContinue
        Remove-Item Env:MIGRATION_DB_PASSWORD -ErrorAction SilentlyContinue
    }

    Write-Step 'Step 7/7: Verifying post-migration schema...'
    $postVerify = Invoke-DbVerify
    $postOk = ($postVerify.ExitCode -eq 0) -and ($null -eq $postVerify.Failure) -and ($null -ne $postVerify.Summary) -and ($postVerify.Summary.sellerReviewSchemaReady -eq $true)

    $countSql = @"
SELECT CONCAT(
  'tables=', (SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('seller_reviews','seller_review_responses','seller_review_reports','seller_review_moderation_events')),
  ',columns=', (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'seller_profiles' AND COLUMN_NAME IN ('rating_avg','rating_count')),
  ',triggers=', (SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND TRIGGER_NAME IN ('trg_srme_immutable_update','trg_srme_immutable_delete'))
) AS counts;
"@
    $mysqlCounts = (& $mysqlCmd.Source "--defaults-extra-file=$TempOptFile" --batch --skip-column-names -e $countSql $TargetDb) -join ''
    if ($LASTEXITCODE -ne 0) {
        throw "Post-migration MySQL count check failed with exit code $LASTEXITCODE."
    }

    Write-Step "MySQL object counts: $mysqlCounts"
    if ($postOk -and $mysqlCounts -eq 'tables=4,columns=2,triggers=2') {
        Write-Step 'PASS: Migration 026 applied and verified successfully.'
    } else {
        throw "FAIL: Post-migration verification did not meet all criteria (dbVerifyExit=$($postVerify.ExitCode), counts=$mysqlCounts)."
    }
} catch {
    Write-Host "[apply-026] ERROR: $($_.Exception.Message)" -ForegroundColor Red
    if ($BackupTaken) {
        Write-Host "[apply-026] Backup path: $BackupPath"
        Write-Host "[apply-026] Rollback command: $RollbackHint"
    }
    exit 1
} finally {
    Remove-Item Env:MIGRATION_DB_USER -ErrorAction SilentlyContinue
    Remove-Item Env:MIGRATION_DB_PASSWORD -ErrorAction SilentlyContinue
    $PlainPass = $null
    if ($Bstr -ne [IntPtr]::Zero) {
        [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($Bstr)
        $Bstr = [IntPtr]::Zero
    }
    if ($TempOptFile -and (Test-Path $TempOptFile)) {
        Remove-Item -Path $TempOptFile -Force -ErrorAction SilentlyContinue
    }
}
