<#
.SYNOPSIS
Safely rolls back migration 026 on the local 'aminoweb' database when no review data exists.

.DESCRIPTION
What this script does:
- Requires the -ConfirmDrop switch parameter and interactive typing of ROLLBACK.
- Validates preflight checks (backend folder, MySQL80 service, MySQL CLI tools, backup directory, rollback SQL file, target DB guard).
- Verifies all 4 seller-review tables (if present) are completely empty BEFORE taking any action.
- Takes a pre-rollback mysqldump backup to D:\AminoWeb-backups and verifies it.
- Executes database\migrations\rollbacks\026_seller_ratings_and_reviews.down.sql through mysql.exe.
- Runs npm run db:verify and reports PASS/FAIL.

What this script never does:
- Never runs without -ConfirmDrop and typing ROLLBACK.
- Never drops tables if any review, response, report, or moderation event rows exist.
- Never prints, logs, or stores passwords or secrets, and never uses Start-Transcript.
#>

param(
    [switch]$ConfirmDrop
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$TargetDb = 'aminoweb'
$MigrationFile = '026_seller_ratings_and_reviews.sql'
$RollbackSqlPath = Join-Path (Get-Location).Path 'database\migrations\rollbacks\026_seller_ratings_and_reviews.down.sql'
$BackupDir = 'D:\AminoWeb-backups'
$DefaultMysqlBin = 'C:\Program Files\MySQL\MySQL Server 8.0\bin'
$Timestamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$BackupPath = Join-Path $BackupDir "aminoweb-before-rollback-026-$Timestamp.sql"

$TempOptFile = $null
$Bstr = [IntPtr]::Zero
$PlainPass = $null
$BackupTaken = $false

function Write-Step {
    param([string]$Message)
    Write-Host "[rollback-026] $Message"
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
    if (-not $ConfirmDrop) {
        throw 'Refusing to run: -ConfirmDrop parameter is required.'
    }

    Write-Step 'Step 1/6: Running preflight checks...'
    if (-not (Test-Path '.\package.json') -or -not (Test-Path '.\src\db\verify-schema.js')) {
        throw 'Please run this script from the backend folder (D:\Ecommerce\AminoWeb-Backup\backend).'
    }
    if (-not (Test-Path $RollbackSqlPath)) {
        throw "Rollback SQL file not found: $RollbackSqlPath"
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

    Write-Step 'Step 2/6: Reading MySQL admin credentials...'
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

    Write-Step 'Step 3/6: Checking that all 4 seller-review tables are empty...'
    foreach ($tbl in @('seller_reviews', 'seller_review_responses', 'seller_review_reports', 'seller_review_moderation_events')) {
        $exists = (& $mysqlCmd.Source "--defaults-extra-file=$TempOptFile" --batch --skip-column-names -e "SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '$tbl';" $TargetDb) -join ''
        if ($LASTEXITCODE -ne 0) {
            throw "Failed checking existence of table $tbl."
        }
        if ([int]$exists -gt 0) {
            $rowCount = (& $mysqlCmd.Source "--defaults-extra-file=$TempOptFile" --batch --skip-column-names -e "SELECT COUNT(*) FROM $tbl;" $TargetDb) -join ''
            if ($LASTEXITCODE -ne 0) {
                throw "Failed counting rows in $tbl."
            }
            if ([int]$rowCount -gt 0) {
                throw "Refusing rollback: table '$tbl' contains $rowCount row(s). Rollback is blocked when review data exists."
            }
        }
    }
    Write-Step 'Empty-table check PASSED.'

    $confirm = Read-Host "Type ROLLBACK to drop migration 026 objects from local '$TargetDb'"
    if ($confirm -ne 'ROLLBACK') {
        Write-Step 'Aborted by user (did not type ROLLBACK).'
        exit 0
    }

    Write-Step "Step 4/6: Taking pre-rollback backup to $BackupPath..."
    & $mysqldumpCmd.Source "--defaults-extra-file=$TempOptFile" --single-transaction --routines --triggers "--result-file=$BackupPath" $TargetDb
    if ($LASTEXITCODE -ne 0) {
        throw "mysqldump failed with exit code $LASTEXITCODE."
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

    Write-Step 'Step 5/6: Executing rollback SQL...'
    $sqlText = Get-Content -Path $RollbackSqlPath -Raw -Encoding UTF8
    $sqlText | & $mysqlCmd.Source "--defaults-extra-file=$TempOptFile" --default-character-set=utf8mb4 $TargetDb
    if ($LASTEXITCODE -ne 0) {
        throw "Rollback SQL execution failed with exit code $LASTEXITCODE."
    }

    Write-Step 'Step 6/6: Verifying post-rollback state via npm run db:verify...'
    $postVerify = Invoke-DbVerify
    $missingMigs = if ($null -ne $postVerify.Failure) { @($postVerify.Failure.missingMigrations) } else { @() }
    $rolledBack = ($missingMigs -contains $MigrationFile) -and ($null -ne $postVerify.Summary) -and ($postVerify.Summary.sellerReviewSchemaReady -eq $false)

    if ($rolledBack) {
        Write-Step "PASS: Migration 026 rolled back cleanly (missingMigrations: $($missingMigs -join ', '), sellerReviewSchemaReady: false)."
    } else {
        throw 'FAIL: Post-rollback verification did not confirm removal of migration 026.'
    }
} catch {
    Write-Host "[rollback-026] ERROR: $($_.Exception.Message)" -ForegroundColor Red
    if ($BackupTaken) {
        Write-Host "[rollback-026] Backup path: $BackupPath"
    }
    exit 1
} finally {
    $PlainPass = $null
    if ($Bstr -ne [IntPtr]::Zero) {
        [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($Bstr)
        $Bstr = [IntPtr]::Zero
    }
    if ($TempOptFile -and (Test-Path $TempOptFile)) {
        Remove-Item -Path $TempOptFile -Force -ErrorAction SilentlyContinue
    }
}
