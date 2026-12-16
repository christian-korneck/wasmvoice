import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { chmodSync, mkdtempSync, mkdirSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../tools/serve.mjs";

let tmp, server, url, port;

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), "wasmvoice-serve-"));
  const root = join(tmp, "root");
  const mirror = join(tmp, "mirror");
  mkdirSync(join(root, "lab"), { recursive: true });
  mkdirSync(join(mirror, "a"), { recursive: true });
  writeFileSync(join(root, "index.html"), "<p>hi</p>");
  writeFileSync(join(root, "a.wasm"), new Uint8Array([0, 97, 115, 109]));
  writeFileSync(join(root, "ten.bin"), new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]));
  writeFileSync(join(root, "lab", "index.html"), "lab page");
  writeFileSync(join(mirror, "a", "b.bin"), "mirror");
  writeFileSync(join(tmp, "secret.txt"), "secret");
  server = createServer({ root, mirrorDir: mirror });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
  url = `http://127.0.0.1:${port}`;
});

after(() => {
  server.close();
  rmSync(tmp, { recursive: true, force: true });
});

test("pages have the isolation headers", async () => {
  const res = await fetch(url + "/index.html");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cross-origin-opener-policy"), "same-origin");
  assert.equal(res.headers.get("cross-origin-embedder-policy"), "require-corp");
  assert.equal(res.headers.get("cross-origin-resource-policy"), "cross-origin");
});

test("a wasm file has the wasm content type", async () => {
  assert.equal((await fetch(url + "/a.wasm")).headers.get("content-type"), "application/wasm");
});

test("a byte range returns 206 and only that range", async () => {
  const res = await fetch(url + "/ten.bin", { headers: { range: "bytes=2-5" } });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get("content-range"), "bytes 2-5/10");
  assert.deepEqual([...new Uint8Array(await res.arrayBuffer())], [2, 3, 4, 5]);
});

test("an open range returns the rest of the file", async () => {
  const res = await fetch(url + "/ten.bin", { headers: { range: "bytes=7-" } });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get("content-range"), "bytes 7-9/10");
  assert.deepEqual([...new Uint8Array(await res.arrayBuffer())], [7, 8, 9]);
});

test("the mirror path maps to the mirror folder", async () => {
  assert.equal((await fetch(url + "/hf-mirror/a/b.bin")).status, 200);
});

test("a path outside the root is refused", async () => {
  const { status, body } = await new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: "/../secret.txt", method: "GET" }, (res) => {
      let b = "";
      res.on("data", (c) => (b += c));
      res.on("end", () => resolve({ status: res.statusCode, body: b }));
    });
    req.on("error", reject);
    req.end();
  });
  assert.ok(status === 403 || status === 404);
  assert.ok(!body.includes("secret"));
});

test("a directory URL serves its index.html", async () => {
  const res = await fetch(url + "/lab/");
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "lab page");
});

test("an unknown file is 404", async () => {
  assert.equal((await fetch(url + "/nope.txt")).status, 404);
});

test("a range whose end is before its start is ignored: the whole file, 200", async () => {
  const res = await fetch(url + "/ten.bin", { headers: { range: "bytes=5-2" } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-range"), null);
  assert.equal((await res.arrayBuffer()).byteLength, 10);
  assert.equal((await fetch(url + "/ten.bin", { headers: { range: "bytes=20-" } })).status, 416);
});

test("a symlink inside the root or the mirror that points outside them is refused", async () => {
  symlinkSync(join(tmp, "secret.txt"), join(tmp, "root", "out.txt"));
  symlinkSync(tmp, join(tmp, "mirror", "a", "up"));
  symlinkSync(join(tmp, "root", "index.html"), join(tmp, "root", "same.html"));
  for (const path of ["/out.txt", "/hf-mirror/a/up/secret.txt"]) {
    const res = await fetch(url + path);
    assert.ok(res.status === 403 || res.status === 404, `${path}: ${res.status}`);
    assert.ok(!(await res.text()).includes("secret"), path);
  }
  assert.equal(await (await fetch(url + "/same.html")).text(), "<p>hi</p>");
});

test("a file that cannot be read gives a log line with its path", async () => {
  const dir = join(tmp, "locked"); mkdirSync(dir);
  writeFileSync(join(dir, "no-read.bin"), "x"); chmodSync(join(dir, "no-read.bin"), 0o000);
  const lines = [];
  const logged = new Promise((resolve) => { lines.resolve = resolve; });
  const locked = createServer({ root: dir, log: (line) => { lines.push(line); lines.resolve(); } });
  await new Promise((r) => locked.listen(0, "127.0.0.1", r));
  try {
    await fetch(`http://127.0.0.1:${locked.address().port}/no-read.bin`).then((r) => r.arrayBuffer()).catch(() => null);
    await Promise.race([logged, new Promise((r) => setTimeout(r, 2000))]);
    assert.equal(lines.length, 1, "no log line");
    assert.match(lines[0], /no-read\.bin: EACCES/);
  } finally {
    locked.close();
    chmodSync(join(dir, "no-read.bin"), 0o600);
  }
});

/** A request with the raw path, which fetch would normalise. */
function raw(path, method = "GET") {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("an encoded slash cannot climb out of the root or the mirror", async () => {
  for (const path of ["/..%2fsecret.txt", "/hf-mirror/..%2fsecret.txt", "/hf-mirror/..%2f..%2fsecret.txt", "/hf-mirror/..%2froot/index.html"]) {
    const { status, body } = await raw(path);
    assert.equal(status, 403, path);
    assert.equal(body, "", path);
  }
});

test("the mirror path serves the mirror file's bytes", async () => {
  assert.equal(await (await fetch(url + "/hf-mirror/a/b.bin")).text(), "mirror");
});

test("a range past the end is 416 with the file size", async () => {
  const res = await fetch(url + "/ten.bin", { headers: { range: "bytes=10-" } });
  assert.equal(res.status, 416);
  assert.equal(res.headers.get("content-range"), "bytes */10");
});

test("HEAD gives the headers and the length, without a body", async () => {
  const { status, headers, body } = await raw("/ten.bin", "HEAD");
  assert.equal(status, 200);
  assert.equal(headers["content-length"], "10");
  assert.equal(headers["cross-origin-embedder-policy"], "require-corp");
  assert.equal(body, "");
  const part = await fetch(url + "/ten.bin", { method: "HEAD", headers: { range: "bytes=2-5" } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get("content-length"), "4");
  assert.equal((await part.arrayBuffer()).byteLength, 0);
});
