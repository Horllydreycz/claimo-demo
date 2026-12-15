const $ = (id) => document.getElementById(id);
async function call(method, body) {
  const r = await fetch('/api/admin/upstream', {
    method,
    headers: { 'content-type': 'application/json', 'x-admin-token': $('t').value },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const j = await r.json();
  $('out').textContent = r.ok
    ? (j.host ? `Address: ${j.host}\nAnswering: ${j.healthy ? 'yes' : 'no'}\nForwarding requests: ${j.active ? 'yes (live mode)' : 'no (simulated mode)'}` : 'Not connected. This site is in simulated mode.')
    : (j.error && j.error.message) || 'Something went wrong.';
}
$('connect').onclick = () => call('POST', { url: $('u').value.trim() });
$('disconnect').onclick = () => call('POST', { url: null });
$('refresh').onclick = () => call('GET');
