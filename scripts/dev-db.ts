import path from "node:path";
import { fileURLToPath } from "node:url";
import mysql from "mysql2/promise";
import bcrypt from "bcryptjs";
import { config } from "../src/config.js";
import { closePool, getPool } from "../src/db.js";
import { migrate } from "./migrate.js";
import { statements } from "./sql.js";

/* LOCAL ONLY: recreate the database from the CRM dev schema, run our
   migrations and add sample data. Refuses to run in production. */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

export async function resetDevDb(opts: { demo?: boolean } = {}) {
  if (config.APP_ENV === "production") throw new Error("dev-db refuses to run with APP_ENV=production");
  const admin = await mysql.createConnection({ host: config.DB_HOST, port: config.DB_PORT, user: config.DB_USER, password: config.DB_PASSWORD });
  await admin.query(`DROP DATABASE IF EXISTS \`${config.DB_NAME}\``);
  await admin.query(`CREATE DATABASE \`${config.DB_NAME}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await admin.end();
  const pool = getPool();
  for (const s of statements(path.join(root, "db/crm-dev-schema.sql"))) await pool.query(s);
  await migrate(false);
  await seed();
  if (opts.demo) await seedDemo();
}

async function seed() {
  const p = getPool();
  const hash = await bcrypt.hash("admin123", 10);
  await p.query(`INSERT INTO companies (id, name, phone) VALUES (1, 'TechnoX', '0322-4350505')`);
  await p.query(`INSERT INTO branches (id, company_id, name, code, city, is_head_office) VALUES (1, 1, 'Main branch', 'MAIN', 'Lahore', 1)`);
  await p.query(`INSERT INTO roles (id, company_id, name, is_system_role) VALUES (1, 1, 'Super Admin', 1), (2, 1, 'Accountant', 0), (3, 1, 'Seller', 0), (4, 1, 'Website admin', 0)`);
  await p.query(
    `INSERT INTO users (id, company_id, branch_id, name, email, phone, username, password_hash) VALUES
     (1, 1, 1, 'Faheem', 'owner@technox.test', '03000000001', 'faheem', ?),
     (2, 1, 1, 'Sana (accounts)', 'accounts@technox.test', '03000000002', 'sana', ?),
     (3, 1, 1, 'Ahmed (sales)', 'sales@technox.test', '03000000003', 'ahmed', ?),
     (4, 1, 1, 'Web admin', 'web@technox.test', '03000000004', 'webadmin', ?)`,
    [hash, hash, hash, hash]
  );
  await p.query(`INSERT INTO user_roles (user_id, role_id) VALUES (1,1),(2,2),(3,3),(4,4)`);
  const keys: Record<number, string[]> = {
    2: ["accounts.view", "gpt.reports", "gpt.financials"],
    3: ["pos.view", "leads.view", "inbox.reply", "orders.online"],
    4: ["website.edit", "website.catalog", "listings.manage", "analytics.view"],
  };
  for (const [role, list] of Object.entries(keys)) {
    for (const k of list) {
      const [module, action] = k.split(".");
      await p.query(`INSERT INTO permissions (module, action, permission_key) SELECT ?, ?, ? FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM permissions WHERE permission_key = ?)`, [module, action, k, k]);
      await p.query(`INSERT INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE permission_key = ?`, [Number(role), k]);
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  await resetDevDb({ demo: true });
  console.log(`dev database ${config.DB_NAME} ready. Logins: faheem / sana / ahmed / webadmin, password admin123`);
  await closePool();
}

/* Sample shop data so the website and test page have something to show (dev only) */
async function seedDemo() {
  const p = getPool();
  await p.query(`INSERT INTO product_categories (id, company_id, name) VALUES (1, 1, 'Business laptops'), (2, 1, 'Workstations'), (3, 1, 'MacBook')`);
  const L: [string, number, number, number, string, string, string, string, string, string, number][] = [
    // name, category, cost, price, brand, cpu, ram, storage, screen, grade, battery
    ["Dell Latitude 7400", 1, 45000, 56999, "Dell", "Core i7 8th Gen", "8GB", "256GB SSD", "14\" FHD", "A", 91],
    ["Dell Latitude 5490", 1, 38000, 51999, "Dell", "Core i5 8th Gen", "8GB", "256GB SSD", "14\" HD", "A", 86],
    ["HP EliteBook 840 G8", 1, 70000, 84999, "HP", "Core i5 11th Gen", "16GB", "512GB SSD", "14\" FHD", "A+", 95],
    ["Lenovo ThinkPad T14 Gen 2", 1, 62000, 74999, "Lenovo", "Core i5 11th Gen", "16GB", "512GB SSD", "14\" FHD", "A", 89],
    ["HP ZBook 15 G6", 2, 105000, 124999, "HP", "Core i7 9th Gen", "32GB", "512GB SSD", "15.6\" FHD", "A", 84],
    ["MacBook Air M1", 3, 125000, 149999, "Apple", "Apple M1", "8GB", "256GB SSD", "13.3\" Retina", "A+", 92],
  ];
  let id = 0;
  for (const [name, cat, cost, price, brand, cpu, ram, storage, screen, grade, bat] of L) {
    id++;
    await p.query(`INSERT INTO products (id, company_id, sku, name, category_id, purchase_price, sale_price, opening_stock) VALUES (?, 1, ?, ?, ?, ?, ?, ?)`,
      [id, `TX-${1000 + id}`, name, cat, cost, price, id === 4 ? 1 : 3]);
    await p.query(`INSERT INTO tx_product_web (product_id, company_id, slug, published, brand, cpu, ram, storage, screen, grade, battery_health, images, featured)
       VALUES (?, 1, ?, 1, ?, ?, ?, ?, ?, ?, ?, '[]', ?)`,
      [id, name.toLowerCase().replace(/[^a-z0-9]+/g, "-"), brand, cpu, ram, storage, screen, grade, bat, id <= 2 ? 1 : 0]);
  }
  // ThinkPad's only unit is out at repair -> hidden from the site until it is back
  await p.query(`INSERT INTO crm_stock_status_moves (company_id, product_id, qty, from_status, to_status) VALUES (1, 4, 1, 'ready', 'at_repair')`);
  await p.query(`INSERT INTO suppliers (id, company_id, name) VALUES (1, 1, 'Dubai supplier')`);
  await p.query(`INSERT INTO purchase_orders (id, company_id, po_number, supplier_id, order_date, expected_date, status) VALUES (1, 1, 'PO-2026-0412', 1, '2026-10-25', '2026-11-08', 'sent')`);
  await p.query(`INSERT INTO purchase_order_items (purchase_order_id, product_id, description, quantity, unit_price) VALUES (1, 4, 'Lenovo ThinkPad T14 Gen 2 (batch)', 20, 60000)`);
  await p.query(`INSERT INTO tx_listings (company_id, code, type, slug, title, brand, cpu, ram, storage, expected_price, units, purchase_order_id, eta, status, visible, prebook_enabled)
     VALUES (1, 'IN-001', 'incoming', 'lenovo-thinkpad-t14-gen-2-in-001', 'Lenovo ThinkPad T14 Gen 2', 'Lenovo', 'Core i5 11th Gen', '16GB', '512GB SSD', 89999, 20, 1, '2026-11-08', 'on_the_way', 1, 1)`);
  await p.query(`INSERT INTO tx_listings (company_id, code, type, slug, title, brand, cpu, ram, storage, expected_price, units, partner_name, ships_in_days, status, visible, buy_enabled)
     VALUES (1, 'PS-001', 'partner', 'dell-precision-7550-ps-001', 'Dell Precision 7550 workstation', 'Dell', 'Core i7 10th Gen', '32GB', '1TB SSD', 165000, 8, 'Hafeez Center shop', 2, 'at_partner', 1, 1)`);
  const pages: [string, string, unknown[]][] = [
    ["warranty", "Warranty and money back", [{ type: "hero", title: "100-day warranty", subtitle: "From the day you receive your laptop", showSearch: false }, { type: "text", body: "Every TechnoX laptop has a 100-day warranty on hardware faults, repaired free in our own workshop.\n\nNot happy within 7 days? Return or exchange it with no deduction, as long as it is in the same condition." }, { type: "faq", items: [{ q: "Is the battery covered?", a: "Battery health is shown on every laptop. Batteries are covered for 30 days." }, { q: "What is not covered?", a: "Physical damage, liquid damage and software issues." }] }, { type: "chat", prompt: "Have a warranty question? Ask us" }]],
    ["privacy", "Privacy", [{ type: "text", title: "Privacy", body: "We save your IP address and the city it comes from, the pages you open and the laptops you look at, to improve our shop and stock. We never sell your data.\n\nCity data: IP Geolocation by DB-IP (db-ip.com), CC BY 4.0." }]],
    ["trade-in", "Sell or exchange your laptop", [{ type: "hero", title: "Sell or exchange your laptop", subtitle: "Get an estimate in chat in two minutes", showSearch: false }, { type: "chat", prompt: "Send us your laptop model and a photo for an estimate" }, { type: "products", title: "Upgrade to one of these", limit: 4 }]],
    ["repairs", "Repairs", [{ type: "hero", title: "Laptop repairs", subtitle: "Free for TechnoX laptops under warranty. Pickup in Lahore.", showSearch: false }, { type: "chat", prompt: "Tell us the problem, send a photo or video" }]],
    ["laptops-for-students", "Laptops for students", [{ type: "hero", title: "Laptops for students", subtitle: "Tested laptops for university, from Rs 51,999", showSearch: true }, { type: "products", title: "Under Rs 60,000", maxPrice: 60000, limit: 8 }, { type: "chat", prompt: "Ask which laptop fits your course" }]],
  ];
  for (const [slug, title, blocks] of pages) await p.query(`INSERT INTO tx_pages (company_id, slug, title, blocks, status) VALUES (1, ?, ?, ?, 'live')`, [slug, title, JSON.stringify(blocks)]);
  // some visitor history from different cities
  const cities = ["Lahore", "Lahore", "Lahore", "Karachi", "Karachi", "Islamabad", "Faisalabad", "Multan"];
  let v = 0;
  for (const city of cities) {
    v++;
    const vid = `demo-visitor-${v}`;
    await p.query(`INSERT INTO tx_visitors (visitor_id, company_id, channel, city, country, last_path) VALUES (?, 1, ?, ?, 'PK', '/')`, [vid, v % 3 ? "website" : "app", city]);
    const prod = (v % 6) + 1;
    await p.query(`INSERT INTO tx_events (company_id, visitor_id, channel, type, product_id, city, country) VALUES (1, ?, 'website', 'page_view', NULL, ?, 'PK'), (1, ?, 'website', 'product_view', ?, ?, 'PK'), (1, ?, 'website', 'product_view', 6, ?, 'PK')`,
      [vid, city, vid, prod, city, vid, city]);
  }
}
