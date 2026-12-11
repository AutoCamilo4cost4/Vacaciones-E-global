# Portal de vacaciones listo para Azure

Esta carpeta contiene una entrega independiente: portal web, API, Azure SQL y plantilla Bicep. El portal y la API se publican en la misma Function App, así que **no hace falta una URL de frontend ni configurar CORS**. Los archivos originales del proyecto no se modificaron.

## Work item pendiente

Antes de hacer cambios de código o crear una rama de trabajo, crea un Task en Azure DevOps:

- Título: `Config: ajustar parámetros de Azure automáticamente`
- Componente: `DevOps`
- Estado inicial: `New`
- Repositorio: `Vacaciones-E-global`
- Horas estimadas: la cantidad acordada antes de empezar

Cuando tengas el ID numérico del Task, escríbelo aquí y se usará en el nombre de rama `task-AB-<id>-config-azure`. No se crearán ramas ni commits hasta tener este identificador.

## Antes de desplegar

Necesitas Azure CLI, Azure Functions Core Tools v4 y Node.js 20. La cuenta que ejecuta el despliegue debe tener permisos para crear recursos en la suscripción y actualizar el registro de aplicación de Entra.

En `azure\config.psd1`, completa:

| Línea | Campo | Valor |
|---:|---|---|
| 2 | `TenantId` | ID de tu directorio Microsoft Entra |
| 3 | `SubscriptionId` | ID de la suscripción Azure |
| 4 | `ClientId` | ID de la aplicación registrada en Entra |
| 5–6 | `AdminEmail`, `AdminName` | Correo corporativo y nombre de la primera administradora |
| 7 | `AdminObjectId` | Object ID de esa cuenta; opcional, pero recomendado |
| 8 | `SqlClientIp` | Tu IPv4 pública; solo se abre temporalmente para inicializar SQL |

`ClientId` requiere un **client secret** vigente. El despliegue lo solicita de forma segura en la consola; también solicita una nueva contraseña SQL. No pegues secretos en el archivo ni los envíes por chat.

La aplicación de Entra debe ser de una sola organización (single tenant). El script intenta agregar y conservar el callback de Azure automáticamente. Después del despliegue, confirma que Entra tenga esta URI en **App registrations > Authentication > Web**:

```text
https://<nombre-function-app>.azurewebsites.net/.auth/login/aad/callback
```

La URL exacta se imprime al final del despliegue. Si el usuario de Azure no tiene permisos para modificar la aplicación, agrega la URI manualmente.

## Desplegar

Desde PowerShell:

```powershell
cd C:\Users\cacosta\Desktop\vaci\Entrega_Azure\azure
.\deploy.ps1
```

Si la política local bloquea scripts, abre PowerShell con:

```powershell
powershell -ExecutionPolicy Bypass -File .\deploy.ps1
```

El script crea los recursos, guarda los secretos en Key Vault, limita el firewall SQL a las IP de salida de la Function App, prepara Azure SQL desde tu IP temporal, registra la primera cuenta administradora, publica la web/API y retira la regla temporal del equipo.

Al terminar, abre la URL `Portal` que imprime la consola e inicia sesión con la cuenta administradora configurada. La autenticación es Microsoft Entra; no se usan contraseñas temporales ni códigos de correo dentro del portal. Administración puede autorizar coordinadores, asignar centros y administrar el personal de reemplazo.

## Datos y configuración pendientes

- Agrega coordinadores y personal desde Administración.
- `dbo.Festivos` y `dbo.Saldos` empiezan vacías. Si vas a usar días festivos o validar saldo, carga esas filas en Azure SQL antes de las solicitudes.
- Esta entrega crea una base nueva; no importa automáticamente el contenido de Google Sheets ni solicitudes anteriores.
- Si necesitas acceder a SQL desde tu equipo después del despliegue, agrega temporalmente tu IP en **SQL server > Networking** y retírala al terminar.
- Los avisos por correo de la versión anterior de Apps Script no están conectados en esta entrega; el portal indica cuando no se envió un aviso. MFA debe exigirse con una política de Acceso Condicional de Entra.

## Estructura

- `azure\config.psd1`: identificadores y datos no secretos que debes completar.
- `azure\deploy.ps1`: despliegue interactivo.
- `azure\main.bicep`: infraestructura y autenticación de Entra.
- `azure\sql\schema.sql`: esquema de Azure SQL.
- `azure-functions\public`: páginas del portal.
- `azure-functions\src`: API y conexión SQL.

