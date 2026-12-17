/** The node answered with a JSON-RPC error object. */
export class FiberRpcError extends Error {
  readonly method: string;
  readonly code: number;
  readonly data: unknown;
  readonly node: string;

  constructor(node: string, method: string, code: number, message: string, data: unknown) {
    const detail = data === undefined || data === null || data === "" ? "" : ` (${typeof data === "string" ? data : JSON.stringify(data)})`;
    super(`${node}.${method}: ${message}${detail}`);
    this.name = "FiberRpcError";
    this.node = node;
    this.method = method;
    this.code = code;
    this.data = data;
  }

  /** fnn reports a missing route as a server error whose text contains "no path found". */
  get isNoRoute(): boolean {
    return /no path found|Failed to build route/i.test(this.message);
  }

  get isInsufficientBalance(): boolean {
    return /insufficient balance|max outbound liquidity/i.test(this.message);
  }
}

/** The node could not be reached, timed out, or returned something that is not JSON-RPC. */
export class FiberTransportError extends Error {
  readonly method: string;
  readonly node: string;

  constructor(node: string, method: string, message: string, options?: { cause?: unknown }) {
    super(`${node}.${method}: ${message}`, options);
    this.name = "FiberTransportError";
    this.node = node;
    this.method = method;
  }
}
