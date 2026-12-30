<#
.SYNOPSIS
Strictly read-only verification for migration 031 on local 'aminoweb'.
#>

param(
    [string]$TargetDb = 'aminoweb',
    [string]$TargetHost = '127.0.0.1'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$MigrationFile = '031_seller_invoice_logo.sql'
$DefaultMysqlBin = 'C:\Program Files\MySQL\MySQL Server 8.0\bin'
$TempOptFile = $null
$Bstr = [IntPtr]::Zero
$PlainPass = $null
$Failures = New-Object System.Collections.Generic.List[string]

function Report-Check {
    param([string]$Name, [bool]$Passed, [string]$Detail)
    if ($Passed) { Write-Host "[PASS] $Name -- $Detail" -ForegroundColor Green }
    else { Write-Host "[FAIL] $Name -- $Detail" -ForegroundColor Red; $script:Failures.Add("$Name`: $Detail") }
}

function New-TempMysqlOptionFile {
    param([string]$User, [string]$Password)
    $fileName = "aminoweb-v031-$PID-$([guid]::NewGuid().ToString('N')).cnf"
    $path = Join-Path $env:TEMP $fileName
    $null = New-Item -ItemType File -Path $path -Force
    $acl = New-Object System.Security.AccessControl.FileSecurity
    $acl.SetAccessRuleProtection($true, $false)
    $currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($currentUser, 'FullControl', 'Allow')
    $acl.SetAccessRule($rule)
    Set-Acl -Path $path -AclObject $acl
    $escapedPass = $Password.Replace('\', '\\').Replace('"', '\"')
    $escapedUser = $User.Replace('\', '\\').Replace('"', '\"')
    $content = @('[client]', "user=`"$escapedUser`"", "password=`"$escapedPass`"", "host=$TargetHost", 'port=3306') -join "`r`n"
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($path, $content, $utf8NoBom)
    return $path
}

function Invoke-MysqlQuery {
    param([string]$MysqlExe, [string]$OptFile, [string]$Sql)
    $out = (& $MysqlExe "--defaults-extra-file=$OptFile" --default-character-set=utf8mb4 --batch --skip-column-names -e $Sql $TargetDb) -join "`n"
    if ($LASTEXITCODE -ne 0) { throw "MySQL query failed with exit code $LASTEXITCODE." }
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

    $applied031 = [int](Invoke-MysqlQuery -MysqlExe $mysqlExe -OptFile $TempOptFile -Sql "SELECT COUNT(*) FROM schema_migrations WHERE version = '$MigrationFile';")
    Report-Check 'Migration 031 recorded' ($applied031 -eq 1) "Count: $applied031"

    $cols = [int](Invoke-MysqlQuery -MysqlExe $mysqlExe -OptFile $TempOptFile -Sql "SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'seller_invoice_settings' AND COLUMN_NAME IN ('logo_object_key', 'logo_sha256');")
    Report-Check 'seller_invoice_settings logo columns' ($cols -eq 2) "Found $cols of 2"

    $tables = [int](Invoke-MysqlQuery -MysqlExe $mysqlExe -OptFile $TempOptFile -Sql 'SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE();')
    Report-Check 'Total table count (69)' ($tables -eq 69) "Found $tables"

    if ($Failures.Count -gt 0) { throw "Verification failed with $($Failures.Count) error(s)." }
    Write-Host '[verify-031] ALL CHECKS PASSED.' -ForegroundColor Green
} finally {
    $PlainPass = $null
    if ($Bstr -ne [IntPtr]::Zero) { [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($Bstr) }
    if ($TempOptFile -and (Test-Path $TempOptFile)) { Remove-Item -Path $TempOptFile -Force -ErrorAction SilentlyContinue }
}
