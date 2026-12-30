<#
.SYNOPSIS
Safely backs up local 'aminoweb', verifies readiness, and applies ONLY migration 029.
#>

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$TargetHost = '127.0.0.1'
$TargetDb = 'aminoweb'
$MigrationFile = '029_gst_invoice_pdf_metadata_and_flags.sql'
$MigrationPath = Join-Path (Get-Location).Path "database\migrations\$MigrationFile"
$BackupDir = 'D:\AminoWeb-backups'
$DefaultMysqlBin = 'C:\Program Files\MySQL\MySQL Server 8.0\bin'
$Timestamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$BackupPath = Join-Path $BackupDir "aminoweb-before-029-$Timestamp.sql"
$BackupHashPath = "$BackupPath.sha256"
$ManifestPath = Join-Path $BackupDir "aminoweb-before-029-$Timestamp-manifest.json"

$New029Columns = @(
    'pdf_sha256', 'pdf_template_version', 'pdf_generated_at',
    'pdf_retry_count', 'pdf_last_error', 'pdf_claim_token', 'pdf_claimed_at'
)

$TempOptFile = $null
$Bstr = [IntPtr]::Zero
$PlainPass = $null
$OrigDbHost = [Environment]::GetEnvironmentVariable('DB_HOST')
$OrigDbPort = [Environment]::GetEnvironmentVariable('DB_PORT')
$OrigDbName = [Environment]::GetEnvironmentVariable('DB_NAME')
$OrigMigUser = [Environment]::GetEnvironmentVariable('MIGRATION_DB_USER')
$OrigMigPass = [Environment]::GetEnvironmentVariable('MIGRATION_DB_PASSWORD')
$OrigMigTarget = [Environment]::GetEnvironmentVariable('MIGRATION_TARGET')

function Write-Step {
    param([string]$Message)
    Write-Host "[apply-029] $Message"
}

function New-TempMysqlOptionFile {
    param([string]$User, [string]$Password)
    $fileName = "aminoweb-m029-$PID-$([guid]::NewGuid().ToString('N')).cnf"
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

try {
    Write-Step 'Step 1: Preflight checks'
    if (-not (Test-Path 'package.json') -or -not (Test-Path $MigrationPath)) {
        throw "Run from backend directory; $MigrationPath must exist."
    }
    $mysqlExe = Join-Path $DefaultMysqlBin 'mysql.exe'
    $mysqldumpExe = Join-Path $DefaultMysqlBin 'mysqldump.exe'
    if (-not (Test-Path $mysqlExe) -or -not (Test-Path $mysqldumpExe)) {
        throw "MySQL 8.0 binaries not found in $DefaultMysqlBin."
    }
    if (-not (Test-Path $BackupDir)) {
        New-Item -ItemType Directory -Path $BackupDir -Force | Out-Null
    }

    $migUser = Read-Host 'Enter MySQL admin/migration username (not aminoweb_app)'
    if ([string]::IsNullOrWhiteSpace($migUser) -or $migUser -eq 'aminoweb_app') {
        throw 'Invalid migration username.'
    }
    $secPass = Read-Host 'Enter MySQL admin/migration password' -AsSecureString
    $Bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secPass)
    $PlainPass = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($Bstr)

    $TempOptFile = New-TempMysqlOptionFile -User $migUser -Password $PlainPass

    $dbName = Invoke-MysqlQuery -MysqlExe $mysqlExe -OptFile $TempOptFile -Sql 'SELECT DATABASE();'
    if ($dbName -ne $TargetDb) {
        throw "Connected database '$dbName' does not match expected '$TargetDb'."
    }

    $appliedCount = [int](Invoke-MysqlQuery -MysqlExe $mysqlExe -OptFile $TempOptFile -Sql 'SELECT COUNT(*) FROM schema_migrations;')
    if ($appliedCount -lt 28) {
        throw "Expected at least 28 applied migrations before 029; found $appliedCount."
    }

    $already029 = [int](Invoke-MysqlQuery -MysqlExe $mysqlExe -OptFile $TempOptFile -Sql "SELECT COUNT(*) FROM schema_migrations WHERE version = '$MigrationFile';")
    if ($already029 -gt 0) {
        throw "$MigrationFile is already recorded in schema_migrations."
    }

    $colList = ($New029Columns | ForEach-Object { "'$_'" }) -join ','
    $partialCols = [int](Invoke-MysqlQuery -MysqlExe $mysqlExe -OptFile $TempOptFile -Sql "SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoices' AND COLUMN_NAME IN ($colList);")
    if ($partialCols -gt 0) {
        throw "Partial 029 columns already exist on invoices ($partialCols found). Inspect before continuing."
    }

    Write-Step 'Step 2: Creating timestamped backup with SHA256 and manifest'
    & $mysqldumpExe "--defaults-extra-file=$TempOptFile" --default-character-set=utf8mb4 --single-transaction --routines --triggers --events --databases $TargetDb --result-file=$BackupPath
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path $BackupPath)) {
        throw 'mysqldump backup failed.'
    }
    $hash = (Get-FileHash -Path $BackupPath -Algorithm SHA256).Hash.ToLowerInvariant()
    [System.IO.File]::WriteAllText($BackupHashPath, "$hash  $(Split-Path $BackupPath -Leaf)`r`n")
    @{
        database = $TargetDb
        host = $TargetHost
        migration = $MigrationFile
        backupFile = $BackupPath
        sha256 = $hash
        createdAt = (Get-Date).ToString('o')
    } | ConvertTo-Json | Set-Content -Path $ManifestPath -Encoding UTF8

    $confirm = Read-Host "Type APPLY to execute ONLY $MigrationFile on $TargetDb ($TargetHost)"
    if ($confirm -cne 'APPLY') {
        throw 'Aborted by operator.'
    }

    Write-Step "Step 3: Applying $MigrationFile with MIGRATION_TARGET isolation"
    $env:DB_HOST = $TargetHost
    $env:DB_PORT = '3306'
    $env:DB_NAME = $TargetDb
    $env:MIGRATION_DB_USER = $migUser
    $env:MIGRATION_DB_PASSWORD = $PlainPass
    $env:MIGRATION_TARGET = $MigrationFile

    & npm run migrate
    if ($LASTEXITCODE -ne 0) {
        throw "npm run migrate failed with exit code $LASTEXITCODE."
    }

    Write-Step 'Step 4: Done. Run scripts/verify-029.ps1 to verify.'
} finally {
    [Environment]::SetEnvironmentVariable('DB_HOST', $OrigDbHost)
    [Environment]::SetEnvironmentVariable('DB_PORT', $OrigDbPort)
    [Environment]::SetEnvironmentVariable('DB_NAME', $OrigDbName)
    [Environment]::SetEnvironmentVariable('MIGRATION_DB_USER', $OrigMigUser)
    [Environment]::SetEnvironmentVariable('MIGRATION_DB_PASSWORD', $OrigMigPass)
    [Environment]::SetEnvironmentVariable('MIGRATION_TARGET', $OrigMigTarget)
    $PlainPass = $null
    if ($Bstr -ne [IntPtr]::Zero) {
        [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($Bstr)
    }
    if ($TempOptFile -and (Test-Path $TempOptFile)) {
        Remove-Item -Path $TempOptFile -Force -ErrorAction SilentlyContinue
    }
}
