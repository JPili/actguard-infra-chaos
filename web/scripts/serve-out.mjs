import http from "node:http";
import fs from "node:fs";
import path from "node:path";

const port = Number(process.env.PORT ?? 4173);
const outDir = path.resolve(process.cwd(), "out");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".txt": "text/plain; charset=utf-8",
  ".yaml": "text/yaml; charset=utf-8",
  ".yml": "text/yaml; charset=utf-8",
  ".tf": "text/plain; charset=utf-8",
  ".hcl": "text/plain; charset=utf-8",
  ".ico": "image/x-icon",
};

const server = http.createServer((req, res) => {
  const reqUrl = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
  let relPath = decodeURIComponent(reqUrl.pathname);
  if (relPath === "/") {
    relPath = "/index.html";
  }

  let filePath = path.join(outDir, relPath);
  if (!filePath.startsWith(outDir)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    const htmlCandidate = `${filePath}.html`;
    if (fs.existsSync(htmlCandidate) && fs.statSync(htmlCandidate).isFile()) {
      filePath = htmlCandidate;
    } else {
      filePath = path.join(outDir, "index.html");
    }
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? "text/plain; charset=utf-8";
  const body = fs.readFileSync(filePath);
  res.writeHead(200, { "content-type": contentType });
  res.end(body);
});

server.listen(port, "127.0.0.1", () => {
  // Ready for Playwright and impeccable shot
});
