$ErrorActionPreference = 'Stop'

$configPath = Join-Path $PSScriptRoot 'config.psd1'
$config = Import-PowerShellDataFile -Path $configPath

foreach ($name in @('TenantId', 'SubscriptionId', 'ClientId')) {
    $parsed = [Guid]::Empty
    if (-not [Guid]::TryParse([string]$config[$name], [ref]$parsed)) {
        throw "Completa $name en azure\config.psd1 antes de desplegar."
    }
}

$parsedAdminId = [Guid]::Empty
if ($config.AdminObjectId -and -not [Guid]::TryParse([string]$config.AdminObjectId, [ref]$parsedAdminId)) {
    throw 'AdminObjectId debe ser un GUID o quedar vacío en azure\config.psd1.'
}
if ($config.AppName.Length -lt 3 -or $config.AppName.Length -gt 18 -or $config.AppName -notmatch '^[a-z0-9-]+$') {
    throw 'AppName debe tener entre 3 y 18 caracteres en minúsculas, números o guiones.'
}
if ($config.EnvironmentName -notin @('test', 'prod')) {
    throw "EnvironmentName debe ser 'test' o 'prod'."
}
if ($config.AdminEmail -eq 'PEGAR_CORREO_ADMIN@e-global.com.co' -or
    $config.AdminEmail -notmatch '^[^\s@]+@e-global\.com\.co$' -or
    $config.AdminName -eq 'NOMBRE_ADMINISTRADOR' -or -not $config.AdminName.Trim()) {
    throw 'Completa AdminEmail y AdminName con los datos del administrador corporativo.'
}
if ($config.SqlClientIp -eq 'PEGAR_IP_PUBLICA_AQUI') {
    throw 'Completa SqlClientIp en azure\config.psd1 con tu IPv4 pública para preparar la base de datos.'
}
$clientAddress = [System.Net.IPAddress]::Parse([string]$config.SqlClientIp)
if ($clientAddress.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork) {
    throw 'SqlClientIp debe ser una dirección IPv4 pública.'
}

if (-not (Get-Command az -ErrorAction SilentlyContinue)) {
    throw 'Instala Azure CLI y vuelve a ejecutar este script.'
}
if (-not (Get-Command func -ErrorAction SilentlyContinue)) {
    throw 'Instala Azure Functions Core Tools v4 y vuelve a ejecutar este script.'
}
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
    throw 'Instala Node.js 20 LTS y vuelve a ejecutar este script.'
}

$currentTenant = [string](& az account show --query tenantId --output tsv 2>$null)
if ($LASTEXITCODE -ne 0 -or $currentTenant.Trim() -ne $config.TenantId) {
    & az login --tenant $config.TenantId
    if ($LASTEXITCODE -ne 0) { throw 'No se pudo iniciar sesión en Azure.' }
}
& az account set --subscription $config.SubscriptionId
if ($LASTEXITCODE -ne 0) { throw 'No se pudo seleccionar la suscripción indicada.' }
$selectedTenant = [string](& az account show --query tenantId --output tsv)
if ($LASTEXITCODE -ne 0 -or $selectedTenant.Trim() -ne $config.TenantId) {
    throw 'El tenant seleccionado no coincide con TenantId en azure\config.psd1.'
}

$entraSecretSecure = Read-Host 'Client secret del registro Microsoft Entra' -AsSecureString
$sqlPasswordSecure = Read-Host 'Contraseña nueva de Azure SQL (mayúscula, minúscula, número y símbolo)' -AsSecureString
$entraSecret = [System.Net.NetworkCredential]::new('', $entraSecretSecure).Password
$sqlPassword = [System.Net.NetworkCredential]::new('', $sqlPasswordSecure).Password
if (-not $entraSecret -or $sqlPassword.Length -lt 12 -or
    $sqlPassword -notmatch '[A-Z]' -or $sqlPassword -notmatch '[a-z]' -or
    $sqlPassword -notmatch '\d' -or $sqlPassword -notmatch '[^A-Za-z0-9]') {
    throw 'El Client secret no puede estar vacío y SQL requiere una contraseña de al menos 12 caracteres con mayúscula, minúscula, número y símbolo.'
}

$temporaryParameters = Join-Path $env:TEMP ('vacaciones-azure-' + [Guid]::NewGuid().ToString('N') + '.json')
$firewallRuleAdded = $false
$functionName = $null
$serverName = $null
$functionProject = Join-Path $PSScriptRoot '..\azure-functions'

try {
    & az group create --name $config.ResourceGroup --location $config.Location --output none
    if ($LASTEXITCODE -ne 0) { throw 'No se pudo crear el grupo de recursos.' }

    $deploymentParameters = @{
        '$schema' = 'https://schema.management.azure.com/schemas/2019-04-01/deploymentParameters.json#'
        contentVersion = '1.0.0.0'
        parameters = @{
            environmentName = @{ value = $config.EnvironmentName }
            appName = @{ value = $config.AppName }
            location = @{ value = $config.Location }
            entraTenantId = @{ value = $config.TenantId }
            entraClientId = @{ value = $config.ClientId }
            entraClientSecret = @{ value = $entraSecret }
            sqlAdminUsername = @{ value = $config.SqlAdminUsername }
            sqlAdminPassword = @{ value = $sqlPassword }
            sqlDatabaseName = @{ value = $config.SqlDatabaseName }
        }
    }
    $json = ConvertTo-Json -InputObject $deploymentParameters -Depth 10
    [System.IO.File]::WriteAllText($temporaryParameters, $json, [System.Text.UTF8Encoding]::new($false))

    $deploymentJson = & az deployment group create `
        --name ('vacaciones-' + $config.EnvironmentName) `
        --resource-group $config.ResourceGroup `
        --template-file (Join-Path $PSScriptRoot 'main.bicep') `
        --parameters ('@' + $temporaryParameters) `
        --output json
    if ($LASTEXITCODE -ne 0) { throw 'Falló el despliegue de infraestructura. Revisa el error de Azure CLI.' }
    $deployment = ($deploymentJson -join [Environment]::NewLine) | ConvertFrom-Json
    $functionName = $deployment.properties.outputs.functionName.value
    $functionUrl = $deployment.properties.outputs.functionUrl.value
    $serverFqdn = $deployment.properties.outputs.sqlServerFqdn.value
    $serverName = $serverFqdn -replace '\.database\.windows\.net$', ''
    $callbackUri = "$functionUrl/.auth/login/aad/callback"

    $existingRedirectUris = & az ad app show --id $config.ClientId --query 'web.redirectUris' --output json 2>$null
    if ($LASTEXITCODE -eq 0) {
        $redirectUris = @()
        if ($existingRedirectUris -and $existingRedirectUris -ne 'null') {
            $redirectUris = @($existingRedirectUris | ConvertFrom-Json)
        }
        if ($redirectUris -notcontains $callbackUri) {
            $redirectUris += $callbackUri
            $updateRedirectArgs = @('ad', 'app', 'update', '--id', $config.ClientId, '--web-redirect-uris') +
                $redirectUris + @('--output', 'none')
            & az @updateRedirectArgs
            if ($LASTEXITCODE -ne 0) {
                Write-Warning "No se pudo agregar el callback automáticamente. Agrégalo en Entra: $callbackUri"
            }
        }
    } else {
        Write-Warning "No se pudo leer el registro de Entra. Agrega manualmente este callback URI: $callbackUri"
    }

    & az sql server firewall-rule create `
        --resource-group $config.ResourceGroup `
        --server $serverName `
        --name 'AllowBootstrapClient' `
        --start-ip-address $config.SqlClientIp `
        --end-ip-address $config.SqlClientIp `
        --output none
    if ($LASTEXITCODE -ne 0) { throw 'No se pudo abrir temporalmente el acceso SQL desde SqlClientIp.' }
    $firewallRuleAdded = $true

    Push-Location $functionProject
    try {
        & npm install --omit=dev
        if ($LASTEXITCODE -ne 0) { throw 'No se pudieron instalar las dependencias de la API.' }

        $env:SQL_SERVER = $serverFqdn
        $env:SQL_DATABASE = $config.SqlDatabaseName
        $env:SQL_USERNAME = $config.SqlAdminUsername
        $env:SQL_PASSWORD = $sqlPassword
        $env:ADMIN_EMAIL = $config.AdminEmail
        $env:ADMIN_NAME = $config.AdminName
        $env:ADMIN_OBJECT_ID = $config.AdminObjectId
        & node .\scripts\bootstrap-db.js
        if ($LASTEXITCODE -ne 0) { throw 'No se pudo preparar Azure SQL.' }

        & func azure functionapp publish $functionName
        if ($LASTEXITCODE -ne 0) { throw 'No se pudo publicar el portal y la API.' }
    } finally {
        Remove-Item Env:\SQL_SERVER, Env:\SQL_DATABASE, Env:\SQL_USERNAME, Env:\SQL_PASSWORD `
            , Env:\ADMIN_EMAIL, Env:\ADMIN_NAME, Env:\ADMIN_OBJECT_ID -ErrorAction SilentlyContinue
        Pop-Location
    }

    Write-Host ''
    Write-Host 'Despliegue completado.'
    Write-Host "Portal: $functionUrl"
    Write-Host "Callback de Entra: $callbackUri"
    Write-Host 'Confirma que el URI esté en Entra > App registrations > Authentication > Web.'
    Write-Host 'Prueba de conexión: abre el portal e inicia sesión con la cuenta administradora configurada.'
} finally {
    if (Test-Path -LiteralPath $temporaryParameters) {
        Remove-Item -LiteralPath $temporaryParameters -Force
    }
    if ($firewallRuleAdded -and $serverName) {
        & az sql server firewall-rule delete `
            --resource-group $config.ResourceGroup `
            --server $serverName `
            --name 'AllowBootstrapClient' `
            --output none
        if ($LASTEXITCODE -ne 0) {
            Write-Warning 'No se pudo retirar automáticamente la regla temporal AllowBootstrapClient. Elimínala desde Azure Portal.'
        }
    }
    $entraSecret = $null
    $sqlPassword = $null
}
