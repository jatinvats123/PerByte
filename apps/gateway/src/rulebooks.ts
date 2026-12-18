// Reads each sharer's rulebook cell from CKB and makes the gateway obey it. The cell sits under the
// lock the sharer declared in hello and names the sharer's node, so the operator can neither change
// the rules nor apply someone else's. Every stream records the cell it was routed under, so anyone
// can check afterwards that no stream broke the rules in force (`npm run verify`).
import { decodeRulebook, localDayStart, nodeIdOf, rulebookRefusal } from "@perbyte/protocol";
import type { Category } from "@perbyte/protocol";
import type { RulebookFinder } from "./chain.ts";
import type { Repo } from "./repo.ts";
import type { SharerSession } from "./tunnel/session.ts";
import type { Logger } from "./log.ts";

export class RulebookDesk {
  constructor(
    private readonly finder: RulebookFinder,
    private readonly repo: Repo,
    private readonly log: Logger,
    private readonly refreshMs = 60_000,
  ) {}

  attach(session: SharerSession) {
    const lock = session.info.wallet?.lock;
    if (!lock) return;
    const load = () => this.refresh(session).catch((err) => this.log.debug({ err: (err as Error).message, sharer: session.pubkey.slice(0, 12) }, "rulebook lookup failed"));
    void load();
    const timer = setInterval(load, this.refreshMs);
    timer.unref();
    session.once("closed", () => clearInterval(timer));
  }

  async refresh(session: SharerSession) {
    const lock = session.info.wallet?.lock;
    if (!lock || session.closed) return;
    const cell = await this.finder.find(lock);
    const rules = cell ? decodeRulebook(cell.data) : null;
    if (!cell || !rules) {
      if (session.rulebook) this.log.info({ sharer: session.pubkey.slice(0, 12) }, "sharer's rulebook cell is gone");
      session.rulebook = null;
      session.rulebookCheck = null;
      return;
    }
    if (rules.nodeId.toLowerCase() !== nodeIdOf(session.pubkey).toLowerCase()) {
      this.log.warn({ sharer: session.pubkey.slice(0, 12), outPoint: cell.outPoint }, "rulebook cell names another node; ignored");
      return;
    }
    if (session.rulebook?.outPoint !== cell.outPoint) {
      this.repo.recordRulebook({ outPoint: cell.outPoint, pubkey: session.pubkey, lockArgs: lock.args, data: cell.data });
      this.log.info({ sharer: session.pubkey.slice(0, 12), outPoint: cell.outPoint, rules }, "enforcing sharer's on-chain rulebook");
    }
    session.rulebook = { outPoint: cell.outPoint, rules };
    session.rulebookCheck = (category: Category) => {
      const now = Date.now();
      return rulebookRefusal(rules, { category, at: now, usedTodayBytes: this.repo.bytesServed(session.pubkey, localDayStart(now, rules.utcOffsetMin), now) });
    };
  }
}
