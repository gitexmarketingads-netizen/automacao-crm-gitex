import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import agendaHandler from "../api/agenda.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const AGENDA_HTML = path.join(ROOT, "public", "agenda", "index.html");
const PORT = Number(process.env.AGENDA_PORT || 3456);

function wrapRes(res) {
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (obj) => {
    if (!res.getHeader("Content-Type")) {
      res.setHeader("Content-Type", "application/json; charset=utf-8");
    }
    res.end(JSON.stringify(obj));
    return res;
  };
  return res;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://localhost:${PORT}`);

  if (url.pathname === "/api/agenda") {
    req.query = Object.fromEntries(url.searchParams.entries());
    return agendaHandler(req, wrapRes(res));
  }

  if (url.pathname === "/logo-gitex.png" || url.pathname === "/agenda/logo-gitex.png") {
    const img = fs.readFileSync(path.join(ROOT, "public", "agenda", "logo-gitex.png"));
    res.writeHead(200, { "Content-Type": "image/png" });
    return res.end(img);
  }

  if (url.pathname === "/" || url.pathname === "/agenda" || url.pathname === "/agenda/") {
    const html = fs.readFileSync(AGENDA_HTML, "utf8");
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(html);
  }

  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Not found");
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Prévia da Agenda GITEX rodando em http://127.0.0.1:${PORT}/agenda`);
});
