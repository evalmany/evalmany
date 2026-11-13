document.body.addEventListener('htmx:responseError', (event) => {
  const status = document.getElementById('status');
  if (!status) return;
  const { status: code, responseText } = event.detail.xhr;
  const message = document.createElement('p');
  message.className = 'error';
  message.textContent = `Request failed (${code}): ${responseText}`;
  status.replaceChildren(message);
});
