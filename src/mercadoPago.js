// src/mercadoPago.js
//
// Mercado Pago para la tienda online (etapa 3): cada local cobra en su propia
// cuenta. El Access Token del local se guarda cifrado (AES-256-GCM) con la
// clave del servidor MP_TOKEN_KEY y nunca se devuelve.
//
// Lo que avisa Mercado Pago (webhook) no se cree: siempre se consulta el pago
// a la API de Mercado Pago con el token del local y se controla que sea de
// ese pedido y por ese monto.
import crypto from "node:crypto";

const MP_API = "https://api.mercadopago.com";
const TIMEOUT_MS = 12_000;

// ── Cifrado del token ──────────────────────────────────────────────────────

// MP_TOKEN_KEY: 32 bytes en base64 (openssl rand -base64 32) o en hex.
export function tokenKey(env = process.env) {
  const raw = env.MP_TOKEN_KEY?.trim();
  if (!raw) return null;
  const key = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  return key.length === 32 ? key : null;
}

export function encryptToken(token, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(String(token), "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), enc.toString("base64")].join(":");
}

export function decryptToken(blob, key) {
  const [version, iv, tag, data] = String(blob ?? "").split(":");
  if (version !== "v1" || !iv || !tag || !data) throw new Error("Token cifrado inválido");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8");
}

// Lo que se acepta como Access Token: APP_USR-... (producción) o TEST-... (pruebas).
export function looksLikeAccessToken(token) {
  return /^(APP_USR|TEST)-[\w-]{20,}$/.test(String(token ?? "").trim());
}

// ── Estados ────────────────────────────────────────────────────────────────

// Estado del pago en Mercado Pago -> pago_estado del pedido.
export function pagoEstadoDesde(mpStatus) {
  switch (mpStatus) {
    case "approved":
      return "aprobado";
    case "pending":
    case "in_process":
    case "authorized":
    case "in_mediation":
      return "pendiente";
    case "rejected":
    case "cancelled":
      return "rechazado";
    case "refunded":
    case "charged_back":
      return "devuelto";
    default:
      return null;
  }
}

// El pago es de este pedido y por este monto (con un peso de tolerancia por redondeo).
export function pagoCorrespondeAlPedido(payment, pedido) {
  if (!payment || !pedido) return false;
  if (String(payment.external_reference) !== String(pedido.id)) return false;
  if (payment.currency_id && payment.currency_id !== "ARS") return false;
  return Math.abs(Number(payment.transaction_amount) - Number(pedido.total)) < 1;
}

// Preferencia de Checkout Pro para un pedido.
export function buildPreference({ pedido, items, backUrl, notificationUrl, businessName }) {
  return {
    items: items.map((i) => ({
      id: i.product_id ? String(i.product_id) : undefined,
      title: String(i.name).slice(0, 250),
      quantity: Number(i.quantity),
      unit_price: Number(i.unit_price),
      currency_id: "ARS"
    })),
    payer: { name: pedido.customer_name },
    external_reference: String(pedido.id),
    statement_descriptor: businessName ? String(businessName).slice(0, 22) : undefined,
    back_urls: backUrl ? { success: backUrl, pending: backUrl, failure: backUrl } : undefined,
    auto_return: backUrl ? "approved" : undefined,
    notification_url: notificationUrl || undefined,
    metadata: { pedido_code: pedido.code }
  };
}

// ── API ────────────────────────────────────────────────────────────────────

async function mpFetch(path, token, { method = "GET", body, fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`${MP_API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(method === "POST" ? { "X-Idempotency-Key": crypto.randomUUID() } : {})
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data?.message || `Mercado Pago respondió ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

export const mpApi = {
  // Para validar el token al guardarlo.
  me: (token, opts) => mpFetch("/users/me", token, opts),
  createPreference: (token, preference, opts) =>
    mpFetch("/checkout/preferences", token, { ...opts, method: "POST", body: preference }),
  getPayment: (token, paymentId, opts) => mpFetch(`/v1/payments/${encodeURIComponent(paymentId)}`, token, opts)
};
