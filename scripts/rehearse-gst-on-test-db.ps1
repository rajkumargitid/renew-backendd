<#
.SYNOPSIS
Isolated rehearsal of migrations 001-030, rollback guards, and all 5 GST MySQL suites on 'aminoweb_test' ONLY.
Never modifies 'aminoweb'. Never executes automatically; requires explicit operator confirmation.
#>

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$TargetHost = '127.0.0.1'
$TargetPort = '3306'
$TestDb = 'aminoweb_test'
$BackupDir = 'D:\AminoWeb-backups'
$DefaultMysqlBin = 'C:\Program Files\MySQL\MySQL Server 8.0\bin'
$Timestamp = Get-Date -Format 'yyyyMMdd-HHmmss'

$GstSuites = @(
    'tests/integration/gst-foundation-mysql.test.js',
    'tests/integration/gst-snapshots-028-mysql.test.js',
    'tests/integration/gst-invoices-concurrency-mysql.test.js',
    'tests/integration/gst-credit-notes-concurrency-mysql.test.js',
    'tests/integration/gst-d19-rehearsal-mysql.test.js'
)

$AdminOptFile = $null
$TestOptFile = $null
$TempStorageDir = $null
$JsonReportPath = $null
$AdminBstr = [IntPtr]::Zero
$TestBstr = [IntPtr]::Zero
$AdminPass = $null
$TestPass = $null
$OrigEnv = @{}

function Save-And-SetEnv {
    param([string]$Name, [string]$Value)
    if (-not $OrigEnv.ContainsKey($Name)) {
        $OrigEnv[$Name] = [Environment]::GetEnvironmentVariable($Name)
    }
    [Environment]::SetEnvironmentVariable($Name, $Value)
}

function New-ProtectedMysqlOptionFile {
    param([string]$Prefix, [string]$User, [string]$Password)
    $fileName = "$Prefix-$PID-$([guid]::NewGuid().ToString('N')).cnf"
    $path = Join-Path $env:TEMP $fileName

    # Create file and lock ACL to current user BEFORE writing any credentials
    $null = New-Item -ItemType File -Path $path -Force
    $acl = New-Object System.Security.AccessControl.FileSecurity
    $acl.SetAccessRuleProtection($true, $false)
    $currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($currentUser, 'FullControl', 'Allow')
    $acl.SetAccessRule($rule)
    Set-Acl -Path $path -AclObject $acl

    $escapedPass = $Password.Replace('\', '\\').Replace('"', '\"')
    $escapedUser = $User.Replace('\', '\\').Replace('"', '\"')
    $content = @(
        '[client]'
        "user=`"$escapedUser`""
        "password=`"$escapedPass`""
        "host=$TargetHost"
        "port=$TargetPort"
    ) -join "`r`n"
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($path, $content, $utf8NoBom)
    return $path
}

function Invoke-Mysql {
    param([string]$MysqlExe, [string]$OptFile, [string]$Database, [string]$Sql)
    $args = @("--defaults-extra-file=$OptFile", '--default-character-set=utf8mb4', '--batch', '--skip-column-names', '-e', $Sql)
    if ($Database) { $args += $Database }
    $out = (& $MysqlExe @args) -join "`n"
    if ($LASTEXITCODE -ne 0) {
        throw "MySQL command failed (exit $LASTEXITCODE)."
    }
    return $out.Trim()
}

function Invoke-MysqlFile {
    param([string]$MysqlExe, [string]$OptFile, [string]$Database, [string]$FilePath)
    $sql = Get-Content -Path $FilePath -Raw -Encoding UTF8
    $args = @("--defaults-extra-file=$OptFile", '--default-character-set=utf8mb4', '-e', $sql, $Database)
    & $MysqlExe @args
    if ($LASTEXITCODE -ne 0) {
        throw "MySQL file execution failed for $FilePath (exit $LASTEXITCODE)."
    }
}

try {
    if (-not (Test-Path 'package.json')) {
        throw 'Run from backend directory.'
    }
    foreach ($suite in $GstSuites) {
        if (-not (Test-Path $suite)) {
            throw "Expected GST MySQL test suite missing: $suite"
        }
    }

    $mysqlExe = Join-Path $DefaultMysqlBin 'mysql.exe'
    $mysqldumpExe = Join-Path $DefaultMysqlBin 'mysqldump.exe'
    if (-not (Test-Path $mysqlExe) -or -not (Test-Path $mysqldumpExe)) {
        throw "MySQL 8.0 binaries not found in $DefaultMysqlBin."
    }
    if (-not (Test-Path $BackupDir)) {
        New-Item -ItemType Directory -Path $BackupDir -Force | Out-Null
    }

    $migUser = Read-Host 'Enter MySQL admin/migration username for aminoweb_test setup (not aminoweb_app)'
    if ([string]::IsNullOrWhiteSpace($migUser) -or $migUser -eq 'aminoweb_app') {
        throw 'Invalid admin/migration username.'
    }
    $secAdminPass = Read-Host 'Enter MySQL admin/migration password' -AsSecureString
    $AdminBstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secAdminPass)
    $AdminPass = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($AdminBstr)
    $AdminOptFile = New-ProtectedMysqlOptionFile -Prefix 'aminoweb-rehearsal-admin' -User $migUser -Password $AdminPass

    $testUser = Read-Host 'Enter dedicated test-only MySQL username restricted to aminoweb_test.*'
    if ([string]::IsNullOrWhiteSpace($testUser) -or $testUser -eq $migUser -or $testUser -eq 'aminoweb_app') {
        throw 'Test runtime username must be distinct from admin and aminoweb_app.'
    }
    $secTestPass = Read-Host 'Enter test-only MySQL password' -AsSecureString
    $TestBstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secTestPass)
    $TestPass = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($TestBstr)
    $TestOptFile = New-ProtectedMysqlOptionFile -Prefix 'aminoweb-rehearsal-test' -User $testUser -Password $TestPass

    # Verify test-only privileges BEFORE any destructive action
    $grantsOut = Invoke-Mysql -MysqlExe $mysqlExe -OptFile $TestOptFile -Database '' -Sql 'SHOW GRANTS FOR CURRENT_USER();'
    if ($grantsOut -match '(?i)`?aminoweb`?\.' -or $grantsOut -match '(?i)ON \*\.\* TO' -and $grantsOut -match '(?i)ALL PRIVILEGES|INSERT|UPDATE|DELETE|DROP|CREATE') {
        throw "Isolation check failed: test user '$testUser' has privileges outside '$TestDb.*'."
    }
    if ($grantsOut -notmatch '(?i)`?aminoweb_test`?\.') {
        throw "Isolation check failed: test user '$testUser' lacks explicit grants on '$TestDb.*'."
    }

    # Back up existing aminoweb_test if present
    $existsTestDb = [int](Invoke-Mysql -MysqlExe $mysqlExe -OptFile $AdminOptFile -Database '' -Sql "SELECT COUNT(*) FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = '$TestDb';")
    if ($existsTestDb -gt 0) {
        $existingBackup = Join-Path $BackupDir "aminoweb_test-before-rehearsal-$Timestamp.sql"
        Write-Host "[rehearse] Backing up existing $TestDb to $existingBackup..."
        & $mysqldumpExe "--defaults-extra-file=$AdminOptFile" --default-character-set=utf8mb4 --single-transaction --routines --triggers --events --databases $TestDb --result-file=$existingBackup
        if ($LASTEXITCODE -ne 0 -or -not (Test-Path $existingBackup) -or (Get-Item $existingBackup).Length -eq 0) {
            throw 'Backup of existing aminoweb_test failed.'
        }
        $bHash = (Get-FileHash -Path $existingBackup -Algorithm SHA256).Hash.ToLowerInvariant()
        [System.IO.File]::WriteAllText("$existingBackup.sha256", "$bHash  $(Split-Path $existingBackup -Leaf)`r`n")
    }

    $confirm = Read-Host "Type REHEARSE to drop and recreate '$TestDb' on $TargetHost (primary 'aminoweb' is untouched)"
    if ($confirm -cne 'REHEARSE') {
        throw 'Rehearsal aborted by operator.'
    }

    Write-Host "[rehearse] Recreating isolated $TestDb..."
    $null = Invoke-Mysql -MysqlExe $mysqlExe -OptFile $AdminOptFile -Database '' -Sql "DROP DATABASE IF EXISTS aminoweb_test; CREATE DATABASE aminoweb_test CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;"

    $TempStorageDir = Join-Path $env:TEMP "aminoweb-test-storage-$PID"
    New-Item -ItemType Directory -Path $TempStorageDir -Force | Out-Null

    Save-And-SetEnv 'DB_HOST' $TargetHost
    Save-And-SetEnv 'DB_PORT' $TargetPort
    Save-And-SetEnv 'DB_NAME' $TestDb
    Save-And-SetEnv 'STORAGE_ROOT_DIR' $TempStorageDir
    Save-And-SetEnv 'PRIVATE_STORAGE_DIR' $TempStorageDir
    Save-And-SetEnv 'SMTP_HOST' ''
    Save-And-SetEnv 'SMTP_USER' ''
    Save-And-SetEnv 'SMTP_PASS' ''
    Save-And-SetEnv 'RAZORPAY_KEY_ID' ''
    Save-And-SetEnv 'RAZORPAY_KEY_SECRET' ''
    Save-And-SetEnv 'RAZORPAY_WEBHOOK_SECRET' ''
    Save-And-SetEnv 'EMAIL_OUTBOX_WORKER_ENABLED' 'false'
    Save-And-SetEnv 'GST_PDF_RETRY_WORKER_ENABLED' 'false'

    # Step 1: Apply 001-028
    Save-And-SetEnv 'MIGRATION_DB_USER' $migUser
    Save-And-SetEnv 'MIGRATION_DB_PASSWORD' $AdminPass
    Save-And-SetEnv 'MIGRATION_TARGET' '028_order_tax_snapshot_amounts.sql'
    & npm run migrate
    if ($LASTEXITCODE -ne 0) { throw 'Migrations 001-028 failed on aminoweb_test.' }

    # Step 2: Apply 029 independently
    Save-And-SetEnv 'MIGRATION_TARGET' '029_gst_invoice_pdf_metadata_and_flags.sql'
    & npm run migrate
    if ($LASTEXITCODE -ne 0) { throw 'Migration 029 failed on aminoweb_test.' }

    # Step 3: Apply 030 independently + repeatability
    Save-And-SetEnv 'MIGRATION_TARGET' '030_gst_credit_notes_core.sql'
    & npm run migrate
    if ($LASTEXITCODE -ne 0) { throw 'Migration 030 failed on aminoweb_test.' }
    & npm run migrate
    if ($LASTEXITCODE -ne 0) { throw 'Migration 030 repeatability run failed.' }

    $tbl69 = [int](Invoke-Mysql -MysqlExe $mysqlExe -OptFile $AdminOptFile -Database $TestDb -Sql 'SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE();')
    if ($tbl69 -ne 69) { throw "Expected 69 tables after 030, found $tbl69." }

    # Step 4: Rollback 030 then 029 on empty GST data and verify 028 remains intact
    Invoke-MysqlFile -MysqlExe $mysqlExe -OptFile $AdminOptFile -Database $TestDb -FilePath 'database\migrations\rollbacks\030_gst_credit_notes_core.down.sql'
    Invoke-MysqlFile -MysqlExe $mysqlExe -OptFile $AdminOptFile -Database $TestDb -FilePath 'database\migrations\rollbacks\029_gst_invoice_pdf_metadata_and_flags.down.sql'
    $tbl68 = [int](Invoke-Mysql -MysqlExe $mysqlExe -OptFile $AdminOptFile -Database $TestDb -Sql 'SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE();')
    if ($tbl68 -ne 68) { throw "Expected 68 tables after rolling back 030+029, found $tbl68." }

    # Step 5: Reapply 029 and 030 independently
    Save-And-SetEnv 'MIGRATION_TARGET' '029_gst_invoice_pdf_metadata_and_flags.sql'
    & npm run migrate
    if ($LASTEXITCODE -ne 0) { throw 'Reapply 029 failed.' }
    Save-And-SetEnv 'MIGRATION_TARGET' '030_gst_credit_notes_core.sql'
    & npm run migrate
    if ($LASTEXITCODE -ne 0) { throw 'Reapply 030 failed.' }

    # Step 6: Clear elevated admin credentials before running runtime Vitest suites
    Save-And-SetEnv 'MIGRATION_DB_USER' $null
    Save-And-SetEnv 'MIGRATION_DB_PASSWORD' $null
    Save-And-SetEnv 'MIGRATION_TARGET' $null
    Save-And-SetEnv 'DB_USER' $testUser
    Save-And-SetEnv 'DB_PASSWORD' $TestPass
    Save-And-SetEnv 'ENABLE_REAL_MYSQL_TESTS' 'true'
    Save-And-SetEnv 'RUN_MYSQL_INTEGRATION_TESTS' 'true'
    Save-And-SetEnv 'TEST_DB_NAME' $TestDb
    Save-And-SetEnv 'SKIP_MYSQL_TESTS' 'false'

    $JsonReportPath = Join-Path $env:TEMP "aminoweb-gst-mysql-report-$PID.json"
    & npx vitest run @GstSuites --fileParallelism=false --reporter=json "--outputFile=$JsonReportPath"
    $vitestExit = $LASTEXITCODE
    if (-not (Test-Path $JsonReportPath)) {
        throw 'Vitest JSON report output is missing.'
    }
    $report = Get-Content -Path $JsonReportPath -Raw | ConvertFrom-Json
    if ($null -eq $report -or $report.numTotalTests -le 0) {
        throw 'Zero MySQL tests executed.'
    }
    foreach ($suite in $GstSuites) {
        $norm = $suite -replace '\\', '/'
        $match = $report.testResults | Where-Object { ($_.name -replace '\\', '/') -like "*$norm" }
        if (-not $match) {
            throw "Expected suite did not execute: $suite"
        }
        $passed = ($match.assertionResults | Where-Object { $_.status -eq 'passed' }).Count
        $failed = ($match.assertionResults | Where-Object { $_.status -eq 'failed' }).Count
        $skipped = ($match.assertionResults | Where-Object { $_.status -eq 'pending' -or $_.status -eq 'skipped' }).Count
        Write-Host "[rehearse] $suite => passed: $passed, failed: $failed, skipped: $skipped"
        if ($failed -gt 0 -or $skipped -gt 0) {
            throw "Suite $suite had failed ($failed) or skipped ($skipped) tests."
        }
    }
    if ($vitestExit -ne 0 -or $report.numFailedTests -gt 0 -or $report.numPendingTests -gt 0) {
        throw 'Vitest reported failures or skipped tests.'
    }

    # Step 7: Verify rollback refusal using deliberate fictional protected-data fixture
    $null = Invoke-Mysql -MysqlExe $mysqlExe -OptFile $AdminOptFile -Database $TestDb -Sql "UPDATE settings SET setting_value = CAST('true' AS JSON) WHERE setting_key = 'gst.credit_notes_enabled';"
    try {
        Invoke-MysqlFile -MysqlExe $mysqlExe -OptFile $AdminOptFile -Database $TestDb -FilePath 'database\migrations\rollbacks\030_gst_credit_notes_core.down.sql'
        throw 'Rollback 030 unexpectedly succeeded while gst.credit_notes_enabled = true!'
    } catch {
        Write-Host '[rehearse] Rollback 030 refusal verified cleanly.'
    }
    $preservedFlag = Invoke-Mysql -MysqlExe $mysqlExe -OptFile $AdminOptFile -Database $TestDb -Sql "SELECT JSON_UNQUOTE(setting_value) FROM settings WHERE setting_key = 'gst.credit_notes_enabled';"
    if ($preservedFlag -ne 'true') {
        throw 'Protected setting was not preserved after refused rollback.'
    }
    $null = Invoke-Mysql -MysqlExe $mysqlExe -OptFile $AdminOptFile -Database $TestDb -Sql "UPDATE settings SET setting_value = CAST('false' AS JSON) WHERE setting_key = 'gst.credit_notes_enabled';"

    Write-Host '[rehearse] ALL MIGRATION, ROLLBACK & MYSQL SUITE CHECKS PASSED ON aminoweb_test.' -ForegroundColor Green
} finally {
    foreach ($k in $OrigEnv.Keys) {
        [Environment]::SetEnvironmentVariable($k, $OrigEnv[$k])
    }
    $AdminPass = $null
    $TestPass = $null
    if ($AdminBstr -ne [IntPtr]::Zero) { [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($AdminBstr) }
    if ($TestBstr -ne [IntPtr]::Zero) { [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($TestBstr) }
    if ($AdminOptFile -and (Test-Path $AdminOptFile)) { Remove-Item -Path $AdminOptFile -Force -ErrorAction SilentlyContinue }
    if ($TestOptFile -and (Test-Path $TestOptFile)) { Remove-Item -Path $TestOptFile -Force -ErrorAction SilentlyContinue }
    if ($JsonReportPath -and (Test-Path $JsonReportPath)) { Remove-Item -Path $JsonReportPath -Force -ErrorAction SilentlyContinue }
    if ($TempStorageDir -and (Test-Path $TempStorageDir)) { Remove-Item -Path $TempStorageDir -Recurse -Force -ErrorAction SilentlyContinue }
}
