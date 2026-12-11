import { readFile } from 'node:fs/promises';
import sql from 'mssql';

const required = ['SQL_SERVER', 'SQL_DATABASE', 'SQL_USERNAME', 'SQL_PASSWORD', 'ADMIN_EMAIL', 'ADMIN_NAME'];
for (const name of required) {
  if (!process.env[name]) throw new Error(`Falta configurar ${name}.`);
}

if (!/^[^\s@]+@[^\s@]+\.com\.co$/i.test(process.env.ADMIN_EMAIL)) {
  throw new Error('ADMIN_EMAIL debe pertenecer al dominio @e-global.com.co.');
}

const pool = await sql.connect({
  server: process.env.SQL_SERVER,
  database: process.env.SQL_DATABASE,
  user: process.env.SQL_USERNAME,
  password: process.env.SQL_PASSWORD,
  port: 1433,
  options: { encrypt: true, trustServerCertificate: false }
});

try {
  const schema = await readFile(new URL('../../azure/sql/schema.sql', import.meta.url), 'utf8');
  await pool.request().batch(schema);
  await pool.request()
    .input('email', sql.NVarChar(320), process.env.ADMIN_EMAIL.trim().toLowerCase())
    .input('name', sql.NVarChar(120), process.env.ADMIN_NAME.trim())
    .input('objectId', sql.NVarChar(64), process.env.ADMIN_OBJECT_ID || null)
    .query(`
      IF EXISTS (SELECT 1 FROM dbo.Usuarios WHERE LOWER(Correo) = LOWER(@email))
        UPDATE dbo.Usuarios
        SET Correo = @email, EntraObjectId = COALESCE(@objectId, EntraObjectId),
            Nombre = @name, Rol = 'Administrador', Centros = '', Activo = 1,
            Modificado = SYSUTCDATETIME()
        WHERE LOWER(Correo) = LOWER(@email)
      ELSE
        INSERT INTO dbo.Usuarios (Correo, EntraObjectId, Nombre, Rol, Centros, Activo)
        VALUES (@email, @objectId, @name, 'Administrador', '', 1)
    `);
  console.log('Esquema aplicado y cuenta administradora inicial autorizada.');
} finally {
  await pool.close();
}
