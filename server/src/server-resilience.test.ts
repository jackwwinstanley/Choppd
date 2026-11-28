/* The real server survives a failing database. Run: npm run test:server
 *
 * Boots src/index.ts against a fake Postgres (no database needed), then stops it,
 * hangs it and brings it back. Also checks which client IP the server records.
 * Takes about 15s: one case waits out the pool's 10s connection timeout. */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import jwt from "jsonwebtoken";

const SRC = path.dirname(fileURLToPath(import.meta.url));
const TSX = path.resolve(SRC, "../node_modules/tsx/dist/cli.mjs");
// Child processes run in an empty directory, so dotenv never reads server/.env.
const CWD = mkdtempSync(path.join(tmpdir(), "choppd-server-test-"));
const SECRET = "test-only-not-a-real-secret";
const DB_PASSWORD = "s3cret-pw";
const MARKER = "body-marker-7f3a";   // stands in for private request-body content

let pass = 0, fail = 0;
function ok(name: string, cond: boolean, got: unknown = "") {
  if (cond) { pass++; return; }
  fail++; console.log(`✗ ${name}   ${typeof got === "string" ? got : JSON.stringify(got)}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── fake Postgres: accepts any login, answers every query with zero rows ─────
function msg(type: string, body: Buffer = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(5);
  head.write(type, 0);
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
}
const ready = msg("Z", Buffer.from("I"));
const done = msg("C", Buffer.from("SELECT 0\0"));
const REPLIES: Record<string, Buffer[]> = { Q: [done, ready], P: [msg("1")], B: [msg("2")], D: [msg("n")], E: [done], S: [ready] };
let hung = false;
const sockets = new Set<net.Socket>();
const fakeDb = net.createServer((socket) => {
  sockets.add(socket);
  socket.on("close", () => sockets.delete(socket));
  socket.on("error", () => {});
  let buf = Buffer.alloc(0), started = false;
  socket.on("data", (data) => {
    if (hung) return;                          // accepts the TCP connection, never answers
    buf = Buffer.concat([buf, data]);
    if (!started) {
      if (buf.length < 4 || buf.length < buf.readInt32BE(0)) return;
      buf = buf.subarray(buf.readInt32BE(0)); started = true;
      socket.write(Buffer.concat([msg("R", Buffer.alloc(4)), ready]));
    }
    while (buf.length >= 5 && buf.length > buf.readInt32BE(1)) {
      const reply = REPLIES[String.fromCharCode(buf[0])];
      buf = buf.subarray(1 + buf.readInt32BE(1));
      if (reply) socket.write(Buffer.concat(reply));
    }
  });
});
const listen = (server: net.Server, port: number) =>
  new Promise<number>((r) => server.listen(port, "127.0.0.1", () => r(port)));
const stopDb = () => new Promise<void>((r) => { fakeDb.close(() => r()); for (const s of sockets) s.destroy(); });

// ── the real server ──────────────────────────────────────────────────────────
// Free ports from below the range the OS assigns automatically. A port obtained
// with listen(0) was not reliably still free when the server asked for it.
async function pickPort(): Promise<number> {
  for (;;) {
    const port = 20_000 + Math.floor(Math.random() * 10_000);
    const probe = net.createServer();
    const free = await new Promise<boolean>((r) => { probe.once("error", () => r(false)); probe.listen(port, () => r(true)); });
    if (free) { await new Promise<void>((r) => probe.close(() => r())); return port; }
  }
}
const dbPort = await listen(fakeDb, await pickPort());
const appPort = await pickPort();

const ENV = {
  PATH: process.env.PATH, NODE_ENV: "production", JWT_SECRET: SECRET, PORT: String(appPort), PGSSL_DISABLE: "true",
  DATABASE_URL: `postgres://tester:${DB_PASSWORD}@127.0.0.1:${dbPort}/choppd`,
  REVIEWER_LOGIN_ENABLED: "true", REVIEWER_LOGIN_EMAIL: "reviewer@example.com", REVIEWER_LOGIN_CODE: "test-reviewer-code-1234",
};
let log = "";
const app = spawn(process.execPath, [TSX, path.join(SRC, "index.ts")], { cwd: CWD, env: ENV });
app.stdout.on("data", (d) => { log += d; });
app.stderr.on("data", (d) => { log += d; });
const alive = () => app.exitCode === null && app.signalCode === null;
function finish(): never {
  app.kill(); rmSync(CWD, { recursive: true, force: true });
  if (fail) console.log(`\n--- server log (tail)\n${log.slice(-2000)}`);
  console.log(`\nSERVER-RESILIENCE: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
setTimeout(() => { ok("finished within 90s", false); finish(); }, 90_000).unref();

async function call(method: string, route: string, body?: string, headers: Record<string, string> = {}) {
  const t = Date.now();
  try {
    const r = await fetch(`http://127.0.0.1:${appPort}${route}`, {
      method, body, headers: { "Content-Type": "application/json", ...headers }, signal: AbortSignal.timeout(20_000),
    });
    return { status: r.status, text: await r.text(), ms: Date.now() - t };
  } catch (e) { return { status: 0, text: String(e), ms: Date.now() - t }; }
}
const requestCode = (email: string, headers?: Record<string, string>) => call("POST", "/api/auth/request", JSON.stringify({ email }), headers);
const healthy = async () => alive() && (await call("GET", "/api/health")).status === 200;

// Wait until the server says it is listening.
for (let i = 0; i < 150 && alive() && !log.includes("Sizle API on :"); i++) await sleep(200);
if (!(await healthy())) { ok("server boots", false); finish(); }

// DB up. With no mail key, production answers 502 only after its queries succeed.
const before = await requestCode("first@example.com");
ok("database up: request gets past its queries", before.status === 502, before);

// ── database stopped ─────────────────────────────────────────────────────────
await stopDb();
await sleep(200);
const down = await requestCode(`${MARKER}@example.com`);
await sleep(300);
ok("database stopped: POST /api/auth/request returns 500", down.status === 500 && down.text === '{"error":"server-error"}', down);
ok("database stopped: process is still alive and serving", await healthy());
ok("the failure is logged with its code", log.includes("[error] POST /api/auth/request -> 500 ECONNREFUSED"));

// One DB-backed route on each separately mounted router, to prove the wrapper covers them all.
const auth = { Authorization: `Bearer ${jwt.sign({ sub: "test-user", v: "1" }, SECRET)}` };
for (const route of ["/api/me", "/api/basket", "/api/cook-state", "/api/limits", "/api/receipts/tab", "/api/skills"]) {
  const r = await call("GET", route, undefined, auth);
  ok(`database stopped: GET ${route} returns 500`, r.status === 500, r);
}
ok("database stopped: still alive after all of them", await healthy());

const bad = await call("POST", "/api/auth/request", `{"email":"x" ${MARKER}}`);
ok("malformed JSON stays a 400", bad.status === 400 && bad.text === '{"error":"bad-request"}', bad);
const badPath = await call("GET", "/api/recipes/%E0%A4%A");
ok("malformed URL encoding stays a 400", badPath.status === 400, badPath);

// ── database accepts connections but never answers ───────────────────────────
hung = true;
await listen(fakeDb, dbPort);
const stuck = await requestCode("hung@example.com");
ok("hung database: request fails with 500 instead of hanging", stuck.status === 500, stuck);
ok("hung database: after the 10s connection timeout", stuck.ms >= 9_000 && stuck.ms < 15_000, stuck);
ok("hung database: process is still alive", await healthy());

// ── database back ────────────────────────────────────────────────────────────
hung = false;
const after = await requestCode("after@example.com");
ok("database back: queries succeed again, no restart", after.status === 502, after);

// ── client IPs: the proxy-appended (last) address counts, not the forged first ─
const statuses: number[] = [];
for (let i = 0; i < 12; i++) {
  statuses.push((await call("POST", "/api/waitlist/join", '{"email":"w@example.com"}', { "X-Forwarded-For": `10.9.9.${i}, 203.0.113.60` })).status);
}
ok("waitlist: forged first entries share one limit", statuses.join() === [...Array(10).fill(200), 429, 429].join(), statuses);
const other = await call("POST", "/api/waitlist/join", '{"email":"w@example.com"}', { "X-Forwarded-For": "203.0.113.61" });
ok("waitlist: a different client has its own limit", other.status === 200, other);
await requestCode("reviewer@example.com", { "X-Forwarded-For": "6.6.6.6, 203.0.113.9" });
await sleep(300);
ok("reviewer audit log records the proxy-appended IP", /\[reviewer-login\].* ip=203\.0\.113\.9 /.test(log) && !log.includes("6.6.6.6"));

ok("server log has no password, connection string or request body", !log.includes(DB_PASSWORD) && !log.includes("postgres://") && !log.includes(MARKER));
await stopDb();

// ── anything else uncaught: log safely, exit non-zero ────────────────────────
function runToExit(args: string[], env: NodeJS.ProcessEnv) {
  const r = spawnSync(process.execPath, [TSX, ...args], { cwd: CWD, env, encoding: "utf8", timeout: 30_000 });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}
const errorsModule = pathToFileURL(path.join(SRC, "errors.ts")).href;
for (const [event, trigger] of [["uncaughtException", "throw err;"], ["unhandledRejection", "Promise.reject(err);"]]) {
  const file = path.join(CWD, `${event}.mts`);
  writeFileSync(file, `import { installCrashHandlers } from "${errorsModule}";
installCrashHandlers();
const err = Object.assign(new Error("boom postgres://tester:${DB_PASSWORD}@db.example/choppd"), { code: "E_TEST", body: "${MARKER}" });
setInterval(() => {}, 1000);
setTimeout(() => { ${trigger} }, 10);
`);
  const r = runToExit([file], { PATH: process.env.PATH });
  ok(`${event}: exits 1`, r.status === 1, r);
  ok(`${event}: logs code + message only`, r.out.trim() === `[fatal] ${event}: E_TEST boom [connection string]`, r.out);
}

// A boot failure follows the same rule: one line with code + message, no error object.
const boot = runToExit([path.join(SRC, "index.ts")], { ...ENV, DATABASE_URL: `postgres://tester:${DB_PASSWORD}@db.example:notaport/choppd` });
ok("bad DATABASE_URL: boot exits 1", boot.status === 1, boot.status);
ok("bad DATABASE_URL: logs code + message only", boot.out.trim() === "Fatal boot error: ERR_INVALID_URL Invalid URL", boot.out);
ok("bad DATABASE_URL: password is not printed", !boot.out.includes(DB_PASSWORD));

finish();
