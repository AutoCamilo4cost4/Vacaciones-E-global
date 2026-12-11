import sql from 'mssql';

let pool;

export async function getPool() {
  if (pool) return pool;

  if (!process.env.SQL_SERVER || !process.env.SQL_DATABASE) {
    throw new Error('La configuración SQL de Azure no está completa.');
  }

  pool = await sql.connect({
    server: process.env.SQL_SERVER,
    database: process.env.SQL_DATABASE,
    user: process.env.SQL_USERNAME,
    password: process.env.SQL_PASSWORD,
    port: 1433,
    options: {
      encrypt: true,
      trustServerCertificate: false
    }
  });

  return pool;
}
