<#
.SYNOPSIS
Strictly read-only verification for migration 030 on local 'aminoweb'.
#>

param(
    [string]$TargetDb = 'aminoweb',
    [string]$TargetHost = '127.0.0.1'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$MigrationFile = '030_gst_credit_notes_core.sql'
$DefaultMysqlBin = 'C:\Program Files\MySQL\MySQL Server 8.0\bin'
$New030CnCols = @(
    'adjustment_id', 'idempotency_event_id', 'pdf_sha256', 'pdf_template_version',
    'pdf_generated_at', 'pdf_retry_count', 'pdf_last_error', 'pdf_claim_token',
    'pdf_claimed_at', 'shipping_taxable_paise', 'shipping_tax_paise',
    'discount_paise', 'commercial_refund_paise'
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
    $fileName = "aminoweb-v030-$PID-$([guid]::NewGuid().ToString('N')).cnf"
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

try {
    $mysqlExe = Join-Path $DefaultMysqlBin 'mysql.exe'
    $migUser = Read-Host 'Enter MySQL read-only/admin username for verification'
    $secPass = Read-Host 'Enter MySQL password' -AsSecureString
    $Bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secPass)
    $PlainPass = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($Bstr)
    $TempOptFile = New-TempMysqlOptionFile -User $migUser -Password $PlainPass

    $dbName = Invoke-MysqlQuery -MysqlExe $mysqlExe -OptFile $TempOptFile -Sql 'SELECT DATABASE();'
    Report-Check 'Database identity' ($dbName -eq $TargetDb) "Connected: $dbName"

    $applied030 = [int](Invoke-MysqlQuery -MysqlExe $mysqlExe -OptFile $TempOptFile -Sql "SELECT COUNT(*) FROM schema_migrations WHERE version = '$MigrationFile';")
    Report-Check 'Migration 030 recorded' ($applied030 -eq 1) "Count: $applied030"

    $tableCount = [int](Invoke-MysqlQuery -MysqlExe $mysqlExe -OptFile $TempOptFile -Sql 'SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE();')
    Report-Check 'Total table count (69)' ($tableCount -eq 69) "Found $tableCount"

    $adjTable = [int](Invoke-MysqlQuery -MysqlExe $mysqlExe -OptFile $TempOptFile -Sql "SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_note_adjustments';")
    Report-Check 'credit_note_adjustments table' ($adjTable -eq 1) "Count: $adjTable"

    $trigCount = [int](Invoke-MysqlQuery -MysqlExe $mysqlExe -OptFile $TempOptFile -Sql "SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND TRIGGER_NAME IN ('trg_cn_adj_maker_checker_bi', 'trg_cn_adj_maker_checker_bu');")
    Report-Check 'Maker-checker triggers' ($trigCount -eq 2) "Found $trigCount of 2"

    $colList = ($New030CnCols | ForEach-Object { "'$_'" }) -join ','
    $cnCols = [int](Invoke-MysqlQuery -MysqlExe $mysqlExe -OptFile $TempOptFile -Sql "SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_notes' AND COLUMN_NAME IN ($colList);")
    Report-Check 'credit_notes 030 columns' ($cnCols -eq 13) "Found $cnCols of 13"

    $settingsRaw = Invoke-MysqlQuery -MysqlExe $mysqlExe -OptFile $TempOptFile -Sql "SELECT setting_key, JSON_TYPE(setting_value), JSON_UNQUOTE(setting_value) FROM settings WHERE setting_key IN ('gst.credit_notes_enabled', 'gst.credit_note_statutory_days') ORDER BY setting_key;"
    $rows = @{}
    foreach ($line in ($settingsRaw -split "`r?`n")) {
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        $parts = $line -split "`t"
        $rows[$parts[0]] = @{ type = $parts[1]; val = $parts[2] }
    }
    $flagsOk = $rows.ContainsKey('gst.credit_notes_enabled') -and $rows['gst.credit_notes_enabled'].type -eq 'BOOLEAN' -and $rows['gst.credit_notes_enabled'].val -eq 'false' -and
               $rows.ContainsKey('gst.credit_note_statutory_days') -and $rows['gst.credit_note_statutory_days'].type -eq 'NULL'
    Report-Check 'GST 030 settings disabled' $flagsOk 'credit_notes_enabled=false; statutory_days=null'

    if ($Failures.Count -gt 0) {
        throw "Verification failed with $($Failures.Count) error(s)."
    }
    Write-Host '[verify-030] ALL CHECKS PASSED.' -ForegroundColor Green
} finally {
    $PlainPass = $null
    if ($Bstr -ne [IntPtr]::Zero) {
        [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($Bstr)
    }
    if ($TempOptFile -and (Test-Path $TempOptFile)) {
        Remove-Item -Path $TempOptFile -Force -ErrorAction SilentlyContinue
    }
}
