<#
.SYNOPSIS
Safely backs up the local 'aminoweb' database, verifies schema readiness, and applies migration 027.

.DESCRIPTION
What this script does:
- Preflight: verifies backend directory, MySQL80 service, MySQL 8.0.x CLI tools, stopped backend port 4000,
  target host 127.0.0.1 / database 'aminoweb', SQL splitter compatibility on 027, 001-026 applied with only 027
  pending, 0 checksum mismatches, and 0 partial GST tables/triggers.
- Backup: prompts securely for authorized MySQL admin credentials (SecureString), runs mysqldump with
  --single-transaction --routines --triggers --events, verifies dump completion + SHA256 checksum, and records
  baseline table/business counts + product price sum.
- Migration: displays plan, requires typing APPLY, runs npm run migrate with temporary process-scoped credentials.
- Post-migration: runs npm run db:verify, verifies 27 migrations, 17 GST tables, 2 triggers, CHECK constraints,
  FKs, indexes, settings (gst.checkout_snapshots_enabled=false), preserved business counts & product prices, and
  migration repeatability (re-running npm run migrate skips 027 cleanly).

What this script never does:
- Never prints, logs, or stores passwords or secrets, and never uses Start-Transcript.
- Never passes passwords on the command line (uses a restricted temporary option file deleted in finally).
- Never automatically executes rollback, drops tables, deletes records, or retries a partially applied migration.
#>

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$TargetHost = '127.0.0.1'
$TargetDb = 'aminoweb'
$MigrationFile = '027_gst_invoice_foundation.sql'
$MigrationPath = Join-Path (Get-Location).Path "database\migrations\$MigrationFile"
$RollbackPath = Join-Path (Get-Location).Path 'database\migrations\rollbacks\027_gst_invoice_foundation.down.sql'
$BackupDir = 'D:\AminoWeb-backups'
$DefaultMysqlBin = 'C:\Program Files\MySQL\MySQL Server 8.0\bin'
$Timestamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$BackupPath = Join-Path $BackupDir "aminoweb-before-027-$Timestamp.sql"
$BackupHashPath = "$BackupPath.sha256"
$ManifestPath = Join-Path $BackupDir "aminoweb-before-027-$Timestamp-manifest.json"

$GstTables = @(
    'seller_invoice_settings',
    'gst_tax_profile_keys',
    'gst_tax_profiles',
    'category_tax_defaults',
    'product_tax_assignments',
    'order_billing_snapshots',
    'order_billing_snapshot_revisions',
    'order_item_tax_snapshots',
    'invoice_sequences',
    'invoices',
    'invoice_items',
    'invoice_tax_breakdowns',
    'gst_eway_bill_thresholds',
    'invoice_eway_bills',
    'credit_notes',
    'credit_note_items',
    'invoice_events'
)
$GstTriggers = @(
    'trg_gst_tax_profiles_bi',
    'trg_gst_tax_profiles_bu'
)

$TempOptFile = $null
$Bstr = [IntPtr]::Zero
$PlainPass = $null
$BackupTaken = $false
$MigrationStarted = $false
$OrigDbHost = [Environment]::GetEnvironmentVariable('DB_HOST')
$OrigDbName = [Environment]::GetEnvironmentVariable('DB_NAME')

function Write-Step {
    param([string]$Message)
    Write-Host "[apply-027] $Message"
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
    $summaryReport = $jsonObjects | Where-Object { $_.PSObject.Properties['gstSchemaReady'] } | Select-Object -Last 1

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
        "host=$TargetHost"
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

function Invoke-MysqlScalar {
    param(
        [string]$MysqlExe,
        [string]$OptFile,
        [string]$Sql
    )
    $out = (& $MysqlExe "--defaults-extra-file=$OptFile" --batch --skip-column-names -e $Sql $TargetDb) -join "`n"
    if ($LASTEXITCODE -ne 0) {
        throw "MySQL query failed with exit code $LASTEXITCODE."
    }
    return $out.Trim()
}

function Get-BusinessBaseline {
    param(
        [string]$MysqlExe,
        [string]$OptFile
    )
    $sql = @"
SELECT
  (SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()),
  (SELECT COUNT(*) FROM users),
  (SELECT COUNT(*) FROM seller_profiles),
  (SELECT COUNT(*) FROM products),
  (SELECT COALESCE(SUM(price_paise), 0) FROM products),
  (SELECT COUNT(*) FROM orders),
  (SELECT COUNT(*) FROM seller_orders),
  (SELECT COUNT(*) FROM order_items),
  (SELECT COUNT(*) FROM payments),
  (SELECT COUNT(*) FROM shipments);
"@
    $raw = Invoke-MysqlScalar -MysqlExe $MysqlExe -OptFile $OptFile -Sql $sql
    $parts = $raw.Split("`t")
    if ($parts.Count -ne 10) {
        throw "Unexpected baseline metric output: $raw"
    }
    return [ordered]@{
        tableCount = [int]$parts[0]
        users = [long]$parts[1]
        sellerProfiles = [long]$parts[2]
        products = [long]$parts[3]
        productsPricePaiseSum = [decimal]$parts[4]
        orders = [long]$parts[5]
        sellerOrders = [long]$parts[6]
        orderItems = [long]$parts[7]
        payments = [long]$parts[8]
        shipments = [long]$parts[9]
    }
}

try {
    Write-Step 'Step 1/7: Running preflight checks...'

    if (-not (Test-Path '.\package.json') -or -not (Test-Path '.\src\db\migrate.js') -or -not (Test-Path '.\src\db\verify-schema.js')) {
        throw 'Please run this script from the backend folder (D:\Ecommerce\AminoWeb-Backup\backend).'
    }
    if (-not (Test-Path $MigrationPath)) {
        throw "Migration file not found: $MigrationPath"
    }
    if (-not (Test-Path $RollbackPath)) {
        throw "Rollback guard file not found: $RollbackPath"
    }
    if (-not (Test-Path $BackupDir)) {
        throw "Backup directory does not exist: $BackupDir"
    }

    $envHost = [Environment]::GetEnvironmentVariable('DB_HOST')
    if (-not [string]::IsNullOrWhiteSpace($envHost) -and $envHost.Trim() -ne $TargetHost) {
        throw "Refusing to continue: DB_HOST is set to '$envHost' (must be empty or '$TargetHost')."
    }
    foreach ($envVarName in @('DB_NAME', 'TEST_DB_NAME')) {
        $val = [Environment]::GetEnvironmentVariable($envVarName)
        if (-not [string]::IsNullOrWhiteSpace($val) -and $val.Trim() -ne $TargetDb) {
            throw "Refusing to continue: environment variable $envVarName is set to '$val' (must be empty or '$TargetDb')."
        }
    }

    # Explicitly pin DB_HOST and DB_NAME for all Node child processes (npm run migrate / db:verify),
    # overriding any .env default.
    $env:DB_HOST = $TargetHost
    $env:DB_NAME = $TargetDb

    $listening4000 = Get-NetTCPConnection -LocalPort 4000 -State Listen -ErrorAction SilentlyContinue
    if ($listening4000) {
        throw 'Backend appears to be listening on port 4000. Stop backend server and workers before running migration 027.'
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

    # Verify SQL splitter compatibility on 027 without touching any DB
    $splitterCheck = & node -e "import('./src/db/migration-lib.js').then(async ({ loadSqlFiles }) => { const ms = await loadSqlFiles('./database/migrations'); const m = ms.find(x => x.version === '027_gst_invoice_foundation.sql'); if (!m) throw new Error('027 missing'); const tables = m.statements.filter(s => s.startsWith('CREATE TABLE IF NOT EXISTS')).length; const triggers = m.statements.filter(s => s.startsWith('CREATE TRIGGER')).length; console.log(JSON.stringify({ totalStatements: m.statements.length, tables, triggers })); })"
    if ($LASTEXITCODE -ne 0) {
        throw 'SQL splitter compatibility check on migration 027 failed.'
    }
    $splitterInfo = $splitterCheck | ConvertFrom-Json
    if ($splitterInfo.tables -ne 17 -or $splitterInfo.triggers -ne 2) {
        throw "Unexpected SQL splitter output for 027: tables=$($splitterInfo.tables), triggers=$($splitterInfo.triggers)."
    }
    Write-Step "SQL splitter verified for 027 (tables=$($splitterInfo.tables), triggers=$($splitterInfo.triggers), statements=$($splitterInfo.totalStatements))."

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

    $dbIdentity = Invoke-MysqlScalar -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql "SELECT DATABASE(), VERSION();"
    $idParts = $dbIdentity.Split("`t")
    if ($idParts[0] -ne $TargetDb) {
        throw "Connected database is '$($idParts[0])', expected '$TargetDb'."
    }
    if ($idParts[1] -notmatch '^8\.0\.') {
        throw "Unexpected MySQL version '$($idParts[1])'; expected MySQL 8.0.x."
    }
    Write-Step "Connected to '$($idParts[0])' on $TargetHost (MySQL $($idParts[1]))."

    $grantsText = Invoke-MysqlScalar -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql 'SHOW GRANTS FOR CURRENT_USER();'
    if ($grantsText -notmatch 'ALL PRIVILEGES' -and ($grantsText -notmatch 'CREATE' -or $grantsText -notmatch 'TRIGGER' -or $grantsText -notmatch 'REFERENCES')) {
        throw 'Migration account lacks required DDL/TRIGGER/REFERENCES privileges.'
    }

    Write-Step 'Checking pre-migration schema state via npm run db:verify...'
    $preVerify = Invoke-DbVerify
    if ($null -eq $preVerify.Failure) {
        throw 'Expected migration 027 to be pending, but db:verify reported no missing migrations.'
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
        throw "Aborting: expected ONLY '$MigrationFile' pending, but found: $($missingMigs -join ', ')"
    }

    $gstTableListSql = ($GstTables | ForEach-Object { "'$_'" }) -join ','
    $existingGstTables = Invoke-MysqlScalar -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql "SELECT COALESCE(GROUP_CONCAT(TABLE_NAME ORDER BY TABLE_NAME), '') FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ($gstTableListSql);"
    if (-not [string]::IsNullOrWhiteSpace($existingGstTables)) {
        throw "Aborting: partial GST tables already exist in '$TargetDb': $existingGstTables"
    }
    $gstTriggerListSql = ($GstTriggers | ForEach-Object { "'$_'" }) -join ','
    $existingGstTriggers = Invoke-MysqlScalar -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql "SELECT COALESCE(GROUP_CONCAT(TRIGGER_NAME ORDER BY TRIGGER_NAME), '') FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND TRIGGER_NAME IN ($gstTriggerListSql);"
    if (-not [string]::IsNullOrWhiteSpace($existingGstTriggers)) {
        throw "Aborting: partial GST triggers already exist in '$TargetDb': $existingGstTriggers"
    }

    $preSettings = Invoke-MysqlScalar -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql "SELECT COALESCE(GROUP_CONCAT(CONCAT(setting_key, '=', JSON_TYPE(setting_value)) SEPARATOR '; '), 'none') FROM settings WHERE setting_key IN ('gst.checkout_snapshots_enabled', 'gst.go_live_at', 'gst.retention_years');"
    Write-Step "Pre-migration GST settings: $preSettings"
    Write-Step "Preflight checks PASSED: 001-026 applied, only $MigrationFile pending, 0 partial GST objects."

    Write-Step "Step 3/7: Taking full database backup to $BackupPath..."
    $baseline = Get-BusinessBaseline -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile
    & $mysqldumpCmd.Source "--defaults-extra-file=$TempOptFile" --single-transaction --routines --triggers --events "--result-file=$BackupPath" $TargetDb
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
    $backupHash = (Get-FileHash -Path $BackupPath -Algorithm SHA256).Hash
    "$backupHash  $(Split-Path -Leaf $BackupPath)" | Set-Content -Path $BackupHashPath -Encoding ascii
    $baseline | ConvertTo-Json | Set-Content -Path $ManifestPath -Encoding utf8
    $BackupTaken = $true
    Write-Step "Backup verified ($backupSize bytes, SHA256: $backupHash)."

    Write-Step 'Step 4/7: Migration Summary & Confirmation'
    Write-Host "  Target Host   : $TargetHost"
    Write-Host "  Target DB     : $TargetDb"
    Write-Host "  Migration     : $MigrationFile (17 new tables, 2 triggers, 3 settings placeholders)"
    Write-Host "  Backup File   : $BackupPath"
    Write-Host "  Backup SHA256 : $backupHash"
    Write-Host "  Baseline      : tables=$($baseline.tableCount), products=$($baseline.products), orders=$($baseline.orders)"

    $confirm = Read-Host "Type APPLY to execute migration $MigrationFile on local '$TargetDb'"
    if ($confirm -ne 'APPLY') {
        Write-Step 'Aborted by user (did not type APPLY).'
        exit 0
    }

    Write-Step 'Step 5/7: Running npm run migrate...'
    $MigrationStarted = $true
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

    Write-Step 'Step 6/7: Verifying migration repeatability (second npm run migrate run)...'
    $env:MIGRATION_DB_USER = $AdminUser
    $env:MIGRATION_DB_PASSWORD = $PlainPass
    try {
        & npm run migrate
        if ($LASTEXITCODE -ne 0) {
            throw "Repeatability check (second npm run migrate) failed with exit code $LASTEXITCODE."
        }
    } finally {
        Remove-Item Env:MIGRATION_DB_USER -ErrorAction SilentlyContinue
        Remove-Item Env:MIGRATION_DB_PASSWORD -ErrorAction SilentlyContinue
    }

    Write-Step 'Step 7/7: Running post-migration verification...'
    $postVerify = Invoke-DbVerify
    $postOk = ($postVerify.ExitCode -eq 0) -and ($null -eq $postVerify.Failure) -and ($null -ne $postVerify.Summary) -and ($postVerify.Summary.gstSchemaReady -eq $true)

    $postCountsSql = @"
SELECT
  (SELECT COUNT(*) FROM schema_migrations),
  (SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ($gstTableListSql)),
  (SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND TRIGGER_NAME IN ($gstTriggerListSql)),
  (SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'gst_tax_profiles' AND CONSTRAINT_TYPE = 'CHECK' AND CONSTRAINT_NAME IN ('chk_gst_tax_profiles_rate_bps','chk_gst_tax_profiles_dates','chk_gst_tax_profiles_is_active')),
  (SELECT COUNT(*) FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME IN ($gstTableListSql)),
  (SELECT CAST(setting_value AS CHAR) FROM settings WHERE setting_key = 'gst.checkout_snapshots_enabled' LIMIT 1),
  (SELECT JSON_TYPE(setting_value) FROM settings WHERE setting_key = 'gst.go_live_at' LIMIT 1),
  (SELECT JSON_TYPE(setting_value) FROM settings WHERE setting_key = 'gst.retention_years' LIMIT 1);
"@
    $postStats = (Invoke-MysqlScalar -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql $postCountsSql).Split("`t")
    $postBaseline = Get-BusinessBaseline -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile

    $countsPreserved = (
        $postBaseline.tableCount -eq ($baseline.tableCount + 17) -and
        $postBaseline.users -eq $baseline.users -and
        $postBaseline.sellerProfiles -eq $baseline.sellerProfiles -and
        $postBaseline.products -eq $baseline.products -and
        $postBaseline.productsPricePaiseSum -eq $baseline.productsPricePaiseSum -and
        $postBaseline.orders -eq $baseline.orders -and
        $postBaseline.sellerOrders -eq $baseline.sellerOrders -and
        $postBaseline.orderItems -eq $baseline.orderItems -and
        $postBaseline.payments -eq $baseline.payments -and
        $postBaseline.shipments -eq $baseline.shipments
    )

    Write-Step "Post-migration stats: appliedMigrations=$($postStats[0]), gstTables=$($postStats[1]), gstTriggers=$($postStats[2]), taxProfileChecks=$($postStats[3]), gstFKs=$($postStats[4]), checkoutFlag=$($postStats[5]), totalTables=$($postBaseline.tableCount)"

    if (
        $postOk -and
        [int]$postStats[0] -eq 27 -and
        [int]$postStats[1] -eq 17 -and
        [int]$postStats[2] -eq 2 -and
        [int]$postStats[3] -eq 3 -and
        $postStats[5] -eq 'false' -and
        $postStats[6] -eq 'NULL' -and
        $postStats[7] -eq 'NULL' -and
        $countsPreserved
    ) {
        Write-Step 'PASS: Migration 027 applied, verified, and confirmed repeatable with all existing records & prices intact.'
    } else {
        throw "FAIL: Post-migration verification failed (dbVerifyExit=$($postVerify.ExitCode), countsPreserved=$countsPreserved, stats=$($postStats -join '|'))."
    }
} catch {
    Write-Host "[apply-027] ERROR: $($_.Exception.Message)" -ForegroundColor Red
    if ($BackupTaken) {
        Write-Host "[apply-027] Preserved backup: $BackupPath (SHA256: $BackupHashPath)"
        Write-Host "[apply-027] Preserved manifest: $ManifestPath"
    }
    if ($MigrationStarted -and $TempOptFile -and $mysqlCmd) {
        try {
            $gstTableListSql = ($GstTables | ForEach-Object { "'$_'" }) -join ','
            $partialTables = (& $mysqlCmd.Source "--defaults-extra-file=$TempOptFile" --batch --skip-column-names -e "SELECT COALESCE(GROUP_CONCAT(TABLE_NAME ORDER BY TABLE_NAME), 'none') FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ($gstTableListSql);" $TargetDb) -join ''
            Write-Host "[apply-027] Partial GST tables currently present: $partialTables" -ForegroundColor Yellow
            Write-Host "[apply-027] Recovery: inspect error, and if 027 failed partway with 0 business rows, review and run $RollbackPath manually before retrying." -ForegroundColor Yellow
        } catch {
            Write-Host '[apply-027] Could not inspect partial tables after failure.' -ForegroundColor Yellow
        }
    }
    exit 1
} finally {
    Remove-Item Env:MIGRATION_DB_USER -ErrorAction SilentlyContinue
    Remove-Item Env:MIGRATION_DB_PASSWORD -ErrorAction SilentlyContinue
    if ([string]::IsNullOrWhiteSpace($OrigDbHost)) { Remove-Item Env:DB_HOST -ErrorAction SilentlyContinue } else { $env:DB_HOST = $OrigDbHost }
    if ([string]::IsNullOrWhiteSpace($OrigDbName)) { Remove-Item Env:DB_NAME -ErrorAction SilentlyContinue } else { $env:DB_NAME = $OrigDbName }
    $PlainPass = $null
    if ($Bstr -ne [IntPtr]::Zero) {
        [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($Bstr)
        $Bstr = [IntPtr]::Zero
    }
    if ($TempOptFile -and (Test-Path $TempOptFile)) {
        Remove-Item -Path $TempOptFile -Force -ErrorAction SilentlyContinue
    }
}
