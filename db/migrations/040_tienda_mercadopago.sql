-- Tienda online (etapa 3): pago con Mercado Pago. Aplicar antes de desplegar
-- el backend. Repetible.
--
-- * tienda_mercadopago: el Access Token de cada local, cifrado por el backend
--   (MP_TOKEN_KEY). Solo se guardan los últimos 4 caracteres en claro.
-- * tienda_pedidos: estado del pago y referencias a Mercado Pago, y un token
--   público para que el cliente vea su pedido al volver de pagar y para el
--   aviso de Mercado Pago (no se puede adivinar).

CREATE TABLE IF NOT EXISTS tienda_mercadopago (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  access_token_enc text NOT NULL,
  token_last4 text NOT NULL,
  account_nickname text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE tienda_mercadopago ENABLE ROW LEVEL SECURITY;

ALTER TABLE tienda_pedidos
  ADD COLUMN IF NOT EXISTS public_token text,
  ADD COLUMN IF NOT EXISTS pago_estado text,
  ADD COLUMN IF NOT EXISTS mp_preference_id text,
  ADD COLUMN IF NOT EXISTS mp_payment_id text,
  ADD COLUMN IF NOT EXISTS pagado_at timestamptz;

-- Pedidos anteriores: un token propio para cada uno.
UPDATE tienda_pedidos
   SET public_token = md5(random()::text || id::text) || md5(clock_timestamp()::text || random()::text)
 WHERE public_token IS NULL;
ALTER TABLE tienda_pedidos ALTER COLUMN public_token SET NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_tienda_pedidos_public_token ON tienda_pedidos (public_token);

-- Se suma Mercado Pago a las formas de pago y los estados del pago.
ALTER TABLE tienda_pedidos DROP CONSTRAINT IF EXISTS tienda_pedidos_payment_check;
ALTER TABLE tienda_pedidos ADD CONSTRAINT tienda_pedidos_payment_check
  CHECK (payment IS NULL OR payment IN ('transferencia', 'efectivo', 'tarjeta', 'mercadopago'));

ALTER TABLE tienda_pedidos DROP CONSTRAINT IF EXISTS tienda_pedidos_pago_estado_check;
ALTER TABLE tienda_pedidos ADD CONSTRAINT tienda_pedidos_pago_estado_check
  CHECK (pago_estado IS NULL OR pago_estado IN ('pendiente', 'aprobado', 'rechazado', 'devuelto', 'error'));
