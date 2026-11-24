import { buildServer } from "./server.js";
import { config } from "./config.js";

const app = await buildServer();
await app.listen({ port: config.API_PORT, host: "0.0.0.0" });
