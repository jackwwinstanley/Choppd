/* The Postgres pool survives a dropped idle connection. Run: npm run test:pool
 *
 * No database needed: a fake server speaks just enough of the wire protocol to
 * accept a connection and answer a simple query, then drops the idle socket.
 * Without pool.on("error") in db.ts, the first drop kills this process. */
import net from "node:net";
import { format } from "node:util";

let pass = 0, fail = 0;
function ok(name: string, cond: boolean) {
  if (cond) { pass++; return; }
  fail++; console.log(`✗ ${name}`);
}

// ── fake Postgres ─────────────────────────────────────────────────────────────
function msg(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head.write(type, 0);
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
}
const ready = msg("Z", Buffer.from("I"));
const connections: net.Socket[] = [];
const startups: string[] = [];                     // each connection's startup packet
const server = net.createServer((socket) => {
  connections.push(socket);
  socket.on("error", () => {});
  let started = false;
  socket.on("data", (data) => {
    if (!started) { started = true; startups.push(data.toString("latin1")); socket.write(Buffer.concat([msg("R", Buffer.alloc(4)), ready])); }   // AuthenticationOk
    else if (data[0] === "Q".charCodeAt(0)) socket.write(Buffer.concat([msg("C", Buffer.from("SELECT 0\0")), ready]));
  });
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));

// ── observe what the data layer does ─────────────────────────────────────────
const keepAliveCalls: unknown[][] = [];
const realSetKeepAlive = net.Socket.prototype.setKeepAlive;
net.Socket.prototype.setKeepAlive = function (this: net.Socket, ...args: any[]) {
  keepAliveCalls.push(args);
  return realSetKeepAlive.apply(this, args as [boolean, number]);
};
const logged: string[] = [];
console.error = (...args: unknown[]) => { logged.push(format(...args)); };

setTimeout(() => { console.log("✗ timed out"); process.exit(1); }, 10_000).unref();

// db.ts reads DATABASE_URL at import time, so set env first and import dynamically.
process.env.DATABASE_URL = `postgres://tester:s3cret-pw@127.0.0.1:${(server.address() as net.AddressInfo).port}/choppd`;
process.env.PGSSL_DISABLE = "true";
const { initDb, db, statementTimeoutFor } = await import("./db.js");
await initDb();

const DROPS: { name: string; expect: string; drop: (s: net.Socket) => void }[] = [
  { name: "server terminates the backend (FATAL 57P01)", expect: "57P01",
    drop: (s) => { s.end(msg("E", Buffer.from("SFATAL\0VFATAL\0C57P01\0Mterminating connection due to administrator command\0\0"))); } },
  { name: "socket closes with no goodbye", expect: "Connection terminated unexpectedly", drop: (s) => { s.destroy(); } },
  { name: "connection reset", expect: "ECONNRESET", drop: (s) => { s.resetAndDestroy(); } },
];

for (const { name, expect, drop } of DROPS) {
  await db.exec("select 1");                       // leaves one idle connection in the pool
  const opened = connections.length, lines = logged.length;
  drop(connections[opened - 1]);
  for (let i = 0; i < 100 && logged.length === lines; i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 50));     // let any follow-on socket events fire
  ok(`${name}: logged exactly once`, logged.length === lines + 1);
  ok(`${name}: log names the cause`, !!logged[lines]?.includes(expect));
  const recovered = await db.exec("select 1").then(() => true, () => false);
  ok(`${name}: next query succeeds on a new connection`, recovered && connections.length === opened + 1);
}

ok("every connection asks for a 15s statement_timeout", startups.length > 0 && startups.every((p) => p.includes("statement_timeout\x0015000\x00")));
for (const host of ["ep-a-b-123456-pooler.us-east-2.aws.neon.tech", "ep-a-b-123456-pooler.c-2.us-east-1.aws.neon.tech"])
  ok(`not sent to Neon's pooled endpoint: ${host}`, statementTimeoutFor(host) === undefined);
for (const host of ["ep-a-b-123456.us-east-2.aws.neon.tech", "x.abc.us-east-2.rds.amazonaws.com", "127.0.0.1", "db-pooler.example.com"])
  ok(`sent to ${host}`, statementTimeoutFor(host) === 15_000);
ok("TCP keep-alive enabled with a 10s initial delay", keepAliveCalls.some(([on, delay]) => on === true && delay === 10_000));
ok("logs carry no credentials or client dump", !/s3cret-pw|tester|connectionParameters/.test(logged.join("\n")));

console.log(`\nDB-POOL: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
