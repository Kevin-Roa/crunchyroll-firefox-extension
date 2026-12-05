// Cross-browser shim, loaded before every other script (content scripts, options page, background).
// Firefox exposes the promise-based `browser` namespace; Chrome (MV3) exposes the same promise-based APIs
// on `chrome`. Everything else in the extension uses `browser`.
//
// One difference the shim can't paper over: Chrome ignores a Promise returned from a runtime.onMessage
// listener. Use crrOnMessage() below, which answers through sendResponse and works in both browsers.
'use strict';
if (typeof globalThis.browser === 'undefined') globalThis.browser = (globalThis as typeof globalThis & { chrome: typeof browser }).chrome;

// handler(msg, sender) returns a value, a Promise, or undefined (= "not mine, don't answer").
var crrOnMessage = (handler: (message: ExtensionRequest, sender: browser.runtime.MessageSender) => unknown) => {
  const listener = (msg: ExtensionRequest, sender: browser.runtime.MessageSender, sendResponse: (reply: unknown) => void) => {
    let r: unknown;
    try { r = handler(msg, sender); } catch (e) { sendResponse({ error: crrErrorText(e) }); return false; }
    if (r === undefined) return false;
    Promise.resolve(r).then(sendResponse, (e: unknown) => sendResponse({ error: crrErrorText(e) }));
    return true; // keep the channel open for the async answer
  };
  browser.runtime.onMessage.addListener(listener);
  return () => browser.runtime.onMessage.removeListener(listener);
};

function crrErrorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function crrRequest<K extends ExtensionRequest['type']>(
  request: ExtensionRequest & { type: K },
): Promise<ExtensionReply<K>> {
  const response: (ExtensionReply<K> & { error?: string }) | undefined = await browser.runtime.sendMessage(request);
  if (!response) throw new Error('The extension background did not respond.');
  if (response.error) throw new Error(response.error);
  return response;
}

function isTrackerAuthError(error: unknown): error is Error & { auth: true } {
  return error instanceof Error && 'auth' in error && error.auth === true;
}
