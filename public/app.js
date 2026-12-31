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
let running = null, fetched = ''; // the latest search or fetch, and the scope last fetched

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
function begin(search, fromLink) {
  $('errors').replaceChildren();
  if (!$('from').value || !$('to').value) return showError('Choose both a start and an end date.');
  const from = midnight($('from').value), to = midnight($('to').value, 1);
  if (from >= to) return showError('The start date is after the end date.');
  $('tools').hidden = true; $('more').hidden = true;
  $('narrow').hidden = $('byThread').hidden = !!search;
  $('pretty').replaceChildren(); $('raw').textContent = '';
  queue = []; found = null;
  $(search ? 'textSearch' : 'query').value = ''; // only one of the two applies to what is shown
  if (!fromLink) setAddress();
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
  fetched = scope();
  remember();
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
function startSearch(fromLink) {
  const q = $('query').value.trim();
  if (controller || !q) return;
  if (!begin(q, fromLink)) return;
  remember();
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
    $('pretty').append(withThread([m], [n], found.terms));
  }
}

/* ---------- links ---------- */
// A link keeps the criteria after the #, which browsers never send to the server:
//   #q=budget&spaces=AAAA,BBBB&days=30
// Anything a link leaves out stays as it is, so links made here always name everything that matters.
const pack = pairs => pairs.map(([k, v]) => `${k}=${encodeURIComponent(v).replace(/%2C/g, ',').replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())}`).join('&');
const scopePairs = () => [
  ['spaces', [...picked].map(n => n.replace('spaces/', '')).sort().join(',') || 'all'],
  ...($('preset').value !== '' ? [['days', Number($('preset').value) + 1]] : [['from', $('from').value], ['to', $('to').value]]),
];
const deletedPair = () => ['deleted', $('deleted').checked ? 1 : 0];
const scope = () => pack([...scopePairs(), deletedPair()]);
function criteria() {
  const q = $('query').value.trim(), filter = $('textSearch').value.trim();
  if (q) return '#' + pack([['q', q], ...scopePairs()]);
  return '#' + pack([filter ? ['filter', filter] : ['q', ''], ...scopePairs(), deletedPair()]);
}
// Keep the address in step with what is shown, so Back, reload and bookmarks work too.
function setAddress(replace) {
  const to = criteria();
  if (to !== location.hash) history[replace || !location.hash ? 'replaceState' : 'pushState'](null, '', to);
}

// Sets the conversations and dates that are named, and leaves the rest alone.
function applyScope(p) {
  let missing = 0, problem = '';
  if (p.has('spaces')) {
    const wanted = p.get('spaces').split(',').map(x => x.trim().replace(/^spaces\//, '')).filter(x => x && x !== 'all');
    const known = new Set(spaces.map(s => s.name));
    picked.clear();
    for (const id of new Set(wanted)) known.has(`spaces/${id}`) ? picked.add(`spaces/${id}`) : missing++;
    // Searching with nothing selected means everywhere, which is not what this link asked for.
    if (missing && !picked.size) problem = 'You don\'t have access to any of the conversations in this link.';
    drawSpaces();
  }
  if (p.has('from') || p.has('to')) {
    $('preset').value = '';
    for (const k of ['from', 'to']) if (p.has(k)) $(k).value = p.get(k);
  } else if (p.has('days')) {
    const days = Number(p.get('days'));
    if (Number.isInteger(days) && days > 0 && days <= 36500) setDays(days);
    else problem ||= 'The number of days in this link is not valid.';
  }
  if (p.has('deleted')) $('deleted').checked = p.get('deleted') === '1';
  return { missing, problem };
}

// The conversations and dates of the last search are the default next time, also for links that
// don't name them. They stay in this browser, separately for each account, without the search words.
let lost = ''; // set when every remembered conversation is gone, so that we don't search everywhere instead
const defaultsKey = () => `defaults:${me.userId || me.email}`;
function remember() {
  lost = '';
  try { localStorage.setItem(defaultsKey(), scope()); } catch { /* storage is off or full */ }
}
function recall() {
  let saved = null;
  try { saved = localStorage.getItem(defaultsKey()); } catch { /* storage is off */ }
  if (saved && applyScope(new URLSearchParams(saved)).problem) {
    lost = 'The conversations from your last search are no longer available. Choose others, then search.';
    showError(lost);
  }
  drawPicked();
}

let ready = false, opened = 0;
async function openLink() {
  if (!ready) return;
  const p = new URLSearchParams(location.hash.slice(1));
  if (!['q', 'filter', 'spaces', 'days', 'from', 'to', 'deleted'].some(k => p.has(k))) return;
  const turn = ++opened;
  controller?.abort();
  await running; // let the previous search finish stopping before changing anything
  if (turn !== opened) return;

  let { missing, problem } = applyScope(p);
  if (lost && !p.has('spaces')) problem ||= lost;
  if (p.has('filter')) $('textSearch').value = p.get('filter');
  if (p.has('q') || p.has('filter')) $('query').value = (p.get('q') || '').slice(0, 300);
  if (p.has('q') && !p.has('filter')) $('textSearch').value = '';
  drawPicked();

  const q = $('query').value.trim(), filter = $('textSearch').value.trim();
  if (!q && !problem && !missing && result && !result.search && fetched === scope()) { // only the filter changed
    setAddress(true);
    view = 'pretty';
    return draw();
  }
  if (q && !problem) running = startSearch(true);
  else {
    const typed = $('query').value;
    const valid = begin('', true);
    $('query').value = typed;
    result = null;
    if (problem) { $('errors').replaceChildren(); showError(problem); }
    $('status').textContent = problem || !valid ? 'This link could not be opened as it is. Adjust the choices above, then search.'
      : picked.size ? `Link opened. Choose Get messages to load ${picked.size === 1 ? 'the selected conversation' : `the ${picked.size} selected conversations`}${filter ? `, filtered by "${filter}"` : ''}.`
        : 'Link opened. Search for words, or pick conversations and get every message.';
  }
  if (problem) return;
  if (missing) showError(`${missing} conversation${missing === 1 ? '' : 's'} in this link ${missing === 1 ? 'is' : 'are'} not available to you, so ${missing === 1 ? 'it was' : 'they were'} left out.`);
  else if ($('from').value && $('to').value) setAddress(true); // spell out what a partial link left unsaid
}

/* ---------- whole threads ---------- */
// Shows a result with a button that swaps it for the whole thread it belongs to.
function withThread(messages, nodes, terms) {
  const box = el('div', 'result', ...nodes), thread = messages[0].thread?.name;
  if (!thread) return box;
  const matches = new Set(messages.map(m => m.name));
  const button = el('button', 'link expand', 'Show full thread'), info = el('span', 'extra');
  const head = el('div', 'threadbar', button, info), list = el('div', 'thread');
  info.setAttribute('role', 'status');
  button.setAttribute('aria-expanded', 'false');
  list.hidden = true;
  box.append(head, list);
  let loaded = false;
  const toggle = open => {
    nodes.forEach(n => { n.hidden = open; });
    list.hidden = !open;
    info.hidden = !open;
    button.textContent = open ? 'Hide full thread' : 'Show full thread';
    button.setAttribute('aria-expanded', open);
    (open ? list.querySelector('.match') : box)?.scrollIntoView({ block: 'nearest' });
  };
  button.onclick = async () => {
    if (loaded) return toggle(list.hidden);
    button.disabled = true;
    info.className = 'extra';
    info.textContent = 'Loading the thread…';
    try {
      const all = await fetchThread(thread, n => { info.textContent = `Loading the thread, ${n.toLocaleString()} messages so far…`; });
      if (!all.length) throw new Error('Google returned no messages for it.');
      let day = '';
      list.replaceChildren(...all.flatMap((m, i) => {
        const d = dayOf(m.createTime), n = resultNode(m, i > 0, d, terms);
        if (matches.has(m.name)) n.classList.add('match');
        const heading = d === day ? [] : [el('h4', 'day', d)];
        day = d;
        return [...heading, n];
      }));
      const space = spaces.find(s => s.name === thread.split('/threads/')[0]);
      info.textContent = (space ? `in ${label(space)} · ` : '') + (all.length === 1 ? 'the only message in its thread' : `${all.length.toLocaleString()} messages, oldest first`);
      loaded = true;
      toggle(true);
    } catch (e) {
      info.className = 'extra bad';
      info.textContent = `Could not load the thread: ${e.message}`;
    }
    button.disabled = false;
  };
  return box;
}
async function fetchThread(thread, progress) {
  const all = [], deleted = $('deleted').checked ? 1 : 0;
  let pageToken = '';
  do {
    const r = await get('/api/thread', { thread, deleted, ...(pageToken && { pageToken }) });
    all.push(...(r.messages || []));
    pageToken = r.nextPageToken;
    if (pageToken) progress(all.length);
  } while (pageToken);
  all.forEach(learnFrom);
  return all;
}

/* ---------- readable view ---------- */
// Google's API gives an address for a conversation, but not for a message. This follows the shape
// Chat's own message links are known to have, which Google doesn't document: <conversation>/<thread ID>/<message ID>.
function chatUrl(m) {
  const [, space, id] = m.name.match(/^spaces\/([^/]+)\/messages\/(.+)$/) || [];
  if (!space) return '';
  const s = spaces.find(x => x.name === `spaces/${space}`);
  let base = `https://chat.google.com/${s?.spaceType === 'DIRECT_MESSAGE' ? 'dm' : 'room'}/${space}`;
  if (URL.canParse(s?.spaceUri)) {
    const u = new URL(s.spaceUri);
    if (u.origin === 'https://chat.google.com' && u.pathname.endsWith(`/${space}`)) base = u.origin + u.pathname;
  }
  const [first, second] = id.split('.'); // message IDs look like <thread ID>.<message ID>
  const thread = m.thread?.name?.split('/threads/')[1] || first;
  return `${base}/${encodeURIComponent(thread)}/${encodeURIComponent(second || first)}?cls=10`;
}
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
  const body = bodyOf(m), gone = m.deleteTime || m.deletionMetadata, url = !gone && chatUrl(m);
  if (url) {
    const a = link(url, 'Open in Chat ↗');
    a.className = 'open';
    a.title = 'Open this message in Google Chat';
    n.append(a);
  }
  if (gone) n.append(el('div', 'extra', 'Message deleted'));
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
      const node = (m, i) => resultNode(m, i > 0, d, q && [q]);
      // Offer the whole thread when a filter or the dates may have left some of it out.
      if (q || g[0].threadReply) queue.push(() => withThread(g, g.map(node), q && [q]));
      else g.forEach((m, i) => queue.push(() => node(m, i)));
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
$('preset').onchange = () => { if ($('preset').value !== '') setDays(Number($('preset').value) + 1); };
function setDays(days) {
  const value = String(days - 1), now = new Date();
  if (![...$('preset').options].some(o => o.value === value)) $('preset').add(new Option(`Last ${days} days`, value));
  $('preset').value = value;
  $('to').value = localDate(now);
  $('from').value = localDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 1)));
}
$('from').oninput = $('to').oninput = () => { $('preset').value = ''; };
$('get').onclick = () => { running = fetchAll(); };
$('stop').onclick = () => controller?.abort();
$('more').onclick = () => { if (found) running = searchMore(); else showMore(); };
$('find').onsubmit = e => { e.preventDefault(); if (!controller) running = startSearch(); };
let copied;
$('copyLink').onclick = async () => {
  let ok = true;
  try { await navigator.clipboard.writeText(location.origin + '/' + criteria()); } catch { ok = false; setAddress(); }
  if (!ok) return showError('The link could not be copied. It is now in the address bar, so you can copy it from there.');
  const say = (done, text) => { $('copyLink').classList.toggle('done', done); $('copyLink').title = text; $('copyLink').setAttribute('aria-label', text); };
  const text = 'Copy a link to this search';
  say(true, 'Link copied');
  clearTimeout(copied);
  copied = setTimeout(() => say(false, text), 2000);
};
window.onhashchange = openLink;
// Signing in leaves the page, so remember which link was being opened.
$('signIn').onclick = () => { if (location.hash) sessionStorage.setItem('link', location.hash); };
$('threads').onchange = draw;
let typing;
$('textSearch').oninput = () => { clearTimeout(typing); typing = setTimeout(() => { view = 'pretty'; $('out').scrollTop = 0; setAddress(true); draw(); }, 200); };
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
  const link = sessionStorage.getItem('link');
  sessionStorage.removeItem('link');
  if (link && !location.hash) history.replaceState(null, '', link);
  setDays(30);
  $('spaces').textContent = 'Loading conversations…';
  try {
    spaces = (await get('/api/spaces')).spaces.sort((a, b) => (b.lastActiveTime || '').localeCompare(a.lastActiveTime || ''));
    drawSpaces();
    nameDirectMessages();
    recall();
    ready = true;
    openLink();
  } catch (e) { $('spaces').textContent = ''; showError(`Could not load your conversations: ${e.message}`); }
})();
