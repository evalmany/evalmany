// Setup file for the projects that must never reach the network (`unit` and `replay`). It replaces
// the global `fetch`, so a call that reaches it fails at once and names the fix, instead of reaching
// a paid API. Only the loopback interface stays open: the black-box eval and the tests of the
// service call a service that the test started in this process. The tests give their model clients
// a fake or replaying `fetch`, so none of them calls a model through this one.
const realFetch = globalThis.fetch;
const LOOPBACK_HOSTS = ['127.0.0.1', '[::1]', 'localhost'];

globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'object' && 'url' in input ? input.url : String(input));
  if (LOOPBACK_HOSTS.includes(url.hostname)) return realFetch(input, init);
  throw new Error(
    'the network is off in this project (only the loopback interface is open): give the client a fake or replaying `fetch`',
  );
};
