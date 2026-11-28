// src/tienda.js
//
// Tienda online (etapa 1): lo que se le muestra al cliente de los productos
// del PetShop. Lógica pura, sin base ni HTTP; las consultas viven en index.js.
//
// Nunca sale el costo, el proveedor, el SKU ni el stock exacto: solo si hay.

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
