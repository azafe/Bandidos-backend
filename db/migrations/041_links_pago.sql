-- Links de pago con Mercado Pago desde un turno de la agenda. Aplicar antes de
-- desplegar el backend. Repetible.
--
-- Recepción arma el link por el saldo del turno y se lo manda al cliente por
-- WhatsApp. Se cobra en la cuenta de Mercado Pago del local (la misma que
-- conectó para la tienda, tabla tienda_mercadopago). El aviso de Mercado Pago
-- llega a /public/mercadopago/link/:public_token y se controla contra la API.

CREATE TABLE IF NOT EXISTS links_pago (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  turno_id uuid REFERENCES agenda_turnos(id) ON DELETE SET NULL,
  amount numeric(12,2) NOT NULL CHECK (amount > 0),
  title text NOT NULL,
  public_token text NOT NULL,
  checkout_url text,
  mp_preference_id text,
  mp_payment_id text,
  pago_estado text NOT NULL DEFAULT 'pendiente'
    CHECK (pago_estado IN ('pendiente', 'aprobado', 'rechazado', 'devuelto', 'error')),
  pagado_at timestamptz,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_links_pago_public_token ON links_pago (public_token);
CREATE INDEX IF NOT EXISTS idx_links_pago_turno ON links_pago (tenant_id, turno_id);

ALTER TABLE links_pago ENABLE ROW LEVEL SECURITY;
