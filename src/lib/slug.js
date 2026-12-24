export function slugify(value) {
  const slug = String(value)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");

  return slug || "item";
}

export async function uniqueSlug(collection, baseValue, { excludeId } = {}) {
  const base = slugify(baseValue);

  for (let suffix = 1; suffix <= 50; suffix += 1) {
    const candidate = suffix === 1 ? base : `${base}-${suffix}`;
    const filter = { slug: candidate };

    if (excludeId) {
      filter._id = { $ne: excludeId };
    }

    const existing = await collection.findOne(filter, { projection: { _id: 1 } });
    if (!existing) {
      return candidate;
    }
  }

  return `${base}-${Date.now().toString(36)}`;
}
