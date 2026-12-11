SET XACT_ABORT ON;
BEGIN TRANSACTION;

IF OBJECT_ID('dbo.Logs', 'U') IS NULL
CREATE TABLE dbo.Logs (
    Id bigint IDENTITY(1,1) PRIMARY KEY,
    Fecha datetime2 NOT NULL DEFAULT SYSUTCDATETIME(),
    Proceso nvarchar(100) NOT NULL,
    Resultado nvarchar(30) NOT NULL,
    Detalle nvarchar(500) NULL
);

IF OBJECT_ID('dbo.Usuarios', 'U') IS NULL
CREATE TABLE dbo.Usuarios (
    Correo nvarchar(320) NOT NULL PRIMARY KEY,
    EntraObjectId nvarchar(64) NULL,
    Nombre nvarchar(120) NOT NULL,
    Rol nvarchar(30) NOT NULL CHECK (Rol IN ('Administrador', 'Coordinador')),
    Centros nvarchar(max) NOT NULL DEFAULT '',
    Activo bit NOT NULL DEFAULT 1,
    DebeCambiarPassword bit NOT NULL DEFAULT 0,
    Creado datetime2 NOT NULL DEFAULT SYSUTCDATETIME(),
    Modificado datetime2 NOT NULL DEFAULT SYSUTCDATETIME()
);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_Usuarios_EntraObjectId' AND object_id = OBJECT_ID('dbo.Usuarios'))
BEGIN
    CREATE UNIQUE INDEX UX_Usuarios_EntraObjectId
    ON dbo.Usuarios(EntraObjectId)
    WHERE EntraObjectId IS NOT NULL;
END;

IF OBJECT_ID('dbo.Personal', 'U') IS NULL
CREATE TABLE dbo.Personal (
    Id uniqueidentifier NOT NULL PRIMARY KEY,
    Nombre nvarchar(120) NOT NULL,
    Centro nvarchar(120) NOT NULL DEFAULT 'Maite',
    Activo bit NOT NULL DEFAULT 1
);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_Personal_Nombre' AND object_id = OBJECT_ID('dbo.Personal'))
    CREATE UNIQUE INDEX UX_Personal_Nombre ON dbo.Personal(Nombre);

IF OBJECT_ID('dbo.Festivos', 'U') IS NULL
CREATE TABLE dbo.Festivos (
    Fecha date NOT NULL PRIMARY KEY
);

IF OBJECT_ID('dbo.Saldos', 'U') IS NULL
CREATE TABLE dbo.Saldos (
    Correo nvarchar(320) NOT NULL PRIMARY KEY,
    DiasDisponibles int NOT NULL,
    Actualizado datetime2 NOT NULL DEFAULT SYSUTCDATETIME(),
    CONSTRAINT FK_Saldos_Usuarios FOREIGN KEY (Correo) REFERENCES dbo.Usuarios(Correo)
);

IF OBJECT_ID('dbo.Solicitudes', 'U') IS NULL
CREATE TABLE dbo.Solicitudes (
    Id uniqueidentifier NOT NULL PRIMARY KEY,
    Creado datetime2 NOT NULL DEFAULT SYSUTCDATETIME(),
    Correo nvarchar(320) NOT NULL,
    Nombre nvarchar(120) NOT NULL,
    Centro nvarchar(120) NOT NULL,
    Tipo nvarchar(30) NOT NULL DEFAULT 'Vacaciones',
    Desde date NOT NULL,
    Hasta date NOT NULL,
    Dias int NOT NULL,
    Titulo nvarchar(120) NOT NULL,
    Detalle nvarchar(500) NOT NULL DEFAULT '',
    Estado nvarchar(30) NOT NULL CHECK (Estado IN ('Pendiente', 'Aprobado', 'Rechazado')),
    ResueltoPor nvarchar(320) NULL,
    Resuelto datetime2 NULL,
    ReemplazoId uniqueidentifier NULL,
    DiasInduccion int NOT NULL DEFAULT 0 CHECK (DiasInduccion BETWEEN 0 AND 60),
    PersonaReemplazada nvarchar(120) NOT NULL,
    RowVersion rowversion,
    CONSTRAINT FK_Solicitudes_Usuarios FOREIGN KEY (Correo) REFERENCES dbo.Usuarios(Correo),
    CONSTRAINT FK_Solicitudes_Personal FOREIGN KEY (ReemplazoId) REFERENCES dbo.Personal(Id),
    CONSTRAINT CK_Solicitudes_Fecha CHECK (Hasta >= Desde)
);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_Solicitudes_Estado_Fecha' AND object_id = OBJECT_ID('dbo.Solicitudes'))
    CREATE INDEX IX_Solicitudes_Estado_Fecha ON dbo.Solicitudes(Estado, Desde, Hasta);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_Solicitudes_Correo' AND object_id = OBJECT_ID('dbo.Solicitudes'))
    CREATE INDEX IX_Solicitudes_Correo ON dbo.Solicitudes(Correo);

COMMIT;
