// Vercel gives evaluation jobs a separate invocation budget from chat traffic.
import handler from "./index.js";
export default function run(req, res) {
  req.url = "/api/run";
  return handler(req, res);
}
