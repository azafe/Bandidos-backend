-- Aplicar antes de desplegar el backend. Los registros anteriores conservan su medio único.
ALTER TABLE agenda_turnos
  ADD COLUMN IF NOT EXISTS second_groomer_id uuid REFERENCES employees(id),
  ADD COLUMN IF NOT EXISTS third_groomer_id uuid REFERENCES employees(id),
  ADD COLUMN IF NOT EXISTS commission_rate_snapshot numeric CHECK (commission_rate_snapshot BETWEEN 0 AND 1),
  ADD COLUMN IF NOT EXISTS payments jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(payments) = 'array');
ALTER TABLE services
  ADD COLUMN IF NOT EXISTS second_groomer_id uuid REFERENCES employees(id),
  ADD COLUMN IF NOT EXISTS third_groomer_id uuid REFERENCES employees(id),
  ADD COLUMN IF NOT EXISTS commission_rate_snapshot numeric CHECK (commission_rate_snapshot BETWEEN 0 AND 1),
  ADD COLUMN IF NOT EXISTS payments jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(payments) = 'array');
