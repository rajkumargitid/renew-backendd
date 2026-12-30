<#
.SYNOPSIS
Safely backs up the local 'aminoweb' database, verifies readiness, and applies migration 028.

.DESCRIPTION
Prepares and applies 028_order_tax_snapshot_amounts.sql on 127.0.0.1 / aminoweb:
- Validates backend directory, MySQL80 service, mysql/mysqldump 8.0.x, and stopped port 4000.
- Verifies 001-027 applied, only 028 pending, 0 checksum mismatches, 0 partial 028 objects,
  and gst.checkout_snapshots_enabled = false.
- Prompts securely for credentials (SecureString + restricted temp .cnf deleted in finally).
- Takes a timestamped backup in D:\AminoWeb-backups with routines/triggers/events + SHA256 + manifest.
- Requires explicit typing of APPLY, executes npm run migrate, checks repeatability, and runs db:verify.
#>

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$TargetHost = '127.0.0.1'
$TargetDb = 'aminoweb'
$MigrationFile = '028_order_tax_snapshot_amounts.sql'
$MigrationPath = Join-Path (Get-Location).Path "database\migrations\$MigrationFile"
$RollbackPath = Join-Path (Get-Location).Path 'database\migrations\rollbacks\028_order_tax_snapshot_amounts.down.sql'
$BackupDir = 'D:\AminoWeb-backups'
$DefaultMysqlBin = 'C:\Program Files\MySQL\MySQL Server 8.0\bin'
$Timestamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$BackupPath = Join-Path $BackupDir "aminoweb-before-028-$Timestamp.sql"
$BackupHashPath = "$BackupPath.sha256"
$ManifestPath = Join-Path $BackupDir "aminoweb-before-028-$Timestamp-manifest.json"

$Gst027Tables = @(
    'seller_invoice_settings', 'gst_tax_profile_keys', 'gst_tax_profiles',
    'category_tax_defaults', 'product_tax_assignments', 'order_billing_snapshots',
    'order_billing_snapshot_revisions', 'order_item_tax_snapshots', 'invoice_sequences',
    'invoices', 'invoice_items', 'invoice_tax_breakdowns', 'gst_eway_bill_thresholds',
    'invoice_eway_bills', 'credit_notes', 'credit_note_items', 'invoice_events'
)
$New028Columns = @(
    'base_unit_price_excl_gst_paise', 'discount_paise', 'taxable_value_paise',
    'cgst_paise', 'sgst_paise', 'utgst_paise', 'igst_paise', 'total_gst_paise',
    'gross_line_total_paise', 'calculation_method', 'rounding_policy_version'
)
$New028Triggers = @(
    'trg_oits_immutable_bu', 'trg_oits_immutable_bd',
    'trg_sots_immutable_bu', 'trg_sots_immutable_bd'
)
$New028Checks = @(
    'chk_oits_gst_split_sum', 'chk_oits_gross_sum', 'chk_oits_captured_complete',
    'chk_oits_igst_exclusive', 'chk_oits_sgst_utgst_excl',
    'chk_sots_ship_rate', 'chk_sots_ship_split', 'chk_sots_ship_igst_excl',
    'chk_sots_ship_sgst_utgst', 'chk_sots_gross'
)
$New028Procs = @(
    'sp_add_col_if_missing_028', 'sp_add_chk_if_missing_028'
)

$TempOptFile = $null
$Bstr = [IntPtr]::Zero
$PlainPass = $null
$BackupTaken = $false
$MigrationStarted = $false
$OrigDbHost = [Environment]::GetEnvironmentVariable('DB_HOST')
$OrigDbPort = [Environment]::GetEnvironmentVariable('DB_PORT')
$OrigDbName = [Environment]::GetEnvironmentVariable('DB_NAME')
$OrigMigUser = [Environment]::GetEnvironmentVariable('MIGRATION_DB_USER')
$OrigMigPass = [Environment]::GetEnvironmentVariable('MIGRATION_DB_PASSWORD')

function Write-Step {
    param([string]$Message)
    Write-Host "[apply-028] $Message"
}

function New-TempMysqlOptionFile {
    param([string]$User, [string]$Password)
    $fileName = "aminoweb-m028-$PID-$([guid]::NewGuid().ToString('N')).cnf"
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

function Invoke-MysqlQuery {
    param([string]$MysqlExe, [string]$OptFile, [string]$Sql)
    $out = (& $MysqlExe "--defaults-extra-file=$OptFile" --default-character-set=utf8mb4 --batch --skip-column-names -e $Sql $TargetDb) -join "`n"
    if ($LASTEXITCODE -ne 0) {
        throw "MySQL query failed with exit code $LASTEXITCODE."
    }
    return $out.Trim()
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
    return [pscustomobject]@{
        ExitCode = $exitCode
        Summary  = if ($exitCode -eq 0 -and $jsonObjects.Count -gt 0) { $jsonObjects[$jsonObjects.Count - 1] } else { $null }
        Failure  = if ($exitCode -ne 0 -and $jsonObjects.Count -gt 0) { $jsonObjects[0] } else { $null }
        RawTail  = ($rawLines | Select-Object -Last 8) -join ' | '
    }
}

try {
    Write-Step 'Step 1/7: Running preflight checks...'
    if (-not (Test-Path '.\package.json') -or -not (Test-Path '.\src\db\migrate.js') -or -not (Test-Path '.\src\db\verify-schema.js')) {
        throw 'Please run this script from D:\Ecommerce\AminoWeb-Backup\backend.'
    }
    if (-not (Test-Path $MigrationPath)) { throw "Migration file not found: $MigrationPath" }
    if (-not (Test-Path $RollbackPath)) { throw "Rollback file not found: $RollbackPath" }
    if (-not (Test-Path $BackupDir)) { throw "Backup directory does not exist: $BackupDir" }

    $envHost = [Environment]::GetEnvironmentVariable('DB_HOST')
    if (-not [string]::IsNullOrWhiteSpace($envHost) -and $envHost.Trim() -ne $TargetHost) {
        throw "Refusing to continue: DB_HOST is '$envHost' (must be empty or '$TargetHost')."
    }
    foreach ($envVarName in @('DB_NAME', 'TEST_DB_NAME')) {
        $val = [Environment]::GetEnvironmentVariable($envVarName)
        if (-not [string]::IsNullOrWhiteSpace($val) -and $val.Trim() -ne $TargetDb) {
            throw "Refusing to continue: $envVarName is '$val' (must be empty or '$TargetDb')."
        }
    }

    $env:DB_HOST = $TargetHost
    $env:DB_PORT = '3306'
    $env:DB_NAME = $TargetDb

    $listening4000 = Get-NetTCPConnection -LocalPort 4000 -State Listen -ErrorAction SilentlyContinue
    if ($listening4000) {
        throw 'Backend is listening on port 4000. Stop backend server and workers before applying migration 028.'
    }

    $svc = Get-Service -Name 'MySQL80' -ErrorAction SilentlyContinue
    if (-not $svc -or $svc.Status -ne 'Running') {
        throw 'MySQL80 service is not running.'
    }

    if (-not (Get-Command 'mysql.exe' -ErrorAction SilentlyContinue) -and (Test-Path $DefaultMysqlBin)) {
        $env:PATH = "$DefaultMysqlBin;$env:PATH"
    }
    $mysqlCmd = Get-Command 'mysql.exe' -ErrorAction SilentlyContinue
    $mysqldumpCmd = Get-Command 'mysqldump.exe' -ErrorAction SilentlyContinue
    if (-not $mysqlCmd -or -not $mysqldumpCmd) {
        throw "mysql.exe or mysqldump.exe not found in PATH or $DefaultMysqlBin."
    }

    $AdminUser = Read-Host 'Enter MySQL admin username'
    if ([string]::IsNullOrWhiteSpace($AdminUser)) { throw 'Username cannot be empty.' }
    $SecurePass = Read-Host 'Enter MySQL admin password' -AsSecureString
    $Bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($SecurePass)
    $PlainPass = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($Bstr)
    if ([string]::IsNullOrEmpty($PlainPass)) { throw 'Password cannot be empty.' }

    $TempOptFile = New-TempMysqlOptionFile -User $AdminUser -Password $PlainPass

    $idParts = (Invoke-MysqlQuery -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql "SELECT DATABASE(), VERSION();").Split("`t")
    if ($idParts[0] -ne $TargetDb) { throw "Connected database is '$($idParts[0])', expected '$TargetDb'." }
    if ($idParts[1] -notmatch '^8\.0\.') { throw "Unexpected MySQL version '$($idParts[1])'; expected 8.0.x." }
    Write-Step "Connected to '$($idParts[0])' on $TargetHost (MySQL $($idParts[1]))."

    Write-Step 'Step 2/7: Verifying 001-027 applied and only 028 pending...'
    $preVerify = Invoke-DbVerify
    if ($null -eq $preVerify.Failure) {
        throw 'Expected migration 028 to be pending, but db:verify reported no missing migrations.'
    }
    if (@($preVerify.Failure.checksumMismatches).Count -gt 0) {
        throw "Checksum mismatches detected: $(@($preVerify.Failure.checksumMismatches) -join ', ')"
    }
    if (@($preVerify.Failure.missingTables).Count -gt 0) {
        throw "Missing base tables: $(@($preVerify.Failure.missingTables) -join ', ')"
    }
    $missingMigs = @($preVerify.Failure.missingMigrations)
    if ($missingMigs.Count -ne 1 -or $missingMigs[0] -ne $MigrationFile) {
        throw "Expected ONLY '$MigrationFile' pending, found: $($missingMigs -join ', ')"
    }

    # Check for partial 028 objects
    $mig028Applied = [int](Invoke-MysqlQuery -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql "SELECT COUNT(*) FROM schema_migrations WHERE version = '$MigrationFile';")
    if ($mig028Applied -gt 0) { throw "Partial 028 object found: schema_migrations already has '$MigrationFile'." }

    $sotsExists = [int](Invoke-MysqlQuery -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql "SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'seller_order_tax_snapshots';")
    if ($sotsExists -gt 0) { throw 'Partial 028 object found: seller_order_tax_snapshots already exists.' }

    $colListSql = ($New028Columns | ForEach-Object { "'$_'" }) -join ','
    $existingCols = Invoke-MysqlQuery -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'order_item_tax_snapshots' AND COLUMN_NAME IN ($colListSql);"
    if (-not [string]::IsNullOrWhiteSpace($existingCols)) {
        throw "Partial 028 columns already exist on order_item_tax_snapshots: $existingCols"
    }

    $chkListSql = ($New028Checks | ForEach-Object { "'$_'" }) -join ','
    $existingChks = Invoke-MysqlQuery -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql "SELECT CONSTRAINT_NAME FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND CONSTRAINT_TYPE = 'CHECK' AND CONSTRAINT_NAME IN ($chkListSql);"
    if (-not [string]::IsNullOrWhiteSpace($existingChks)) {
        throw "Partial 028 CHECK constraints already exist: $existingChks"
    }

    $trigListSql = ($New028Triggers | ForEach-Object { "'$_'" }) -join ','
    $existingTrigs = Invoke-MysqlQuery -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql "SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND TRIGGER_NAME IN ($trigListSql);"
    if (-not [string]::IsNullOrWhiteSpace($existingTrigs)) {
        throw "Partial 028 triggers already exist: $existingTrigs"
    }

    $procListSql = ($New028Procs | ForEach-Object { "'$_'" }) -join ','
    $existingProcs = Invoke-MysqlQuery -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql "SELECT ROUTINE_NAME FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = DATABASE() AND ROUTINE_TYPE = 'PROCEDURE' AND ROUTINE_NAME IN ($procListSql);"
    if (-not [string]::IsNullOrWhiteSpace($existingProcs)) {
        throw "Partial 028 helper procedures already exist: $existingProcs"
    }

    # Verify GST checkout disabled
    $snapFlagRaw = Invoke-MysqlQuery -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql "SELECT JSON_TYPE(setting_value), JSON_UNQUOTE(setting_value) FROM settings WHERE setting_key = 'gst.checkout_snapshots_enabled' LIMIT 1;"
    $snapParts = $snapFlagRaw.Split("`t")
    if ($snapParts.Count -lt 2 -or $snapParts[0] -ne 'BOOLEAN' -or $snapParts[1] -ne 'false') {
        throw "Refusing migration: gst.checkout_snapshots_enabled must be boolean false (found: $snapFlagRaw)."
    }

    Write-Step 'Step 3/7: Creating timestamped backup and baseline manifest...'
    & $mysqldumpCmd.Source "--defaults-extra-file=$TempOptFile" --default-character-set=utf8mb4 --single-transaction --routines --triggers --events --databases $TargetDb --result-file=$BackupPath
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path $BackupPath)) {
        throw 'mysqldump backup failed.'
    }
    $tail = Get-Content -Path $BackupPath -Tail 10 -ErrorAction SilentlyContinue | Out-String
    if ($tail -notmatch 'Dump completed') {
        throw 'Backup file validation failed: Dump completed marker not found.'
    }
    $backupHash = (Get-FileHash -Path $BackupPath -Algorithm SHA256).Hash.ToUpperInvariant()
    Set-Content -Path $BackupHashPath -Value "$backupHash  $(Split-Path $BackupPath -Leaf)" -Encoding ascii
    $BackupTaken = $true

    $bizCols = (Invoke-MysqlQuery -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql "SELECT (SELECT COUNT(*) FROM users), (SELECT COUNT(*) FROM seller_profiles), (SELECT COUNT(*) FROM products), (SELECT COALESCE(SUM(price_paise), 0) FROM products), (SELECT COUNT(*) FROM orders), (SELECT COUNT(*) FROM seller_orders), (SELECT COUNT(*) FROM order_items), (SELECT COUNT(*) FROM payments), (SELECT COUNT(*) FROM shipments);").Split("`t")
    $gstCountsMap = [ordered]@{}
    foreach ($t in $Gst027Tables) {
        $gstCountsMap[$t] = [long](Invoke-MysqlQuery -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql "SELECT COUNT(*) FROM $t;")
    }
    $manifestObj = [ordered]@{
        createdAt             = (Get-Date).ToString('o')
        database              = $TargetDb
        host                  = $TargetHost
        backupFile            = $BackupPath
        backupSha256          = $backupHash
        users                 = [long]$bizCols[0]
        sellerProfiles        = [long]$bizCols[1]
        products              = [long]$bizCols[2]
        productsPricePaiseSum = [decimal]$bizCols[3]
        orders                = [long]$bizCols[4]
        sellerOrders          = [long]$bizCols[5]
        orderItems            = [long]$bizCols[6]
        payments              = [long]$bizCols[7]
        shipments             = [long]$bizCols[8]
        gst027TableCounts     = $gstCountsMap
    }
    $manifestObj | ConvertTo-Json -Depth 4 | Set-Content -Path $ManifestPath -Encoding utf8
    Write-Step "Backup SHA256: $backupHash"
    Write-Step "Manifest saved: $ManifestPath"

    Write-Step 'Step 4/7: Confirmation required.'
    Write-Host "Target: $TargetHost / $TargetDb | Migration: $MigrationFile | Backup: $BackupPath" -ForegroundColor Cyan
    $confirm = Read-Host 'Type APPLY to execute migration 028'
    if ($confirm -cne 'APPLY') {
        throw 'Aborted by user (confirmation did not match APPLY).'
    }

    Write-Step 'Step 5/7: Verifying child Node credential propagation and running npm run migrate...'
    $env:MIGRATION_DB_USER = $AdminUser
    $env:MIGRATION_DB_PASSWORD = $PlainPass
    try {
        $propCheck = & node -e "const ok = Boolean(process.env.MIGRATION_DB_USER && process.env.MIGRATION_DB_PASSWORD && process.env.DB_HOST === '127.0.0.1' && process.env.DB_PORT === '3306' && process.env.DB_NAME === 'aminoweb'); console.log(JSON.stringify({ userSet: Boolean(process.env.MIGRATION_DB_USER), passwordSet: Boolean(process.env.MIGRATION_DB_PASSWORD), hostOk: process.env.DB_HOST === '127.0.0.1', portOk: process.env.DB_PORT === '3306', dbOk: process.env.DB_NAME === 'aminoweb', ok })); if (!ok) process.exit(1);"
        if ($LASTEXITCODE -ne 0) {
            throw "Child Node credential propagation check failed: $propCheck"
        }
        Write-Step "Child Node propagation verified: $propCheck"

        $MigrationStarted = $true
        & npm run migrate
        if ($LASTEXITCODE -ne 0) {
            throw "npm run migrate failed with exit code $LASTEXITCODE."
        }

        Write-Step 'Step 6/7: Verifying repeatability (second npm run migrate must skip 028)...'
        & npm run migrate
        if ($LASTEXITCODE -ne 0) {
            throw "Second npm run migrate failed with exit code $LASTEXITCODE."
        }
    } finally {
        Remove-Item Env:MIGRATION_DB_USER -ErrorAction SilentlyContinue
        Remove-Item Env:MIGRATION_DB_PASSWORD -ErrorAction SilentlyContinue
    }

    Write-Step 'Step 7/7: Running npm run db:verify...'
    $postVerify = Invoke-DbVerify
    if ($postVerify.ExitCode -ne 0 -or $null -ne $postVerify.Failure) {
        throw "Post-migration npm run db:verify failed (exit=$($postVerify.ExitCode)): $($postVerify.RawTail)"
    }

    Write-Host "`nMigration 028 applied successfully. Run scripts\verify-028.ps1 to complete read-only verification." -ForegroundColor Green
} catch {
    Write-Host "[apply-028] ERROR: $($_.Exception.Message)" -ForegroundColor Red
    if ($BackupTaken) {
        Write-Host "[apply-028] Backup preserved at: $BackupPath" -ForegroundColor Yellow
    }
    if ($MigrationStarted) {
        Write-Host '[apply-028] No automatic rollback or restore was performed. Inspect partial state before taking action.' -ForegroundColor Yellow
        if ($TempOptFile -and $mysqlCmd) {
            try {
                $pSots = Invoke-MysqlQuery -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql "SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'seller_order_tax_snapshots';"
                $pCols = Invoke-MysqlQuery -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql "SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'order_item_tax_snapshots' AND COLUMN_NAME IN ($colListSql);"
                $pTrigs = Invoke-MysqlQuery -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql "SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND TRIGGER_NAME IN ($trigListSql);"
                Write-Host "[apply-028] Partial 028 counts: seller_order_tax_snapshots=$pSots, new_columns=$pCols/11, triggers=$pTrigs/4" -ForegroundColor Yellow
            } catch {
                Write-Host '[apply-028] Could not query partial 028 object counts after failure.' -ForegroundColor Yellow
            }
        }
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
    if ([string]::IsNullOrWhiteSpace($OrigMigUser)) { Remove-Item Env:MIGRATION_DB_USER -ErrorAction SilentlyContinue } else { $env:MIGRATION_DB_USER = $OrigMigUser }
    if ([string]::IsNullOrWhiteSpace($OrigMigPass)) { Remove-Item Env:MIGRATION_DB_PASSWORD -ErrorAction SilentlyContinue } else { $env:MIGRATION_DB_PASSWORD = $OrigMigPass }
    if ([string]::IsNullOrWhiteSpace($OrigDbHost)) { Remove-Item Env:DB_HOST -ErrorAction SilentlyContinue } else { $env:DB_HOST = $OrigDbHost }
    if ([string]::IsNullOrWhiteSpace($OrigDbPort)) { Remove-Item Env:DB_PORT -ErrorAction SilentlyContinue } else { $env:DB_PORT = $OrigDbPort }
    if ([string]::IsNullOrWhiteSpace($OrigDbName)) { Remove-Item Env:DB_NAME -ErrorAction SilentlyContinue } else { $env:DB_NAME = $OrigDbName }
}
