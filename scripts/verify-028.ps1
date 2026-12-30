<#
.SYNOPSIS
Strictly read-only post-migration verification for migration 028 on local 'aminoweb'.

.DESCRIPTION
Verifies:
- Target DB (aminoweb) and MySQL 8.0.x version.
- Backup SHA256 against saved .sha256 file and manifest.
- Migration 028 checksum and 28 applied migrations.
- Expected base table count (68), all 17 GST 027 tables + seller_order_tax_snapshots.
- All 11 new columns on order_item_tax_snapshots.
- All 5 CHECK constraints on order_item_tax_snapshots, 5 CHECK constraints on seller_order_tax_snapshots,
  and all 4 immutability triggers + 2 existing 027 triggers.
- Business record counts, SUM(products.price_paise), and 027 GST row counts preserved vs manifest.
- gst.checkout_snapshots_enabled remains boolean false.
#>

param(
    [string]$ManifestPath = '',
    [string]$BackupPath = ''
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$TargetHost = '127.0.0.1'
$TargetDb = 'aminoweb'
$MigrationFile = '028_order_tax_snapshot_amounts.sql'
$BackupDir = 'D:\AminoWeb-backups'
$DefaultMysqlBin = 'C:\Program Files\MySQL\MySQL Server 8.0\bin'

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
$OitsChecks = @(
    'chk_oits_gst_split_sum', 'chk_oits_gross_sum', 'chk_oits_captured_complete',
    'chk_oits_igst_exclusive', 'chk_oits_sgst_utgst_excl'
)
$SotsChecks = @(
    'chk_sots_ship_rate', 'chk_sots_ship_split', 'chk_sots_ship_igst_excl',
    'chk_sots_ship_sgst_utgst', 'chk_sots_gross'
)
$AllGstTriggers = @(
    'trg_gst_tax_profiles_bi', 'trg_gst_tax_profiles_bu',
    'trg_oits_immutable_bu', 'trg_oits_immutable_bd',
    'trg_sots_immutable_bu', 'trg_sots_immutable_bd'
)

$TempOptFile = $null
$Bstr = [IntPtr]::Zero
$PlainPass = $null
$Failures = New-Object System.Collections.Generic.List[string]

function Report-Check {
    param([string]$Name, [bool]$Passed, [string]$Detail)
    if ($Passed) {
        Write-Host "[PASS] $Name -- $Detail" -ForegroundColor Green
    } else {
        Write-Host "[FAIL] $Name -- $Detail" -ForegroundColor Red
        $script:Failures.Add("$Name`: $Detail")
    }
}

function New-TempMysqlOptionFile {
    param([string]$User, [string]$Password)
    $fileName = "aminoweb-v028-$PID-$([guid]::NewGuid().ToString('N')).cnf"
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

    if ([string]::IsNullOrWhiteSpace($ManifestPath)) {
        $latestManifest = Get-ChildItem -Path $BackupDir -Filter 'aminoweb-before-028-*-manifest.json' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
        if (-not $latestManifest) { throw "No 028 manifest found in $BackupDir. Pass -ManifestPath explicitly." }
        $ManifestPath = $latestManifest.FullName
    }
    $manifest = Get-Content -Path $ManifestPath -Raw | ConvertFrom-Json
    if ([string]::IsNullOrWhiteSpace($BackupPath)) {
        $BackupPath = [string]$manifest.backupFile
    }
    $BackupHashPath = "$BackupPath.sha256"
    if (-not (Test-Path $BackupPath) -or -not (Test-Path $BackupHashPath)) {
        throw "Backup or SHA256 file missing: $BackupPath"
    }

    if (-not (Get-Command 'mysql.exe' -ErrorAction SilentlyContinue) -and (Test-Path $DefaultMysqlBin)) {
        $env:PATH = "$DefaultMysqlBin;$env:PATH"
    }
    $mysqlCmd = Get-Command 'mysql.exe' -ErrorAction SilentlyContinue
    if (-not $mysqlCmd) { throw "mysql.exe not found in PATH or $DefaultMysqlBin." }

    $AdminUser = Read-Host 'Enter MySQL read/admin username'
    if ([string]::IsNullOrWhiteSpace($AdminUser)) { throw 'Username cannot be empty.' }
    $SecurePass = Read-Host 'Enter MySQL password' -AsSecureString
    $Bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($SecurePass)
    $PlainPass = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($Bstr)
    if ([string]::IsNullOrEmpty($PlainPass)) { throw 'Password cannot be empty.' }

    $TempOptFile = New-TempMysqlOptionFile -User $AdminUser -Password $PlainPass

    # 1. Target DB & MySQL Version
    $idCols = (Invoke-ReadOnlyQuery -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql "SELECT DATABASE(), VERSION();").Split("`t")
    Report-Check 'Target DB & MySQL Version' ($idCols[0] -eq $TargetDb -and $idCols[1] -match '^8\.0\.') "db=$($idCols[0]), version=$($idCols[1])"

    # 2. Backup SHA256 vs file & manifest
    $actualHash = (Get-FileHash -Path $BackupPath -Algorithm SHA256).Hash.ToUpperInvariant()
    $savedHash = ((Get-Content -Path $BackupHashPath -Raw).Trim() -split '\s+')[0].ToUpperInvariant()
    $manifestHash = ([string]$manifest.backupSha256).ToUpperInvariant()
    Report-Check 'Backup SHA256 Integrity' ($actualHash -eq $savedHash -and $actualHash -eq $manifestHash) "actual=$actualHash, manifest=$manifestHash"

    # 3. 28 migrations & 028 checksum
    $expected028Hash = (& node -e "import('node:fs/promises').then(async fs => { const { sha256Sql } = await import('./src/db/migration-lib.js'); const raw = await fs.readFile('./database/migrations/$MigrationFile', 'utf8'); console.log(sha256Sql(raw)); })").Trim()
    $migCols = (Invoke-ReadOnlyQuery -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql "SELECT (SELECT COUNT(*) FROM schema_migrations), COALESCE((SELECT checksum_sha256 FROM schema_migrations WHERE version = '$MigrationFile' LIMIT 1), 'missing');").Split("`t")
    Report-Check 'Applied Migrations Count' ([int]$migCols[0] -eq 28) "count=$($migCols[0]) (expected 28)"
    Report-Check 'Migration 028 Checksum' ($migCols[1] -eq $expected028Hash) "db=$($migCols[1]), file=$expected028Hash"

    # 4. 68 base tables & all 18 GST tables
    $allGstTables = @($Gst027Tables + 'seller_order_tax_snapshots')
    $allGstListSql = ($allGstTables | ForEach-Object { "'$_'" }) -join ','
    $totalBaseTables = [int](Invoke-ReadOnlyQuery -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql "SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE';")
    Report-Check 'Total Base Tables' ($totalBaseTables -eq 68) "count=$totalBaseTables (expected 68)"

    $foundGstTablesRaw = Invoke-ReadOnlyQuery -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' AND TABLE_NAME IN ($allGstListSql) ORDER BY TABLE_NAME;"
    $foundGstTables = if ([string]::IsNullOrWhiteSpace($foundGstTablesRaw)) { @() } else { $foundGstTablesRaw -split "`r?`n" }
    Report-Check 'All 18 GST Tables Present' ($foundGstTables.Count -eq 18) "found=$($foundGstTables.Count)/18"

    # 5. All 11 new columns on order_item_tax_snapshots
    $colListSql = ($New028Columns | ForEach-Object { "'$_'" }) -join ','
    $foundColsRaw = Invoke-ReadOnlyQuery -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'order_item_tax_snapshots' AND COLUMN_NAME IN ($colListSql);"
    $foundCols = if ([string]::IsNullOrWhiteSpace($foundColsRaw)) { @() } else { $foundColsRaw -split "`r?`n" }
    Report-Check 'Extended order_item_tax_snapshots Columns' ($foundCols.Count -eq 11) "found=$($foundCols.Count)/11"

    # 6. All 6 GST triggers (2 from 027 + 4 from 028)
    $trigListSql = ($AllGstTriggers | ForEach-Object { "'$_'" }) -join ','
    $foundTrigsRaw = Invoke-ReadOnlyQuery -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql "SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND TRIGGER_NAME IN ($trigListSql);"
    $foundTrigs = if ([string]::IsNullOrWhiteSpace($foundTrigsRaw)) { @() } else { $foundTrigsRaw -split "`r?`n" }
    Report-Check 'All 6 GST Triggers Present' ($foundTrigs.Count -eq 6) "found=$($foundTrigs.Count)/6"

    # 7. Enforced CHECK constraints
    $oitsChkSql = ($OitsChecks | ForEach-Object { "'$_'" }) -join ','
    $oitsEnforced = [int](Invoke-ReadOnlyQuery -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql "SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'order_item_tax_snapshots' AND CONSTRAINT_TYPE = 'CHECK' AND ENFORCED = 'YES' AND CONSTRAINT_NAME IN ($oitsChkSql);")
    Report-Check 'order_item_tax_snapshots Enforced CHECKs' ($oitsEnforced -eq 5) "enforced=$oitsEnforced/5"

    $sotsChkSql = ($SotsChecks | ForEach-Object { "'$_'" }) -join ','
    $sotsEnforced = [int](Invoke-ReadOnlyQuery -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql "SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'seller_order_tax_snapshots' AND CONSTRAINT_TYPE = 'CHECK' AND ENFORCED = 'YES' AND CONSTRAINT_NAME IN ($sotsChkSql);")
    Report-Check 'seller_order_tax_snapshots Enforced CHECKs' ($sotsEnforced -eq 5) "enforced=$sotsEnforced/5"

    # 8. GST checkout flag remains false
    $snapRaw = Invoke-ReadOnlyQuery -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql "SELECT JSON_TYPE(setting_value), JSON_UNQUOTE(setting_value) FROM settings WHERE setting_key = 'gst.checkout_snapshots_enabled' LIMIT 1;"
    $snapParts = $snapRaw.Split("`t")
    $snapOk = ($snapParts.Count -ge 2) -and ($snapParts[0] -eq 'BOOLEAN') -and ($snapParts[1] -eq 'false')
    Report-Check 'gst.checkout_snapshots_enabled = false' $snapOk "raw=$snapRaw"

    # 9. Business counts & price sum vs manifest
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
    Report-Check 'Business Counts & Price Sum Preserved' $bizMatch "users=$($bizCols[0])/$($manifest.users), products=$($bizCols[2])/$($manifest.products), priceSum=$($bizCols[3])/$($manifest.productsPricePaiseSum), orders=$($bizCols[4])/$($manifest.orders)"

    # 10. Existing 027 GST row counts preserved
    $gstMismatch = @()
    foreach ($t in $Gst027Tables) {
        $curr = [long](Invoke-ReadOnlyQuery -MysqlExe $mysqlCmd.Source -OptFile $TempOptFile -Sql "SELECT COUNT(*) FROM $t;")
        $prev = [long]($manifest.gst027TableCounts.$t)
        if ($curr -ne $prev) {
            $gstMismatch += "$t($curr!=$prev)"
        }
    }
    Report-Check 'Existing 027 GST Data Preserved' ($gstMismatch.Count -eq 0) $(if ($gstMismatch.Count -eq 0) { 'all 17 table counts match manifest' } else { "mismatches: $($gstMismatch -join ', ')" })

    if ($Failures.Count -gt 0) {
        Write-Host "`nVerification completed with $($Failures.Count) failure(s)." -ForegroundColor Red
        exit 1
    }
    Write-Host "`nALL READ-ONLY POST-MIGRATION 028 CHECKS PASSED." -ForegroundColor Green
} catch {
    Write-Host "[verify-028] ERROR: $($_.Exception.Message)" -ForegroundColor Red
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
