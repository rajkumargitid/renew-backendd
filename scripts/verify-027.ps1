<#
.SYNOPSIS
Strictly read-only post-migration verification for migration 027 on local 'aminoweb'.

.DESCRIPTION
What this script does:
- Connects read-only to 127.0.0.1 / aminoweb using prompted MySQL credentials (SecureString + temp .cnf).
- Verifies MySQL 8.0.x version, 27 applied migrations, 027 checksum match, 67 total base tables,
  all 17 GST tables by exact name, both triggers (trg_gst_tax_profiles_bi, trg_gst_tax_profiles_bu),
  all 3 enforced CHECK constraints on gst_tax_profiles, GST FKs and indexes, and GST settings values.
- Verifies existing backup SHA256 against saved .sha256 file and compares existing business record counts
  plus SUM(products.price_paise) against the pre-migration manifest.
- Reports any unexpected rows in any of the 17 GST tables.

What this script never does:
- Never executes INSERT, UPDATE, DELETE, DROP, ALTER, or transactional probes.
- Never prints or stores passwords or secrets.
#>

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$TargetHost = '127.0.0.1'
$TargetDb = 'aminoweb'
$MigrationFile = '027_gst_invoice_foundation.sql'
$DefaultMysqlBin = 'C:\Program Files\MySQL\MySQL Server 8.0\bin'
$ManifestPath = 'D:\AminoWeb-backups\aminoweb-before-027-20261228-153328-manifest.json'
$BackupPath = 'D:\AminoWeb-backups\aminoweb-before-027-20261228-153328.sql'
$BackupHashPath = "$BackupPath.sha256"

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
$GstTriggers = @('trg_gst_tax_profiles_bi', 'trg_gst_tax_profiles_bu')
$TaxProfileChecks = @('chk_gst_tax_profiles_rate_bps', 'chk_gst_tax_profiles_dates', 'chk_gst_tax_profiles_is_active')

$TempOptFile = $null
$Bstr = [IntPtr]::Zero
$PlainPass = $null
$Failures = New-Object System.Collections.Generic.List[string]

function Report-Check {
    param(
        [string]$Name,
        [bool]$Passed,
        [string]$Detail
    )
    if ($Passed) {
        Write-Host "[PASS] $Name -- $Detail" -ForegroundColor Green
    } else {
        Write-Host "[FAIL] $Name -- $Detail" -ForegroundColor Red
        $script:Failures.Add("$Name`: $Detail")
    }
}

function New-TempMysqlOptionFile {
    param([string]$User, [string]$Password)
    $fileName = "aminoweb-v027-$PID-$([guid]::NewGuid().ToString('N')).cnf"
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

function Invoke-ReadOnlyQuery {
    param([string]$MysqlExe, [string]$OptFile, [string]$Sql)
    $out = (& $MysqlExe "--defaults-extra-file=$OptFile" --default-character-set=utf8mb4 --batch --skip-column-names -e $Sql $TargetDb) -join "`n"
    if ($LASTEXITCODE -ne 0) {
        throw "Read-only MySQL query failed with exit code $LASTEXITCODE."
    }
    return $out.Trim()
}

try {
    if (-not (Test-Path '.\package.json') -or -not (Test-Path ".\database\migrations\$MigrationFile")) {
        throw 'Please run this script from D:\Ecommerce\AminoWeb-Backup\backend.'
    }
    if (-not (Test-Path $ManifestPath) -or -not (Test-Path $BackupPath) -or -not (Test-Path $BackupHashPath)) {
        throw 'Backup, SHA256 file, or manifest file is missing.'
    }

    if (-not (Get-Command 'mysql.exe' -ErrorAction SilentlyContinue) -and (Test-Path $DefaultMysqlBin)) {
        $env:PATH = "$DefaultMysqlBin;$env:PATH"
    }
    $mysqlCmd = Get-Command 'mysql.exe' -ErrorAction SilentlyContinue
    if (-not $mysqlCmd) {
        throw "mysql.exe not found in PATH or $DefaultMysqlBin."
    }

    $AdminUser = Read-Host 'Enter MySQL read/admin username'
    if ([string]::IsNullOrWhiteSpace($AdminUser)) { throw 'Username cannot be empty.' }
    $SecurePass = Read-Host 'Enter MySQL password' -AsSecureString
    $Bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($SecurePass)
    $PlainPass = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($Bstr)
    if ([string]::IsNullOrEmpty($PlainPass)) { throw 'Password cannot be empty.' }

    $TempOptFile = New-TempMysqlOptionFile -User $AdminUser -Password $PlainPass

    # 1. MySQL version & target DB
    $idCols = (Invoke-ReadOnlyQuery -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql "SELECT DATABASE(), VERSION();").Split("`t")
    Report-Check 'Target DB & MySQL Version' ($idCols[0] -eq $TargetDb -and $idCols[1] -match '^8\.0\.') "db=$($idCols[0]), version=$($idCols[1])"

    # 2. Backup SHA256 integrity
    $actualHash = (Get-FileHash -Path $BackupPath -Algorithm SHA256).Hash.ToUpperInvariant()
    $savedHashLine = (Get-Content -Path $BackupHashPath -Raw).Trim()
    $savedHash = ($savedHashLine -split '\s+')[0].ToUpperInvariant()
    Report-Check 'Backup SHA256 Integrity' ($actualHash -eq $savedHash) "actual=$actualHash, expected=$savedHash"

    # 3. 27 applied migrations & 027 checksum match
    $expected027Hash = (& node -e "import('node:fs/promises').then(async fs => { const { sha256Sql } = await import('./src/db/migration-lib.js'); const raw = await fs.readFile('./database/migrations/$MigrationFile', 'utf8'); console.log(sha256Sql(raw)); })").Trim()
    $migCols = (Invoke-ReadOnlyQuery -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql "SELECT (SELECT COUNT(*) FROM schema_migrations), COALESCE((SELECT checksum_sha256 FROM schema_migrations WHERE version = '$MigrationFile' LIMIT 1), 'missing');").Split("`t")
    Report-Check 'Applied Migrations Count' ([int]$migCols[0] -eq 27) "count=$($migCols[0]) (expected 27)"
    Report-Check 'Migration 027 Checksum' ($migCols[1] -eq $expected027Hash) "db=$($migCols[1]), file=$expected027Hash"

    # 4. Total base tables = 67 & all 17 GST tables exist by exact name
    $gstTableListSql = ($GstTables | ForEach-Object { "'$_'" }) -join ','
    $totalBaseTables = [int](Invoke-ReadOnlyQuery -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql "SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE';")
    Report-Check 'Total Base Tables' ($totalBaseTables -eq 67) "count=$totalBaseTables (expected 67)"

    $foundGstTablesRaw = Invoke-ReadOnlyQuery -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' AND TABLE_NAME IN ($gstTableListSql) ORDER BY TABLE_NAME;"
    $foundGstTables = if ([string]::IsNullOrWhiteSpace($foundGstTablesRaw)) { @() } else { $foundGstTablesRaw -split "`r?`n" }
    $missingGstTables = @($GstTables | Where-Object { $_ -notin $foundGstTables })
    Report-Check 'All 17 GST Tables Present' ($missingGstTables.Count -eq 0 -and $foundGstTables.Count -eq 17) "found=$($foundGstTables.Count)/17, missing=$($missingGstTables -join ',')"

    # 5. Both GST triggers by exact name
    $gstTrigListSql = ($GstTriggers | ForEach-Object { "'$_'" }) -join ','
    $foundTrigsRaw = Invoke-ReadOnlyQuery -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql "SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND TRIGGER_NAME IN ($gstTrigListSql) ORDER BY TRIGGER_NAME;"
    $foundTrigs = if ([string]::IsNullOrWhiteSpace($foundTrigsRaw)) { @() } else { $foundTrigsRaw -split "`r?`n" }
    $missingTrigs = @($GstTriggers | Where-Object { $_ -notin $foundTrigs })
    Report-Check 'GST Triggers Present' ($missingTrigs.Count -eq 0 -and $foundTrigs.Count -eq 2) "found=$($foundTrigs -join ','), missing=$($missingTrigs -join ',')"

    # 6. CHECK constraints enforced
    $chkListSql = ($TaxProfileChecks | ForEach-Object { "'$_'" }) -join ','
    $enforcedChks = [int](Invoke-ReadOnlyQuery -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql "SELECT COUNT(*) FROM information_schema.CHECK_CONSTRAINTS cc INNER JOIN information_schema.TABLE_CONSTRAINTS tc ON tc.CONSTRAINT_SCHEMA = cc.CONSTRAINT_SCHEMA AND tc.CONSTRAINT_NAME = cc.CONSTRAINT_NAME WHERE cc.CONSTRAINT_SCHEMA = DATABASE() AND tc.TABLE_NAME = 'gst_tax_profiles' AND cc.CONSTRAINT_NAME IN ($chkListSql) AND tc.ENFORCED = 'YES';")
    Report-Check 'Tax Profile Enforced CHECKs' ($enforcedChks -eq 3) "enforced=$enforcedChks/3"

    # 7. GST foreign keys & non-primary indexes
    $gstFkCount = [int](Invoke-ReadOnlyQuery -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql "SELECT COUNT(*) FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME IN ($gstTableListSql);")
    $gstIdxRaw = Invoke-ReadOnlyQuery -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql "SELECT DISTINCT TABLE_NAME, INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ($gstTableListSql) AND INDEX_NAME <> 'PRIMARY';"
    $gstIdxCount = if ([string]::IsNullOrWhiteSpace($gstIdxRaw)) { 0 } else { @($gstIdxRaw -split "`r?`n").Count }
    Report-Check 'GST Foreign Keys & Indexes' ($gstFkCount -ge 33 -and $gstIdxCount -ge 30) "fks=$gstFkCount, indexes=$gstIdxCount"

    # 8. GST settings placeholders
    $settingsSql = @"
SELECT setting_key,
       JSON_TYPE(setting_value),
       JSON_UNQUOTE(setting_value)
FROM settings
WHERE setting_key IN (
    'gst.checkout_snapshots_enabled',
    'gst.go_live_at',
    'gst.retention_years'
);
"@
    $settingsRaw = Invoke-ReadOnlyQuery -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql $settingsSql
    $settingsMap = @{}
    if (-not [string]::IsNullOrWhiteSpace($settingsRaw)) {
        foreach ($line in ($settingsRaw -split "`r?`n")) {
            $cols = $line.Split("`t")
            if ($cols.Count -ge 3) {
                $settingsMap[$cols[0]] = @{
                    JsonType = $cols[1]
                    Value    = $cols[2]
                }
            }
        }
    }

    $snapSetting = $settingsMap['gst.checkout_snapshots_enabled']
    $snapOk = ($null -ne $snapSetting) -and ($snapSetting.JsonType -eq 'BOOLEAN') -and ($snapSetting.Value -eq 'false')
    Report-Check 'gst.checkout_snapshots_enabled' $snapOk $(if ($snapSetting) { "type=$($snapSetting.JsonType), value=$($snapSetting.Value)" } else { 'missing' })

    $goLiveSetting = $settingsMap['gst.go_live_at']
    $goLiveOk = ($null -ne $goLiveSetting) -and ($goLiveSetting.JsonType -eq 'NULL') -and ($goLiveSetting.Value -eq 'null')
    Report-Check 'gst.go_live_at' $goLiveOk $(if ($goLiveSetting) { "type=$($goLiveSetting.JsonType), value=$($goLiveSetting.Value)" } else { 'missing' })

    $retSetting = $settingsMap['gst.retention_years']
    $retOk = ($null -ne $retSetting) -and ($retSetting.JsonType -eq 'NULL') -and ($retSetting.Value -eq 'null')
    Report-Check 'gst.retention_years' $retOk $(if ($retSetting) { "type=$($retSetting.JsonType), value=$($retSetting.Value)" } else { 'missing' })

    # 9. Business record counts & SUM(products.price_paise) vs manifest
    $manifest = Get-Content -Path $ManifestPath -Raw | ConvertFrom-Json
    $bizCols = (Invoke-ReadOnlyQuery -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql "SELECT (SELECT COUNT(*) FROM users), (SELECT COUNT(*) FROM seller_profiles), (SELECT COUNT(*) FROM products), (SELECT COALESCE(SUM(price_paise), 0) FROM products), (SELECT COUNT(*) FROM orders), (SELECT COUNT(*) FROM seller_orders), (SELECT COUNT(*) FROM order_items), (SELECT COUNT(*) FROM payments), (SELECT COUNT(*) FROM shipments);").Split("`t")
    $bizMatch = (
        [long]$bizCols[0] -eq [long]$manifest.users -and
        [long]$bizCols[1] -eq [long]$manifest.sellerProfiles -and
        [long]$bizCols[2] -eq [long]$manifest.products -and
        [decimal]$bizCols[3] -eq [decimal]$manifest.productsPricePaiseSum -and
        [long]$bizCols[4] -eq [long]$manifest.orders -and
        [long]$bizCols[5] -eq [long]$manifest.sellerOrders -and
        [long]$bizCols[6] -eq [long]$manifest.orderItems -and
        [long]$bizCols[7] -eq [long]$manifest.payments -and
        [long]$bizCols[8] -eq [long]$manifest.shipments
    )
    Report-Check 'Existing Business Counts & Price Sum' $bizMatch "users=$($bizCols[0])/$($manifest.users), products=$($bizCols[2])/$($manifest.products), priceSum=$($bizCols[3])/$($manifest.productsPricePaiseSum), orders=$($bizCols[4])/$($manifest.orders)"

    # 10. Unexpected GST table data
    $gstRowParts = @()
    foreach ($t in $GstTables) {
        $gstRowParts += "(SELECT COUNT(*) FROM $t)"
    }
    $gstRowCounts = (Invoke-ReadOnlyQuery -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql ("SELECT " + ($gstRowParts -join ', ') + ";")).Split("`t")
    $nonZeroTables = @()
    for ($i = 0; $i -lt $GstTables.Count; $i += 1) {
        if ([long]$gstRowCounts[$i] -gt 0) {
            $nonZeroTables += "$($GstTables[$i])=$($gstRowCounts[$i])"
        }
    }
    Report-Check 'Zero Unexpected GST Data' ($nonZeroTables.Count -eq 0) $(if ($nonZeroTables.Count -eq 0) { 'all 17 GST tables empty (0 rows)' } else { "non-empty: $($nonZeroTables -join ', ')" })

    if ($Failures.Count -gt 0) {
        Write-Host "`nVerification completed with $($Failures.Count) failure(s)." -ForegroundColor Red
        exit 1
    }
    Write-Host "`nALL READ-ONLY POST-MIGRATION 027 CHECKS PASSED." -ForegroundColor Green
} catch {
    Write-Host "[verify-027] ERROR: $($_.Exception.Message)" -ForegroundColor Red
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
