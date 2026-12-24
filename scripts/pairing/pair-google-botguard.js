#!/usr/bin/env node
"use strict";
// Mint a Google Messages BotGuard attestation token using real Chrome on a private Xvfb display.
// Reads {"cookies": [{domain, name, value, path, secure, httpOnly}, ...]} from stdin.
// Writes {"botguard_token": "<json>"} to stdout. Never prints cookies or tokens to stderr.
// The X-Goog-Api-Key value inside the page eval is upstream mautrix/gmessages
// pkg/libgm/botguard.js's public Google web API key. It is not a user credential.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const opts = { socksPort: null, selfTest: false, timeoutMs: 45000 };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--socks-port" && argv[i + 1]) {
      opts.socksPort = parseInt(argv[++i], 10);
    } else if (argv[i] === "--self-test") {
      opts.selfTest = true;
    } else if (argv[i] === "--timeout-ms" && argv[i + 1]) {
      opts.timeoutMs = parseInt(argv[++i], 10);
    }
  }
  return opts;
}

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on("data", (c) => chunks.push(c));
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", reject);
  });
}

// Upstream mautrix/gmessages v0.2612.0 pkg/libgm/botguard.js logic (with optional selfTest fallback email)
function buildEvalExpression(selfTest) {
  const emailExpr = selfTest ? "(config?.[4]?.[1] || \"selftest@example.com\")" : "config?.[4]?.[1]";
  return [
    "(async () => {",
    "  if (location.hostname !== \"messages.google.com\") {",
    "    return JSON.stringify({ error: \"unexpected hostname: \" + location.hostname });",
    "  }",
    "  const finish = (value) => JSON.stringify(value);",
    "  const mint = async () => {",
    "    let config;",
    "    if (location.pathname === \"/web/config\") {",
    "      try { config = JSON.parse(document.body.innerText); } catch {}",
    "    }",
    "    if (!config) {",
    "      config = await (await fetch(\"/web/config\", { credentials: \"include\" })).json();",
    "    }",
    "    const email = " + emailExpr + ";",
    "    const requestKey = config?.[3]?.[0]?.find((flag) => flag[0] === \"E7HgEf\")?.[1]?.[2];",
    "    if (!email || !requestKey) {",
    "      return finish({ error: \"missing email or request key in config (hasEmail=\" + Boolean(email) + \", hasRequestKey=\" + Boolean(requestKey) + \")\" });",
    "    }",
    "    const createResp = await fetch(\"https://waa-pa.googleapis.com/$rpc/google.internal.waa.v1.Waa/Create\", {",
    "      method: \"POST\",",
    "      headers: {",
    "        \"Content-Type\": \"application/json+protobuf\",",
    "        \"X-Goog-Api-Key\": \"AIzaSyBGb5fGAyC-pRcRU6MUHb__b_vKha71HRE\",",
    "        \"X-User-Agent\": \"grpc-web-javascript/0.1\",",
    "      },",
    "      body: JSON.stringify([requestKey]),",
    "    });",
    "    const created = await createResp.json();",
    "    let challenge = created[0];",
    "    if (!challenge && created[1]) {",
    "      const shifted = Uint8Array.from(atob(created[1]), (c) => (c.charCodeAt(0) + 97) & 0xff);",
    "      challenge = JSON.parse(new TextDecoder().decode(shifted));",
    "    }",
    "    const scriptURL = challenge?.[2]?.[3];",
    "    const program = challenge?.[4];",
    "    const globalName = challenge?.[5];",
    "    if (!scriptURL || !program || !globalName) {",
    "      return finish({ error: \"unexpected Waa/Create response (status \" + createResp.status + \")\" });",
    "    }",
    "    if (!globalThis[globalName]) {",
    "      const src = new URL(scriptURL, \"https://www.google.com\").href;",
    "      const policy = globalThis.trustedTypes?.createPolicy(\"botguard-js-src\", { createScriptURL: () => src });",
    "      await new Promise((resolve, reject) => {",
    "        const script = document.createElement(\"script\");",
    "        script.src = policy ? policy.createScriptURL(src) : src;",
    "        script.onload = resolve;",
    "        script.onerror = () => reject(new Error(\"failed to load BotGuard interpreter\"));",
    "        (document.head || document.documentElement).appendChild(script);",
    "      });",
    "    }",
    "    const snapshot = await new Promise((resolve) => {",
    "      globalThis[globalName].a(program, resolve, true, undefined, () => {}, [[], []], undefined, false, [() => {}, () => {}, () => {}, () => {}]);",
    "    });",
    "    const salt = crypto.randomUUID().toUpperCase();",
    "    const hash = async (value) => Array.from(",
    "      new Uint8Array(await crypto.subtle.digest(\"SHA-256\", new TextEncoder().encode(value + salt))),",
    "      (b) => b.toString(16).padStart(2, \"0\"),",
    "    ).join(\"\");",
    "    const bindings = { selfId: await hash(email), salt: await hash(\"\") };",
    "    const token = await new Promise((resolve) => snapshot(resolve, [bindings]));",
    "    const uaData = navigator.userAgentData;",
    "    return finish({",
    "      token,",
    "      salt,",
    "      user_agent: navigator.userAgent,",
    "      sec_ch_ua: uaData?.brands.map((b) => \"\\\"\" + b.brand + \"\\\";v=\\\"\" + b.version + \"\\\"\").join(\", \"),",
    "      sec_ch_ua_mobile: uaData ? (uaData.mobile ? \"?1\" : \"?0\") : undefined,",
    "      sec_ch_ua_platform: uaData?.platform ? \"\\\"\" + uaData.platform + \"\\\"\" : undefined,",
    "      _webdriver: navigator.webdriver,",
    "    });",
    "  };",
    "  const timeout = new Promise((resolve) => setTimeout(() => resolve(finish({ error: \"timed out\" })), 25000));",
    "  return Promise.race([mint().catch((err) => finish({ error: String(err) })), timeout]);",
    "})()",
  ].join("\n");
}

async function main() {
  const opts = parseArgs(process.argv);
  let cookies = [];
  if (!opts.selfTest) {
    const raw = (await readStdin()).trim();
    if (!raw) {
      process.stderr.write("ERROR: empty stdin\n");
      process.exit(2);
    }
    const parsed = JSON.parse(raw);
    cookies = Array.isArray(parsed.cookies) ? parsed.cookies : [];
  }

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "gm-bg-chrome-"));
  fs.chmodSync(profileDir, 0o700);
  const chromeArgs = [
    "--user-data-dir=" + profileDir,
    "--remote-debugging-port=0",
    "--remote-debugging-address=127.0.0.1",
    "--disable-blink-features=AutomationControlled",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--password-store=basic",
    "--window-size=1280,800",
  ];
  if (opts.socksPort) {
    chromeArgs.push("--proxy-server=socks5://127.0.0.1:" + opts.socksPort);
    chromeArgs.push("--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1");
  }
  chromeArgs.push("about:blank");

  const chromeBin = process.env.CHROME_BIN || process.env.PHONEPI_CHROME_BIN ||
    ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find((p) => fs.existsSync(p)) ||
    "google-chrome";
  const useXvfb = fs.existsSync("/usr/bin/xvfb-run");
  const bin = useXvfb ? "/usr/bin/xvfb-run" : chromeBin;
  const args = useXvfb ? ["-a", "-s", "-screen 0 1280x800x24", chromeBin, ...chromeArgs] : ["--headless=new", ...chromeArgs];
  const proc = spawn(bin, args, { stdio: "ignore", detached: true });
  let exited = false;
  proc.on("exit", () => { exited = true; });

  const cleanup = async () => {
    try { process.kill(-proc.pid, "SIGTERM"); } catch {}
    for (let i = 0; i < 15 && !exited; i++) await sleep(150);
    try { process.kill(-proc.pid, "SIGKILL"); } catch {}
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {}
  };
  const onStop = () => { cleanup().finally(() => process.exit(1)); };
  process.on("SIGTERM", onStop);
  process.on("SIGINT", onStop);

  try {
    const portFile = path.join(profileDir, "DevToolsActivePort");
    let port = null;
    for (let i = 0; i < 60 && !port && !exited; i++) {
      await sleep(250);
      try { port = parseInt(fs.readFileSync(portFile, "utf8").split("\n")[0], 10) || null; } catch {}
    }
    if (!port) throw new Error("Chrome CDP did not start");

    let page = null;
    for (let i = 0; i < 20 && !page; i++) {
      try {
        const list = await (await fetch("http://127.0.0.1:" + port + "/json/list")).json();
        page = list.find((t) => t.type === "page");
      } catch {}
      if (!page) await sleep(250);
    }
    if (!page) throw new Error("No Chrome page target");

    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    let id = 0;
    const pending = new Map();
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    };
    const send = (method, params = {}) => new Promise((res) => {
      const i = ++id;
      pending.set(i, res);
      ws.send(JSON.stringify({ id: i, method, params }));
    });

    await send("Network.enable");
    await send("Page.enable");

    for (const c of cookies) {
      if (!c || !c.name || !c.value) continue;
      const domain = String(c.domain || ".google.com");
      const params = {
        name: String(c.name),
        value: String(c.value),
        path: String(c.path || "/"),
        secure: c.secure !== false,
        httpOnly: Boolean(c.httpOnly),
      };
      if (domain.startsWith(".")) {
        params.domain = domain;
        params.url = "https://messages.google.com/";
      } else {
        params.url = "https://" + domain + "/";
      }
      await send("Network.setCookie", params);
    }

    await send("Page.navigate", { url: "https://messages.google.com/web/config" });

    const navDeadline = Date.now() + 20000;
    while (Date.now() < navDeadline) {
      const u = await send("Runtime.evaluate", {
        expression: "JSON.stringify({href: location.href, ready: document.readyState})",
        returnByValue: true,
      });
      const info = JSON.parse(u.result?.result?.value || "{}");
      if (info.href && info.href.startsWith("https://messages.google.com/") && info.ready === "complete") {
        break;
      }
      await sleep(300);
    }

    const evalRes = await send("Runtime.evaluate", {
      expression: buildEvalExpression(opts.selfTest),
      awaitPromise: true,
      returnByValue: true,
    });
    ws.close();

    const rawVal = evalRes.result?.result?.value;
    if (!rawVal || typeof rawVal !== "string") {
      throw new Error("BotGuard evaluate returned empty result");
    }
    const parsed = JSON.parse(rawVal);
    if (parsed.error) {
      throw new Error("BotGuard mint error: " + parsed.error);
    }
    if (!parsed.token || !parsed.salt) {
      throw new Error("BotGuard mint returned empty token or salt");
    }

    if (opts.selfTest) {
      const summary = {
        ok: true,
        token_len: parsed.token.length,
        salt_len: parsed.salt.length,
        user_agent: parsed.user_agent,
        sec_ch_ua: parsed.sec_ch_ua,
        sec_ch_ua_mobile: parsed.sec_ch_ua_mobile,
        sec_ch_ua_platform: parsed.sec_ch_ua_platform,
        webdriver: parsed._webdriver,
      };
      process.stdout.write(JSON.stringify(summary) + "\n");
    } else {
      delete parsed._webdriver;
      process.stdout.write(JSON.stringify({ botguard_token: JSON.stringify(parsed) }));
    }
  } finally {
    await cleanup();
  }
}

main().catch((err) => {
  process.stderr.write("BOTGUARD_ERROR: " + (err && err.message ? err.message : String(err)) + "\n");
  process.exit(1);
});
