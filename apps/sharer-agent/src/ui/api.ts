// Local control API for the sharer app (the web UI's /sharer screens talk to this).
// Bound to 127.0.0.1 only: anything that can reach it can turn sharing on/off.
import { Hono } from "hono";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { SharingSettings } from "@perbyte/protocol";
import { FiberClient, hexToBigInt, hexToNumber } from "@perbyte/fiber";
import type { AgentConfig } from "../config.ts";
import { localDay, type AgentStore } from "../store.ts";
import type { TunnelClient } from "../tunnel/client.ts";

export interface UiDeps {
  config: AgentConfig;
  store: AgentStore;
  tunnel: TunnelClient;
  fiber: FiberClient;
  pubkey: string;
}

const SettingsPatch = SharingSettings.partial();

function msSinceLocalMidnight(timezone: string, now = new Date()): number {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: timezone, hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  return ((get("hour") * 60 + get("minute")) * 60 + get("second")) * 1000 + now.getMilliseconds();
}

export function createUiApi({ config, store, tunnel, fiber, pubkey }: UiDeps) {
  const app = new Hono();
  // Chrome's Private Network Access: a public HTTPS page calling this loopback API sends a
  // preflight asking for permission. Grant it only to the origins CORS already allows.
  app.use("*", async (c, next) => {
    await next();
    const origin = c.req.header("Origin");
    if (c.req.header("Access-Control-Request-Private-Network") === "true" && origin && config.ui.corsOrigins.includes(origin)) {
      c.res.headers.set("Access-Control-Allow-Private-Network", "true");
    }
  });
  app.use("*", cors({ origin: config.ui.corsOrigins, allowMethods: ["GET", "PUT", "POST"], allowHeaders: ["Content-Type"] }));

  const status = () => {
    const settings = store.settings(config.timezone);
    const today = store.totals(Date.now() - msSinceLocalMidnight(settings.timezone));
    const all = store.totals(0);
    return {
      enabled: store.enabled,
      pubkey,
      country: config.country,
      gateway: { url: config.gatewayUrl, state: tunnel.state, error: tunnel.lastError },
      session: tunnel.session?.stats() ?? null,
      settings,
      usage: { today: store.usage(localDay(settings.timezone)), cap: settings.dailyCapBytes },
      earnings: {
        todayShannons: today.earned.toString(),
        todayTicks: today.paidTicks,
        totalShannons: all.earned.toString(),
        totalTicks: all.paidTicks,
      },
    };
  };

  app.get("/api/status", (c) => c.json(status()));

  /** Live status stream for the dashboard (pushes on every state change, at most ~4/s). */
  app.get("/api/events", (c) =>
    streamSSE(c, async (stream) => {
      let dirty = true;
      const off = tunnel.onChange(() => { dirty = true; });
      stream.onAbort(off);
      while (!stream.aborted) {
        if (dirty) {
          dirty = false;
          await stream.writeSSE({ event: "status", data: JSON.stringify(status()) });
        }
        await stream.sleep(250);
      }
      off();
    }),
  );

  app.put("/api/enabled", async (c) => {
    const r = z.object({ enabled: z.boolean() }).safeParse(await c.req.json().catch(() => null));
    if (!r.success) return c.json({ error: "invalid_request" }, 400);
    store.enabled = r.data.enabled;
    tunnel.settingsChanged();
    return c.json(status());
  });

  app.put("/api/settings", async (c) => {
    const r = SettingsPatch.safeParse(await c.req.json().catch(() => null));
    if (!r.success) return c.json({ error: "invalid_request", details: z.flattenError(r.error) }, 400);
    const next = SharingSettings.safeParse({ ...store.settings(config.timezone), ...r.data });
    if (!next.success) return c.json({ error: "invalid_settings", details: z.flattenError(next.error) }, 400);
    store.saveSettings(next.data);
    tunnel.settingsChanged();
    return c.json(status());
  });

  app.get("/api/activity", (c) => c.json(store.recentActivity(Math.min(500, Number(c.req.query("limit") ?? 100) || 100))));
  app.get("/api/earnings", (c) => c.json(store.recentEarnings(Math.min(500, Number(c.req.query("limit") ?? 50) || 50))));

  /** The sharer's own Fiber node: channels and balance (where the money actually is). */
  app.get("/api/wallet", async (c) => {
    try {
      const [info, channels] = await Promise.all([fiber.nodeInfo(), fiber.listChannels({})]);
      const ready = channels.filter((ch) => ch.state.state_name === "ChannelReady");
      return c.json({
        ok: true,
        pubkey: info.pubkey,
        channels: ready.map((ch) => ({
          id: ch.channel_id,
          peer: ch.pubkey,
          local: hexToBigInt(ch.local_balance).toString(),
          remote: hexToBigInt(ch.remote_balance).toString(),
        })),
        channelCount: hexToNumber(info.channel_count),
        spendable: ready.reduce((s, ch) => s + hexToBigInt(ch.local_balance), 0n).toString(),
        receivable: ready.reduce((s, ch) => s + hexToBigInt(ch.remote_balance), 0n).toString(),
      });
    } catch (err) {
      return c.json({ ok: false, error: (err as Error).message }, 503);
    }
  });

  return app;
}
