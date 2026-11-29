// Datos con los que arranca un local nuevo creado desde el super admin.
//
// Sin esto el local nuevo entra con todo vacío: no puede cobrar un turno (no
// hay medios de pago), ni cargar un gasto (no hay categorías), ni dar un turno
// (no hay servicios). Son puntos de partida: el admin del local los edita o
// borra desde Catálogos.
//
// Los servicios van sin precio y sin reserva online: cada peluquería pone sus
// precios antes de abrir la agenda al público.
export const DEFAULT_PAYMENT_METHODS = ["Efectivo", "Transferencia", "Débito", "Crédito", "Mercado Pago"];

export const DEFAULT_EXPENSE_CATEGORIES = ["Insumos", "Alquiler", "Servicios", "Sueldos", "Publicidad", "Otros"];

export const DEFAULT_SERVICE_TYPES = [
  { name: "Baño", duration_minutes: 60 },
  { name: "Baño y corte", duration_minutes: 90 },
  { name: "Corte de uñas", duration_minutes: 15 },
];

// `db` es un cliente dentro de una transacción: si algo falla, el local no
// queda creado a medias.
export async function seedTenantDefaults(db, tenantId) {
  for (const name of DEFAULT_PAYMENT_METHODS) {
    await db.query("INSERT INTO payment_methods (name, tenant_id) VALUES ($1, $2)", [name, tenantId]);
  }
  for (const name of DEFAULT_EXPENSE_CATEGORIES) {
    await db.query("INSERT INTO expense_categories (name, tenant_id) VALUES ($1, $2)", [name, tenantId]);
  }
  for (const { name, duration_minutes } of DEFAULT_SERVICE_TYPES) {
    await db.query(
      "INSERT INTO service_types (name, duration_minutes, tenant_id) VALUES ($1, $2, $3)",
      [name, duration_minutes, tenantId],
    );
  }
}
