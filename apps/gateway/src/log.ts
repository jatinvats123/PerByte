import pino from "pino";

export function createLogger(level: string, pretty = process.stdout.isTTY) {
  return pino({
    level,
    base: { svc: "gateway" },
    ...(pretty ? { transport: { target: "pino-pretty", options: { colorize: true, translateTime: "HH:MM:ss.l", ignore: "pid,hostname,svc" } } } : {}),
  });
}

export type Logger = ReturnType<typeof createLogger>;
