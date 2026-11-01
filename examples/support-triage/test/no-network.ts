// Setup file for the projects that must never reach the network (`unit` and `replay`). It replaces
// the global `fetch`, so a call that reaches it fails at once and names the fix, instead of reaching
// a paid API. The tests give their clients a fake or replaying `fetch`, so none of them calls this.
globalThis.fetch = () =>
  Promise.reject(
    new Error('the network is off in this project: give the client a fake or replaying `fetch`'),
  );
