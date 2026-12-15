'use strict';
const app = document.getElementById('app');
let CONFIG = { fiberMode: 'mock', payoutMode: 'mock', minUsd: 5, maxUsd: 500, feeUsd: 0.01, expiryHours: 24, maxAttempts: 5, explorerTxUrl: '' };
let timers = [];
let routeToken = 0;

const S = { usd: '150', msg: '', note: '', name: '', quote: null, quoteErr: '', busy: false };

/* ---------------------------- helpers ---------------------------- */
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const usd = (n) => Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const ckb = (n) => Math.ceil(n).toLocaleString('en-US');
const today = () => new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }).toUpperCase();
const clock = (s) => String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
const norm = (s) => s.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
const clearTimers = () => { timers.forEach((t) => { clearTimeout(t); clearInterval(t); }); timers = []; };
const every = (fn, ms) => { const t = setInterval(fn, ms); timers.push(t); return t; };
const later = (fn, ms) => { const t = setTimeout(fn, ms); timers.push(t); return t; };
const store = {
  get(id) { try { return JSON.parse(localStorage.getItem('claimo:' + id)); } catch { return null; } },
  set(id, v) { localStorage.setItem('claimo:' + id, JSON.stringify(v)); },
};

async function api(path, { method = 'GET', body, token } = {}) {
  let res;
  try {
    res = await fetch('/api' + path, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { 'x-sender-token': token } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    const e = new Error('We couldn\'t reach Claimo. Check your connection and try again.');
    e.code = 'network';
    throw e;
  }
  let data = null;
  try { data = await res.json(); } catch { /* empty */ }
  if (!res.ok) {
    const info = (data && data.error) || {};
    const e = new Error(info.message || 'Something went wrong. Try again.');
    e.code = info.code || 'error';
    e.status = res.status;
    e.info = info;
    throw e;
  }
  return data;
}

function strength(m) {
  const n = norm(m), words = n.split(' ').filter(Boolean).length;
  if (!n) return { n: 0, t: '' };
  if (['password', '123456', 'qwerty', 'letmein'].some((x) => n.includes(x))) return { n: 1, t: 'Too easy to guess. Try a short sentence only you two would know.' };
  if (n.length >= 12 && words >= 3 && new Set(n.replace(/\s/g, '')).size >= 6) return { n: 4, t: 'Strong. Share it separately from the link.' };
  if (n.length >= 8) return { n: 2, t: 'Add more words. Use at least 3 words and 12 characters.' };
  return { n: 1, t: 'Too short. Use at least 3 words and 12 characters.' };
}

const stampHTML = (cls, label) => `<div class="stamp ${cls} over" role="img" aria-label="${label}"><b>${label}</b><small>${today()}</small></div>`;
const icon = (d) => `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const claimUrl = (id) => `${location.origin}/#/c/${id}`;

function envelope(d, stamp) {
  const net = d.netUsd;
  const who = d.senderName ? esc(d.senderName) : 'Someone';
  return `<div class="envelope"><div class="in">
    <p class="from">${who} sent you</p>
    <div class="big"><sup>$</sup>${usd(net)}</div>
    <div class="sub mono">${ckb(d.ckb)} CKB · worth $${usd(net)} when sent</div>
    ${d.note ? `<div class="note">“${esc(d.note)}”</div>` : ''}
    ${stamp || ''}
  </div></div>`;
}

function setBanner() {
  const b = document.getElementById('banner');
  b.innerHTML = CONFIG.fiberMode === 'mock'
    ? '<div class="banner" role="note">Mock mode: payments and payouts are simulated. No real node is involved.</div>'
    : '';
}

/* ------------------------------ send ----------------------------- */
function viewSend() {
  app.innerHTML = `<div class="split">
  <div class="head">
    <h1>Get paid from anywhere with a link and a secret</h1>
    <p class="lede">Enter a dollar amount, add a secret message, and share the link. Only the person who knows the message can claim it.</p>
  </div>
  <div class="preview"><p class="plabel">What your recipient sees</p><div id="pv"></div></div>
  <ol class="how" aria-label="How it works">
    <li><span class="n">1</span><div><b>Create the link</b><span>Set the dollar amount and a secret message.</span></div></li>
    <li><span class="n">2</span><div><b>Share both, separately</b><span>Send the link in one app and the message in another.</span></div></li>
    <li><span class="n">3</span><div><b>They claim to a wallet</b><span>Dollar value on screen, funds on-chain in seconds.</span></div></li>
  </ol>
  <div class="formcol">
  <form class="card stack" id="sf" novalidate>
    <div>
      <label for="usd">Amount to send</label>
      <div class="amount"><span aria-hidden="true">$</span><input id="usd" inputmode="decimal" autocomplete="off" value="${esc(S.usd)}" aria-describedby="usd-e"></div>
      <div class="chip"><span id="ckb" class="mono">&nbsp;</span><span id="ql" class="mono"></span></div>
      <div class="err" id="usd-e" role="alert"></div>
    </div>
    <div>
      <label for="msg">Secret message</label>
      <input type="text" id="msg" autocomplete="off" value="${esc(S.msg)}" placeholder="A sentence only you two would know" aria-describedby="msg-h">
      <div class="meter" id="meter" aria-hidden="true"><i></i><i></i><i></i><i></i></div>
      <div class="hint" id="msg-h">Use at least 3 words and 12 characters.</div>
    </div>
    <div>
      <label for="name">Your name <span style="font-weight:400;color:var(--muted)">(optional)</span></label>
      <input type="text" id="name" maxlength="40" autocomplete="off" value="${esc(S.name)}" placeholder="Shown to your recipient">
    </div>
    <div>
      <label for="note">Note <span style="font-weight:400;color:var(--muted)">(optional)</span></label>
      <input type="text" id="note" maxlength="140" autocomplete="off" value="${esc(S.note)}" placeholder="What is this payment for?">
    </div>
    <div class="rows">
      <div class="row"><span>Network fee</span><b>$${usd(CONFIG.feeUsd)}</b></div>
      <div class="row"><span>They receive</span><b id="net">—</b></div>
      <div class="row"><span>Link expires</span><b>${CONFIG.expiryHours} hours after payment</b></div>
    </div>
    <div class="err" id="form-e" role="alert"></div>
    <button class="btn" type="submit" id="go">Create claim link</button>
  </form>
  <p class="foot">${CONFIG.fiberMode === 'mock' ? 'Demo mode.' : 'Testnet demo.'} Amounts use demo prices.</p>
  </div></div>`;

  const $ = (id) => document.getElementById(id);
  const myToken = routeToken;

  function paint() {
    const q = S.quote;
    $('ckb').innerHTML = q ? '= ' + ckb(q.ckbShannons / 1e8) + ' CKB' : '&nbsp;';
    $('net').textContent = q ? '$' + usd(q.netUsd) : '—';
    const left = q ? Math.max(Math.floor((q.expiresAt - Date.now()) / 1000), 0) : 0;
    $('ql').textContent = q ? (left > 0 ? 'Rate locked ' + clock(left) : 'Rate expired') : '';
    $('usd-e').textContent = S.quoteErr;
    const st = strength(S.msg);
    $('meter').className = 'meter s' + st.n;
    if (S.msg) { $('msg-h').textContent = st.t; $('msg-h').style.color = st.n === 4 ? 'var(--green)' : 'var(--red)'; }
    const d = q ? { senderName: S.name, note: S.note, netUsd: q.netUsd, ckb: q.ckbShannons / 1e8 }
      : { senderName: S.name, note: S.note, netUsd: 0, ckb: 0 };
    $('pv').innerHTML = envelope(d);
  }

  let qTimer = null;
  async function refreshQuote() {
    S.quoteErr = '';
    const v = parseFloat(S.usd);
    if (!(v > 0)) { S.quote = null; paint(); return; }
    try {
      const q = await api('/quote?usd=' + encodeURIComponent(S.usd));
      if (myToken !== routeToken) return;
      S.quote = q;
    } catch (e) {
      if (myToken !== routeToken) return;
      S.quote = null; S.quoteErr = e.message;
    }
    paint();
  }

  $('usd').oninput = (e) => {
    S.usd = e.target.value.replace(/[^0-9.]/g, ''); e.target.value = S.usd;
    clearTimeout(qTimer); qTimer = setTimeout(refreshQuote, 250); timers.push(qTimer);
  };
  $('msg').oninput = (e) => { S.msg = e.target.value; paint(); };
  $('name').oninput = (e) => { S.name = e.target.value; paint(); };
  $('note').oninput = (e) => { S.note = e.target.value; paint(); };
  every(paint, 1000);
  paint();
  refreshQuote();

  $('sf').onsubmit = async (e) => {
    e.preventDefault();
    if (S.busy) return;
    $('form-e').textContent = '';
    if (!S.quote) { $('usd-e').textContent = S.quoteErr || `Enter an amount from $${CONFIG.minUsd} to $${CONFIG.maxUsd}.`; $('usd').focus(); return; }
    if (S.quote.expiresAt <= Date.now()) {
      await refreshQuote();
      $('form-e').textContent = 'The rate was refreshed. Check the amount, then create the link.';
      return;
    }
    if (strength(S.msg).n < 4) { $('msg').focus(); $('msg-h').style.color = 'var(--red)'; $('msg-h').textContent = strength(S.msg).t || 'Add a secret message.'; return; }
    S.busy = true;
    const btn = $('go'); btn.disabled = true; btn.innerHTML = '<span class="spin"></span> Creating link';
    try {
      const r = await api('/links', { method: 'POST', body: { quoteToken: S.quote.token, message: S.msg, note: S.note, senderName: S.name } });
      store.set(r.claimId, { senderToken: r.senderToken, secretShown: true });
      location.hash = '#/paying/' + r.claimId;
    } catch (err) {
      $('form-e').textContent = err.message;
      if (err.code === 'quote_expired' || err.code === 'invalid_quote') refreshQuote();
      btn.disabled = false; btn.textContent = 'Create claim link';
    } finally { S.busy = false; }
  };
}

/* ----------------------------- paying ---------------------------- */
function viewPaying(id) {
  const own = store.get(id);
  if (!own) { location.hash = '#/'; return; }
  const names = ['Locking the rate', 'Creating the invoice', 'Sending payment over Fiber', 'Link ready'];
  app.innerHTML = `<h1>Sending your payment</h1>
  <p class="lede">This usually takes a few seconds.</p>
  <div class="card">
    <div class="route" aria-hidden="true"><div class="n on"><i></i>You</div><div class="ln"></div><div class="n" id="n2"><i></i>Fiber</div><div class="ln"></div><div class="n" id="n3"><i></i>Claimo</div></div>
    <ul class="steps" id="steps">${names.map((n) => `<li><i></i>${n}</li>`).join('')}</ul>
  </div>`;
  const li = [...document.querySelectorAll('#steps li')];
  const mark = (i) => {
    for (let k = 0; k <= i; k++) li[k].classList.add('done');
    if (i >= 1) document.getElementById('n2').classList.add('on');
    if (i >= 2) document.getElementById('n3').classList.add('on');
  };
  mark(0);
  later(() => mark(1), 600);
  const started = Date.now();
  async function poll() {
    try {
      const s = await api(`/links/${id}/status`, { token: own.senderToken });
      if (s.status === 'FAILED') { location.hash = '#/failed'; return; }
      if (s.status !== 'AWAITING_PAYMENT') {
        mark(2);
        later(() => { mark(3); later(() => { location.hash = '#/link/' + id; }, 450); }, 500);
        return;
      }
    } catch (e) { /* keep trying */ }
    if (Date.now() - started > 120000) { location.hash = '#/failed'; return; }
    later(poll, 1000);
  }
  later(poll, 800);
}

function viewFailed() {
  app.innerHTML = `<h1>Payment didn't go through</h1>
  <p class="lede">Your link wasn't created and you haven't been charged.</p>
  <div class="card stack">
    <div class="tip" style="background:#FDECEA">${icon('<circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>')}<span>The payment route was busy. Try again in a moment.</span></div>
    <a class="btn" href="#/">Try again</a>
  </div>`;
}

/* --------------------------- sender link -------------------------- */
function viewLink(id) {
  const own = store.get(id);
  if (!own) {
    app.innerHTML = `<h1>We can't show this link here</h1><p class="lede">Links can only be managed from the device that created them.</p><a class="btn" href="#/">Create a claim link</a>`;
    return;
  }
  let last = '';
  async function load() {
    let s;
    try { s = await api(`/links/${id}/status`, { token: own.senderToken }); }
    catch (e) { if (e.status === 403 || e.status === 404) { location.hash = '#/'; } return; }
    const sig = [s.status, s.opened].join('|');
    if (sig === last) return;
    last = sig;
    render(s);
  }
  function render(s) {
    if (s.status === 'EXPIRED' || s.status === 'REVOKED') { location.hash = '#/refunded/' + id + '?r=' + s.status; return; }
    const lvl = s.status === 'CLAIMED' ? 3 : s.opened ? 2 : 1;
    const claimed = s.status === 'CLAIMED';
    const locked = s.status === 'LOCKED';
    const link = claimUrl(id);
    const head = claimed ? ['Claimed', `Your recipient received $${usd(s.netUsd)}.`]
      : locked ? ['Link locked', 'Too many wrong attempts. Revoke it to get your money back, then send a new link.']
      : ['Your claim link is ready', `$${usd(s.usd)} is held until it's claimed or the link expires.`];
    const labels = ['Funded', 'Opened', 'Claimed'];
    app.innerHTML = `<h1>${head[0]}</h1><p class="lede">${head[1]}</p>
    <div class="card stack">
      ${claimed ? '' : `<div>
        <label for="lk">Claim link</label>
        <div class="linkrow"><input type="text" id="lk" readonly value="${esc(link)}"><button class="btn ghost small" id="cp" type="button">Copy link</button></div>
      </div>
      <a class="btn ghost" href="https://wa.me/?text=${encodeURIComponent('Your payment is ready: ' + link)}" target="_blank" rel="noopener noreferrer">Share on WhatsApp</a>
      <div class="tip">${icon('<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>')}<span><b>Send the secret message separately.</b> Call or text it from a different app than the link. It isn't stored in the link.</span></div>`}
      <div>
        <span class="lab">Status</span>
        <div class="strip">${labels.map((l, i) => `<div class="${i < lvl ? 'on' : ''}">${l}</div>`).join('')}</div>
        <p class="hint">${claimed ? 'Claimed just now.' : s.expiresAt ? 'Updates on its own. Expires ' + new Date(s.expiresAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) + '.' : 'Updates on its own.'}</p>
      </div>
      ${claimed ? '<a class="btn" href="#/">Send another payment</a>'
        : `<div class="center"><button class="linkbtn" id="rv" type="button">Revoke link and refund me</button><div class="err" id="rv-e" role="alert"></div></div>`}
    </div>`;
    const cp = document.getElementById('cp');
    if (cp) cp.onclick = async () => { try { await navigator.clipboard.writeText(link); cp.textContent = 'Copied'; } catch { document.getElementById('lk').select(); } };
    const rv = document.getElementById('rv');
    if (rv) rv.onclick = async () => {
      if (!confirm('Revoke this link? The recipient will no longer be able to claim it.')) return;
      rv.disabled = true;
      try { await api(`/links/${id}/revoke`, { method: 'POST', token: own.senderToken }); location.hash = '#/refunded/' + id + '?r=REVOKED'; }
      catch (e) { document.getElementById('rv-e').textContent = e.message; rv.disabled = false; }
    };
  }
  load();
  every(load, 3000);
}

async function viewRefunded(id, q) {
  const reason = new URLSearchParams(q || '').get('r') === 'EXPIRED' ? 'EXPIRED' : 'REVOKED';
  let amount = '';
  const own = store.get(id);
  if (own) {
    try { const s = await api(`/links/${id}/status`, { token: own.senderToken }); amount = `<div class="row"><span>Refunded to you</span><b>$${usd(s.usd)}</b></div>`; } catch { /* ignore */ }
  }
  app.innerHTML = `<h1>${reason === 'EXPIRED' ? 'Link expired' : 'Link revoked'}</h1>
  <p class="lede">${reason === 'EXPIRED' ? 'Nobody claimed it in time.' : 'The link no longer works.'} Your payment is on its way back.</p>
  <div class="card stack center">
    ${stampHTML('a', 'Refunded')}
    ${amount}
    <a class="btn" href="#/">Create a new link</a>
  </div>`;
}

/* ------------------------------ claim ----------------------------- */
async function viewClaim(id) {
  const my = routeToken;
  app.innerHTML = '<p class="lede center"><span class="spin"></span> Loading</p>';
  let d;
  try { d = await api(`/links/${id}/public`); }
  catch (e) {
    if (my !== routeToken) return;
    if (e.status === 404 || e.code === 'not_found') {
      app.innerHTML = `<h1>We can't find this link</h1><p class="lede">Check that you copied the whole link, or ask the sender to share it again.</p><a class="btn ghost" href="#/">Create a claim link</a>`;
    } else {
      app.innerHTML = `<h1>Something went wrong</h1><p class="lede">${esc(e.message)}</p><button class="btn" id="retry" type="button">Try again</button>`;
      document.getElementById('retry').onclick = () => viewClaim(id);
    }
    return;
  }
  if (my !== routeToken) return;
  renderClaim(id, d);
}

function claimedCard(d) {
  const tx = d.claimTx || '';
  const short = tx ? tx.slice(0, 10) + '…' + tx.slice(-6) : '';
  const view = CONFIG.explorerTxUrl && tx
    ? `<a class="btn ghost" href="${esc(CONFIG.explorerTxUrl + tx)}" target="_blank" rel="noopener noreferrer">View transaction</a>`
    : `<p class="hint" style="margin:0">${CONFIG.payoutMode === 'mock' ? 'Simulated payout in mock mode.' : ''}</p>`;
  return `<div class="card stack" style="margin-top:16px">
    <h2 class="h2">Sent to your wallet</h2>
    <div class="row"><span>Transaction</span><b class="mono" style="font-size:13px">${esc(short)}</b></div>
    ${view}
    <div class="rows"><p style="margin:0 0 10px;color:var(--muted)">Want to get paid like this?</p><a class="btn" href="#/">Create your own claim link</a></div>
  </div>`;
}

function stateCard(title, body) {
  return `<div class="card stack" style="margin-top:16px"><h2 class="h2">${title}</h2><p style="margin:0;color:var(--muted)">${body}</p></div>`;
}

function renderClaim(id, d) {
  const who = esc(d.senderName || 'the sender');
  switch (d.status) {
    case 'CLAIMED': app.innerHTML = envelope(d, stampHTML('g', 'Claimed')) + claimedCard(d); return;
    case 'LOCKED': app.innerHTML = envelope(d, stampHTML('r', 'Locked')) + stateCard('Too many wrong attempts', `For safety, this link is locked. Ask ${who} for a new link.`); return;
    case 'EXPIRED': app.innerHTML = envelope(d, stampHTML('a', 'Expired')) + stateCard('This link has expired', `${who} was refunded. Ask them to send a new link if you're still owed this payment.`); return;
    case 'REVOKED': app.innerHTML = envelope(d, stampHTML('a', 'Revoked')) + stateCard(`${who} cancelled this link`, 'It can\'t be claimed anymore. Contact them if you think this is a mistake.'); return;
    case 'CLAIMING': app.innerHTML = envelope(d) + stateCard('Sending to your wallet…', 'This takes a few seconds.'); later(() => viewClaim(id), 2000); return;
  }
  app.innerHTML = envelope(d) + `
  <form class="card stack" id="cf" style="margin-top:16px" novalidate>
    <div>
      <label for="m">Secret message from ${who}</label>
      <input type="text" id="m" autocomplete="off" placeholder="Type the message you were given" aria-describedby="m-e m-h">
      <div class="hint" id="m-h">${d.attemptsLeft} ${d.attemptsLeft === 1 ? 'attempt' : 'attempts'} left</div>
      <div class="err" id="m-e" role="alert"></div>
    </div>
    <div>
      <label for="a">Your wallet address</label>
      <input type="text" id="a" autocomplete="off" spellcheck="false" placeholder="ckt1…" aria-describedby="a-e">
      <div class="err" id="a-e" role="alert"></div>
    </div>
    <div class="rows">
      <div class="row"><span>Network fee</span><b>$${usd(CONFIG.feeUsd)}</b></div>
      <div class="row"><span>You receive</span><b>$${usd(d.netUsd)}</b></div>
    </div>
    <div class="err" id="f-e" role="alert"></div>
    <button class="btn" type="submit" id="cb">Claim $${usd(d.netUsd)}</button>
    <p class="hint center" style="margin:0">One-time link.${d.expiresAt ? ' Expires ' + new Date(d.expiresAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) + '.' : ''}</p>
  </form>`;
  const $ = (x) => document.getElementById(x);
  $('cf').onsubmit = async (e) => {
    e.preventDefault();
    ['m-e', 'a-e', 'f-e'].forEach((k) => { $(k).textContent = ''; });
    const message = $('m').value, address = $('a').value.trim();
    if (!message.trim()) { $('m-e').textContent = 'Enter the secret message.'; $('m').focus(); return; }
    if (!/^ckt1[a-z0-9]{40,}$/i.test(address) && !/^ckb1[a-z0-9]{40,}$/i.test(address)) {
      $('a-e').textContent = 'Enter a valid CKB address. Testnet addresses start with ckt1.'; $('a').focus(); return;
    }
    const b = $('cb'); b.disabled = true; b.innerHTML = '<span class="spin"></span> Sending to your wallet';
    try {
      const r = await api(`/links/${id}/claim`, { method: 'POST', body: { message, address } });
      renderClaim(id, { ...d, status: 'CLAIMED', claimTx: r.txHash });
    } catch (err) {
      b.disabled = false; b.textContent = `Claim $${usd(d.netUsd)}`;
      if (err.code === 'wrong_message') {
        const left = err.info.attemptsLeft;
        $('m-e').textContent = `That doesn't match. ${left} ${left === 1 ? 'attempt' : 'attempts'} left.`;
        $('m-h').textContent = ''; $('m').focus();
      } else if (err.code === 'invalid_address') { $('a-e').textContent = err.message; $('a').focus(); }
      else if (['locked', 'expired', 'revoked', 'already_claimed'].includes(err.code)) viewClaim(id);
      else $('f-e').textContent = err.message;
    }
  };
}

/* ------------------------------ about ----------------------------- */
function viewAbout() {
  const mock = CONFIG.fiberMode === 'mock', mockPay = CONFIG.payoutMode === 'mock';
  const row = (t, real) => `<tr><td>${t}</td><td><span class="tag ${real ? 'real' : 'mock'}">${real ? 'Real' : 'Mocked'}</span></td></tr>`;
  app.innerHTML = `<h1>What's real in this demo</h1>
  <p class="lede">${mock ? 'This server is running in mock mode, so Fiber payments and payouts are simulated.' : 'Claimo runs on Fiber testnet.'} Here is what is working and what is simulated.</p>
  <div class="card"><table class="table">
    ${row('Payments between Fiber nodes we run', !mock)}
    ${row('Invoice creation and payment tracking (hold invoices)', !mock)}
    ${row('Secret message check, attempt limit and lockout', true)}
    ${row('Claim page, dollar display, expiry and refund logic', true)}
    ${row('On-chain payout to the recipient wallet', !mockPay)}
    ${row('Payer funded from a pre-funded test balance', false)}
    ${row('CKB price applied to testnet CKB (demo values)', false)}
    ${row('Cash-out to a bank or mobile money', false)}
  </table></div>
  <p class="foot">Dollar values are the price when the link was created. The recipient receives CKB, so its value can change.</p>`;
}

/* ------------------------------ router ---------------------------- */
function route() {
  clearTimers();
  routeToken++;
  const raw = location.hash || '#/';
  const [path, q] = raw.split('?');
  const parts = path.replace(/^#\/?/, '').split('/').filter(Boolean);
  window.scrollTo(0, 0);
  app.className = parts.length === 0 ? '' : 'narrow';
  const [a, id] = parts;
  if (!a) viewSend();
  else if (a === 'paying' && id) viewPaying(id);
  else if (a === 'link' && id) viewLink(id);
  else if (a === 'refunded' && id) viewRefunded(id, q);
  else if (a === 'failed') viewFailed();
  else if (a === 'c' && id) viewClaim(id);
  else if (a === 'about') viewAbout();
  else viewSend();
}

window.addEventListener('hashchange', route);
(async () => {
  try { CONFIG = { ...CONFIG, ...(await api('/config')) }; } catch { /* use defaults */ }
  setBanner();
  route();
})();
