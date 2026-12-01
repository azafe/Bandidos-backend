// src/tiendaPedidos.js
//
// Tienda online (etapa 2): pedidos guardados. Migración 039.
//
// * POST /public/tienda/:slug/pedidos: el cliente manda el pedido. Se guarda
//   con los precios del servidor y NO toca el stock.
// * Panel: listar, confirmar (crea una venta del PetShop: descuenta stock y
//   entra en reportes), marcar listo / entregado y cancelar (si estaba
//   confirmado, borra la venta y devuelve el stock).
// * Si el celular y el nombre del perro coinciden con una mascota, el pedido
//   queda en su ficha (mismo criterio que las reservas online).
// * Etapa 3 (migración 040): pago con Mercado Pago en la cuenta del local. El
//   aviso de Mercado Pago no se cree: se consulta el pago con el token del
//   local y se controla pedido y monto (src/mercadoPago.js).
import crypto from "node:crypto";
import { z } from "zod";
import {
  buildPreference,
  decryptToken,
  encryptToken,
  looksLikeAccessToken,
  mpApi as defaultMpApi,
  pagoCorrespondeAlPedido,
  pagoEstadoDesde,
  tokenKey
} from "./mercadoPago.js";
import { argentinaNow, phoneKey } from "./booking.js";
import { recordStockMovement } from "./petshopStock.js";
import { buildPedidoLines, canTransition, pedidoCode, pedidoSchema, PEDIDO_STATUSES } from "./tienda.js";

// Pedidos sin confirmar que puede tener abiertos un mismo celular.
export const MAX_OPEN_PER_PHONE = 5;

const PEDIDO_SELECT = `
  p.id, p.code, p.status, p.customer_name, p.phone, p.pet_name, p.pet_id, p.is_pro, p.business_name,
  p.delivery, p.address, p.payment, p.notes, p.total, p.petshop_sale_id, p.confirmed_at, p.closed_at, p.created_at,
  p.pago_estado, p.mp_payment_id, p.pagado_at,
  COALESCE((
    SELECT json_agg(json_build_object(
      'id', i.id, 'product_id', i.product_id, 'name', i.name, 'quantity', i.quantity,
      'unit_price', i.unit_price, 'note', i.note,
      'stock', pr.stock
    ) ORDER BY i.name)
    FROM tienda_pedido_items i
    LEFT JOIN petshop_products pr ON pr.id = i.product_id AND pr.tenant_id = p.tenant_id
    WHERE i.pedido_id = p.id
  ), '[]'::json) AS items`;

const estadoSchema = z.object({
  status: z.enum(PEDIDO_STATUSES),
  payment_method_id: z.string().uuid().optional()
});

const listQuerySchema = z.object({
  status: z.enum([...PEDIDO_STATUSES, "abiertos"]).optional(),
  pet_id: z.string().uuid().optional()
});

const nuevoToken = () => crypto.randomBytes(24).toString("hex");

// Token de Mercado Pago del local, descifrado; null si no tiene o el servidor no tiene la clave.
export async function tokenDelLocal(db, tenantId) {
  const key = tokenKey();
  if (!key) return null;
  const { rows } = await db.query(`SELECT access_token_enc FROM tienda_mercadopago WHERE tenant_id = $1`, [tenantId]);
  if (!rows[0]) return null;
  try {
    return decryptToken(rows[0].access_token_enc, key);
  } catch (err) {
    console.error("[mercadopago] no se pudo descifrar el token del local", tenantId, err.message);
    return null;
  }
}

// Base pública del backend para el aviso de Mercado Pago.
export function backendBase(req) {
  const explicit = process.env.BACKEND_PUBLIC_URL?.replace(/\/+$/, "");
  if (explicit) return explicit;
  if (process.env.RAILWAY_PUBLIC_DOMAIN) return `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`;
  const proto = String(req.headers["x-forwarded-proto"] || req.protocol || "https").split(",")[0];
  return `${proto}://${req.get("host")}`;
}

// Crea la preferencia de Checkout Pro y devuelve la URL de pago.
async function crearPago(db, { req, mpApi, appBase, tenantId, slug, businessName, pedido }) {
  const token = await tokenDelLocal(db, tenantId);
  if (!token) return { error: "MP_NOT_CONFIGURED" };
  const items = await db.query(
    `SELECT product_id, name, quantity, unit_price FROM tienda_pedido_items WHERE pedido_id = $1 ORDER BY name`,
    [pedido.id]
  );
  const preference = buildPreference({
    pedido,
    items: items.rows,
    businessName,
    backUrl: appBase ? `${appBase}/tienda/${slug}?pedido=${pedido.public_token}` : null,
    notificationUrl: `${backendBase(req)}/public/mercadopago/webhook/${pedido.public_token}`
  });
  try {
    const pref = await mpApi.createPreference(token, preference);
    await db.query(
      `UPDATE tienda_pedidos SET mp_preference_id = $1, pago_estado = 'pendiente', updated_at = now() WHERE id = $2`,
      [pref.id, pedido.id]
    );
    return { checkoutUrl: pref.init_point ?? pref.sandbox_init_point ?? null };
  } catch (err) {
    console.error("[mercadopago] no se pudo crear el pago", pedido.code, err.message);
    await db.query(`UPDATE tienda_pedidos SET pago_estado = 'error', updated_at = now() WHERE id = $1`, [pedido.id]);
    return { error: "MP_ERROR" };
  }
}

// Devuelve el stock de una venta y la borra. Igual que DELETE /v2/petshop/sales/:id.
async function borrarVentaDevolviendoStock(client, { tenantId, saleId, userId, note }) {
  const items = await client.query(
    `SELECT product_id, quantity FROM petshop_sale_items WHERE sale_id = $1 ORDER BY id`,
    [saleId]
  );
  const porProducto = new Map();
  for (const item of items.rows) {
    const key = String(item.product_id);
    porProducto.set(key, (porProducto.get(key) || 0) + Number(item.quantity));
  }
  const ids = [...porProducto.keys()];
  if (ids.length) {
    await client.query(
      `SELECT id FROM petshop_products WHERE id = ANY($1::uuid[]) AND tenant_id = $2 ORDER BY id FOR UPDATE`,
      [ids, tenantId]
    );
  }
  for (const [productId, quantity] of porProducto) {
    const updated = await client.query(
      `UPDATE petshop_products SET stock = stock + $1, updated_at = now() WHERE id = $2 AND tenant_id = $3`,
      [quantity, productId, tenantId]
    );
    if (updated.rowCount === 0) continue;
    await recordStockMovement(client, { tenantId, productId, kind: "devolucion", delta: quantity, userId, saleId, note });
  }
  await client.query(`DELETE FROM petshop_sales WHERE id = $1 AND tenant_id = $2`, [saleId, tenantId]);
}

export function registerTiendaPublicRoutes(app, {
  pool, limit, ipLimiter, getClientIp, findBookingTenantBySlug, sendError, notify,
  appBase = () => null, mpApi = defaultMpApi
}) {
  app.post("/public/tienda/:slug/pedidos", limit, async (req, res) => {
    if (!ipLimiter.consume(getClientIp(req))) return sendError(res, 429, "Too many requests");
    const parsed = pedidoSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ status: 400, message: "Invalid request body", errors: parsed.error.flatten().fieldErrors });
    }
    const input = parsed.data;

    let booking;
    try {
      booking = await findBookingTenantBySlug(req.params.slug);
    } catch (err) {
      console.error(err);
      return sendError(res, 500, "Unexpected error");
    }
    if (!booking || !booking.tienda_enabled) return sendError(res, 404, "Store not found");
    const tenantId = booking.tenant_id;
    const key = phoneKey(input.phone);
    if (key.length < 8) return sendError(res, 400, "Invalid phone");
    if (input.payment === "mercadopago") {
      const conectado = await pool.query(`SELECT 1 FROM tienda_mercadopago WHERE tenant_id = $1`, [tenantId]).catch(() => ({ rowCount: 0 }));
      if (conectado.rowCount === 0 || !tokenKey()) return sendError(res, 400, "Mercado Pago is not available");
    }

    const client = await pool.connect();
    let pedido;
    let lines;
    try {
      await client.query("BEGIN");

      const abiertos = await client.query(
        `SELECT COUNT(*)::int AS n FROM tienda_pedidos WHERE tenant_id = $1 AND phone_key = $2 AND status = 'nuevo'`,
        [tenantId, key]
      );
      if (abiertos.rows[0].n >= MAX_OPEN_PER_PHONE) {
        await client.query("ROLLBACK");
        return sendError(res, 429, "Too many open orders");
      }

      const ids = [...new Set(input.items.map((i) => i.product_id))];
      const productos = await client.query(
        `SELECT id, name, price, stock FROM petshop_products
         WHERE id = ANY($1::uuid[]) AND tenant_id = $2 AND en_tienda = true`,
        [ids, tenantId]
      );
      const built = buildPedidoLines(input.items, new Map(productos.rows.map((p) => [String(p.id), p])));
      if (built.error) {
        await client.query("ROLLBACK");
        return res.status(409).json({ status: 409, message: "Product not available", code: built.error, product_id: built.productId });
      }
      lines = built.lines;

      // Mascota del cliente: mismo celular y mismo nombre (como las reservas).
      let petId = null;
      if (input.pet_name) {
        const pet = await client.query(
          `SELECT id FROM pets
           WHERE tenant_id = $1 AND archived_at IS NULL
             AND lower(trim(name)) = lower(trim($2))
             AND right(regexp_replace(coalesce(owner_phone, ''), '\\D', '', 'g'), 10) = $3
           ORDER BY created_at DESC LIMIT 1`,
          [tenantId, input.pet_name, key]
        );
        petId = pet.rows[0]?.id ?? null;
      }

      for (let intento = 0; intento < 5 && !pedido; intento += 1) {
        await client.query("SAVEPOINT codigo");
        try {
          const inserted = await client.query(
            `INSERT INTO tienda_pedidos
               (tenant_id, code, customer_name, phone, phone_key, pet_name, pet_id, is_pro, business_name,
                delivery, address, payment, notes, total, public_token)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
             RETURNING id, code, total, created_at, customer_name, public_token`,
            [
              tenantId, pedidoCode(), input.name, input.phone, key, input.pet_name ?? null, petId,
              input.is_pro, input.is_pro ? input.business_name : null, input.delivery,
              ["bandimovil", "envio"].includes(input.delivery) ? input.address : null,
              input.payment ?? null, input.notes ?? null, built.total, nuevoToken()
            ]
          );
          pedido = inserted.rows[0];
        } catch (err) {
          if (err?.code !== "23505") throw err;
          await client.query("ROLLBACK TO SAVEPOINT codigo");
        }
      }
      if (!pedido) throw new Error("No se pudo generar un código de pedido");

      for (const line of lines) {
        await client.query(
          `INSERT INTO tienda_pedido_items (pedido_id, tenant_id, product_id, name, quantity, unit_price, note)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [pedido.id, tenantId, line.product_id, line.name, line.quantity, line.unit_price, line.note]
        );
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      console.error(err);
      return sendError(res, 500, "Unexpected error");
    } finally {
      client.release();
    }

    // Con Mercado Pago, el cliente sale a pagar. Si no se puede armar el pago,
    // el pedido igual queda guardado y se coordina el cobro.
    let pago = null;
    if (input.payment === "mercadopago") {
      pago = await crearPago(pool, {
        req, mpApi, appBase: appBase(), tenantId, slug: booking.slug, businessName: booking.tenant_name, pedido
      });
    }

    res.status(201).json({
      code: pedido.code,
      token: pedido.public_token,
      total: Number(pedido.total),
      items: lines.map(({ name, quantity, unit_price, note }) => ({ name, quantity, unit_price, note })),
      ...(pago ? { checkout_url: pago.checkoutUrl ?? null, payment_error: pago.error ?? null } : {})
    });

    notify?.(tenantId, {
      title: "🛍️ Pedido nuevo en la tienda",
      body: `${pedido.code} · ${input.name} · $${Number(pedido.total).toLocaleString("es-AR")}`,
      url: "/petshop/pedidos"
    });
  });
}

export function registerTiendaPagoRoutes(app, { pool, limit, findBookingTenantBySlug, sendError, notify, appBase = () => null, mpApi = defaultMpApi }) {
  const buscarPorToken = async (slug, token) => {
    if (!/^[a-f0-9]{32,64}$/.test(String(token))) return null;
    const booking = await findBookingTenantBySlug(slug);
    if (!booking || !booking.tienda_enabled) return null;
    const { rows } = await pool.query(
      `SELECT * FROM tienda_pedidos WHERE public_token = $1 AND tenant_id = $2`,
      [token, booking.tenant_id]
    );
    return rows[0] ? { booking, pedido: rows[0] } : null;
  };

  // El cliente vuelve de Mercado Pago (o abre su link) y ve en qué quedó.
  app.get("/public/tienda/:slug/pedidos/:token", limit, async (req, res) => {
    try {
      const found = await buscarPorToken(req.params.slug, req.params.token);
      if (!found) return sendError(res, 404, "Order not found");
      const { pedido } = found;
      res.json({
        code: pedido.code,
        status: pedido.status,
        total: Number(pedido.total),
        payment: pedido.payment,
        pago_estado: pedido.pago_estado,
        customer_first_name: String(pedido.customer_name).trim().split(/\s+/)[0]
      });
    } catch (err) {
      console.error(err);
      sendError(res, 500, "Unexpected error");
    }
  });

  // Reintentar el pago (rechazado, cerrado sin pagar o error al armarlo).
  app.post("/public/tienda/:slug/pedidos/:token/pagar", limit, async (req, res) => {
    try {
      const found = await buscarPorToken(req.params.slug, req.params.token);
      if (!found) return sendError(res, 404, "Order not found");
      const { booking, pedido } = found;
      if (pedido.payment !== "mercadopago" || pedido.status === "cancelado" || pedido.pago_estado === "aprobado") {
        return sendError(res, 409, "Order cannot be paid");
      }
      const pago = await crearPago(pool, {
        req, mpApi, appBase: appBase(), tenantId: booking.tenant_id, slug: booking.slug, businessName: booking.tenant_name, pedido
      });
      if (pago.error) return res.status(502).json({ status: 502, message: "Mercado Pago unavailable", code: pago.error });
      res.json({ checkout_url: pago.checkoutUrl });
    } catch (err) {
      console.error(err);
      sendError(res, 500, "Unexpected error");
    }
  });

  // Aviso de Mercado Pago. Se responde 200 a lo que no es un pago para que no reintente.
  app.post("/public/mercadopago/webhook/:token", async (req, res) => {
    const topic = req.query.type || req.query.topic || req.body?.type;
    const paymentId = req.query["data.id"] || req.body?.data?.id || (topic === "payment" ? req.query.id : null);
    if (topic !== "payment" || !paymentId || !/^\d{1,20}$/.test(String(paymentId))) return res.sendStatus(200);
    if (!/^[a-f0-9]{32,64}$/.test(String(req.params.token))) return res.sendStatus(404);

    try {
      const { rows } = await pool.query(`SELECT * FROM tienda_pedidos WHERE public_token = $1`, [req.params.token]);
      const pedido = rows[0];
      if (!pedido) return res.sendStatus(404);
      const token = await tokenDelLocal(pool, pedido.tenant_id);
      if (!token) return res.sendStatus(200);

      const payment = await mpApi.getPayment(token, paymentId);
      if (!pagoCorrespondeAlPedido(payment, pedido)) {
        console.warn("[mercadopago] pago que no corresponde al pedido", pedido.code, paymentId);
        return res.sendStatus(200);
      }
      const estado = pagoEstadoDesde(payment.status);
      if (!estado) return res.sendStatus(200);

      const prev = pedido.pago_estado;
      await pool.query(
        `UPDATE tienda_pedidos
         SET pago_estado = $1, mp_payment_id = $2,
             pagado_at = CASE WHEN $1 = 'aprobado' THEN COALESCE(pagado_at, now()) ELSE pagado_at END,
             updated_at = now()
         WHERE id = $3`,
        [estado, String(payment.id), pedido.id]
      );
      if (estado === "aprobado" && prev !== "aprobado") {
        notify?.(pedido.tenant_id, {
          title: "💳 Pago aprobado en la tienda",
          body: `${pedido.code} · ${pedido.customer_name} · $${Number(pedido.total).toLocaleString("es-AR")}`,
          url: "/petshop/pedidos"
        });
      }
      res.sendStatus(200);
    } catch (err) {
      console.error("[mercadopago] error procesando el aviso", err.message);
      // 500: Mercado Pago lo vuelve a intentar más tarde.
      res.sendStatus(500);
    }
  });
}

const mpTokenSchema = z.object({ access_token: z.string().trim().min(20).max(200) });

export function registerTiendaPanelRoutes(app, { pool, sendError, requireAdmin, mpApi = defaultMpApi }) {
  // Conexión con Mercado Pago del local (solo admin). El token nunca vuelve.
  app.get("/v2/tienda/mercadopago", requireAdmin, async (req, res) => {
    if (!req.tenantId) return sendError(res, 403, "No tenant context");
    try {
      const { rows } = await pool.query(
        `SELECT token_last4, account_nickname, updated_at FROM tienda_mercadopago WHERE tenant_id = $1`,
        [req.tenantId]
      );
      res.json({
        server_ready: Boolean(tokenKey()),
        connected: Boolean(rows[0]),
        token_last4: rows[0]?.token_last4 ?? null,
        account_nickname: rows[0]?.account_nickname ?? null,
        updated_at: rows[0]?.updated_at ?? null
      });
    } catch (err) {
      console.error(err);
      sendError(res, 500, "Unexpected error");
    }
  });

  app.put("/v2/tienda/mercadopago", requireAdmin, async (req, res) => {
    if (!req.tenantId) return sendError(res, 403, "No tenant context");
    const key = tokenKey();
    if (!key) return res.status(503).json({ status: 503, message: "MP_TOKEN_KEY is not configured on the server", code: "SERVER_NOT_READY" });
    const parsed = mpTokenSchema.safeParse(req.body);
    if (!parsed.success || !looksLikeAccessToken(parsed.data.access_token)) {
      return res.status(400).json({ status: 400, message: "Invalid access token", code: "INVALID_TOKEN" });
    }
    const token = parsed.data.access_token;
    let cuenta;
    try {
      cuenta = await mpApi.me(token);
    } catch (err) {
      return res.status(400).json({ status: 400, message: "Mercado Pago rejected the token", code: "TOKEN_REJECTED", detail: err.status ?? null });
    }
    try {
      await pool.query(
        `INSERT INTO tienda_mercadopago (tenant_id, access_token_enc, token_last4, account_nickname, updated_at)
         VALUES ($1, $2, $3, $4, now())
         ON CONFLICT (tenant_id) DO UPDATE
           SET access_token_enc = EXCLUDED.access_token_enc, token_last4 = EXCLUDED.token_last4,
               account_nickname = EXCLUDED.account_nickname, updated_at = now()`,
        [req.tenantId, encryptToken(token, key), token.slice(-4), cuenta?.nickname ?? null]
      );
      res.json({ server_ready: true, connected: true, token_last4: token.slice(-4), account_nickname: cuenta?.nickname ?? null });
    } catch (err) {
      console.error(err);
      sendError(res, 500, "Unexpected error");
    }
  });

  app.delete("/v2/tienda/mercadopago", requireAdmin, async (req, res) => {
    if (!req.tenantId) return sendError(res, 403, "No tenant context");
    try {
      await pool.query(`DELETE FROM tienda_mercadopago WHERE tenant_id = $1`, [req.tenantId]);
      res.json({ server_ready: Boolean(tokenKey()), connected: false, token_last4: null, account_nickname: null });
    } catch (err) {
      console.error(err);
      sendError(res, 500, "Unexpected error");
    }
  });

  app.get("/v2/tienda/pedidos", async (req, res) => {
    if (!req.tenantId) return sendError(res, 403, "No tenant context");
    const parsed = listQuerySchema.safeParse(req.query);
    if (!parsed.success) return sendError(res, 400, "Invalid query");
    const { status, pet_id: petId } = parsed.data;
    const params = [req.tenantId];
    const filters = ["p.tenant_id = $1"];
    if (status === "abiertos") filters.push("p.status IN ('nuevo', 'confirmado', 'listo')");
    else if (status) filters.push(`p.status = $${params.push(status)}`);
    if (petId) {
      // La ficha de la mascota: sus pedidos y los del mismo celular del dueño.
      filters.push(`(p.pet_id = $${params.push(petId)} OR p.phone_key = (
        SELECT right(regexp_replace(coalesce(owner_phone, ''), '\\D', '', 'g'), 10)
        FROM pets WHERE id = $${params.length} AND tenant_id = $1 AND coalesce(owner_phone, '') <> ''))`);
    }
    try {
      const [rows, counts] = await Promise.all([
        pool.query(
          `SELECT ${PEDIDO_SELECT} FROM tienda_pedidos p WHERE ${filters.join(" AND ")}
           ORDER BY p.created_at DESC LIMIT 200`,
          params
        ),
        pool.query(
          `SELECT status, COUNT(*)::int AS n FROM tienda_pedidos WHERE tenant_id = $1 GROUP BY status`,
          [req.tenantId]
        )
      ]);
      res.json({
        items: rows.rows,
        counts: Object.fromEntries(PEDIDO_STATUSES.map((s) => [s, counts.rows.find((c) => c.status === s)?.n ?? 0]))
      });
    } catch (err) {
      console.error(err);
      sendError(res, 500, "Unexpected error");
    }
  });

  app.post("/v2/tienda/pedidos/:id/estado", async (req, res) => {
    if (!req.tenantId) return sendError(res, 403, "No tenant context");
    const parsed = estadoSchema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, "Invalid request body");
    const { status, payment_method_id: paymentMethodId } = parsed.data;
    const userId = req.user?.sub ?? null;

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const found = await client.query(
        `SELECT * FROM tienda_pedidos WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
        [req.params.id, req.tenantId]
      );
      const pedido = found.rows[0];
      if (!pedido) {
        await client.query("ROLLBACK");
        return sendError(res, 404, "Order not found");
      }
      if (!canTransition(pedido.status, status)) {
        await client.query("ROLLBACK");
        return res.status(409).json({ status: 409, message: `Cannot go from ${pedido.status} to ${status}`, code: "INVALID_TRANSITION" });
      }

      const negativos = [];
      let saleId = pedido.petshop_sale_id;

      if (status === "confirmado") {
        if (!paymentMethodId) {
          await client.query("ROLLBACK");
          return sendError(res, 400, "payment_method_id is required to confirm");
        }
        const pm = await client.query(`SELECT id FROM payment_methods WHERE id = $1 AND tenant_id = $2`, [paymentMethodId, req.tenantId]);
        if (pm.rowCount === 0) {
          await client.query("ROLLBACK");
          return sendError(res, 400, "Invalid payment_method_id");
        }
        const items = await client.query(
          `SELECT product_id, name, quantity, unit_price FROM tienda_pedido_items WHERE pedido_id = $1 ORDER BY name`,
          [pedido.id]
        );
        const ids = [...new Set(items.rows.map((i) => i.product_id).filter(Boolean).map(String))];
        const locked = ids.length
          ? await client.query(
              `SELECT id FROM petshop_products WHERE id = ANY($1::uuid[]) AND tenant_id = $2 ORDER BY id FOR UPDATE`,
              [ids, req.tenantId]
            )
          : { rows: [] };
        const vigentes = new Set(locked.rows.map((r) => String(r.id)));
        // Lo que se borró del PetShop no se puede vender: queda en el pedido, no en la venta.
        const vendibles = items.rows.filter((i) => i.product_id && vigentes.has(String(i.product_id)));
        if (vendibles.length === 0) {
          await client.query("ROLLBACK");
          return res.status(409).json({ status: 409, message: "No products left to sell", code: "NO_PRODUCTS" });
        }
        const total = vendibles.reduce((acc, i) => acc + Number(i.unit_price) * Number(i.quantity), 0);
        const sale = await client.query(
          `INSERT INTO petshop_sales (date, customer_id, stylist_id, payment_method_id, notes, total, tenant_id)
           VALUES ($1, NULL, NULL, $2, $3, $4, $5) RETURNING id`,
          [argentinaNow().date, paymentMethodId, `Tienda online ${pedido.code} · ${pedido.customer_name}`, total, req.tenantId]
        );
        saleId = sale.rows[0].id;
        for (const item of vendibles) {
          await client.query(
            `INSERT INTO petshop_sale_items (sale_id, product_id, quantity, unit_price, tenant_id) VALUES ($1, $2, $3, $4, $5)`,
            [saleId, item.product_id, item.quantity, item.unit_price, req.tenantId]
          );
          const upd = await client.query(
            `UPDATE petshop_products SET stock = stock - $1, updated_at = now()
             WHERE id = $2 AND tenant_id = $3 RETURNING name, stock`,
            [item.quantity, item.product_id, req.tenantId]
          );
          if (Number(upd.rows[0]?.stock) < 0) negativos.push({ name: upd.rows[0].name, stock: Number(upd.rows[0].stock) });
          await recordStockMovement(client, {
            tenantId: req.tenantId,
            productId: item.product_id,
            kind: "venta",
            delta: -Number(item.quantity),
            userId,
            saleId,
            note: `Tienda online ${pedido.code}`
          });
        }
      }

      if (status === "cancelado" && pedido.petshop_sale_id) {
        await borrarVentaDevolviendoStock(client, {
          tenantId: req.tenantId,
          saleId: pedido.petshop_sale_id,
          userId,
          note: `Pedido ${pedido.code} cancelado`
        });
        saleId = null;
      }

      await client.query(
        `UPDATE tienda_pedidos
         SET status = $1, petshop_sale_id = $2,
             confirmed_at = CASE WHEN $1 = 'confirmado' THEN now() ELSE confirmed_at END,
             closed_at = CASE WHEN $1 IN ('entregado', 'cancelado') THEN now() ELSE closed_at END,
             updated_at = now()
         WHERE id = $3 AND tenant_id = $4`,
        [status, saleId, pedido.id, req.tenantId]
      );
      const updated = await client.query(`SELECT ${PEDIDO_SELECT} FROM tienda_pedidos p WHERE p.id = $1`, [pedido.id]);
      await client.query("COMMIT");
      res.json({ ...updated.rows[0], stock_negativo: negativos });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      console.error(err);
      sendError(res, 500, "Unexpected error");
    } finally {
      client.release();
    }
  });
}
