// Service worker: keeps the offscreen runtime (Fiber node + sharer) alive.
async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument()) return;
  try {
    await chrome.offscreen.createDocument({ url: "offscreen.html", reasons: [chrome.offscreen.Reason.WORKERS], justification: "Runs the sharer's Fiber node (WASM workers) and its connection to PerByte." });
  } catch (err) {
    if (!String(err).includes("Only a single offscreen")) throw err;
  }
}

chrome.runtime.onMessage.addListener((msg: { target?: string; type?: string }, _sender, reply) => {
  if (msg?.target !== "sw" || msg.type !== "ensure") return false;
  ensureOffscreen().then(() => reply({ ok: true }), (err: Error) => reply({ ok: false, error: String(err) }));
  return true;
});

chrome.runtime.onInstalled.addListener(() => { void ensureOffscreen(); chrome.alarms.create("keepalive", { periodInMinutes: 1 }); });
chrome.runtime.onStartup.addListener(() => void ensureOffscreen());
chrome.alarms.onAlarm.addListener(() => void ensureOffscreen());
void ensureOffscreen();
