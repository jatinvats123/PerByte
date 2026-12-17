// Development helper: drives buyer traffic through the local PerByte proxy so sharers earn and
// the dashboards have something to show. Uses the dev buyer from `npm run dev:buyer`.
//
//   npm run dev:traffic -- [--mib 50] [--parallel 3] [--country ng] [--url https://speed.cloudflare.com/__down?bytes=10000000]
//
// Implements HTTP CONNECT itself (no proxy library) and streams the response body to nowhere,
// so it measures exactly what the buyer would receive.
//
// The default URL is a public speed-test endpoint run by someone else: keep runs short and stop
// when it rate-limits (the script does so at the first HTTP 429).
import fs from "node:fs";
import net from "node:net";
import tls from "node:tls";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    proxy: { type: "string", default: "127.0.0.1:8890" },
    mib: { type: "string", default: "20" },
    parallel: { type: "string", default: "2" },
    country: { type: "string" },
    url: { type: "string", default: "https://speed.cloudflare.com/__down?bytes=10000000" },
  },
});

const { apiKey } = JSON.parse(fs.readFileSync("data/dev-buyer.json", "utf8")) as { apiKey: string };
const [proxyHost, proxyPort] = values.proxy!.split(":");
const target = new URL(values.url!);
const user = values.country ? `buyer-country-${values.country.toLowerCase()}` : "buyer";
const budget = Number(values.mib) * 1024 * 1024;
let received = 0;
let requests = 0;
let failures = 0;
let stop = false;
const t0 = Date.now();

function fetchOnce(): Promise<number> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(Number(proxyPort), proxyHost!);
    const auth = Buffer.from(`${user}:${apiKey}`).toString("base64");
    sock.once("error", reject);
    sock.once("connect", () => sock.write(`CONNECT ${target.hostname}:443 HTTP/1.1\r\nHost: ${target.hostname}:443\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`));
    sock.once("data", (head: Buffer) => {
      const status = /^HTTP\/1\.1 (\d{3})/.exec(head.toString("latin1"))?.[1];
      if (status !== "200") {
        sock.destroy();
        return reject(new Error(`proxy said ${head.toString("latin1").split("\r\n")[0]}`));
      }
      const t = tls.connect({ socket: sock, servername: target.hostname }, () => {
        t.write(`GET ${target.pathname}${target.search} HTTP/1.1\r\nHost: ${target.hostname}\r\nConnection: close\r\nUser-Agent: perbyte-dev-traffic\r\n\r\n`);
      });
      let n = 0;
      let httpStatus: string | undefined;
      t.on("data", (d: Buffer) => {
        if (httpStatus === undefined) {
          httpStatus = /^HTTP\/1\.[01] (\d{3})/.exec(d.toString("latin1", 0, 32))?.[1] ?? "???";
          if (!httpStatus.startsWith("2")) {
            t.destroy();
            return reject(new Error(`destination answered HTTP ${httpStatus}`));
          }
        }
        n += d.length;
        received += d.length;
      });
      t.on("end", () => resolve(n));
      t.on("error", reject);
    });
  });
}

async function worker() {
  while (received < budget && !stop) {
    requests++;
    try {
      await fetchOnce();
    } catch (err) {
      failures++;
      if ((err as Error).message.endsWith("HTTP 429")) {
        console.error("\ndestination is rate limiting; stopping");
        stop = true;
        return;
      }
      console.error(`request failed: ${(err as Error).message}`);
      // Stop early instead of hammering a destination that is refusing us.
      if (failures > 5) return;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

const ticker = setInterval(() => {
  const s = (Date.now() - t0) / 1000;
  process.stdout.write(`\r${(received / 1048576).toFixed(1)} MiB in ${s.toFixed(1)} s (${(received / 1048576 / s).toFixed(2)} MiB/s), ${requests} requests, ${failures} failed   `);
}, 500);
await Promise.all(Array.from({ length: Number(values.parallel) }, worker));
clearInterval(ticker);
const s = (Date.now() - t0) / 1000;
console.log(`\ndone: ${(received / 1048576).toFixed(1)} MiB in ${s.toFixed(1)} s, ${requests} requests, ${failures} failed`);
