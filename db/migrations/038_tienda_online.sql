-- Tienda online (etapa 1): el catálogo público sale de los productos del
-- PetShop. Aplicar antes de desplegar el backend. Repetible.
--
-- * petshop_products.en_tienda: el producto se publica en /tienda/:slug.
--   Por defecto no: cada local elige qué publicar.
-- * petshop_products.descripcion / foto_url: lo que ve el cliente en la tienda.
-- * booking_settings.tienda_enabled: la tienda del local está prendida. Usa el
--   mismo link (slug) y el mismo WhatsApp que la web de reservas.

ALTER TABLE petshop_products
  ADD COLUMN IF NOT EXISTS en_tienda boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS descripcion text,
  ADD COLUMN IF NOT EXISTS foto_url text;

CREATE INDEX IF NOT EXISTS idx_petshop_products_tienda
  ON petshop_products (tenant_id) WHERE en_tienda;

ALTER TABLE IF EXISTS booking_settings
  ADD COLUMN IF NOT EXISTS tienda_enabled boolean NOT NULL DEFAULT false;
