// The server that the browser checks and make-clips start in their own process: site/ with the headers that
// cross-origin isolation needs. To run the site by hand, use the Go server (cmd/wasmvoice, see README.md).
import http from "node:http";
import { pipeline } from "node:stream";
import { createReadStream, realpathSync, statSync } from "node:fs";
import { join, resolve, extname, sep } from "node:path";

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".m4a": "audio/mp4",
};

/** @param {{ root: string, mirrorDir?: string, log?: (line: string) => void }} opts */
export function createServer({ root, mirrorDir, log = (line) => console.error(line) }) {
  const rootDir = resolve(root);
  const mirror = mirrorDir ? resolve(mirrorDir) : null;

  const inside = (path, base) => path === base || path.startsWith(base + sep);
  /** Map a URL path to a file path inside its base folder, or null if it escapes. */
  function locate(pathname) {
    let base = rootDir;
    let rel = pathname;
    if (mirror && rel.startsWith("/hf-mirror/")) {
      base = mirror;
      rel = rel.slice("/hf-mirror".length);
    }
    const full = resolve(join(base, rel));
    return inside(full, base) ? { base, full } : null;
  }

  return http.createServer((req, res) => {
    const headers = {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
      "Cross-Origin-Resource-Policy": "cross-origin",
      "Cache-Control": "no-store",
    };
    const fail = (code) => { res.writeHead(code, headers); res.end(); };

    let pathname;
    try { pathname = decodeURIComponent(new URL(req.url, "http://x").pathname); }
    catch { return fail(400); }
    // The raw URL may hold ".." that URL parsing removes; refuse it before that.
    if (req.url.split("?")[0].split("/").includes("..")) return fail(403);

    const found = locate(pathname);
    if (!found) return fail(403);
    let file = found.full;
    let st;
    try {
      st = statSync(file);
      if (st.isDirectory()) { file = join(file, "index.html"); st = statSync(file); }
      // A symlink may point outside its folder: compare the real paths.
      if (!inside(realpathSync(file), realpathSync(found.base))) return fail(403);
    } catch { return fail(404); }
    if (!st.isFile()) return fail(404);

    headers["Content-Type"] = TYPES[extname(file)] ?? "application/octet-stream";
    headers["Accept-Ranges"] = "bytes";
    let start = 0, end = st.size - 1, status = 200;
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
    // A range whose end is before its start is invalid, so it is ignored (RFC 9110 14.2): the whole file.
    if (m && (m[1] || m[2]) && !(m[1] && m[2] && Number(m[2]) < Number(m[1]))) {
      if (m[1]) { start = Number(m[1]); if (m[2]) end = Math.min(Number(m[2]), end); }
      else { start = Math.max(0, st.size - Number(m[2])); }
      if (start > end) {
        res.writeHead(416, { ...headers, "Content-Range": `bytes */${st.size}` });
        return res.end();
      }
      status = 206;
      headers["Content-Range"] = `bytes ${start}-${end}/${st.size}`;
    }
    headers["Content-Length"] = st.size === 0 ? 0 : end - start + 1;
    res.writeHead(status, headers);
    if (req.method === "HEAD" || st.size === 0) return res.end();
    pipeline(createReadStream(file, { start, end }), res, (error) => {
      // A client that leaves early is no read error.
      if (error && error.code !== "ERR_STREAM_PREMATURE_CLOSE") log(`serve: ${file}: ${error.code ?? error.message}`);
    });
  });
}
