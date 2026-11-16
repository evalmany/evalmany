const tabId = crypto.randomUUID();
let resetting = false;

// Replacing an edit aborts its request, and htmx immediately tries its queued request.
// Discard that queued request before Reset is sent; otherwise Reset queues behind it.
document.body.addEventListener('htmx:confirm', (event) => {
  if (event.detail.elt.id === 'reset') {
    resetting = true;
    queueMicrotask(() => {
      resetting = false;
    });
  } else if (resetting) {
    event.preventDefault();
  }
});

document.body.addEventListener('htmx:configRequest', (event) => {
  event.detail.headers['X-Studio-Tab'] = tabId;
});

document.body.addEventListener('htmx:responseError', (event) => {
  const status = document.getElementById('status');
  if (!status) return;
  const { status: code, responseText } = event.detail.xhr;
  const message = document.createElement('p');
  message.className = 'error';
  message.textContent = `Request failed (${code}): ${responseText}`;
  status.replaceChildren(message);
});
