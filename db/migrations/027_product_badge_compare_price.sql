-- 027_product_badge_compare_price.sql (product-cards sheet round, 15 Nov 2026)
-- Product-card badges (Best Seller / Value Pick) + strikethrough old price.
-- Both live on tx_product_web next to `featured`, set by staff through
-- PUT /admin/products/:id/web (badge NULL = no badge; compare_price NULL
-- = no old price). No fake defaults: until staff set them, the catalog
-- returns null and the cards show no badge / no strikethrough.
ALTER TABLE tx_product_web
  ADD COLUMN badge VARCHAR(20) NULL AFTER featured,
  ADD COLUMN compare_price DECIMAL(12,2) NULL AFTER badge;
