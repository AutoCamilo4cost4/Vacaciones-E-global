import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { app } from '@azure/functions';
import sql from 'mssql';
import { getPool } from './db.js';
import { getPrincipal } from './auth.js';
import { addDays, countWorkdays, dateOnly, reserveStart } from './date-utils.js';

const TZ = 'America/Bogota';
const TYPES = ['Vacaciones'];

class AppError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function validDateRange(from, to) {
  const start = dateOnly(from);
  const end = dateOnly(to);
  if (!start || !end) throw new AppError('Selecciona fechas válidas.');
  if (start < todayInBogota() || end < start) {
    throw new AppError('Revisa las fechas: el inicio no puede ser anterior a hoy ni posterior al fin.');
  }
  return { start, end };
}

function todayInBogota() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date());
  const value = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${value.year}-${value.month}-${value.day}`;
}

function parseInduction(value) {
  const days = Number(value);
  if (!Number.isInteger(days) || days < 0 || days > 60) {
    throw new AppError('Los días de inducción deben ser un número entero entre 0 y 60.');
  }
  return days;
}

function splitCenters(value) {
  return String(value || '').split(';').map(center => center.trim()).filter(Boolean);
}

function isActive(value) {
  return value === true || value === 1;
}

async function getHolidays(executor) {
  const result = await executor.request().query('SELECT Fecha FROM dbo.Festivos');
  return new Set(result.recordset.map(row => dateOnly(row.Fecha)));
}

async function loadUser(request, roles) {
  const principal = getPrincipal(request);
  if (!principal.correo.endsWith('@e-global.com.co')) {
    throw new AppError('Debes iniciar sesión con una cuenta @e-global.com.co.', 403);
  }
  const pool = await getPool();
  const result = await pool.request()
    .input('correo', sql.NVarChar(320), principal.correo)
    .input('objectId', sql.NVarChar(64), principal.objectId)
    .query(`
      SELECT TOP 1 Correo, EntraObjectId, Nombre, Rol, Centros, Activo
      FROM dbo.Usuarios
      WHERE Activo = 1
        AND (
          (EntraObjectId IS NOT NULL AND @objectId IS NOT NULL AND EntraObjectId = @objectId)
          OR (EntraObjectId IS NULL AND LOWER(Correo) = LOWER(@correo))
        )
    `);
  const user = result.recordset[0];
  if (!user) throw new AppError('Tu cuenta no tiene acceso a esta aplicación.', 403);
  if (roles && !roles.includes(user.Rol)) throw new AppError('No tienes permiso para esta acción.', 403);
  if (principal.objectId && !user.EntraObjectId) {
    const linked = await pool.request()
      .input('objectId', sql.NVarChar(64), principal.objectId)
      .input('correo', sql.NVarChar(320), user.Correo)
      .query('SELECT 1 FROM dbo.Usuarios WHERE EntraObjectId = @objectId AND Correo <> @correo');
    if (linked.recordset.length) throw new AppError('La identidad de Microsoft Entra ya está vinculada a otra cuenta.', 403);
    await pool.request()
      .input('objectId', sql.NVarChar(64), principal.objectId)
      .input('correo', sql.NVarChar(320), user.Correo)
      .query('UPDATE dbo.Usuarios SET EntraObjectId = @objectId WHERE Correo = @correo AND EntraObjectId IS NULL');
    user.EntraObjectId = principal.objectId;
  }
  return { principal, user, pool };
}

async function currentProfile(request) {
  const { user, pool } = await loadUser(request);
  const balance = await pool.request()
    .input('correo', sql.NVarChar(320), user.Correo)
    .query('SELECT DiasDisponibles FROM dbo.Saldos WHERE Correo = @correo');
  const centerRows = user.Rol === 'Administrador'
    ? await pool.request().query('SELECT Centros FROM dbo.Usuarios WHERE Activo = 1')
    : null;
  const centers = user.Rol === 'Administrador'
    ? [...new Set(centerRows.recordset.flatMap(row => splitCenters(row.Centros)))].sort()
    : splitCenters(user.Centros);
  return {
    correo: user.Correo,
    nombre: user.Nombre,
    rol: user.Rol,
    tipos: TYPES,
    saldo: balance.recordset.length ? balance.recordset[0].DiasDisponibles : null,
    centros: centers
  };
}

function toRequest(row) {
  return {
    id: String(row.Id),
    nombre: row.Nombre,
    centro: row.Centro,
    tipo: row.Tipo,
    desde: dateOnly(row.Desde),
    hasta: dateOnly(row.Hasta),
    dias: row.Dias,
    titulo: row.Titulo,
    detalle: row.Detalle,
    estado: row.Estado,
    personaReemplazada: row.PersonaReemplazada || '',
    reemplazo: row.ReemplazoNombre || (row.ReemplazoId ? String(row.ReemplazoId) : ''),
    reemplazoId: row.ReemplazoId ? String(row.ReemplazoId) : '',
    diasInduccion: Number(row.DiasInduccion || 0)
  };
}

async function getRequest(pool, id, transaction) {
  const executor = transaction || pool;
  const result = await executor.request()
    .input('id', sql.UniqueIdentifier, id)
    .query(`
      SELECT s.*, p.Nombre AS ReemplazoNombre
      FROM dbo.Solicitudes s
      LEFT JOIN dbo.Personal p ON p.Id = s.ReemplazoId
      WHERE s.Id = @id
    `);
  return result.recordset[0] || null;
}

async function allRequests(pool) {
  const result = await pool.request().query(`
    SELECT s.*, p.Nombre AS ReemplazoNombre
    FROM dbo.Solicitudes s
    LEFT JOIN dbo.Personal p ON p.Id = s.ReemplazoId
  `);
  return result.recordset;
}

async function ensureAvailable(executor, personId, from, to, induction, holidays, excludeId) {
  const assignments = await executor.request()
    .input('personId', sql.UniqueIdentifier, personId)
    .query(`
      SELECT Id, Centro, Desde, Hasta, DiasInduccion
      FROM dbo.Solicitudes
      WHERE Estado = 'Aprobado' AND ReemplazoId = @personId
    `);
  const requestedStart = reserveStart(from, induction, holidays);
  const conflict = assignments.recordset.find(row => {
    if (excludeId && String(row.Id) === String(excludeId)) return false;
    const assignedFrom = dateOnly(row.Desde);
    const assignedTo = dateOnly(row.Hasta);
    const assignedStart = reserveStart(assignedFrom, Number(row.DiasInduccion || 0), holidays);
    return assignedStart <= to && assignedTo >= requestedStart;
  });
  if (conflict) {
    const start = reserveStart(dateOnly(conflict.Desde), Number(conflict.DiasInduccion || 0), holidays);
    throw new AppError(`El reemplazo ya tiene una asignación aprobada en ${conflict.Centro} (${start} a ${dateOnly(conflict.Hasta)}).`);
  }
}

async function createRequest(request, data) {
  const { user, pool } = await loadUser(request, ['Coordinador']);
  const { start, end } = validDateRange(data.desde, data.hasta);
  const project = String(data.proyecto || data.centro || '').trim();
  const person = String(data.personaReemplazada || '').trim();
  const title = String(data.titulo || '').trim();
  const detail = String(data.detalle || '').trim();
  const induction = parseInduction(data.diasInduccion);
  if (!project || project.length > 120) throw new AppError('Escribe un proyecto válido (máximo 120 caracteres).');
  if (!person || person.length > 120) throw new AppError('Escribe la persona a reemplazar (máximo 120 caracteres).');
  if (data.tipo !== 'Vacaciones' || !title || title.length > 120 || detail.length > 500) {
    throw new AppError('Revisa el tipo, el título y el detalle de la solicitud.');
  }

  const transaction = new sql.Transaction(pool);
  await transaction.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);
  try {
    const holidays = await getHolidays(transaction);
    const days = countWorkdays(start, end, holidays);
    if (days < 1) throw new AppError('El rango no incluye días hábiles.');
    const balance = await transaction.request()
      .input('correo', sql.NVarChar(320), user.Correo)
      .query('SELECT DiasDisponibles FROM dbo.Saldos WITH (UPDLOCK, HOLDLOCK) WHERE Correo = @correo');
    if (balance.recordset.length && days > balance.recordset[0].DiasDisponibles) {
      throw new AppError(`Pides ${days} días y tu saldo es ${balance.recordset[0].DiasDisponibles}.`);
    }
    await transaction.request()
      .input('id', sql.UniqueIdentifier, randomUUID())
      .input('correo', sql.NVarChar(320), user.Correo)
      .input('nombre', sql.NVarChar(120), user.Nombre)
      .input('centro', sql.NVarChar(120), project)
      .input('desde', sql.Date, start)
      .input('hasta', sql.Date, end)
      .input('dias', sql.Int, days)
      .input('titulo', sql.NVarChar(120), title)
      .input('detalle', sql.NVarChar(500), detail)
      .input('induccion', sql.Int, induction)
      .input('persona', sql.NVarChar(120), person)
      .query(`
        INSERT INTO dbo.Solicitudes
          (Id, Correo, Nombre, Centro, Tipo, Desde, Hasta, Dias, Titulo, Detalle,
           Estado, DiasInduccion, PersonaReemplazada)
        VALUES
          (@id, @correo, @nombre, @centro, 'Vacaciones', @desde, @hasta, @dias,
           @titulo, @detalle, 'Pendiente', @induccion, @persona)
      `);
    await transaction.commit();
    return { dias: days, correoEnviado: false };
  } catch (error) {
    await rollback(transaction, error);
    throw error;
  }
}

async function modifyRequest(request, id, data) {
  const { user, pool } = await loadUser(request, ['Coordinador']);
  const { start, end } = validDateRange(data.desde, data.hasta);
  const project = String(data.proyecto || '').trim();
  const person = String(data.personaReemplazada || '').trim();
  const title = String(data.titulo || '').trim();
  const detail = String(data.detalle || '').trim();
  const induction = parseInduction(data.diasInduccion);
  if (!project || project.length > 120 || !person || person.length > 120) {
    throw new AppError('Escribe un proyecto y una persona a reemplazar válidos (máximo 120 caracteres).');
  }
  if (data.tipo !== 'Vacaciones' || !title || title.length > 120 || detail.length > 500) {
    throw new AppError('Revisa el tipo, el título y el detalle de la solicitud.');
  }

  const transaction = new sql.Transaction(pool);
  await transaction.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);
  try {
    const old = await transaction.request()
      .input('id', sql.UniqueIdentifier, id)
      .input('correo', sql.NVarChar(320), user.Correo)
      .query(`
        SELECT * FROM dbo.Solicitudes WITH (UPDLOCK, HOLDLOCK)
        WHERE Id = @id AND Correo = @correo
      `);
    const current = old.recordset[0];
    if (!current || current.Estado !== 'Aprobado') {
      throw new AppError('Solo puedes modificar solicitudes aprobadas de tu cuenta.', 403);
    }
    const holidays = await getHolidays(transaction);
    const days = countWorkdays(start, end, holidays);
    if (days < 1) throw new AppError('El rango no incluye días hábiles.');
    const balance = await transaction.request()
      .input('correo', sql.NVarChar(320), user.Correo)
      .query('SELECT DiasDisponibles FROM dbo.Saldos WITH (UPDLOCK, HOLDLOCK) WHERE Correo = @correo');
    if (balance.recordset.length &&
        days > Number(balance.recordset[0].DiasDisponibles) + Number(current.Dias || 0)) {
      throw new AppError(`Pides ${days} días y el saldo disponible restaurado sería ${Number(balance.recordset[0].DiasDisponibles) + Number(current.Dias || 0)}.`);
    }
    if (balance.recordset.length) {
      await transaction.request()
        .input('correo', sql.NVarChar(320), user.Correo)
        .input('restored', sql.Int, Number(balance.recordset[0].DiasDisponibles) + Number(current.Dias || 0))
        .query('UPDATE dbo.Saldos SET DiasDisponibles = @restored, Actualizado = SYSUTCDATETIME() WHERE Correo = @correo');
    }
    await transaction.request()
      .input('id', sql.UniqueIdentifier, id)
      .input('centro', sql.NVarChar(120), project)
      .input('desde', sql.Date, start)
      .input('hasta', sql.Date, end)
      .input('dias', sql.Int, days)
      .input('titulo', sql.NVarChar(120), title)
      .input('detalle', sql.NVarChar(500), detail)
      .input('induccion', sql.Int, induction)
      .input('persona', sql.NVarChar(120), person)
      .query(`
        UPDATE dbo.Solicitudes
        SET Centro = @centro, Tipo = 'Vacaciones', Desde = @desde, Hasta = @hasta,
            Dias = @dias, Titulo = @titulo, Detalle = @detalle, Estado = 'Pendiente',
            ResueltoPor = NULL, Resuelto = NULL, ReemplazoId = NULL,
            DiasInduccion = @induccion, PersonaReemplazada = @persona
        WHERE Id = @id
      `);
    await transaction.commit();
    return { dias, estado: 'Pendiente', correoEnviado: false };
  } catch (error) {
    await rollback(transaction, error);
    throw error;
  }
}

async function rollback(transaction, originalError) {
  try {
    await transaction.rollback();
  } catch (rollbackError) {
    console.error('Falló la reversión de la transacción SQL:', rollbackError);
  }
  return originalError;
}

async function myRequests(request) {
  const { user, pool } = await loadUser(request, ['Coordinador']);
  const result = await pool.request()
    .input('correo', sql.NVarChar(320), user.Correo)
    .query(`
      SELECT s.*, p.Nombre AS ReemplazoNombre
      FROM dbo.Solicitudes s
      LEFT JOIN dbo.Personal p ON p.Id = s.ReemplazoId
      WHERE s.Correo = @correo
      ORDER BY s.Creado DESC
    `);
  return result.recordset.map(toRequest);
}

async function cancelRequest(request, id) {
  const { user, pool } = await loadUser(request, ['Coordinador']);
  const result = await pool.request()
    .input('id', sql.UniqueIdentifier, id)
    .input('correo', sql.NVarChar(320), user.Correo)
    .query(`
      DELETE FROM dbo.Solicitudes
      WHERE Id = @id AND Correo = @correo AND Estado = 'Pendiente'
    `);
  if (!result.rowsAffected[0]) throw new AppError('Solo puedes cancelar solicitudes pendientes.');
  return true;
}

async function requestsForAdmin(request) {
  const { pool } = await loadUser(request, ['Administrador']);
  const rows = await allRequests(pool);
  return rows.sort((a, b) => new Date(b.Creado) - new Date(a.Creado)).map(toRequest);
}

async function getAvailability(request, id) {
  const { pool } = await loadUser(request, ['Administrador']);
  const item = await getRequest(pool, id);
  if (!item || item.Estado !== 'Pendiente') {
    throw new AppError('No puedes consultar la disponibilidad de esta solicitud.', 403);
  }
  const holidays = await getHolidays(pool);
  const induction = parseInduction(item.DiasInduccion);
  const start = reserveStart(dateOnly(item.Desde), induction, holidays);
  const end = dateOnly(item.Hasta);
  const personnel = await pool.request().query('SELECT Id, Nombre, Centro FROM dbo.Personal WHERE Activo = 1 ORDER BY Nombre');
  const approved = (await allRequests(pool)).filter(row => row.Estado === 'Aprobado');
  const people = personnel.recordset.map(person => {
    const assignments = approved.filter(row => String(row.ReemplazoId) === String(person.Id)).map(row => {
      const assignedStart = reserveStart(dateOnly(row.Desde), Number(row.DiasInduccion || 0), holidays);
      return {
        persona: row.PersonaReemplazada || row.Nombre,
        centro: row.Centro,
        desde: dateOnly(row.Desde),
        hasta: dateOnly(row.Hasta),
        desdeReserva: assignedStart,
        diasInduccion: Number(row.DiasInduccion || 0)
      };
    });
    const conflicts = assignments.filter(row => row.desdeReserva <= end && row.hasta >= start);
    return {
      id: String(person.Id),
      nombre: person.Nombre,
      centro: person.Centro,
      disponible: conflicts.length === 0,
      asignaciones: assignments
    };
  });
  return { desdeReserva: start, hasta: end, people };
}

async function resolveRequest(request, id, state, personId) {
  const { user, pool } = await loadUser(request, ['Administrador']);
  if (!['Aprobado', 'Rechazado'].includes(state)) throw new AppError('Estado no válido.');
  const transaction = new sql.Transaction(pool);
  await transaction.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);
  try {
    const result = await transaction.request()
      .input('id', sql.UniqueIdentifier, id)
      .query("SELECT * FROM dbo.Solicitudes WITH (UPDLOCK, HOLDLOCK) WHERE Id = @id");
    const item = result.recordset[0];
    if (!item) throw new AppError('No puedes gestionar esta solicitud.', 403);
    if (item.Estado !== 'Pendiente') throw new AppError('Esta solicitud ya fue resuelta.');

    let person = null;
    if (state === 'Aprobado') {
      const selected = await transaction.request()
        .input('personId', sql.UniqueIdentifier, personId)
        .query('SELECT Id, Nombre FROM dbo.Personal WHERE Id = @personId AND Activo = 1');
      person = selected.recordset[0] || null;
      if (!person) throw new AppError('Selecciona un reemplazo activo.');
      const holidays = await getHolidays(transaction);
      await ensureAvailable(transaction, String(person.Id), dateOnly(item.Desde), dateOnly(item.Hasta),
        parseInduction(item.DiasInduccion), holidays, String(item.Id));
      const deduction = await transaction.request()
        .input('correo', sql.NVarChar(320), item.Correo)
        .input('days', sql.Int, item.Dias)
        .query(`
          UPDATE dbo.Saldos
          SET DiasDisponibles = DiasDisponibles - @days, Actualizado = SYSUTCDATETIME()
          WHERE Correo = @correo AND DiasDisponibles >= @days
        `);
      if (!deduction.rowsAffected[0]) {
        const balance = await transaction.request()
          .input('correo', sql.NVarChar(320), item.Correo)
          .query('SELECT DiasDisponibles FROM dbo.Saldos WHERE Correo = @correo');
        if (balance.recordset.length) throw new AppError('El saldo ya no alcanza para aprobar esta solicitud.');
      }
    }
    await transaction.request()
      .input('id', sql.UniqueIdentifier, id)
      .input('state', sql.NVarChar(30), state)
      .input('resolver', sql.NVarChar(320), user.Correo)
      .input('personId', sql.UniqueIdentifier, person ? person.Id : null)
      .query(`
        UPDATE dbo.Solicitudes
        SET Estado = @state, ResueltoPor = @resolver, Resuelto = SYSUTCDATETIME(),
            ReemplazoId = @personId
        WHERE Id = @id
      `);
    await transaction.commit();
    return { ok: true, correoEnviado: false };
  } catch (error) {
    await rollback(transaction, error);
    throw error;
  }
}

async function listUsers(request) {
  const { pool } = await loadUser(request, ['Administrador']);
  const result = await pool.request().query(`
    SELECT Correo, Nombre, Rol, Centros, Activo
    FROM dbo.Usuarios
    WHERE Rol IN ('Administrador', 'Coordinador')
    ORDER BY Nombre
  `);
  return result.recordset.map(user => ({
    correo: user.Correo,
    nombre: user.Nombre,
    rol: user.Rol,
    centros: user.Centros || '',
    activo: isActive(user.Activo),
    debeCambiarPassword: false
  }));
}

async function saveUser(request, data) {
  await loadUser(request, ['Administrador']);
  const email = String(data.correo || '').trim().toLowerCase();
  const name = String(data.nombre || '').trim();
  const centers = splitCenters(data.centros).join(';');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !email.endsWith('@e-global.com.co') || !name || name.length > 120) {
    throw new AppError('Escribe un correo corporativo @e-global.com.co y un nombre válidos.');
  }
  if (data.rol !== 'Coordinador') throw new AppError('Solo puedes crear cuentas de coordinador.');
  const active = data.activo === true;
  const pool = await getPool();
  const existing = await pool.request()
    .input('correo', sql.NVarChar(320), email)
    .query('SELECT Rol FROM dbo.Usuarios WHERE LOWER(Correo) = LOWER(@correo)');
  if (existing.recordset[0] && existing.recordset[0].Rol === 'Administrador') {
    throw new AppError('No puedes modificar una cuenta de administrador.', 403);
  }
  await pool.request()
    .input('correo', sql.NVarChar(320), email)
    .input('nombre', sql.NVarChar(120), name)
    .input('centros', sql.NVarChar(sql.MAX), centers)
    .input('activo', sql.Bit, active)
    .query(`
      IF EXISTS (SELECT 1 FROM dbo.Usuarios WHERE LOWER(Correo) = LOWER(@correo))
        UPDATE dbo.Usuarios
        SET Correo = @correo, Nombre = @nombre, Centros = @centros, Activo = @activo,
            Modificado = SYSUTCDATETIME()
        WHERE LOWER(Correo) = LOWER(@correo)
      ELSE
        INSERT INTO dbo.Usuarios (Correo, Nombre, Rol, Centros, Activo)
        VALUES (@correo, @nombre, 'Coordinador', @centros, @activo)
    `);
  return true;
}

async function listPersonnel(request) {
  const { pool } = await loadUser(request, ['Administrador']);
  const result = await pool.request().query('SELECT Id, Nombre, Centro, Activo FROM dbo.Personal ORDER BY Nombre');
  return result.recordset.map(person => ({
    id: String(person.Id),
    nombre: person.Nombre,
    centro: person.Centro || '',
    activo: isActive(person.Activo)
  }));
}

async function savePersonnel(request, data) {
  await loadUser(request, ['Administrador']);
  const name = String(data.nombre || '').trim();
  if (!name || name.length > 120) throw new AppError('Escribe un nombre válido (máximo 120 caracteres).');
  const active = data.activo === true;
  const pool = await getPool();
  const duplicate = await pool.request()
    .input('name', sql.NVarChar(120), name)
    .input('id', sql.UniqueIdentifier, data.id || null)
    .query(`
      SELECT TOP 1 Id FROM dbo.Personal
      WHERE LOWER(LTRIM(RTRIM(Nombre))) = LOWER(@name)
        AND (@id IS NULL OR Id <> @id)
    `);
  if (duplicate.recordset.length) throw new AppError('Ya existe una persona registrada con ese nombre.');

  if (data.id) {
    const updated = await pool.request()
      .input('id', sql.UniqueIdentifier, data.id)
      .input('name', sql.NVarChar(120), name)
      .input('active', sql.Bit, active)
      .query('UPDATE dbo.Personal SET Nombre = @name, Centro = N\'Maite\', Activo = @active WHERE Id = @id');
    if (!updated.rowsAffected[0]) throw new AppError('No se encontró la persona seleccionada.');
  } else {
    await pool.request()
      .input('id', sql.UniqueIdentifier, randomUUID())
      .input('name', sql.NVarChar(120), name)
      .input('active', sql.Bit, active)
      .query('INSERT INTO dbo.Personal (Id, Nombre, Centro, Activo) VALUES (@id, @name, N\'Maite\', @active)');
  }
  return true;
}

async function getReplacementList(request, center) {
  const { user, pool } = await loadUser(request, ['Coordinador', 'Administrador']);
  const requestedCenter = String(center || '').trim();
  let authorized = splitCenters(user.Centros).includes(requestedCenter);
  if (user.Rol === 'Administrador') {
    const coordinators = await pool.request()
      .query("SELECT Centros FROM dbo.Usuarios WHERE Activo = 1 AND Rol = 'Coordinador'");
    authorized = coordinators.recordset.some(row => splitCenters(row.Centros).includes(requestedCenter));
  }
  if (!center || !authorized) throw new AppError('No tienes acceso a ese centro de costo.', 403);
  const result = await pool.request()
    .input('center', sql.NVarChar(120), center)
    .query('SELECT Id, Nombre FROM dbo.Personal WHERE Activo = 1 AND Centro = @center ORDER BY Nombre');
  return result.recordset.map(person => ({ id: String(person.Id), nombre: person.Nombre }));
}

async function getCalendar(request, year, month) {
  const { user, pool } = await loadUser(request);
  const y = Number(year);
  const m = Number(month);
  if (!Number.isInteger(y) || y < 2000 || y > 2100 || !Number.isInteger(m) || m < 1 || m > 12) {
    throw new AppError('El mes solicitado no es válido.');
  }
  const start = `${y}-${String(m).padStart(2, '0')}-01`;
  const end = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
  const result = await pool.request()
    .input('start', sql.Date, start)
    .input('end', sql.Date, end)
    .input('email', sql.NVarChar(320), user.Correo)
    .input('centers', sql.NVarChar(sql.MAX), user.Centros || '')
    .input('isAdmin', sql.Bit, user.Rol === 'Administrador')
    .query(`
      SELECT Nombre, Centro, Tipo, Desde, Hasta
      FROM dbo.Solicitudes
      WHERE Estado = 'Aprobado' AND Desde < @end AND Hasta >= @start
        AND (@isAdmin = 1 OR Correo = @email OR EXISTS (
          SELECT 1 FROM STRING_SPLIT(@centers, ';') c WHERE LTRIM(RTRIM(c.value)) = Centro
        ))
    `);
  return result.recordset.map(row => ({
    nombre: row.Nombre,
    centro: row.Centro,
    tipo: row.Tipo,
    desde: dateOnly(row.Desde),
    hasta: dateOnly(row.Hasta)
  }));
}

function dateTimeBogota(value) {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('es-CO', {
    timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: false
  }).format(date);
}

async function monthlyReport(request, from, to) {
  const { pool } = await loadUser(request, ['Administrador']);
  const start = dateOnly(from);
  const end = dateOnly(to);
  if (!start || !end || end < start) throw new AppError('El rango de fechas del informe no es válido.');
  const rows = await pool.request()
    .input('start', sql.Date, start)
    .input('end', sql.Date, end)
    .query(`
      SELECT s.Creado, s.PersonaReemplazada, s.Nombre AS Coordinador, s.Centro,
             s.Desde, s.Hasta, s.DiasInduccion, p.Nombre AS Reemplazo
      FROM dbo.Solicitudes s
      INNER JOIN dbo.Personal p ON p.Id = s.ReemplazoId
      WHERE s.Estado = 'Aprobado'
    `);
  const holidays = await getHolidays(pool);
  const filtered = rows.recordset.map(row => {
    const induction = Number(row.DiasInduccion || 0);
    return {
      creado: dateTimeBogota(row.Creado),
      personaReemplazada: row.PersonaReemplazada || row.Coordinador,
      proyecto: row.Centro,
      reemplazo: row.Reemplazo,
      coordinador: row.Coordinador,
      desdeReserva: reserveStart(dateOnly(row.Desde), induction, holidays),
      desde: dateOnly(row.Desde),
      hasta: dateOnly(row.Hasta),
      diasInduccion: induction
    };
  }).filter(row => row.desdeReserva <= end && row.hasta >= start)
    .sort((a, b) => a.desdeReserva.localeCompare(b.desdeReserva) || a.reemplazo.localeCompare(b.reemplazo));
  return { desde: start, hasta: end, filas: filtered };
}

async function dispatch(request, action, args) {
  switch (action) {
    case 'yo': return currentProfile(request);
    case 'reemplazos': return getReplacementList(request, args[0]);
    case 'calendario': return getCalendar(request, args[0], args[1]);
    case 'informeMensualReemplazos': return monthlyReport(request, args[0], args[1]);
    case 'crear': return createRequest(request, args[0] || {});
    case 'modificarSolicitud': return modifyRequest(request, args[0], args[1] || {});
    case 'mias': return myRequests(request);
    case 'cancelar': return cancelRequest(request, args[0]);
    case 'porGestionar': return requestsForAdmin(request);
    case 'disponibilidadReemplazos': return getAvailability(request, args[0]);
    case 'resolver': return resolveRequest(request, args[0], args[1], args[2]);
    case 'usuarios': return listUsers(request);
    case 'guardarUsuario': return saveUser(request, args[0] || {});
    case 'personal': return listPersonnel(request);
    case 'guardarPersonal': return savePersonnel(request, args[0] || {});
    default: throw new AppError('Acción no disponible.', 404);
  }
}

app.http('portalHome', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: '',
  handler: async () => ({
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
    body: await readFile(new URL('../public/index.html', import.meta.url))
  })
});

for (const [page, file] of Object.entries({
  auth: 'auth.html',
  admin: 'admin.html',
  coordinator: 'coordinator.html',
  index: 'index.html'
})) {
  app.http(`portal-${page}`, {
    methods: ['GET'],
    authLevel: 'anonymous',
    route: page,
    handler: async () => ({
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
      body: await readFile(new URL(`../public/${file}`, import.meta.url))
    })
  });
}

app.http('health', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'health',
  handler: async () => {
    await getPool();
    return { jsonBody: { ok: true, service: 'vacaciones-api', database: 'connected' } };
  }
});

app.http('action', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'action/{action}',
  handler: async (request, context) => {
    try {
      let body;
      try {
        body = await request.json();
      } catch {
        throw new AppError('Solicitud inválida. El cuerpo debe ser JSON.');
      }
      if (!Array.isArray(body.args)) throw new AppError('Solicitud inválida.');
      return { jsonBody: await dispatch(request, request.params.action, body.args) };
    } catch (error) {
      const status = error instanceof AppError ? error.status : error.status === 401 ? 401 : 500;
      if (status === 500) context.error('Error procesando acción del portal:', error);
      return {
        status,
        jsonBody: {
          message: status === 500 ? 'Ocurrió un error interno. Reintenta o contacta al administrador.' : error.message
        }
      };
    }
  }
});
