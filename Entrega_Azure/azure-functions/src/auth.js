export function getPrincipal(request) {
  const correo = request.headers.get('x-ms-client-principal-name');
  const objectId = request.headers.get('x-ms-client-principal-id');

  if (!correo) {
    const error = new Error('Debes iniciar sesión con tu cuenta corporativa.');
    error.status = 401;
    throw error;
  }

  return {
    correo: String(correo).trim().toLowerCase(),
    objectId: objectId ? String(objectId).trim() : null
  };
}
