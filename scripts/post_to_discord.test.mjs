import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { chromium } from "playwright";
import {
  captureFailure,
  ensureLoggedIn,
  isAutomatedAccessDenied,
  loginFieldsError,
  redact,
  shutdownBrowser,
} from "./post_to_discord.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PASSWORD = "super-secret-password";
const USERNAME = "user@example.com";

function listen(handler) {
  const server = createServer(handler);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

async function launchBrowser() {
  const options = { headless: true, args: ["--no-sandbox"] };
  try {
    return await chromium.launch(options);
  } catch {
    return chromium.launch({ ...options, channel: "chrome" });
  }
}

test("access-denied page is classified and redacts secrets", () => {
  process.env.STOCKCHARTS_PASSWORD = PASSWORD;
  process.env.STOCKCHARTS_USERNAME = USERNAME;
  const summary = {
    url: "https://stockcharts.com/login/",
    title: "StockCharts.com - Access Denied",
    status: 403,
    snippet: `Access denied due to automated access for ${USERNAME} ${PASSWORD}`,
  };
  assert.equal(isAutomatedAccessDenied(summary), true);
  const message = loginFieldsError(summary);
  assert.match(message, /blocked this request as automated access/);
  assert.match(message, /httpStatus: 403/);
  assert.match(message, /https:\/\/stockcharts\.com\/login\//);
  const redacted = redact(message);
  assert.equal(redacted.includes(PASSWORD), false);
  assert.equal(redacted.includes(USERNAME), false);
  assert.match(redacted, /\[redacted\]/);
  delete process.env.STOCKCHARTS_PASSWORD;
  delete process.env.STOCKCHARTS_USERNAME;
});

test("a normal login page is not classified as an automated-access block", () => {
  assert.equal(
    isAutomatedAccessDenied({
      url: "https://stockcharts.com/login/",
      title: "Log In | StockCharts.com",
      status: 200,
      snippet: "Log In to Your Account User ID (Email) Password",
    }),
    false
  );
});

test("login failure against an access-denied page exits and closes the browser", async () => {
  const diag = await mkdtemp(path.join(tmpdir(), "sc-diag-"));
  const server = await listen((_req, res) => {
    res.writeHead(403, { "content-type": "text/html" });
    res.end(`<!doctype html><html><head><title>StockCharts.com - Access Denied</title></head>
      <body><h1>StockCharts.com - Access Denied</h1>
      <p>Access to StockCharts.com has been denied due to automated access. (HC) (203.0.113.5)</p>
      </body></html>`);
  });
  const port = server.address().port;
  const started = Date.now();
  const child = spawn(process.execPath, ["--input-type=module", "-e", childSource(port)], {
    cwd: root,
    env: {
      ...process.env,
      STOCKCHARTS_USERNAME: USERNAME,
      STOCKCHARTS_PASSWORD: PASSWORD,
      FAILURE_DIAGNOSTICS_DIR: diag,
    },
  });
  let output = "";
  child.stdout.on("data", (buf) => {
    output += buf.toString();
  });
  child.stderr.on("data", (buf) => {
    output += buf.toString();
  });
  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`login failure child still running after 20s\n${output}`));
    }, 20_000);
    child.once("exit", (exitCode) => {
      clearTimeout(timer);
      resolve(exitCode);
    });
  });
  await new Promise((resolve) => server.close(resolve));
  const elapsed = Date.now() - started;
  assert.equal(code, 1);
  assert.ok(elapsed < 20_000, `expected a prompt exit, took ${elapsed}ms`);
  assert.match(output, /automated access/);
  assert.match(output, /httpStatus: 403/);
  assert.match(output, /203\.0\.113\.5/);
  assert.equal(output.includes(PASSWORD), false);
  const failureText = await readFile(path.join(diag, "failure.txt"), "utf8");
  assert.match(failureText, /Access Denied/);
  assert.equal(failureText.includes(PASSWORD), false);
  const png = await readFile(path.join(diag, "failure.png"));
  assert.ok(png.length > 100);
  await rm(diag, { recursive: true, force: true });
});

test("visible StockCharts login fields are filled and submitted", async () => {
  let posted = null;
  const server = await listen((req, res) => {
    if (req.method === "POST") {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        posted = Buffer.concat(chunks).toString();
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<!doctype html><html><head><title>Dashboard</title></head><body>ok</body></html>");
      });
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><html><head><title>Log In | StockCharts.com</title></head><body>
      <form method="post" action="/login">
        <label for="form_UserID">User ID (Email)</label>
        <input name="form_UserID" id="form_UserID" type="email" />
        <label for="form_UserPassword">Password</label>
        <input name="form_UserPassword" id="form_UserPassword" type="password" />
        <button type="submit">Log In</button>
      </form>
    </body></html>`);
  });
  process.env.STOCKCHARTS_USERNAME = USERNAME;
  process.env.STOCKCHARTS_PASSWORD = PASSWORD;
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    await ensureLoggedIn(page, `http://127.0.0.1:${server.address().port}/login/`);
    const deadline = Date.now() + 3_000;
    while (!posted && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  } finally {
    await shutdownBrowser(browser);
    await new Promise((resolve) => server.close(resolve));
    delete process.env.STOCKCHARTS_USERNAME;
    delete process.env.STOCKCHARTS_PASSWORD;
  }
  assert.ok(posted, "expected the login form to be submitted");
  const params = new URLSearchParams(posted);
  assert.equal(params.get("form_UserID"), USERNAME);
  assert.equal(params.get("form_UserPassword"), PASSWORD);
});

test("capture failure records the loaded page when the error has no summary", async () => {
  const diag = await mkdtemp(path.join(tmpdir(), "sc-cap-"));
  process.env.FAILURE_DIAGNOSTICS_DIR = diag;
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    await page.setContent("<!doctype html><html><head><title>Market Summary</title></head><body>panel missing</body></html>");
    await captureFailure(page, new Error('Could not find "SECTOR ADV / DEC" tab.'));
  } finally {
    await shutdownBrowser(browser);
    delete process.env.FAILURE_DIAGNOSTICS_DIR;
  }
  const text = await readFile(path.join(diag, "failure.txt"), "utf8");
  assert.match(text, /SECTOR ADV \/ DEC/);
  assert.match(text, /title: Market Summary/);
  assert.match(text, /panel missing/);
  await rm(diag, { recursive: true, force: true });
});

test("screenshot commit step exits 0 under sh -e when git push fails", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "sc-git-"));
  const run = (cmd, args, opts = {}) =>
    new Promise((resolve, reject) => {
      const child = spawn(cmd, args, { cwd: dir, env: { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" }, ...opts });
      let output = "";
      child.stdout.on("data", (buf) => {
        output += buf.toString();
      });
      child.stderr.on("data", (buf) => {
        output += buf.toString();
      });
      child.once("exit", (code) => resolve({ code, output }));
      child.once("error", reject);
    });

  const init = await run("git", ["init"]);
  assert.equal(init.code, 0, init.output);
  await writeFile(path.join(dir, "README"), "x\n");
  assert.equal((await run("git", ["add", "README"])).code, 0);
  assert.equal((await run("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-m", "init"])).code, 0);

  const missing = await run("sh", ["-e", path.join(root, "scripts/commit_screenshot.sh")]);
  assert.equal(missing.code, 0, missing.output);
  assert.match(missing.output, /No screenshot PNG to commit/);

  await mkdirSafe(path.join(dir, "screenshots"));
  await writeFile(path.join(dir, "screenshots/2026-12-09.png"), "png");
  await writeFile(path.join(dir, "screenshots/latest.png"), "png");
  const pushed = await run("sh", ["-e", path.join(root, "scripts/commit_screenshot.sh")], {
    env: { ...process.env, GITHUB_REF_NAME: "main", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" },
  });
  assert.equal(pushed.code, 0, pushed.output);
  assert.match(pushed.output, /Failed to save screenshot to git/);
  assert.equal(pushed.output.includes("Illegal option"), false);

  const old = await run("sh", ["-e", "-c", "set -euo pipefail\nexit 0"]);
  assert.equal(old.code, 2);
  assert.match(old.output, /Illegal option -o pipefail/);

  await rm(dir, { recursive: true, force: true });
});

function childSource(port) {
  return `
    import { redact, ensureLoggedIn, captureFailure, shutdownBrowser } from "./scripts/post_to_discord.mjs";
    import { chromium } from "playwright";
    let browser;
    let code = 0;
    try {
      const options = { headless: true, args: ["--no-sandbox"] };
      try {
        browser = await chromium.launch(options);
      } catch {
        browser = await chromium.launch({ ...options, channel: "chrome" });
      }
      const page = await browser.newPage();
      try {
        await ensureLoggedIn(page, "http://127.0.0.1:${port}/login/");
      } catch (err) {
        await captureFailure(page, err);
        console.error(redact(err?.stack || String(err)));
        code = 1;
      }
    } finally {
      await shutdownBrowser(browser);
    }
    process.exit(code);
  `;
}

async function mkdirSafe(dir) {
  await mkdir(dir, { recursive: true });
}
