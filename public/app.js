const $ = id => document.getElementById(id);
const el = (tag, cls, ...kids) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  n.append(...kids);
  return n;
};
const TYPES = { SPACE: 'Space', GROUP_CHAT: 'Group chat', DIRECT_MESSAGE: 'Direct message' };
const names = new Map(); // users/ID -> display name
const picked = new Set();
let me, spaces = [], result = null, controller = null, queue = [], view = 'pretty';
let found = null; // the current search: { q, terms, spaces, count, next }

const get = (path, params, signal) => request(path + (params ? '?' + new URLSearchParams(params) : ''), { signal });
const post = (path, body, signal) => request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal });
async function request(path, options) {
  const r = await fetch(path, options);
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(body.error || `Request failed (${r.status})`), { status: r.status });
  return body;
}
const showError = m => { const e = el('div', 'error', m); e.setAttribute('role', 'alert'); $('errors').append(e); };

/* ---------- conversations ---------- */
const label = s => s.displayName || s.label || (s.singleUserBotDm ? 'Chat with an app' : TYPES[s.spaceType] || 'Conversation');
function shown() {
  const q = $('spaceSearch').value.trim().toLowerCase(), k = $('kind').value;
  return spaces.filter(s => (!k || s.spaceType === k) && (!q || (label(s) + ' ' + s.name).toLowerCase().includes(q)));
}
function drawSpaces() {
  const list = shown();
  $('spaces').replaceChildren(...list.map(s => {
    const box = el('input');
    box.type = 'checkbox';
    box.checked = picked.has(s.name);
    box.onchange = () => { box.checked ? picked.add(s.name) : picked.delete(s.name); drawPicked(); };
    const active = s.lastActiveTime ? ` · active ${new Date(s.lastActiveTime).toLocaleDateString()}` : '';
    s.title = el('b', '', label(s));
    return el('label', '', box, el('span', '', s.title, el('small', '', (TYPES[s.spaceType] || '') + active)));
  }));
  if (!list.length) $('spaces').append(el('p', 'dim', 'No conversations match.'));
}
function drawPicked() {
  $('picked').textContent = picked.size ? `${picked.size} selected` : 'None selected';
  $('get').disabled = !picked.size || !!controller;
  $('search').disabled = !!controller;
  $('query').placeholder = picked.size ? `Search ${picked.size} selected conversation${picked.size === 1 ? '' : 's'}` : 'Search all conversations';
}
// Direct messages have no name of their own, so name them after the other people.
async function nameDirectMessages() {
  const todo = spaces.filter(s => !s.displayName);
  await Promise.all([1, 2, 3, 4].map(async () => {
    for (let s; (s = todo.shift());) {
      try {
        const people = ((await get('/api/members', { space: s.name })).memberships || []).map(m => m.member).filter(Boolean);
        people.forEach(learn);
        const others = people.filter(u => u.name !== me.userId).map(u => u.displayName).filter(Boolean);
        if (others.length) {
          s.label = others.join(', ');
          if (s.title) s.title.textContent = s.label;
        }
      } catch { /* keep the generic name */ }
    }
  }));
  if ($('spaceSearch').value) drawSpaces();
}

/* ---------- fetching ---------- */
const learn = u => { if (u?.name && u.displayName) names.set(u.name, u.displayName); };
const localDate = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const midnight = (v, plus = 0) => { const [y, m, d] = v.split('-').map(Number); return new Date(y, m - 1, d + plus); };

// Clears the page and starts a new result, or explains what is wrong with the dates.
function begin(search) {
  $('errors').replaceChildren();
  if (!$('from').value || !$('to').value) return showError('Choose both a start and an end date.');
  const from = midnight($('from').value), to = midnight($('to').value, 1);
  if (from >= to) return showError('The start date is after the end date.');
  $('tools').hidden = true; $('more').hidden = true;
  $('narrow').hidden = $('byThread').hidden = !!search;
  $('pretty').replaceChildren(); $('raw').textContent = '';
  queue = []; found = null;
  result = {
    exportedAt: new Date().toISOString(), account: me.email, search,
    from: from.toISOString(), toExclusive: to.toISOString(), complete: true, spaces: [],
  };
  return true;
}
function busy(on) {
  controller = on ? new AbortController() : null;
  $('stop').hidden = !on;
  drawPicked();
  return controller?.signal;
}
function learnFrom(m) {
  learn(m.sender);
  for (const a of m.annotations || []) {
    const u = a.userMention?.user;
    learn(u);
    if (u && !names.has(u.name) && a.length) {
      const t = (m.text || '').substr(a.startIndex || 0, a.length);
      if (t.startsWith('@')) names.set(u.name, t.slice(1));
    }
  }
}

async function fetchAll() {
  if (!begin()) return;
  const from = new Date(result.from);
  const signal = busy(true);
  let total = 0;
  const chosen = spaces.filter(s => picked.has(s.name));
  for (const [i, s] of chosen.entries()) {
    const entry = { name: s.name, displayName: label(s), spaceType: s.spaceType, complete: false, messages: [] };
    result.spaces.push(entry);
    try {
      let pageToken = '';
      do {
        $('status').textContent = `Getting ${label(s)} (${i + 1} of ${chosen.length}), ${total.toLocaleString()} messages so far…`;
        const r = await get('/api/messages', {
          space: s.name, from: result.from, to: result.toExclusive,
          deleted: $('deleted').checked ? 1 : 0, ...(pageToken && { pageToken }),
        }, signal);
        const page = (r.messages || []).filter(m => new Date(m.createTime) >= from);
        for (const m of page) {
          entry.messages.push(m);
          learnFrom(m);
        }
        total += page.length;
        pageToken = r.nextPageToken;
      } while (pageToken);
      entry.complete = true;
    } catch (e) {
      result.complete = false;
      if (signal.aborted) break;
      entry.error = e.message;
      showError(`${label(s)}: ${e.message}`);
      if (e.status === 401) break;
    }
  }
  const stopped = signal.aborted;
  busy(false);
  $('tools').hidden = false;
  result.note = stopped ? 'Stopped before everything was fetched.' : result.complete ? undefined : 'Some messages could not be fetched.';
  draw();
}

/* ---------- searching (done by Google) ---------- */
const SKIPPED = 'Google\'s search leaves out muted conversations, messages posted by apps and blocked people. To check those, select the conversation, choose Get messages, then filter.';
function startSearch() {
  const q = $('query').value.trim();
  if (controller || !q) return;
  if (!begin(q)) return;
  const terms = [...q.replace(/[\u201c\u201d]/g, '"').replace(/\\/g, ' ').matchAll(/"([^"]+)"|[^\s"]+/g)].map(m => (m[1] ?? m[0]).trim()).filter(Boolean);
  found = { q, terms, spaces: [...picked], count: 0, next: '', day: '' };
  view = 'pretty';
  $('out').scrollTop = 0;
  return searchMore();
}
async function searchMore() {
  const signal = busy(true), target = found.count + 25;
  $('more').hidden = true;
  $('status').textContent = 'Searching…';
  let failed = false;
  try {
    // A page can hold few matches or none, so keep going until there is something worth showing.
    do {
      const r = await post('/api/search', {
        text: found.q, from: result.from, to: result.toExclusive, spaces: found.spaces, pageToken: found.next,
      }, signal);
      found.next = r.nextPageToken || null;
      addMatches(r.messages);
    } while (found.next && found.count < target);
  } catch (e) {
    failed = true;
    if (!signal.aborted) showError(`Search: ${e.message}`);
  }
  busy(false);
  const all = found.next === null;
  result.complete = all;
  result.spaces.forEach(s => { s.complete = all; });
  result.note = all ? undefined : 'Only the matches loaded so far are included.';
  $('tools').hidden = !found.count;
  const n = found.count.toLocaleString();
  $('status').textContent = found.count ? `${n} match${found.count === 1 ? '' : 'es'}${all ? '' : ' so far'}, newest first. ${SKIPPED}`
    : failed ? 'The search did not finish.' : `No matches. ${SKIPPED}`;
  drawView();
}
function addMatches(messages) {
  messages.forEach(learnFrom);
  for (const m of messages) {
    const name = m.name.split('/messages/')[0], s = spaces.find(x => x.name === name) || { name };
    let entry = result.spaces.find(x => x.name === name);
    if (!entry) result.spaces.push(entry = { name, displayName: label(s), spaceType: s.spaceType, complete: false, messages: [] });
    entry.messages.push(m);
    found.count++;
    const day = dayOf(m.createTime);
    if (day !== found.day) { found.day = day; $('pretty').append(el('h3', 'day', day)); }
    const n = resultNode(m, false, day, found.terms);
    n.querySelector('.when').before(el('span', 'when', `in ${entry.displayName}`));
    $('pretty').append(n);
  }
}

/* ---------- readable view ---------- */
const who = u => names.get(u?.name) || u?.displayName || (u?.type === 'BOT' ? 'App' : u?.name ? `Unknown (${u.name.replace('users/', '')})` : 'Unknown');
function link(url, text) {
  const a = el('a', '', text);
  a.href = url; a.target = '_blank'; a.rel = 'noopener noreferrer';
  return a;
}
const TOKEN = /```([\s\S]+?)```|`([^`\n]+)`|<(https?:[^|>\s]+)(?:\|([^>]*))?>|<(users\/[^>]+)>|(https?:\/\/[^\s<>]+)|(?<![\w*])\*(\S(?:[^*\n]*\S)?)\*(?![\w*])|(?<![\w_])_(\S(?:[^_\n]*\S)?)_(?![\w_])|(?<![\w~])~(\S(?:[^~\n]*\S)?)~(?![\w~])/g;
function format(text) {
  const out = [];
  let at = 0;
  for (const m of text.matchAll(TOKEN)) {
    if (m.index > at) out.push(text.slice(at, m.index));
    at = m.index + m[0].length;
    if (m[1]) out.push(el('pre', '', m[1].replace(/^\n|\n$/g, '')));
    else if (m[2]) out.push(el('code', '', m[2]));
    else if (m[3]) out.push(link(m[3], m[4] || m[3]));
    else if (m[5]) out.push(el('b', '', '@' + (m[5] === 'users/all' ? 'all' : who({ name: m[5] }))));
    else if (m[6]) {
      const tail = m[6].match(/[.,;:!?)\]}'"]*$/)[0], url = m[6].slice(0, m[6].length - tail.length);
      out.push(link(url, url), tail);
    }
    else if (m[7]) out.push(el('b', '', ...format(m[7])));
    else if (m[8]) out.push(el('i', '', ...format(m[8])));
    else out.push(el('s', '', ...format(m[9])));
  }
  out.push(text.slice(at));
  return out;
}
// Apps often post cards instead of text; collect the words shown on them.
function cardText(m) {
  const found = [], seen = new Set(['title', 'subtitle', 'header', 'topLabel', 'text', 'content', 'bottomLabel']);
  const walk = o => {
    if (Array.isArray(o)) return o.forEach(walk);
    if (!o || typeof o !== 'object') return;
    for (const [k, v] of Object.entries(o)) {
      if (typeof v === 'string') { if (seen.has(k) && v.trim()) found.push(new DOMParser().parseFromString(v.replace(/<br\s*\/?>/gi, '\n'), 'text/html').body.textContent); }
      else walk(v);
    }
  };
  walk(m.cardsV2 || m.cards);
  return found.join('\n');
}
// Some apps post Windows line endings, which Google can return as a literal &#13;.
const bodyOf = m => [(m.formattedText || m.text || '').replace(/\r|&#13;/g, ''), cardText(m)].filter(Boolean).join('\n');
const searchable = m => `${who(m.sender)}\n${m.text || ''}\n${cardText(m)}\n${(m.attachment || []).map(a => a.contentName).join(' ')}`.toLowerCase();
const dayOf = t => new Date(t).toLocaleDateString(undefined, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });

function messageNode(m, reply, day) {
  const time = new Date(m.createTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const ownDay = dayOf(m.createTime);
  let when = ownDay === day ? time : `${new Date(m.createTime).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}, ${time}`;
  if (!reply && m.threadReply) when += ' · reply';
  if (m.lastUpdateTime && !m.deleteTime) when += ' · edited';
  const n = el('div', 'msg' + (reply ? ' reply' : ''), el('span', 'who', who(m.sender)), el('span', 'when', when));
  const body = bodyOf(m);
  if (m.deleteTime || m.deletionMetadata) n.append(el('div', 'extra', 'Message deleted'));
  else if (body) n.append(el('div', 'text', ...format(body)));
  for (const a of m.attachment || []) n.append(el('div', 'extra file', `Attachment: ${a.contentName || a.contentType || 'file'}`));
  if (m.attachedGifs?.length) n.append(el('div', 'extra', 'GIF'));
  const reacts = (m.emojiReactionSummaries || []).map(r => `${r.emoji?.unicode || r.emoji?.customEmoji?.emojiName || 'custom emoji'} ${r.reactionCount || ''}`.trim());
  if (reacts.length) n.append(el('div', 'extra', reacts.join('   ')));
  return n;
}
// Mark every match, including ones that run across bold text or links.
function highlight(root, terms) {
  const nodes = [], walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) nodes.push(walker.currentNode);
  const all = nodes.map(n => n.data).join('');
  const hits = [...all.matchAll(new RegExp(terms.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'gi'))]
    .map(m => [m.index, m.index + m[0].length]).reverse();
  let start = all.length;
  for (const n of nodes.reverse()) { // work backwards so earlier positions stay valid
    const end = start;
    start -= n.data.length;
    for (const [a, b] of hits) {
      const from = Math.max(a, start) - start, to = Math.min(b, end) - start;
      if (from >= to) continue;
      const hit = n.splitText(from), mark = el('mark');
      hit.splitText(to - from);
      hit.replaceWith(mark);
      mark.append(hit);
    }
  }
}
function resultNode(m, reply, day, terms) {
  const n = messageNode(m, reply, day);
  if (terms) n.querySelectorAll('.who, .text, .file').forEach(part => highlight(part, terms));
  return n;
}
function buildQueue() {
  const q = $('textSearch').value.trim().toLowerCase();
  queue = [];
  let hits = 0;
  for (const s of result.spaces) {
    const list = q ? s.messages.filter(m => searchable(m).includes(q)) : s.messages;
    hits += list.length;
    if (q && !list.length) continue;
    queue.push(() => el('h2', 'space', s.displayName));
    if (!list.length) queue.push(() => el('p', 'dim', s.complete ? 'No messages in this period.' : 'No messages were fetched.'));
    let groups = list.map(m => [m]);
    if ($('threads').checked) {
      const byThread = new Map();
      for (const m of list) {
        const key = m.thread?.name || m.name;
        byThread.has(key) ? byThread.get(key).push(m) : byThread.set(key, [m]);
      }
      groups = [...byThread.values()];
    }
    let day = '';
    for (const g of groups) {
      const d = dayOf(g[0].createTime);
      if (d !== day) { day = d; queue.push(() => el('h3', 'day', d)); }
      g.forEach((m, i) => queue.push(() => resultNode(m, i > 0, d, q && [q])));
    }
  }
  return { hits, q };
}
function showMore() {
  $('pretty').append(...queue.splice(0, 400).map(f => f()));
  drawMore();
}
function drawMore() {
  $('more').textContent = found ? 'Load more matches' : 'Show more';
  $('more').hidden = view !== 'pretty' || !!controller || !(found ? found.next !== null : queue.length);
}
const rawText = () => JSON.stringify(result, null, 2);
function draw() {
  if (!result) return;
  const total = result.spaces.reduce((n, s) => n + s.messages.length, 0);
  $('pretty').replaceChildren();
  const { hits, q } = buildQueue();
  $('status').textContent = `${q ? `${hits.toLocaleString()} of ` : ''}${total.toLocaleString()} message${total === 1 ? '' : 's'}${q ? ' match' : ''}.${result.note ? ' ' + result.note : ''}`;
  $('hits').textContent = !q ? '' : hits ? `${hits.toLocaleString()} of ${total.toLocaleString()} messages` : 'No matches';
  showMore();
  drawView();
}
function drawView() {
  const raw = view === 'raw';
  $('vRaw').setAttribute('aria-pressed', raw); $('vPretty').setAttribute('aria-pressed', !raw);
  $('raw').hidden = !raw; $('pretty').hidden = raw; drawMore();
  if (raw) {
    const t = rawText(), max = 300000;
    $('raw').textContent = t.length > max ? t.slice(0, max) + '\n\n… Preview cut here. Copy and Download include everything.' : t;
  }
}

/* ---------- wiring ---------- */
$('spaceSearch').oninput = $('kind').onchange = drawSpaces;
$('all').onclick = () => { shown().forEach(s => picked.add(s.name)); drawSpaces(); drawPicked(); };
$('none').onclick = () => { picked.clear(); drawSpaces(); drawPicked(); };
$('preset').onchange = e => {
  if (e.target.value === '') return;
  const now = new Date();
  $('to').value = localDate(now);
  $('from').value = localDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() - e.target.value));
};
$('from').oninput = $('to').oninput = () => { $('preset').value = ''; };
$('get').onclick = fetchAll;
$('stop').onclick = () => controller?.abort();
$('more').onclick = () => (found ? searchMore() : showMore());
$('find').onsubmit = e => { e.preventDefault(); startSearch(); };
$('threads').onchange = draw;
let typing;
$('textSearch').oninput = () => { clearTimeout(typing); typing = setTimeout(() => { view = 'pretty'; $('out').scrollTop = 0; draw(); }, 200); };
$('vPretty').onclick = () => { view = 'pretty'; drawView(); };
$('vRaw').onclick = () => { view = 'raw'; drawView(); };
$('copy').onclick = async () => {
  let ok = true;
  try { await navigator.clipboard.writeText(rawText()); } catch { ok = false; }
  $('copy').textContent = ok ? 'Copied' : 'Copy failed, use Download';
  setTimeout(() => { $('copy').textContent = 'Copy raw JSON'; }, 2000);
};
$('download').onclick = () => {
  const a = el('a');
  a.href = URL.createObjectURL(new Blob([rawText()], { type: 'application/json' }));
  const one = result.search ? 'google-chat-search' : result.spaces.length === 1 ? result.spaces[0].displayName.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 60) : '';
  const last = new Date(new Date(result.toExclusive).getTime() - 1);
  a.download = `${one || 'google-chat'}_${localDate(new Date(result.from))}_to_${localDate(last)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
};
$('logout').onclick = async () => { await fetch('/api/logout', { method: 'POST' }); location.href = '/'; };

(async () => {
  me = await get('/api/me');
  const error = new URLSearchParams(location.search).get('error');
  if (error) { $('startError').textContent = error; $('startError').hidden = false; history.replaceState(null, '', '/'); }
  if (!me.signedIn) {
    $('start').hidden = false;
    $(me.configured ? 'needLogin' : 'needConfig').hidden = false;
    $('redirect').textContent = me.redirect;
    return;
  }
  $('app').hidden = false; $('logout').hidden = false; $('email').textContent = me.email || '';
  $('preset').value = '29'; $('preset').onchange({ target: $('preset') });
  $('spaces').textContent = 'Loading conversations…';
  try {
    spaces = (await get('/api/spaces')).spaces.sort((a, b) => (b.lastActiveTime || '').localeCompare(a.lastActiveTime || ''));
    drawSpaces();
    nameDirectMessages();
  } catch (e) { $('spaces').textContent = ''; showError(`Could not load your conversations: ${e.message}`); }
})();
