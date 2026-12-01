// src/linksPago.js
//
// Link de pago con Mercado Pago desde un turno (migración 041). Recepción lo
// pedía por el grupo («me hacen un link de tarjeta de $34.500») y esperaba a
// un socio; ahora lo arma desde la Planilla.
//
// * POST /v2/agenda/:id/link-pago { amount }: crea la preferencia de Checkout
//   Pro con el token del local (el de la tienda) y devuelve la URL.
// * GET  /v2/agenda/:id/links-pago: links del turno y en qué quedaron.
// * POST /public/mercadopago/link/:token: aviso de Mercado Pago. No se cree:
//   se consulta el pago con el token del local y se controla link y monto.
import crypto from "node:crypto";
import { z } from "zod";
import { mpApi as defaultMpApi, pagoCorrespondeAlPedido, pagoEstadoDesde } from "./mercadoPago.js";
import { backendBase, tokenDelLocal } from "./tiendaPedidos.js";

const LINK_SELECT = `id, turno_id, amount, title, checkout_url, pago_estado, mp_payment_id, pagado_at, created_at`;

export const linkPagoSchema = z.object({
  amount: z.coerce.number().positive().max(99_999_999),
  title: z.string().trim().min(1).max(120).optional()
});

const uuidSchema = z.string().uuid();

// external_reference del link: distinto del de los pedidos de la tienda.
export const referenciaLink = (id) => `link:${id}`;

// Título que ve el cliente en Mercado Pago.
export function tituloLink(turno, businessName) {
  const mascota = String(turno?.pet_name || "").trim();
  const local = String(businessName || "").trim();
  return [local || "Peluquería", mascota ? `turno de ${mascota}` : "turno"].join(" · ").slice(0, 120);
}

export function preferenciaLink({ link, notificationUrl, businessName }) {
  return {
    items: [{ id: String(link.id), title: link.title, quantity: 1, unit_price: Number(link.amount), currency_id: "ARS" }],
    external_reference: referenciaLink(link.id),
    statement_descriptor: businessName ? String(businessName).slice(0, 22) : undefined,
    notification_url: notificationUrl || undefined,
    metadata: { turno_id: link.turno_id }
  };
}

const formatoPlata = (v) => `$${Number(v).toLocaleString("es-AR", { maximumFractionDigits: 2 })}`;

export function registerLinksPagoRoutes(app, { pool, sendError, requireRole, mpApi = defaultMpApi }) {
  const puedeCobrar = requireRole("admin", "staff");

  async function turnoDelLocal(tenantId, turnoId) {
    if (!uuidSchema.safeParse(turnoId).success) return null;
    const { rows } = await pool.query(
      `SELECT id, date, pet_name, owner_name FROM agenda_turnos WHERE id = $1 AND tenant_id = $2`,
      [turnoId, tenantId]
    );
    return rows[0] || null;
  }

  app.get("/v2/agenda/:id/links-pago", puedeCobrar, async (req, res) => {
    try {
      const turno = await turnoDelLocal(req.tenantId, req.params.id);
      if (!turno) return sendError(res, 404, "Turno not found");
      const { rows } = await pool.query(
        `SELECT ${LINK_SELECT} FROM links_pago WHERE tenant_id = $1 AND turno_id = $2 ORDER BY created_at DESC`,
        [req.tenantId, turno.id]
      );
      res.json(rows);
    } catch (err) {
      console.error(err);
      sendError(res, 500, "Unexpected error");
    }
  });

  app.post("/v2/agenda/:id/link-pago", puedeCobrar, async (req, res) => {
    const parsed = linkPagoSchema.safeParse(req.body || {});
    if (!parsed.success) return sendError(res, 400, "Invalid amount");
    try {
      const turno = await turnoDelLocal(req.tenantId, req.params.id);
      if (!turno) return sendError(res, 404, "Turno not found");
      const token = await tokenDelLocal(pool, req.tenantId);
      if (!token) {
        return res.status(409).json({ status: 409, code: "MP_NOT_CONFIGURED", message: "Mercado Pago no está conectado. Conectalo en Tienda online › Configuración." });
      }
      const tenant = await pool.query(`SELECT name FROM tenants WHERE id = $1`, [req.tenantId]);
      const businessName = tenant.rows[0]?.name || "";
      const publicToken = crypto.randomBytes(24).toString("hex");
      const inserted = await pool.query(
        `INSERT INTO links_pago (tenant_id, turno_id, amount, title, public_token, created_by)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, turno_id, amount, title`,
        [req.tenantId, turno.id, parsed.data.amount, parsed.data.title || tituloLink(turno, businessName), publicToken, req.user?.sub ?? req.user?.id ?? null]
      );
      const link = inserted.rows[0];
      const preference = preferenciaLink({
        link,
        businessName,
        notificationUrl: `${backendBase(req)}/public/mercadopago/link/${publicToken}`
      });
      let pref;
      try {
        pref = await mpApi.createPreference(token, preference);
      } catch (err) {
        console.error("[mercadopago] no se pudo crear el link de pago", link.id, err.message);
        await pool.query(`UPDATE links_pago SET pago_estado = 'error', updated_at = now() WHERE id = $1`, [link.id]);
        return res.status(502).json({ status: 502, code: "MP_ERROR", message: "Mercado Pago no respondió. Probá de nuevo en un rato." });
      }
      const url = pref.init_point ?? pref.sandbox_init_point ?? null;
      const { rows } = await pool.query(
        `UPDATE links_pago SET mp_preference_id = $1, checkout_url = $2, updated_at = now() WHERE id = $3 RETURNING ${LINK_SELECT}`,
        [pref.id ?? null, url, link.id]
      );
      res.status(201).json(rows[0]);
    } catch (err) {
      console.error(err);
      sendError(res, 500, "Unexpected error");
    }
  });
}

// Va antes de requireAuth: lo llama Mercado Pago.
export function registerLinksPagoPublicRoutes(app, { pool, notify = null, mpApi = defaultMpApi }) {
  // Aviso de Mercado Pago. Se responde 200 a lo que no es un pago para que no reintente.
  app.post("/public/mercadopago/link/:token", async (req, res) => {
    const topic = req.query.type || req.query.topic || req.body?.type;
    const paymentId = req.query["data.id"] || req.body?.data?.id || (topic === "payment" ? req.query.id : null);
    if (topic !== "payment" || !paymentId || !/^\d{1,20}$/.test(String(paymentId))) return res.sendStatus(200);
    if (!/^[a-f0-9]{32,64}$/.test(String(req.params.token))) return res.sendStatus(404);
    try {
      const { rows } = await pool.query(
        `SELECT l.*, t.pet_name, t.date AS turno_date FROM links_pago l
         LEFT JOIN agenda_turnos t ON t.id = l.turno_id AND t.tenant_id = l.tenant_id
         WHERE l.public_token = $1`,
        [req.params.token]
      );
      const link = rows[0];
      if (!link) return res.sendStatus(404);
      const token = await tokenDelLocal(pool, link.tenant_id);
      if (!token) return res.sendStatus(200);

      const payment = await mpApi.getPayment(token, paymentId);
      if (!pagoCorrespondeAlPedido(payment, { id: referenciaLink(link.id), total: link.amount })) {
        console.warn("[mercadopago] pago que no corresponde al link", link.id, paymentId);
        return res.sendStatus(200);
      }
      const estado = pagoEstadoDesde(payment.status);
      if (!estado) return res.sendStatus(200);

      await pool.query(
        `UPDATE links_pago
         SET pago_estado = $1, mp_payment_id = $2,
             pagado_at = CASE WHEN $1 = 'aprobado' THEN COALESCE(pagado_at, now()) ELSE pagado_at END,
             updated_at = now()
         WHERE id = $3`,
        [estado, String(payment.id), link.id]
      );
      if (estado === "aprobado" && link.pago_estado !== "aprobado") {
        const fecha = link.turno_date ? String(link.turno_date).slice(0, 10) : "";
        notify?.(link.tenant_id, {
          title: "💳 Pago con link aprobado",
          body: `${link.pet_name || "Turno"} · ${formatoPlata(link.amount)}`,
          url: link.turno_id ? `/agenda?${fecha ? `date=${fecha}&` : ""}turno=${link.turno_id}` : "/agenda"
        });
      }
      res.sendStatus(200);
    } catch (err) {
      console.error("[mercadopago] error procesando el aviso del link", err.message);
      res.sendStatus(500);
    }
  });
}
