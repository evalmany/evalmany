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

function showRequestError(text) {
  const status = document.getElementById('status');
  if (!status) return;
  const message = document.createElement('p');
  message.className = 'error';
  message.textContent = text;
  status.replaceChildren(message);
}

document.body.addEventListener('htmx:responseError', (event) => {
  const { status: code, responseText } = event.detail.xhr;
  showRequestError(`Request failed (${code}): ${responseText}`);
});
document.body.addEventListener('htmx:sendError', () => {
  showRequestError('Network error: the request could not reach Studio. Reload before retrying.');
});
