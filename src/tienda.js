// src/tienda.js
//
// Tienda online (etapa 1): lo que se le muestra al cliente de los productos
// del PetShop. Lógica pura, sin base ni HTTP; las consultas viven en index.js.
//
// Nunca sale el costo, el proveedor, el SKU ni el stock exacto: solo si hay.
import crypto from "node:crypto";
import { z } from "zod";

// Producto del PetShop -> lo que ve el cliente en /tienda/:slug.
export function publicTiendaProduct(product) {
  const stock = Number(product.stock ?? 0);
  return {
    id: product.id,
    name: product.name,
    category: product.category?.trim() || null,
    description: product.descripcion?.trim() || null,
    photo_url: product.foto_url || null,
    price: Number(product.price ?? 0),
    disponible: stock > 0,
    // "Quedan pocos" sin revelar el número: 1 a 3 unidades.
    pocas_unidades: stock > 0 && stock <= 3
  };
}

// Orden de la vitrina: lo que hay primero, después por categoría y nombre.
// Sin categoría va al final de su grupo.
export function sortTiendaProducts(products) {
  const porCategoria = (a, b) => {
    if (a.category === b.category) return 0;
    if (!a.category) return 1;
    if (!b.category) return -1;
    return a.category.localeCompare(b.category, "es");
  };
  return [...products].sort(
    (a, b) =>
      Number(b.disponible) - Number(a.disponible) ||
      porCategoria(a, b) ||
      a.name.localeCompare(b.name, "es")
  );
}

// ── Pedidos (etapa 2) ──────────────────────────────────────────────────────

export const DELIVERY_KEYS = ["retiro", "turno", "bandimovil", "envio"];
export const PAYMENT_KEYS = ["transferencia", "efectivo", "tarjeta", "mercadopago"];
export const PEDIDO_STATUSES = ["nuevo", "confirmado", "listo", "entregado", "cancelado"];
export const MAX_ITEMS = 30;
export const MAX_QTY = 50;

// Lo que puede pasar con un pedido desde cada estado. Confirmar crea la venta
// del PetShop (descuenta stock); cancelar uno confirmado la borra (lo devuelve).
const TRANSITIONS = {
  nuevo: ["confirmado", "cancelado"],
  confirmado: ["listo", "entregado", "cancelado"],
  listo: ["entregado", "cancelado"],
  entregado: [],
  cancelado: []
};

export function canTransition(from, to) {
  return (TRANSITIONS[from] ?? []).includes(to);
}

const text = (max) =>
  z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? null : typeof v === "string" ? v.trim() : v),
    z.string().max(max).nullable().optional()
  );

export const pedidoSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    phone: z.string().trim().min(6).max(40),
    pet_name: text(60),
    is_pro: z.boolean().optional().default(false),
    business_name: text(80),
    delivery: z.enum(DELIVERY_KEYS),
    address: text(200),
    payment: z.preprocess((v) => (v === "" ? null : v), z.enum(PAYMENT_KEYS).nullable().optional()),
    notes: text(500),
    // Trampa para bots: un humano no ve este campo.
    website: z.string().max(0).optional().default(""),
    items: z
      .array(
        z.object({
          product_id: z.string().uuid(),
          quantity: z.number().int().min(1).max(MAX_QTY),
          note: text(120)
        })
      )
      .min(1)
      .max(MAX_ITEMS)
  })
  .refine((d) => !["bandimovil", "envio"].includes(d.delivery) || Boolean(d.address), {
    message: "address is required for this delivery",
    path: ["address"]
  })
  .refine((d) => !d.is_pro || Boolean(d.business_name), {
    message: "business_name is required for a grooming business",
    path: ["business_name"]
  });

// Arma las líneas con el nombre y el precio del servidor (nunca los del
// cliente). `products` son los publicados del local, por id. Se suman las
// líneas repetidas del mismo producto.
export function buildPedidoLines(items, products) {
  const byId = new Map();
  for (const item of items) {
    const product = products.get(String(item.product_id));
    if (!product) return { error: "UNAVAILABLE", productId: item.product_id };
    if (Number(product.stock ?? 0) <= 0) return { error: "OUT_OF_STOCK", productId: item.product_id, name: product.name };
    const prev = byId.get(product.id);
    if (prev) {
      prev.quantity = Math.min(MAX_QTY, prev.quantity + item.quantity);
      if (item.note && !prev.note) prev.note = item.note;
    } else {
      byId.set(product.id, {
        product_id: product.id,
        name: product.name,
        quantity: item.quantity,
        unit_price: Number(product.price ?? 0),
        note: item.note ?? null
      });
    }
  }
  const lines = [...byId.values()];
  const total = lines.reduce((acc, l) => acc + l.unit_price * l.quantity, 0);
  return { lines, total: Math.round(total * 100) / 100 };
}

// Código corto para encontrar el pedido en el chat: "BND-7K3F".
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
export function pedidoCode(randomBytes = crypto.randomBytes) {
  const bytes = randomBytes(4);
  let code = "";
  for (let i = 0; i < 4; i += 1) code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return `BND-${code}`;
}
