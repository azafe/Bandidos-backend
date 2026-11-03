# Pagos combinados y servicios compartidos

Aplicar `db/migrations/037_service_payments_and_groomers.sql` antes de desplegar el backend y después el frontend. Ejecutar la migración en una transacción (`psql --single-transaction --set ON_ERROR_STOP=1 --file ...`). Es aditiva e idempotente; no reescribe cobros históricos.

La misma migración se entregó originalmente como `030_service_payments_and_groomers.sql`. Si ya fue aplicada con ese nombre, no necesita ejecutarse otra vez; se renumeró para evitar el número ocupado por stock en main.

## Contrato

`PUT /agenda/:id` y las altas/ediciones de `/services` y `/v2/services` admiten `second_groomer_id`, `third_groomer_id` y `payments: [{ payment_method_id, amount }]`.

Los pagos explícitos suman exactamente `price - deposit_amount` (solo agenda tiene seña). Los importes son positivos y admiten dos decimales. Cada medio aparece una vez. Los participantes son distintos y pertenecen al local, igual que los medios. Los cambios se validan y guardan dentro de una transacción con bloqueo del registro. Cambiar precio o seña exige actualizar el desglose si deja de coincidir.

`payments: []` vuelve al pago único por `payment_method_id`. Los registros anteriores siguen usando este campo. Con varios medios, `payment_method_id` es null; los consumidores deben leer `payments`. Con uno explícito conserva ese identificador.

La tasa del principal se congela al cerrar el turno o registrar el servicio manual. Su comisión total se divide por igual entre los participantes. La interfaz muestra cada comisión y permite editar el cobro/reparto de un turno ya finalizado. No se reconstruyen participantes perdidos de servicios anteriores: hay que corregir esos turnos individualmente.

## Caja y reportes

Caja suma el desglose explícito o el pago único anterior, nunca ambos. La seña mantiene su propio medio. El cierre de agenda incluye saldo y seña desglosados. El reporte por peluquero distribuye la facturación de agenda finalizada y servicios manuales entre sus participantes.

Finalizar agenda deja de crear una copia adicional en `services`: agenda ya es fuente de caja y actividad. Esto evita duplicaciones nuevas. No se borran posibles copias históricas; deben revisarse antes de corregirlas.

## Verificación

`node --experimental-test-module-mocks --test tests/service-settlement.test.js` usa PostgreSQL embebido y HTTP local para comprobar recarga, pagos con seña, totales de caja, reparto, tercer participante, aislamiento entre locales, rollback y servicios manuales. En frontend: `npm test` y `npm run build`.
