import "dotenv/config";
import { z } from "zod";

const schema = z.object({
  DB_HOST: z.string().default("127.0.0.1"),
  DB_PORT: z.coerce.number().default(3306),
  DB_USER: z.string().default("root"),
  /* QA-5 S12: DB_PASSWORD used to default to "" — a missing password
     silently became "no password" and boot succeeded against the wrong
     DB (or none). No default now: boot fails loudly unless it is set.
     Tests run with APP_ENV=test and no database, so the requirement is
     waived there only. */
  DB_PASSWORD: z.string().optional(),
  DB_NAME: z.string().default("technox_crm"),
  JWT_SECRET: z.string().min(16, "JWT_SECRET must be the CRM's secret (16+ chars)"),
  COMPANY_ID: z.coerce.number().int().positive().default(1),
  API_PORT: z.coerce.number().default(4000),
  APP_ENV: z.enum(["development", "test", "production"]).default("development"),
  CORS_ORIGINS: z.string().default("http://localhost:3000"),
  /* 25 Nov 2026: the public website, for links sent to customers
     (tracking, invoice). Set it when the site moves to technox.pk. */
  WEBSITE_URL: z.string().default("https://web.masterfaheem.com"),
  /* P0-2 (QA 14 Nov 2026): env-gated EXTRA origins (comma-separated).
     Default EMPTY — production mein koi origin khud-ba-khud allow nahi
     hota. Localhost / 127.0.0.1 sirf tab allow hon jab deploy/QA env
     mein CORS_EXTRA_ORIGINS set ho, e.g.
     CORS_EXTRA_ORIGINS=http://localhost:3000,http://localhost:3001,http://localhost:3003,http://127.0.0.1:3001
     Live CORS_ORIGINS (https://technox.atechsole.com) is untouched. */
  CORS_EXTRA_ORIGINS: z.string().default(""),
  /* folder with dbip-city-ipv4.mmdb / dbip-city-ipv6.mmdb (run: pnpm geoip) */
  GEOIP_DIR: z.string().optional(),
  /* Meta (WhatsApp Cloud API, Instagram, Messenger). WhatsApp number + token are read
     from the CRM's whatsapp_settings table when these are empty. */
  META_VERIFY_TOKEN: z.string().optional(),
  META_APP_SECRET: z.string().optional(),
  META_PAGE_TOKEN: z.string().optional(),
  WA_PHONE_NUMBER_ID: z.string().optional(),
  WA_ACCESS_TOKEN: z.string().optional(),
  WA_OTP_TEMPLATE: z.string().default("technox_otp"),
  GRAPH_VERSION: z.string().default("v21.0"),
  /* public address of this API, used for media links sent to WhatsApp */
  PUBLIC_BASE_URL: z.string().default("http://localhost:4000"),
  /* Voice / video calls. The media goes straight between the two
     devices, so these are only needed for the minority of networks
     (carrier NAT on mobile data) where that is impossible and the
     call has to be relayed. Empty = STUN only: most calls connect,
     those behind a strict NAT do not.
     TURN_URL may list more than one, comma-separated, e.g.
     turn:turn.technox.atechsole.com:3478,turns:turn.technox.atechsole.com:5349 */
  TURN_URL: z.string().optional(),
  TURN_USER: z.string().optional(),
  TURN_PASS: z.string().optional(),
});

export type Config = z.infer<typeof schema> & { DB_PASSWORD: string };
export const config: Config = (() => {
  const parsed = schema.superRefine((v, ctx) => {
    if (v.APP_ENV !== "test" && !v.DB_PASSWORD) {
      ctx.addIssue({ code: "custom", message: "DB_PASSWORD is required (no default — set it in the environment)", path: ["DB_PASSWORD"] });
    }
  }).parse(process.env);
  return { ...parsed, DB_PASSWORD: parsed.DB_PASSWORD ?? "" };
})();

/* P0-2: the full CORS allowlist — CORS_ORIGINS plus the env-gated
   extras, trimmed, de-duplicated, empties dropped. With no
   CORS_EXTRA_ORIGINS set this is exactly CORS_ORIGINS, so live
   behaviour is unchanged. */
export function corsOrigins(): string[] {
  const all = [...config.CORS_ORIGINS.split(","), ...config.CORS_EXTRA_ORIGINS.split(",")]
    .map((s) => s.trim()).filter(Boolean);
  return [...new Set(all)];
}
