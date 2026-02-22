import http from "node:http";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const publicDir = path.join(__dirname, "public");
const solverPath = path.join(__dirname, "solver_cp_sat.py");
const port = Number(process.env.PORT || 5173);

const MIME = new Map([
  [".html", "text/html; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".js", "application/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".svg", "image/svg+xml"],
  [".webp", "image/webp"],
  [".ico", "image/x-icon"],
]);

function sendJson(res, code, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(code, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(body);
}

function runCpSatSolver(payload) {
  return new Promise((resolve) => {
    const child = spawn("python3", [solverPath], {
      cwd: __dirname,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let done = false;

    const timeout = setTimeout(() => {
      if (done) return;
      done = true;
      child.kill("SIGKILL");
      resolve({
        error:
          "CP-SAT timed out. Try smaller constraints or run without CP-SAT mode.",
      });
    }, 60000);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    child.on("error", (error) => {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      resolve({ error: `Failed to start python solver: ${error.message}` });
    });

    child.on("close", () => {
      if (done) return;
      done = true;
      clearTimeout(timeout);

      if (!stdout.trim()) {
        resolve({
          error: `Solver returned no output.${stderr ? ` stderr: ${stderr.slice(0, 400)}` : ""}`,
        });
        return;
      }

      try {
        const parsed = JSON.parse(stdout);
        if (stderr.trim()) {
          parsed.warning = stderr.slice(0, 400);
        }
        resolve(parsed);
      } catch (error) {
        resolve({
          error: `Solver output parse failed: ${error.message}`,
          raw: stdout.slice(0, 600),
          stderr: stderr.slice(0, 600),
        });
      }
    });

    child.stdin.write(JSON.stringify(payload));
    child.stdin.end();
  });
}

async function handleStatic(req, res) {
  const reqUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  let relPath = decodeURIComponent(reqUrl.pathname);
  if (relPath === "/") relPath = "/index.html";
  const normalized = path
    .normalize(relPath)
    .replace(/^(\.\.[/\\])+/, "")
    .replace(/^[/\\]+/, "");
  const fullPath = path.join(publicDir, normalized);

  if (!fullPath.startsWith(publicDir)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  try {
    const data = await fs.readFile(fullPath);
    const ext = path.extname(fullPath).toLowerCase();
    res.writeHead(200, {
      "content-type": MIME.get(ext) || "application/octet-stream",
      "cache-control": ext === ".html" ? "no-store" : "public, max-age=600",
    });
    res.end(data);
  } catch {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Not found");
  }
}

const server = http.createServer(async (req, res) => {
  if (req.method === "POST" && req.url === "/api/solve/cp-sat") {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk.toString();
      if (raw.length > 2_000_000) {
        req.destroy();
      }
    });

    req.on("end", async () => {
      let payload;
      try {
        payload = JSON.parse(raw || "{}");
      } catch {
        sendJson(res, 400, { error: "Invalid JSON payload." });
        return;
      }

      const result = await runCpSatSolver(payload);
      if (result?.error) {
        sendJson(res, 500, result);
        return;
      }
      sendJson(res, 200, result);
    });
    return;
  }

  await handleStatic(req, res);
});

server.listen(port, () => {
  console.log(`[CP-SAT Server] listening on http://localhost:${port}`);
  console.log("[CP-SAT Server] endpoint: POST /api/solve/cp-sat");
});
