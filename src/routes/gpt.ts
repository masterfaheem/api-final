import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requirePerm } from "../lib/auth.js";
import { askGpt, dailySummary } from "../lib/gpt.js";

export async function gptRoutes(app: FastifyInstance) {
  app.post("/admin/gpt/ask", async (req) => {
    const a = await requirePerm(req, "gpt.reports");
    const { question } = z.object({ question: z.string().trim().min(2).max(500) }).parse(req.body);
    return askGpt(question, a);
  });
  app.get("/admin/gpt/daily", async (req) => {
    const a = await requirePerm(req, "gpt.reports");
    return { text: await dailySummary(a) };
  });
}
