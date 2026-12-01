import { getStore } from "@netlify/blobs";

const STORE_NAME = "8i-market-products";
const MAX_BODY = 3_000_000;
const MAX_IMAGE_CHARS = 2_650_000;
const ALLOWED_IMAGE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;

const json = (data, status = 200) => Response.json(data, {
  status,
  headers: { "Cache-Control": "no-store" }
});
const clean = (value, max) => String(value ?? "").trim().slice(0, max);

async function readBody(request) {
  const raw = await request.text();
  if (new TextEncoder().encode(raw).length > MAX_BODY) {
    throw new Error("Слишком большой запрос. Уменьши размер фотографии.");
  }
  return JSON.parse(raw || "{}");
}

async function allProducts(store) {
  const { blobs } = await store.list({ prefix: "item-" });
  const records = await Promise.all(blobs.map(async ({ key }) => {
    try { return await store.get(key, { type: "json" }); } catch { return null; }
  }));
  return records.filter(Boolean);
}

// Only built-in catalogue entries are eligible for automatic de-duplication.
// Visitor submissions are deliberately never merged, even if their details match.
function builtInFingerprint(product) {
  return [product.seller, product.name, product.description, product.price, product.warranty, product.quantity]
    .map(value => clean(value, 1200).toLocaleLowerCase().replace(/\s+/g, " "))
    .join("\u001f");
}

async function removeDuplicateBuiltIns(store) {
  const builtIns = (await allProducts(store)).filter(product => product.builtIn === true);
  const seen = new Set();
  // Prefer stable built-in IDs, keeping the lowest numbered copy.
  builtIns.sort((a, b) => {
    const an = Number(String(a.id || "").match(/^builtin-(\d+)$/)?.[1] || 999999);
    const bn = Number(String(b.id || "").match(/^builtin-(\d+)$/)?.[1] || 999999);
    return an - bn;
  });
  for (const product of builtIns) {
    const fingerprint = builtInFingerprint(product);
    if (seen.has(fingerprint)) {
      await store.delete(`item-${product.id}`);
      await store.setJSON(`deleted-${product.id}`, { id: product.id, deletedAt: Date.now(), reason: "duplicate-built-in" });
    } else {
      seen.add(fingerprint);
    }
  }
}

function isAdmin(body) {
  const expected = process.env.ADMIN_PASSWORD;
  return Boolean(expected && typeof body.password === "string" && body.password.length > 0 && body.password === expected);
}

export default async (request) => {
  try {
    const store = getStore(STORE_NAME);

    if (request.method === "GET") {
      const url = new URL(request.url);
      const itemId = clean(url.searchParams.get("item"), 80);
      if (itemId) {
        const product = await store.get(`item-${itemId}`, { type: "json" });
        if (!product || product.status !== "approved") return json({ error: "Товар не найден" }, 404);
        return json({ product });
      }
      const products = (await allProducts(store))
        .filter(product => product.status === "approved")
        .sort((a, b) => (b.approvedAt || 0) - (a.approvedAt || 0));
      return json({ products });
    }

    if (request.method !== "POST") return json({ error: "Метод не поддерживается" }, 405);
    const body = await readBody(request);
    const action = clean(body.action, 30);

    if (action === "submit") {
      const seller = clean(body.seller, 80);
      const name = clean(body.name, 100);
      const description = clean(body.description, 1200);
      const price = clean(body.price, 50);
      const warranty = clean(body.warranty, 180);
      const quantity = clean(body.quantity, 30);
      const photo = String(body.photo || "");
      if (!seller || !name || !description || !price || !warranty || !quantity || !photo) {
        return json({ error: "Заполни все поля и добавь фотографию" }, 400);
      }
      if (photo.length > MAX_IMAGE_CHARS || !ALLOWED_IMAGE.test(photo)) {
        return json({ error: "Фото должно быть JPG, PNG или WebP и не больше 1,8 МБ" }, 400);
      }
      const id = crypto.randomUUID();
      await store.setJSON(`item-${id}`, {
        id, seller, name, description, price, warranty, quantity, photo,
        status: "pending", submittedAt: Date.now()
      });
      return json({ ok: true, message: "Товар отправлен на проверку" });
    }

    if (action === "sync-builtins") {
      const products = Array.isArray(body.products) ? body.products.slice(0, 100) : [];
      for (const raw of products) {
        const id = clean(raw.id, 80);
        if (!/^builtin-\d{1,3}$/.test(id)) continue;
        const key = `item-${id}`;
        const tombstone = await store.get(`deleted-${id}`, { type: "json" });
        if (tombstone) continue;
        const existing = await store.get(key, { type: "json" });
        if (!existing) {
          const photo = String(raw.photo || "");
          if (!photo || photo.length > 300000 || !(photo.startsWith("data:image/") || photo.startsWith("/") || photo.startsWith("https://"))) continue;
          await store.setJSON(key, {
            id, seller: clean(raw.seller, 80), name: clean(raw.name, 100), description: clean(raw.description, 1200),
            price: clean(raw.price, 50), warranty: clean(raw.warranty, 180), quantity: clean(raw.quantity, 30),
            photo, status: "approved", builtIn: true, approvedAt: Date.now()
          });
        }
      }
      // Clean duplicates left by earlier deployments before either the catalogue
      // or the admin panel receives the product list.
      await removeDuplicateBuiltIns(store);
      return json({ ok: true });
    }

    if (!isAdmin(body)) return json({ error: "Неверный пароль администратора" }, 401);

    if (action === "admin-list") {
      const products = (await allProducts(store))
        .filter(product => product.status === "pending" || product.status === "approved")
        .sort((a, b) => {
          if (a.status !== b.status) return a.status === "pending" ? -1 : 1;
          return (b.approvedAt || b.submittedAt || 0) - (a.approvedAt || a.submittedAt || 0);
        });
      return json({ products });
    }

    if (action === "edit-product") {
      const id = clean(body.id, 80);
      if (!/^(?:[0-9a-f-]{36}|builtin-\d{1,3})$/i.test(id)) return json({ error: "Некорректный номер товара" }, 400);
      const key = `item-${id}`;
      const product = await store.get(key, { type: "json" });
      if (!product) return json({ error: "Товар не найден" }, 404);
      const seller = clean(body.seller, 80), name = clean(body.name, 100), description = clean(body.description, 1200);
      const price = clean(body.price, 50), warranty = clean(body.warranty, 180), quantity = clean(body.quantity, 30);
      const photo = String(body.photo || product.photo || "");
      if (!seller || !name || !description || !price || !warranty || !quantity || !photo) return json({ error: "Заполните все поля товара" }, 400);
      if (photo.length > MAX_IMAGE_CHARS || !(ALLOWED_IMAGE.test(photo) || photo.startsWith("/") || photo.startsWith("https://"))) return json({ error: "Некорректная фотография" }, 400);
      Object.assign(product, { seller, name, description, price, warranty, quantity, photo, updatedAt: Date.now() });
      await store.setJSON(key, product);
      return json({ ok: true });
    }

    if (action === "delete") {
      const id = clean(body.id, 80);
      if (!/^(?:[0-9a-f-]{36}|builtin-\d{1,3})$/i.test(id)) return json({ error: "Некорректный номер товара" }, 400);
      const key = `item-${id}`;
      const product = await store.get(key, { type: "json" });
      if (!product) return json({ error: "Товар не найден" }, 404);
      if (product.builtIn) {
        await store.delete(key);
        await store.setJSON(`deleted-${id}`, { id, deletedAt: Date.now() });
      } else {
        await store.delete(key);
      }
      return json({ ok: true });
    }

    if (action === "approve" || action === "reject") {
      const id = clean(body.id, 80);
      if (!/^(?:[0-9a-f-]{36}|builtin-\d{1,3})$/i.test(id)) return json({ error: "Некорректный номер товара" }, 400);
      const key = `item-${id}`;
      const product = await store.get(key, { type: "json" });
      if (!product || product.status !== "pending") return json({ error: "Заявка не найдена или уже обработана" }, 404);
      if (action === "reject") {
        await store.delete(key);
        return json({ ok: true });
      }
      product.status = "approved";
      product.approvedAt = Date.now();
      await store.setJSON(key, product);
      return json({ ok: true });
    }

    return json({ error: "Неизвестное действие" }, 400);
  } catch (error) {
    console.error("8i market function error:", error);
    return json({ error: error.message || "Внутренняя ошибка сервера" }, 500);
  }
};
