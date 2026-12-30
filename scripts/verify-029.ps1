<#
.SYNOPSIS
Strictly read-only verification for migration 029 on local 'aminoweb'.
#>

param(
    [string]$TargetDb = 'aminoweb',
    [string]$TargetHost = '127.0.0.1'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$MigrationFile = '029_gst_invoice_pdf_metadata_and_flags.sql'
$DefaultMysqlBin = 'C:\Program Files\MySQL\MySQL Server 8.0\bin'
$New029Columns = @(
    'pdf_sha256', 'pdf_template_version', 'pdf_generated_at',
    'pdf_retry_count', 'pdf_last_error', 'pdf_claim_token', 'pdf_claimed_at'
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
    $fileName = "aminoweb-v029-$PID-$([guid]::NewGuid().ToString('N')).cnf"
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

    $applied029 = [int](Invoke-MysqlQuery -MysqlExe $mysqlExe -OptFile $TempOptFile -Sql "SELECT COUNT(*) FROM schema_migrations WHERE version = '$MigrationFile';")
    Report-Check 'Migration 029 recorded' ($applied029 -eq 1) "Count: $applied029"

    $colList = ($New029Columns | ForEach-Object { "'$_'" }) -join ','
    $colCount = [int](Invoke-MysqlQuery -MysqlExe $mysqlExe -OptFile $TempOptFile -Sql "SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoices' AND COLUMN_NAME IN ($colList);")
    Report-Check 'Invoices PDF metadata columns' ($colCount -eq 7) "Found $colCount of 7"

    $settingsRaw = Invoke-MysqlQuery -MysqlExe $mysqlExe -OptFile $TempOptFile -Sql "SELECT setting_key, JSON_TYPE(setting_value), JSON_UNQUOTE(setting_value) FROM settings WHERE setting_key IN ('gst.dispatch_enforcement_enabled', 'gst.invoice_issuance_enabled', 'gst.eway_bill_rules') ORDER BY setting_key;"
    $rows = @{}
    foreach ($line in ($settingsRaw -split "`r?`n")) {
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        $parts = $line -split "`t"
        $rows[$parts[0]] = @{ type = $parts[1]; val = $parts[2] }
    }
    $flagsOk = $rows.ContainsKey('gst.dispatch_enforcement_enabled') -and $rows['gst.dispatch_enforcement_enabled'].type -eq 'BOOLEAN' -and $rows['gst.dispatch_enforcement_enabled'].val -eq 'false' -and
               $rows.ContainsKey('gst.invoice_issuance_enabled') -and $rows['gst.invoice_issuance_enabled'].type -eq 'BOOLEAN' -and $rows['gst.invoice_issuance_enabled'].val -eq 'false' -and
               $rows.ContainsKey('gst.eway_bill_rules') -and $rows['gst.eway_bill_rules'].type -eq 'OBJECT'
    Report-Check 'GST 029 settings disabled & seeded' $flagsOk 'Flags boolean false; eway rules object present'

    if ($Failures.Count -gt 0) {
        throw "Verification failed with $($Failures.Count) error(s)."
    }
    Write-Host '[verify-029] ALL CHECKS PASSED.' -ForegroundColor Green
} finally {
    $PlainPass = $null
    if ($Bstr -ne [IntPtr]::Zero) {
        [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($Bstr)
    }
    if ($TempOptFile -and (Test-Path $TempOptFile)) {
        Remove-Item -Path $TempOptFile -Force -ErrorAction SilentlyContinue
    }
}
