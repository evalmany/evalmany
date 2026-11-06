// Setup file for the `local` project. It replaces `fetch`, so a call that leaves this machine fails
// at once. Only the loopback interface stays open: the eval and the tests call a service that the
// test started in this process.
const realFetch = globalThis.fetch;
const LOOPBACK_HOSTS = ['127.0.0.1', '[::1]', 'localhost'];

globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'object' && 'url' in input ? input.url : String(input));
  if (LOOPBACK_HOSTS.includes(url.hostname)) return realFetch(input, init);
  throw new Error(
    'the network is off in this project (only the loopback interface is open): call a service on 127.0.0.1',
  );
};
