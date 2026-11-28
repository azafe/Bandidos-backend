-- Tienda online (etapa 2): los pedidos quedan guardados. Aplicar antes de
-- desplegar el backend. Repetible.
--
-- Un pedido nuevo NO toca el stock. Al confirmarlo desde el panel se crea una
-- venta del PetShop (petshop_sale_id): ahí se descuenta el stock, entra en los
-- reportes y queda en el historial como cualquier venta. Si se cancela un
-- pedido confirmado, se borra esa venta y el stock vuelve.

CREATE TABLE IF NOT EXISTS tienda_pedidos (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  code text NOT NULL,
  status text NOT NULL DEFAULT 'nuevo'
    CHECK (status IN ('nuevo', 'confirmado', 'listo', 'entregado', 'cancelado')),
  customer_name text NOT NULL,
  phone text NOT NULL,
  phone_key text NOT NULL,
  pet_name text,
  pet_id uuid REFERENCES pets(id) ON DELETE SET NULL,
  is_pro boolean NOT NULL DEFAULT false,
  business_name text,
  delivery text NOT NULL CHECK (delivery IN ('retiro', 'turno', 'bandimovil', 'envio')),
  address text,
  payment text CHECK (payment IS NULL OR payment IN ('transferencia', 'efectivo', 'tarjeta')),
  notes text,
  total numeric(12,2) NOT NULL DEFAULT 0,
  petshop_sale_id uuid REFERENCES petshop_sales(id) ON DELETE SET NULL,
  confirmed_at timestamptz,
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, code)
);

CREATE INDEX IF NOT EXISTS idx_tienda_pedidos_tenant_status ON tienda_pedidos (tenant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tienda_pedidos_pet ON tienda_pedidos (pet_id) WHERE pet_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_tienda_pedidos_phone ON tienda_pedidos (tenant_id, phone_key);

CREATE TABLE IF NOT EXISTS tienda_pedido_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  pedido_id uuid NOT NULL REFERENCES tienda_pedidos(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  product_id uuid REFERENCES petshop_products(id) ON DELETE SET NULL,
  -- Nombre y precio del momento del pedido: si el producto cambia o se borra,
  -- el pedido sigue diciendo qué se pidió y a cuánto.
  name text NOT NULL,
  quantity int NOT NULL CHECK (quantity > 0),
  unit_price numeric(12,2) NOT NULL,
  note text
);

CREATE INDEX IF NOT EXISTS idx_tienda_pedido_items_pedido ON tienda_pedido_items (pedido_id);

-- Como el resto de public (migración 032): cerradas a la API de Supabase.
ALTER TABLE tienda_pedidos ENABLE ROW LEVEL SECURITY;
ALTER TABLE tienda_pedido_items ENABLE ROW LEVEL SECURITY;
