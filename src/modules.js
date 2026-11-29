// Módulos que el super admin puede apagar por local (tenants.enabled_modules).
//
// El panel oculta del menú los módulos apagados, pero eso solo no alcanza:
// cualquiera con sesión podría pegarle directo a la API. Este archivo dice qué
// rutas pertenecen a cada módulo para que el middleware de auth las bloquee.
//
// Solo se listan módulos autocontenidos. Agenda, clientes, mascotas, servicios,
// gastos y catálogos los leen otras pantallas (Inicio, planilla, formularios),
// así que bloquearlos en la API rompería pantallas que siguen activas.
export const MODULE_ROUTES = {
  traslados: ["/v2/traslados", "/v2/traslado-solicitudes", "/v2/vehiculos", "/v2/traslado-zonas"],
  petshop: ["/v2/petshop", "/v2/tienda"],
  suppliers: ["/v2/suppliers", "/v2/supplier-movements"],
  comunicaciones: ["/v2/comunicaciones"],
};

// Lo que arranca apagado en un local nuevo: Traslados (Bandimóviles) e
// Inversores son circuitos de Bandidos que a un local estándar no le sirven.
export const NEW_TENANT_DISABLED_MODULES = { traslados: false, inversores: false };

export function moduleForPath(path) {
  for (const [mod, prefixes] of Object.entries(MODULE_ROUTES)) {
    if (prefixes.some((p) => path === p || path.startsWith(`${p}/`))) return mod;
  }
  return null;
}

// Un módulo sin dato cuenta como prendido: los locales creados antes de
// existir la clave no pierden nada.
export function isModuleEnabled(enabledModules, mod) {
  if (!enabledModules || typeof enabledModules !== "object") return true;
  return enabledModules[mod] !== false;
}
