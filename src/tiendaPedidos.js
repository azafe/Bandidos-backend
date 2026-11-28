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
import { z } from "zod";
import { argentinaNow, phoneKey } from "./booking.js";
import { recordStockMovement } from "./petshopStock.js";
import { buildPedidoLines, canTransition, pedidoCode, pedidoSchema, PEDIDO_STATUSES } from "./tienda.js";

// Pedidos sin confirmar que puede tener abiertos un mismo celular.
export const MAX_OPEN_PER_PHONE = 5;

const PEDIDO_SELECT = `
  p.id, p.code, p.status, p.customer_name, p.phone, p.pet_name, p.pet_id, p.is_pro, p.business_name,
  p.delivery, p.address, p.payment, p.notes, p.total, p.petshop_sale_id, p.confirmed_at, p.closed_at, p.created_at,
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

export function registerTiendaPublicRoutes(app, { pool, limit, ipLimiter, getClientIp, findBookingTenantBySlug, sendError, notify }) {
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
                delivery, address, payment, notes, total)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
             RETURNING id, code, total, created_at`,
            [
              tenantId, pedidoCode(), input.name, input.phone, key, input.pet_name ?? null, petId,
              input.is_pro, input.is_pro ? input.business_name : null, input.delivery,
              ["bandimovil", "envio"].includes(input.delivery) ? input.address : null,
              input.payment ?? null, input.notes ?? null, built.total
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

    res.status(201).json({
      code: pedido.code,
      total: Number(pedido.total),
      items: lines.map(({ name, quantity, unit_price, note }) => ({ name, quantity, unit_price, note }))
    });

    notify?.(tenantId, {
      title: "🛍️ Pedido nuevo en la tienda",
      body: `${pedido.code} · ${input.name} · $${Number(pedido.total).toLocaleString("es-AR")}`,
      url: "/petshop/pedidos"
    });
  });
}

export function registerTiendaPanelRoutes(app, { pool, sendError }) {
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
