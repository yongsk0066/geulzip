import http from "node:http";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { resolveArticle, resolveAsset } from "./paths.js";

const types: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".json": "application/json",
  ".bin": "application/octet-stream",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".webp": "image/webp",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".avif": "image/avif",
  ".jxl": "image/jxl",
  ".gif": "image/gif",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
  ".ico": "image/x-icon",
  ".xml": "application/xml",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".pdf": "application/pdf",
};

/** A short-lived, loopback-only static origin for compiler probes, never the preview server. */
export async function serve(root: string, live = false, missing?: string) {
  let host = "";
  const policy = [
    "default-src 'none'",
    "base-uri 'none'",
    "frame-src 'none'",
    "connect-src 'self'",
    "font-src 'self' data:",
    "style-src 'self' 'unsafe-inline'",
    "worker-src 'self' blob:",
    live ? "media-src 'self' blob:" : "media-src 'none'",
    live ? "img-src 'self' data: blob:" : "img-src data:",
    live ? "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob:" : "script-src 'none'",
  ].join("; ");
  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers.host !== host || !["GET", "HEAD"].includes(req.method ?? "")) {
        res.writeHead(403).end();
        return;
      }
      const url = new URL(req.url ?? "/", "http://" + host);
      const q = url.pathname;
      const file = q.endsWith("/") ? resolveArticle(root, q) : resolveAsset(root, q);
      const ext = path.extname(file).toLowerCase();
      const content = types[ext];
      if (!content || q === missing || url.host !== host) {
        res.writeHead(404).end();
        return;
      }
      const info = await stat(file);
      if (!info.isFile()) {
        res.writeHead(404).end();
        return;
      }
      const headers: Record<string, string> = {
        "Content-Type": content,
        "Content-Length": String(info.size),
        "Cache-Control": q.startsWith("/_astro/")
          ? "public, max-age=31536000, immutable"
          : "no-store",
        "X-Content-Type-Options": "nosniff",
      };
      if (ext === ".html") headers["Content-Security-Policy"] = policy;
      res.writeHead(200, headers);
      if (req.method === "HEAD") res.end();
      else await pipeline(createReadStream(file), res);
    } catch {
      if (!res.headersSent) res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Failed to open static origin");
  host = "127.0.0.1:" + address.port;
  return {
    origin: "http://" + host,
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}
