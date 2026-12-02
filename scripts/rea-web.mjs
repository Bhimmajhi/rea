#!/usr/bin/env node

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const UI_ROOT = join(ROOT, "web-ui");
const CLI_ENTRY = join(ROOT, "scripts", "rea.mjs");
const MAX_UPLOAD_BYTES = 250 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 24 * 1024 * 1024;
const JOB_TTL_MS = 30 * 60 * 1000;
const jobs = new Map();

const sendJson = (response, status, value) => {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(JSON.stringify(value));
};

const sendFile = async (response, path, type) => {
  try {
    const body = await readFile(path);
    response.writeHead(200, {
      "content-type": type,
      "content-length": body.length,
      "cache-control": "no-cache",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; base-uri 'none'; frame-ancestors 'none'",
      "referrer-policy": "no-referrer",
    });
    response.end(body);
  } catch {
    sendJson(response, 404, { error: "Not found" });
  }
};

const cleanupExpiredJobs = () => {
  const cutoff = Date.now() - JOB_TTL_MS;
  for (const [id, job] of jobs) {
    if (job.updatedAt < cutoff && job.status !== "running") jobs.delete(id);
  }
};

const publicJob = (job) => ({
  id: job.id,
  status: job.status,
  message: job.message,
  updatedAt: job.updatedAt,
  ...(job.result === undefined ? {} : { result: job.result }),
  ...(job.error === undefined ? {} : { error: job.error }),
});

const removeTempDirectory = async (path) => {
  if (path !== undefined) await rm(path, { recursive: true, force: true }).catch(() => undefined);
};

const runAnalysis = (inputPath, tempDirectory) => {
  const id = randomUUID();
  const job = { id, status: "running", message: "Analysis started", updatedAt: Date.now() };
  jobs.set(id, job);

  const child = spawn(
    process.execPath,
    [CLI_ENTRY, "analyze-javascript-application", inputPath, "--json", "--detail", "summary"],
    { cwd: ROOT, env: process.env, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  let outputTooLarge = false;
  const append = (current, chunk) => {
    const next = current + chunk.toString("utf8");
    if (Buffer.byteLength(next) > MAX_OUTPUT_BYTES) {
      outputTooLarge = true;
      child.kill("SIGTERM");
      return current;
    }
    return next;
  };
  child.stdout.on("data", (chunk) => {
    stdout = append(stdout, chunk);
    job.message = "Analyzing application…";
    job.updatedAt = Date.now();
  });
  child.stderr.on("data", (chunk) => {
    stderr = append(stderr, chunk);
    const latest = stderr.trim().split("\n").at(-1);
    if (latest) job.message = latest.slice(-240);
    job.updatedAt = Date.now();
  });

  const timer = setTimeout(() => {
    job.status = "error";
    job.error = "Analysis timed out after 20 minutes.";
    job.updatedAt = Date.now();
    child.kill("SIGTERM");
  }, 20 * 60 * 1000);
  timer.unref();

  child.on("error", (error) => {
    clearTimeout(timer);
    job.status = "error";
    job.error = `Could not start REA: ${error.message}`;
    job.updatedAt = Date.now();
    void removeTempDirectory(tempDirectory);
  });
  child.on("close", (code) => {
    clearTimeout(timer);
    if (job.status === "error") {
      void removeTempDirectory(tempDirectory);
      return;
    }
    if (outputTooLarge) {
      job.status = "error";
      job.error = "The analysis output exceeded the local UI limit. Use the REA CLI to save the complete Evidence to a file.";
    } else if (code !== 0) {
      job.status = "error";
      job.error = stderr.trim().slice(-4000) || `REA exited with status ${String(code)}.`;
    } else {
      try {
        job.result = JSON.parse(stdout);
        job.status = "complete";
        job.message = "Analysis complete";
      } catch {
        job.status = "error";
        job.error = "REA returned output that was not valid JSON.";
      }
    }
    job.updatedAt = Date.now();
    void removeTempDirectory(tempDirectory);
  });
  return job;
};

const readJson = async (request) => {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 64 * 1024) throw new Error("Request is too large.");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
};

const isTrustedBrowserRequest = (request, origin) => {
  if (request.headers.host !== origin.host) return false;
  const requestOrigin = request.headers.origin;
  return requestOrigin === undefined || requestOrigin === origin.origin;
};

const createHandler = (origin) => async (request, response) => {
  const url = new URL(request.url ?? "/", origin.origin);
  if (url.pathname.startsWith("/api/") && !isTrustedBrowserRequest(request, origin)) {
    sendJson(response, 403, { error: "This local REA UI only accepts same-origin requests." });
    return;
  }
  if (request.method === "GET" && url.pathname === "/") return sendFile(response, join(UI_ROOT, "index.html"), "text/html; charset=utf-8");
  if (request.method === "GET" && url.pathname === "/app.js") return sendFile(response, join(UI_ROOT, "app.js"), "text/javascript; charset=utf-8");
  if (request.method === "GET" && url.pathname === "/styles.css") return sendFile(response, join(UI_ROOT, "styles.css"), "text/css; charset=utf-8");
  if (request.method === "GET" && url.pathname === "/manifest.webmanifest") return sendFile(response, join(UI_ROOT, "manifest.webmanifest"), "application/manifest+json; charset=utf-8");
  if (request.method === "GET" && url.pathname === "/icon.svg") return sendFile(response, join(UI_ROOT, "icon.svg"), "image/svg+xml");
  if (request.method === "POST" && url.pathname === "/api/analyze") {
    try {
      cleanupExpiredJobs();
      if ([...jobs.values()].some(({ status }) => status === "running")) {
        sendJson(response, 409, { error: "An analysis is already running. Wait for it to finish first." });
        return;
      }
      const body = await readJson(request);
      if (typeof body.path !== "string" || body.path.trim() === "" || !isAbsolute(body.path.trim())) {
        sendJson(response, 400, { error: "Enter an absolute path to an extracted app folder or .asar file." });
        return;
      }
      const inputPath = resolve(body.path.trim());
      const info = await stat(inputPath).catch(() => undefined);
      if (info === undefined || (!info.isFile() && !info.isDirectory())) {
        sendJson(response, 400, { error: "The selected path does not exist or is not a file/folder." });
        return;
      }
      sendJson(response, 202, publicJob(runAnalysis(inputPath, undefined)));
    } catch (error) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "Invalid request." });
    }
    return;
  }
  if (request.method === "POST" && url.pathname === "/api/upload") {
    let directory;
    try {
      cleanupExpiredJobs();
      if ([...jobs.values()].some(({ status }) => status === "running")) {
        sendJson(response, 409, { error: "An analysis is already running. Wait for it to finish first." });
        return;
      }
      const declaredLength = Number(request.headers["content-length"] ?? 0);
      if (declaredLength > MAX_UPLOAD_BYTES) {
        request.resume();
        sendJson(response, 413, { error: "ASAR file is larger than the 250 MiB upload limit." });
        return;
      }
      let name;
      try { name = decodeURIComponent(String(request.headers["x-file-name"] ?? "application.asar")); }
      catch { name = ""; }
      if (extname(name).toLowerCase() !== ".asar") {
        request.resume();
        sendJson(response, 400, { error: "Choose an .asar archive." });
        return;
      }
      directory = await mkdtemp(join(tmpdir(), "rea-web-"));
      const archive = join(directory, "application.asar");
      let size = 0;
      const limiter = new Transform({
        transform(chunk, _encoding, callback) {
          size += chunk.length;
          callback(size > MAX_UPLOAD_BYTES ? new Error("ASAR file is larger than the 250 MiB upload limit.") : null, chunk);
        },
      });
      await pipeline(request, limiter, createWriteStream(archive, { flags: "wx", mode: 0o600 }));
      if (size === 0) throw new Error("The selected archive is empty.");
      const job = runAnalysis(archive, directory);
      directory = undefined;
      sendJson(response, 202, publicJob(job));
    } catch (error) {
      await removeTempDirectory(directory);
      sendJson(response, 400, { error: error instanceof Error ? error.message : "Could not receive the archive." });
    }
    return;
  }
  if (request.method === "GET" && /^\/api\/jobs\/[0-9a-f-]{36}$/u.test(url.pathname)) {
    const job = jobs.get(url.pathname.slice("/api/jobs/".length));
    sendJson(response, job === undefined ? 404 : 200, job === undefined ? { error: "Analysis job not found or expired." } : publicJob(job));
    return;
  }
  sendJson(response, 404, { error: "Not found" });
};

const server = createServer();
server.on("request", (request, response) => {
  const address = server.address();
  if (address === null || typeof address === "string") {
    sendJson(response, 503, { error: "Server is starting." });
    return;
  }
  const origin = { host: `127.0.0.1:${address.port}`, origin: `http://127.0.0.1:${address.port}` };
  void createHandler(origin)(request, response).catch((error) => {
    if (!response.headersSent) sendJson(response, 500, { error: error instanceof Error ? error.message : "Unexpected local server error." });
    else response.destroy();
  });
});
server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Could not bind local REA UI.");
  const url = `http://127.0.0.1:${address.port}/`;
  process.stderr.write(`REA local web app is ready: ${url}\nOpen this address on the same computer. Press Ctrl-C to stop.\n`);
});

const shutdown = () => server.close(() => process.exit(0));
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
