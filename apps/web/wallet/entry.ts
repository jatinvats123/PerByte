// Entry point for the standalone buyer Fiber wallet bundle (public/wallet/wallet.js).
// Bundled by esbuild (never pushed through Vite) and lazy-loaded on demand.
import { Fiber } from "@nervosnetwork/fiber-js";
import { ccc } from "@ckb-ccc/core";

declare const __CKB_RPC__: string;

export const DEFAULT_CKB_RPC = typeof __CKB_RPC__ === "string" ? __CKB_RPC__ : "https://testnet.ckbapp.dev/";

export function isIsolated(): boolean {
  return typeof self !== "undefined" && Boolean(self.crossOriginIsolated) && typeof SharedArrayBuffer !== "undefined";
}

export function createFiber(): Fiber {
  return new Fiber();
}

export { ccc };
