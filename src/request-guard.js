// Who may call the API. The server binds loopback only, but a page open in any
// other tab can still reach it: a cross-site fetch or form POST to
// 127.0.0.1:7700 needs no CORS preflight to *send*, so without this any website
// could send messages, delete them or approve a changed safety number through
// the user's Signal. And a DNS-rebinding page (evil.example resolving to
// 127.0.0.1) can even read responses, since to the browser that is its own
// origin.
//
// So: every /api request must carry a loopback Host (defeats rebinding, whose
// Host is the attacker's name), and a write must not come from another site,
// judged by Sec-Fetch-Site where the browser sends it and by Origin otherwise.
// Non-browser clients (curl, scripts) send neither header and pass.

const LOOPBACK_NAMES = ['127.0.0.1', 'localhost', '[::1]'];

function loopbackHost(hostHeader, port) {
  return typeof hostHeader === 'string'
    && LOOPBACK_NAMES.some((h) => hostHeader.toLowerCase() === `${h}:${port}`);
}

// -> null when allowed, else a short reason for the 403.
export function rejectRequest({ method, host, origin, secFetchSite }, port) {
  if (!loopbackHost(host, port)) return 'bad-host';
  if (method === 'GET' || method === 'HEAD') return null;
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') return 'cross-site';
  if (origin !== undefined) {
    let o;
    try { o = new URL(origin); } catch { return 'cross-site'; }
    if (o.protocol !== 'http:' || !loopbackHost(o.host, port)) return 'cross-site';
  }
  return null;
}
