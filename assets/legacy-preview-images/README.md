# Legacy product preview image fallback

These are immutable copies of the existing product preview PNGs referenced by
legacy `productImages` documents (18 images, 165,488 bytes total). They were
copied from `apps/api/.storage/images` without modifying the source files or
MongoDB.

The visibility-checked media route (`GET /api/v1/media/images/:id`) reads
mutable uploads from `UPLOAD_DIR` first and falls back to this directory only
when a serverless deployment does not contain `.storage`. Only `images/...`
storage keys are eligible; private delivery files under `files/...` are never
bundled here.

Do not add new uploads here. New and migrated preview images are hosted on
ImgBB (or local `UPLOAD_DIR` in development), and this fallback exists only so
pre-migration legacy references keep working on Vercel.
