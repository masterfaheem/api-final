/* ============================================================
   Platform permission keys, added BESIDE the CRM's catalog.
   The CRM keeps its own keys (leads.*, pos.*, inventory.* ...);
   these cover the website, app, GPT, resellers and analytics.
   They are inserted into the CRM's `permissions` table so roles
   can tick them; the CRM ignores keys it does not know.
============================================================ */
export const PLATFORM_PERMISSIONS: { key: string; label: string }[] = [
  { key: "website.edit", label: "Edit website pages, menus, banners and SEO" },
  { key: "website.catalog", label: "Edit product photos, specs and online listing details" },
  { key: "listings.manage", label: "Add incoming and partner-stock listings" },
  { key: "orders.online", label: "See and handle website and app orders" },
  { key: "analytics.view", label: "See visitor analytics (cities, viewed vs bought)" },
  { key: "inbox.reply", label: "Reply in the unified inbox" },
  { key: "gpt.reports", label: "Ask TechnoX GPT for reports" },
  { key: "gpt.financials", label: "TechnoX GPT may show sales, profit and money figures" },
  { key: "affiliates.manage", label: "Approve resellers and payouts" },
  { key: "rewards.manage", label: "Set reward Coins and offers" },
];
