import { z } from "zod";

export const settlementFields = {
  second_groomer_id: z.string().uuid().nullable().optional(),
  third_groomer_id: z.string().uuid().nullable().optional(),
  payments: z.array(z.object({
    payment_method_id: z.string().uuid(),
    amount: z.number().finite().positive().max(1e12).refine(value => Math.abs(value * 100 - Math.round(value * 100)) < 0.001, "Usá hasta dos decimales."),
  }).strict()).max(20).optional(),
};
const cents = value => Math.round(Number(value || 0) * 100);
export class SettlementError extends Error {}

// Se ejecuta con el registro bloqueado y dentro de la misma transacción que el UPDATE.
export async function prepareSettlement(db, tenantId, previous, updates) {
  const next = { ...previous, ...updates };
  const ids = [next.groomer_id, next.second_groomer_id, next.third_groomer_id].filter(Boolean);
  if ((next.second_groomer_id || next.third_groomer_id) && !next.groomer_id)
    throw new SettlementError("Seleccioná el peluquero principal.");
  if (next.third_groomer_id && !next.second_groomer_id)
    throw new SettlementError("Seleccioná el segundo peluquero.");
  if (new Set(ids).size !== ids.length) throw new SettlementError("Los peluqueros deben ser distintos.");
  if (ids.length) {
    const employees = await db.query("SELECT id, commission_rate FROM employees WHERE tenant_id=$1 AND id=ANY($2::uuid[]) AND COALESCE(is_driver, false)=false", [tenantId, ids]);
    if (employees.rows.length !== ids.length) throw new SettlementError("Peluquero inválido para este local.");
    const closing = updates.status === "finished" || Object.hasOwn(updates, "groomer_id") || Object.hasOwn(updates, "second_groomer_id") || !previous.id;
    if ((next.status === undefined || next.status === "finished") &&
        (previous.groomer_id !== next.groomer_id || (previous.commission_rate_snapshot == null && closing))) {
      const rate = Number(employees.rows.find(e => e.id === next.groomer_id).commission_rate ?? 0.4);
      updates.commission_rate_snapshot = Math.min(rate > 1 ? rate / 100 : rate, 1);
    }
  } else if (Object.hasOwn(updates, "groomer_id")) updates.commission_rate_snapshot = null;
  const payments = next.payments || [];
  const balance = cents(next.price) - cents(next.deposit_amount);
  if (balance < 0) throw new SettlementError("El precio no puede ser menor que la seña.");
  if (payments.length) {
    if (payments.reduce((sum, p) => sum + cents(p.amount), 0) !== balance)
      throw new SettlementError("Los pagos deben sumar el saldo del servicio, descontando la seña.");
    const methods = payments.map(p => p.payment_method_id);
    if (new Set(methods).size !== methods.length) throw new SettlementError("Combiná los importes del mismo medio en una sola fila.");
    const found = await db.query("SELECT id FROM payment_methods WHERE tenant_id=$1 AND id=ANY($2::uuid[])", [tenantId, methods]);
    if (found.rows.length !== methods.length) throw new SettlementError("Medio de pago inválido para este local.");
    // El campo anterior solo representa pagos con un único medio.
    updates.payment_method_id = payments.length === 1 ? methods[0] : null;
  }
  if (!payments.length && updates.payment_method_id) {
    const found = await db.query("SELECT id FROM payment_methods WHERE tenant_id=$1 AND id=$2", [tenantId, updates.payment_method_id]);
    if (!found.rows.length) throw new SettlementError("Medio de pago inválido para este local.");
  }
  if (Object.hasOwn(updates, "payments")) updates.payments = JSON.stringify(payments);
}
