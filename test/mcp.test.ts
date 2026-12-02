import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer as createNetServer } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { probeFreePort } from "./free-port.js";
import { mockDaemon, sdkClient, rawClient, TOKEN, SECRET } from "./mcp-helpers.js";

const bin = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

async function daemon() {
  const value = await mockDaemon();
  cleanups.push(value.close);
  return value;
}
function command(args: string[], env: NodeJS.ProcessEnv = {}) {
  const child = spawn(process.execPath, [bin, ...args], {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString();
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  child.stdin.end();
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("ant0 mcp serve command integration (spawned executable)", () => {
  it("interoperates with the official client and finds the daemon from explicit flags anywhere on the line", async () => {
    const d = await daemon();
    const tokenBefore = readFileSync(join(d.home, "ant0d.token"), "utf8");
    const pidBefore = readFileSync(join(d.home, "ant0d.pid"), "utf8");
    // Poison files the MCP adapter must never read (nor create a login/engine session to replace).
    mkdirSync(join(d.home, "cloud"));
    mkdirSync(join(d.home, "device"));
    writeFileSync(join(d.home, "cloud", "session.json"), SECRET);
    writeFileSync(join(d.home, "device", "keys.json"), SECRET);
    for (const args of [
      [bin, "mcp", "serve", "--stdio", "--home", d.home, "--port", String(d.port)],
      [bin, "--home", d.home, "--port", String(d.port), "mcp", "serve", "--stdio"],
      [bin, "mcp", "--home", d.home, "serve", "--stdio", "--port", String(d.port)],
    ]) {
      const sdk = await sdkClient(d.home, args);
      try {
        // The local connection lists the 9 inventory/run tools plus the 11 local-only identity tools.
        expect((await sdk.client.listTools()).tools).toHaveLength(44);
        const result = await sdk.client.callTool({ name: "ant0_daemon_status" });
        expect(result.structuredContent).toEqual({ ok: true, version: "0.1.0", uptime_s: 7 });
        expect(sdk.stderr()).toBe("");
      } finally {
        await sdk.close();
      }
    }
    expect(
      d.requests.every((r) => r.method === "GET" && r.authorization === `Bearer ${TOKEN}`),
    ).toBe(true);
    expect(readFileSync(join(d.home, "ant0d.token"), "utf8")).toBe(tokenBefore);
    expect(readFileSync(join(d.home, "ant0d.pid"), "utf8")).toBe(pidBefore);
    expect(readFileSync(join(d.home, "cloud", "session.json"), "utf8")).toBe(SECRET);
    expect(readFileSync(join(d.home, "device", "keys.json"), "utf8")).toBe(SECRET);
  });

  it("uses ANT0_HOME discovery and exits cleanly on EOF", async () => {
    const d = await daemon();
    const result = await command(["mcp", "serve", "--stdio"], { ANT0_HOME: d.home });
    expect(result).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(d.requests).toEqual([]);
  });

  it.each([
    [[], "mcp serve requires --stdio"],
    [["--stdio", "--json"], "mcp serve does not accept --json"],
  ])("requires the transport explicitly and refuses JSON mode: %s", async (args, message) => {
    const result = await command(["mcp", "serve", ...args]);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(`ant0: ${message}\n`);
  });

  it("returns daemon-not-running without creating a home or starting services", async () => {
    const d = await daemon();
    const missing = join(d.home, "missing");
    const result = await command(["mcp", "serve", "--stdio", "--home", missing]);
    expect(result).toEqual({
      code: 3,
      stdout: "",
      stderr: "ant0: mcp: local daemon unavailable\n",
    });
    expect(existsSync(missing)).toBe(false);
    expect(d.requests).toEqual([]);
  });

  it.each<string[]>([["--port", SECRET], [`--${SECRET}`]])(
    "keeps parser diagnostics bounded and free of raw arguments",
    async (...args: string[]) => {
      const result = await command(["mcp", "serve", "--stdio", ...args]);
      expect(result).toEqual({
        code: 2,
        stdout: "",
        stderr: "ant0: mcp: invalid command arguments\n",
      });
    },
  );

  it("sanitizes parser failures when global flags separate the MCP subcommands", async () => {
    const result = await command(["mcp", "--home", SECRET, "serve", "--stdio", "--port", SECRET]);
    expect(result).toEqual({
      code: 2,
      stdout: "",
      stderr: "ant0: mcp: invalid command arguments\n",
    });
  });

  it("rejects unsafe discovered destinations without outputting connection secrets or making requests", async () => {
    const d = await daemon();
    writeFileSync(
      join(d.home, "ant0d.pid"),
      JSON.stringify({ pid: 42, port: d.port, host: `${SECRET}@evil.example` }),
    );
    const result = await command(["mcp", "serve", "--stdio", "--home", d.home]);
    expect(result).toEqual({
      code: 1,
      stdout: "",
      stderr: "ant0: mcp: invalid local daemon configuration\n",
    });
    expect(d.requests).toEqual([]);
  });

  it("malformed input exits with one fixed diagnostic and only protocol messages on stdout", async () => {
    const d = await daemon();
    const peer = rawClient(d.home, [bin, "mcp", "serve", "--stdio", "--home", d.home]);
    cleanups.push(async () => {
      if (peer.child.exitCode === null) peer.child.kill("SIGKILL");
      await peer.closed;
    });
    await peer.initialize();
    peer.child.stdin.write(`${SECRET}\n`);
    expect((await peer.closed).code).toBe(1);
    expect(peer.stderr()).toBe("ant0: mcp: invalid MCP input frame\n");
    expect(peer.stdout()).not.toContain(SECRET);
  });

  it("shows the MCP command in help", async () => {
    const result = await command(["mcp", "serve", "--help"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("--stdio");
  });

  it.each(["idle", "active HTTP"])(
    "output-only closure %s ends the CLI within five seconds without a follow-up write",
    async (phase) => {
      let disconnected = false;
      const d = await mockDaemon((_req, res) => {
        res.writeHead(200);
        res.write("{");
        res.on("close", () => {
          disconnected = true;
        });
      });
      cleanups.push(d.close);
      const peer = rawClient(d.home, [bin, "mcp", "serve", "--stdio", "--home", d.home]);
      cleanups.push(async () => {
        if (peer.child.exitCode === null) peer.child.kill("SIGKILL");
        await peer.closed;
      });
      await peer.initialize();
      if (phase === "active HTTP") {
        peer.request("tools/call", { name: "ant0_daemon_status" });
        await expect.poll(() => d.requests.length).toBe(1);
      }
      const started = Date.now();
      peer.child.stdout.destroy();
      let exit: number | null | undefined;
      void peer.closed.then((result) => {
        exit = result.code;
      });
      await expect.poll(() => exit, { timeout: 4800 }).toBe(1);
      expect(Date.now() - started).toBeLessThan(5000);
      if (phase === "active HTTP") expect(disconnected).toBe(true);
      expect(peer.stderr()).toBe("ant0: mcp: MCP output failed\n");
    },
  );

  it("writes nothing before the first client message (the protocol era is not known yet)", async () => {
    const d = await mockDaemon((_req, res) => res.writeHead(200).end("{}"));
    cleanups.push(d.close);
    const peer = rawClient(d.home, [bin, "mcp", "serve", "--stdio", "--home", d.home]);
    cleanups.push(async () => {
      if (peer.child.exitCode === null) peer.child.kill("SIGKILL");
      await peer.closed;
    });
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(peer.messages).toEqual([]);
    expect(peer.stdout()).toBe("");
    expect(peer.child.exitCode).toBeNull();
  });

  it("a silent peer ends the CLI within five seconds and aborts active HTTP", async () => {
    let disconnected = false;
    const d = await mockDaemon((_req, res) => {
      res.writeHead(200);
      res.write("{");
      res.on("close", () => {
        disconnected = true;
      });
    });
    cleanups.push(d.close);
    const peer = rawClient(d.home, [bin, "mcp", "serve", "--stdio", "--home", d.home], false);
    cleanups.push(async () => {
      if (peer.child.exitCode === null) peer.child.kill("SIGKILL");
      await peer.closed;
    });
    await peer.initialize();
    peer.request("tools/call", { name: "ant0_daemon_status" });
    await expect.poll(() => d.requests.length).toBe(1);
    const started = Date.now();
    let exit: number | null | undefined;
    void peer.closed.then((result) => {
      exit = result.code;
    });
    await expect.poll(() => exit, { timeout: 4800 }).toBe(1);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(disconnected).toBe(true);
    expect(peer.messages.filter((m) => m.method === "ping")).toHaveLength(1);
    expect(peer.stderr()).toBe("ant0: mcp: MCP peer did not answer ping\n");
  });

  it("rejects blocking file stdout before writing protocol data", async () => {
    const d = await daemon();
    const path = join(d.home, "unsupported-stdout");
    const fd = openSync(path, "w");
    const child = spawn(process.execPath, [bin, "mcp", "serve", "--stdio", "--home", d.home], {
      stdio: ["pipe", fd, "pipe"],
    });
    closeSync(fd);
    child.stdin!.on("error", () => {});
    let stderr = "";
    child.stderr!.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    const closed = new Promise<number | null>((resolve) => child.on("close", resolve));
    cleanups.push(async () => {
      if (child.exitCode === null) child.kill("SIGKILL");
      await closed;
    });
    await expect.poll(() => child.exitCode, { timeout: 2000 }).toBe(1);
    await closed;
    expect(stderr).toBe("ant0: mcp: MCP requires pipe or socket stdout\n");
    expect(readFileSync(path, "utf8")).toBe("");
    expect(d.requests).toEqual([]);
  });
});

describe("ant0 mcp serve --http (desktop-local mode, spawned executable)", () => {
  const TOKEN_HTTP = `ant0_mcp_v1_${"A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U1v"}`;

  function spawnHttp(args: string[], env: NodeJS.ProcessEnv = {}) {
    const base = { ...process.env, ...env };
    delete base.ANT0_API_KEY;
    const child = spawn(process.execPath, [bin, "mcp", "serve", ...args], {
      env: base,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString()));
    child.stdin.on("error", () => {});
    const closed = new Promise<number | null>((resolve) => child.on("close", resolve));
    cleanups.push(async () => {
      if (child.exitCode === null) child.kill("SIGKILL");
      await closed;
    });
    return { child, closed, out: () => stdout, err: () => stderr };
  }

  async function reachable(port: number): Promise<number | undefined> {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      await response.text();
      return response.status;
    } catch {
      return undefined;
    }
  }

  async function waitUp(port: number) {
    for (let i = 0; i < 100; i++) {
      if ((await reachable(port)) !== undefined) return;
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("server did not start");
  }

  it.each([
    [["--http", "--port", "40000"], "mcp serve --http requires --token-stdin"],
    [["--http", "--token-stdin"], "mcp serve --http requires --port"],
    [["--http", "--token-stdin", "--port", "40000", "--json"], "mcp serve does not accept --json"],
    [
      ["--stdio", "--http", "--token-stdin", "--port", "40000"],
      "use only one of --stdio and --http",
    ],
    [["--stdio", "--token-stdin"], "--token-stdin is only for mcp serve --http"],
    [
      ["--http", "--token-stdin", "--port", "40000", "--credential-file", "/nonexistent"],
      "mcp serve --http uses the local token, not an API key",
    ],
  ])("refuses %j", async (args, message) => {
    const peer = spawnHttp(args);
    peer.child.stdin.end();
    expect(await peer.closed).toBe(2);
    expect(peer.out()).toBe("");
    expect(peer.err()).toBe(`ant0: ${message}\n`);
  });

  it("does not accept the token as an argument", async () => {
    const peer = spawnHttp(["--http", "--port", "40000", "--token", TOKEN_HTTP]);
    peer.child.stdin.end();
    expect(await peer.closed).toBe(2);
    expect(peer.err()).not.toContain(TOKEN_HTTP);
    expect(peer.out()).not.toContain(TOKEN_HTTP);
  });

  it("serves with the token from stdin, keeps stdin open, and exits 0 on EOF", async () => {
    const d = await daemon();
    const port = await probeFreePort();
    const peer = spawnHttp(["--http", "--token-stdin", "--port", String(port), "--home", d.home]);
    expect(peer.out()).toBe("");
    peer.child.stdin.write(`${TOKEN_HTTP}\n`);
    await waitUp(port);
    // The ready line is written after the bind; the port answers, so it is (or is about to be) out.
    for (let i = 0; i < 50 && peer.out() === ""; i++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    expect(peer.out()).toBe(`ant0: mcp: listening 127.0.0.1:${port}\n`);
    expect(await reachable(port)).toBe(401);
    const authed = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN_HTTP}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: "{}",
    });
    expect(authed.status).not.toBe(401);
    expect(authed.status).not.toBe(403);
    await authed.text();
    expect(peer.child.exitCode).toBeNull();
    peer.child.stdin.end();
    expect(await peer.closed).toBe(0);
    expect(peer.out()).toBe(`ant0: mcp: listening 127.0.0.1:${port}\n`);
    expect(peer.err()).toBe("");
    expect(await reachable(port)).toBeUndefined();
  });

  it("reports a taken port with a fixed message and exit 1", async () => {
    const d = await daemon();
    const taken = createNetServer();
    await new Promise<void>((resolve) => taken.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => taken.close(() => resolve())));
    const port = (taken.address() as { port: number }).port;
    const peer = spawnHttp(["--http", "--token-stdin", "--port", String(port), "--home", d.home]);
    peer.child.stdin.write(`${TOKEN_HTTP}\n`);
    expect(await peer.closed).toBe(1);
    expect(peer.err()).toBe("ant0: mcp: port in use\n");
    expect(peer.out()).toBe("");
  });

  it("refuses the daemon's own port", async () => {
    const d = await daemon();
    const peer = spawnHttp(["--http", "--token-stdin", "--port", String(d.port), "--home", d.home]);
    peer.child.stdin.write(`${TOKEN_HTTP}\n`);
    expect(await peer.closed).toBe(1);
    expect(peer.err()).not.toContain(TOKEN_HTTP);
    expect(peer.out()).toBe("");
  });

  it("exits without serving when stdin closes before a token line", async () => {
    const d = await daemon();
    const port = await probeFreePort();
    const peer = spawnHttp(["--http", "--token-stdin", "--port", String(port), "--home", d.home]);
    peer.child.stdin.end();
    expect(await peer.closed).toBe(1);
    expect(await reachable(port)).toBeUndefined();
  });

  it("prints nothing on stdout for a malformed token", async () => {
    const d = await daemon();
    const port = await probeFreePort();
    const peer = spawnHttp(["--http", "--token-stdin", "--port", String(port), "--home", d.home]);
    peer.child.stdin.write("not-a-valid-token\n");
    expect(await peer.closed).toBe(1);
    expect(peer.out()).toBe("");
    expect(peer.err()).not.toContain("not-a-valid-token");
    expect(await reachable(port)).toBeUndefined();
  });
});
