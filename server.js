import http from "node:http";
import fs from "node:fs";
if (fs.existsSync(".env")) process.loadEnvFile();
process.env.EVAL_ENABLED ??= "1";
if (
  process.env.USE_VERCEL_AI !== "1" &&
  !process.env.OPENAI_API_KEY &&
  !process.env.GEMINI_API_KEY &&
  !process.env.GROQ_API_KEY
)
  process.env.DEMO_MODE ??= "1";
const { default: handler } = await import("./api/index.js");
http
  .createServer((req, res) => {
    if (req.url === "/") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      return fs.createReadStream("public/index.html").pipe(res);
    }
    return handler(req, res);
  })
  .listen(process.env.PORT || 3000, "127.0.0.1");
