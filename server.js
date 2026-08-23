/**
 * The Table — Compact MVP for founder testing
 * Core loop: Join → Post → AI Review → Publish → Matches → Opt-in → Chat → Mark Met
 */
const http = require('http');
const crypto = require('crypto');
const { URL } = require('url');
const qs = require('querystring');

const PORT = process.env.PORT || 3000;
const SECRET = 'table-mvp-secret';

// In-memory store (re-seeds on restart — fine for founder testing)
let users = [];
let posts = [];
let matches = [];
let connections = [];
let messages = [];
let lightEvents = [];

const resources = [
  { id: 'r1', name: 'Westmoreland County Food Bank', contact: '1-800-462-2080', categories: ['food'] },
  { id: 'r2', name: 'Fresh Food Shuttle (Wesley)', contact: 'Wesley Family Services / NKDP', categories: ['transportation', 'grocery'] },
  { id: 'r3', name: 'PA 211', contact: 'Dial 211', categories: ['navigation', 'referral'] },
  { id: 'r4', name: 'LIHEAP / Energy Assistance', contact: 'compass.state.pa.us', categories: ['utility', 'energy'] },
  { id: 'r5', name: 'Allegheny Valley Association of Churches', contact: '724-226-0606', categories: ['emergency', 'utility'] },
];

function uid() { return crypto.randomBytes(6).toString('hex'); }
function hash(pw) { return crypto.createHash('sha256').update(pw + SECRET).digest('hex'); }
function now() { return new Date().toISOString(); }
function esc(s) { return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }

function seed() {
  if (users.length) return;
  const u = (name, email, loc, skills) => {
    const id = uid();
    users.push({ id, name, email, passwordHash: hash('demo1234'), location: loc, skills: skills || '', sessionId: null });
    return id;
  };
  const maria = u('Maria', 'maria@demo.table', 'Parnassus');
  const james = u('James', 'james@demo.table', 'New Kensington', 'carpentry');
  const denise = u('Denise', 'denise@demo.table', 'Lower Burrell', 'lumber');
  const robert = u('Robert', 'robert@demo.table', 'Downtown NK');
  const aisha = u('Aisha', 'aisha@demo.table', 'New Kensington', 'grocery runs');
  const p = (authorId, type, body, loc, cat, safety) => {
    posts.push({ id: uid(), authorId, type, body, location: loc, urgency: 'this_week', category: cat, safety, status: 'open', createdAt: now() });
  };
  p(maria, 'need', 'The steps on my front porch are rotting and getting dangerous. Looking for basic carpentry help or spare lumber. Parnassus area.', 'Parnassus', 'Home Repair', 'allowed');
  p(james, 'offer', 'I have carpentry experience and free weekends. Glad to help with small projects around New Kensington.', 'New Kensington', 'Home Repair', 'allowed');
  p(denise, 'offer', 'Leftover pressure-treated boards from a deck project. Happy to share.', 'Lower Burrell', 'Home Repair', 'allowed');
  p(robert, 'need', 'I need a ride to the grocery store this week. Can help with gas money. Near downtown New Kensington.', 'Downtown NK', 'Transportation / Ride', 'higher-risk');
  p(aisha, 'offer', 'I go to Aldi and Walmart a couple times a week. Happy to give a neighbor a lift.', 'New Kensington', 'Transportation / Ride', 'higher-risk');
  p(maria, 'need', 'I just got a shutoff notice for my electric. Lost hours at work. Looking for guidance on where to start.', 'Parnassus', 'Utility assistance', 'restricted');
  console.log('Demo data seeded');
}
seed();

function cookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach(p => {
    const [k, ...v] = p.trim().split('=');
    if (k) out[k] = decodeURIComponent(v.join('='));
  });
  return out;
}
function getUser(req) {
  const sid = cookies(req).session;
  return sid ? users.find(u => u.sessionId === sid) : null;
}
function setSession(res, user) {
  const sid = uid() + uid();
  user.sessionId = sid;
  res.setHeader('Set-Cookie', `session=${sid}; Path=/; HttpOnly; SameSite=Lax`);
}
function clearSession(res) {
  res.setHeader('Set-Cookie', 'session=; Path=/; Max-Age=0');
}
function redirect(res, to) { res.writeHead(302, { Location: to }); res.end(); }
function parseBody(req) {
  return new Promise(resolve => {
    let d = '';
    req.on('data', c => d += c);
    req.on('end', () => { try { resolve(qs.parse(d)); } catch { resolve({}); } });
  });
}

function analyze(text, type) {
  const t = (text || '').toLowerCase();
  const r = { category: 'General practical help', safety: 'allowed', note: null, block: false, resources: [] };
  if (/\b(kill myself|suicide|overdose|911|being attacked)\b/.test(t)) {
    r.safety = 'emergency'; r.note = 'This is not an emergency service. Call 911 or a crisis line now.'; r.block = true; return r;
  }
  if (/\b(babysit|childcare|watch my (kid|child)|minor)\b/.test(t)) {
    r.safety = 'restricted'; r.category = 'Children / Minors'; r.note = 'Requests involving children need extra care. We prefer trusted local organizations.';
  }
  if (/\b(cash|loan|venmo|cashapp|send money)\b/.test(t) && !/gas money/.test(t)) {
    r.safety = 'restricted'; r.category = 'Money'; r.note = 'Direct money requests are restricted. Local assistance programs are better fits.';
    r.resources = resources.filter(x => x.categories.some(c => /emergency|utility|navigation/.test(c)));
  }
  if (/\b(shutoff|utility|electric bill|gas bill|past due)\b/.test(t)) {
    r.category = 'Utility assistance'; r.safety = 'restricted';
    r.note = 'Utility help is best handled by established programs.';
    r.resources = resources.filter(x => x.categories.some(c => /utility|energy|emergency|navigation/.test(c)));
  }
  if (/\b(ride|lift|drive me|grocery store|to the store)\b/.test(t)) {
    r.category = 'Transportation / Ride'; r.safety = 'higher-risk';
    r.note = 'Rides need extra care. Share only approximate meeting points.';
    r.resources = resources.filter(x => x.categories.some(c => /transport|grocery/.test(c)));
  }
  if (/\b(porch|steps|repair|carpentry|lumber|fix)\b/.test(t)) {
    r.category = 'Home Repair';
  }
  return r;
}

function findMatches(post) {
  const out = [];
  const others = posts.filter(p => p.id !== post.id && p.status === 'open' && p.type !== post.type && p.authorId !== post.authorId);
  for (const c of others) {
    let score = 0;
    if (post.category && post.category === c.category) score += 3;
    const words = (post.body || '').toLowerCase().split(/\W+/).filter(w => w.length > 3);
    words.forEach(w => { if ((c.body || '').toLowerCase().includes(w)) score++; });
    if (score >= 1) {
      out.push({
        id: uid(),
        needId: post.type === 'need' ? post.id : c.id,
        offerId: post.type === 'offer' ? post.id : c.id,
        resourceId: null,
        reason: `Possible fit around ${post.category || 'practical help'}`,
        status: 'suggested'
      });
    }
  }
  const a =
  if (!user && path !== '/our-light') return redirect(res, '/login');

  if (path === '/home') {
    const needs = posts.filter(p => p.type === 'need' && p.status === 'open').slice(-15).reverse();
    const offers = posts.filter(p => p.type === 'offer' && p.status === 'open').slice(-15).reverse();
    const card = p => {
      const a = users.find(u => u.id === p.authorId);
      return `<a href="/post/${p.id}" class="block border rounded-xl p-4 bg-white mb-3 hover:border-amber-300">
<div class="text-xs uppercase font-medium ${p.type==='need'?'text-sky-700':'text-emerald-700'}">${p.type}</div>
<p class="mt-1 text-sm">${esc(p.body.slice(0,140))}${p.body.length>140?'…':''}</p>
<p class="mt-2 text-xs text-stone-500">${esc(a?.name||'Neighbor')} · ${esc(p.location||'')}</p></a>`;
    };
    return html(res, `<div class="flex justify-between items-center mb-6">
<div><h1 class="text-xl font-semibold">Hi, ${esc(user.name)}</h1>
<p class="text-sm text-stone-500">${esc(user.location)}</p></div>
<div class="flex gap-2"><a href="/post/new" class="bg-amber-700 text-white px-4 py-2 rounded-lg text-sm">+ Post</a>
<a href="/logout" class="text-sm text-stone-500 py-2">Log out</a></div></div>
<h2 class="font-medium mb-2">Needs near me</h2>
${needs.map(card).join('') || '<p class="text-sm text-stone-500 mb-6">No open needs yet.</p>'}
<h2 class="font-medium mb-2 mt-6">Offers near me</h2>
${offers.map(card).join('') || '<p class="text-sm text-stone-500">No open offers yet.</p>'}`);
  }

  if (path === '/post/new' && method === 'GET') {
    return html(res, `<h1 class="text-xl font-semibold mb-6">What would you like to post?</h1>
<div class="grid gap-4">
<a href="/post/new/need" class="border-2 rounded-xl p-6 text-center hover:border-sky-400">
<div class="font-medium">I Need Something</div>
<p class="text-sm text-stone-500 mt-1">Ask for help, a ride, materials, or support</p></a>
<a href="/post/new/offer" class="border-2 rounded-xl p-6 text-center hover:border-emerald-400">
<div class="font-medium">I Can Offer Something</div>
<p class="text-sm text-stone-500 mt-1">Share skills, materials, time, or resources</p></a>
</div>`);
  }

  if ((path === '/post/new/need' || path === '/post/new/offer') && method === 'GET') {
    const type = path.endsWith('need') ? 'need' : 'offer';
    return html(res, `<h1 class="text-xl font-semibold mb-4">${type==='need'?'What do you need?':'What can you offer?'}</h1>
<form method="POST" action="/post/new/${type}" class="space-y-3">
<textarea name="body" required rows="5" class="w-full border rounded-lg px-3 py-2" placeholder="Describe it in everyday language…"></textarea>
<label class="block text-sm">Urgency
<select name="urgency" class="w-full border rounded-lg px-3 py-2 mt-1">
<option value="whenever">Whenever</option>
<option value="this_week">This week</option>
<option value="soon">Soon</option>
</select></label>
<button class="bg-amber-700 text-white px-5 py-2.5 rounded-lg">Continue to Review</button>
</form>`);
  }

  if ((path === '/post/new/need' || path === '/post/new/offer') && method === 'POST') {
    const type = path.endsWith('need') ? 'need' : 'offer';
    const b = await parseBody(req);
    const a = analyze(b.body, type);
    if (a.block) {
      return html(res, `<div class="border border-red-200 bg-red-50 rounded-xl p-5">
<h1 class="font-semibold text-red-800 mb-2">We can't publish this on The Table</h1>
<p class="text-sm">${esc(a.note)}</p>
<p class="text-sm mt-3">If you or someone else is in immediate danger, call <strong>911</strong>.</p>
<a href="/home" class="inline-block mt-4 text-amber-800">← Home</a></div>`);
    }
    const draftId = uid();
    posts.push({ id: draftId, authorId: user.id, type, body: b.body, location: user.location, urgency: b.urgency || 'whenever', category: a.category, safety: a.safety, safetyNote: a.note, status: 'draft', createdAt: now() });
    const resHtml = (a.resources || []).map(r => `<li class="text-sm"><strong>${esc(r.name)}</strong> — ${esc(r.contact)}</li>`).join('');
    return html(res, `<h1 class="text-xl font-semibold mb-4">Review before publishing</h1>
<div class="border rounded-xl p-4 bg-white mb-4">
<p class="text-xs uppercase text-stone-500 mb-1">Category</p>
<p class="font-medium mb-3">${esc(a.category)}</p>
<p class="text-sm whitespace-pre-wrap">${esc(b.body)}</p>
${a.note ? `<p class="mt-3 text-sm text-amber-900 bg-amber-50 border border-amber-200 rounded-lg p-3">${esc(a.note)}</p>` : ''}
${resHtml ? `<div class="mt-3"><p class="text-sm font-medium">Suggested local resources</p><ul class="mt-1 space-y-1 list-disc pl-5">${resHtml}</ul></div>` : ''}
</div>
<form method="POST" action="/post/${draftId}/publish">
<button class="bg-amber-700 text-white px-5 py-2.5 rounded-lg">Publish</button>
<a href="/home" class="ml-3 text-sm text-stone-500">Cancel</a>
</form>`);
  }

  if (path.match(/^\/post\/[a-f0-9]+\/publish$/) && method === 'POST') {
    const id = path.split('/')[2];
    const post = posts.find(p => p.id === id && p.authorId === user.id);
    if (!post) return redirect(res, '/home');
    post.status = 'open';
    const sugg = findMatches(post);
    matches.push(...sugg);
    return redirect(res, '/post/' + id);
  }

  if (path.match(/^\/post\/[a-f0-9]+$/) && method === 'GET') {
    const id = path.split('/')[2];
    const post = posts.find(p => p.id === id);
    if (!post) return html(res, '<p>Post not found.</p>', 404);
    const author = users.find(u => u.id === post.authorId);
    const sugg = matches.filter(m => m.needId === post.id || m.offerId === post.id);
    const isOwner = user && user.id === post.authorId;
    let matchHtml = '';
    if (sugg.length) {
      matchHtml = '<h2 class="font-medium mt-6 mb-2">Possible matches</h2>' + sugg.map(m => {
        if (m.resourceId) {
          const r = resources.find(x => x.id === m.resourceId);
          return `<div class="border rounded-xl p-3 mb-2 bg-white"><p class="font-medium text-sm">${esc(r?.name)}</p><p class="text-xs text-stone-500">${esc(m.reason)}</p><p class="text-xs mt-1">${esc(r?.contact)}</p></div>`;
        }
        const otherPost = posts.find(p => p.id === (post.type === 'need' ? m.offerId : m.needId));
        const otherUser = users.find(u => u.id === otherPost?.authorId);
        const conn = connections.find(c => c.needId === m.needId && c.offerId === m.offerId);
        let action = '';
        if (isOwner || (user && otherPost && user.id === otherPost.authorId)) {
          if (!conn) {
            action = `<form method="POST" action="/connect" class="mt-2"><input type="hidden" name="needId" value="${m.needId}"/><input type="hidden" name="offerId" value="${m.offerId}"/><button class="text-sm bg-amber-700 text-white px-3 py-1.5 rounded-lg">I'm interested</button></form>`;
          } else if (conn.status === 'pending') {
            const waiting = conn.interested.includes(user.id) && conn.interested.length < 2;
            action = waiting
              ? '<p class="text-xs text-stone-500 mt-2">Waiting for the other person…</p>'
              : `<form method="POST" action="/connect/confirm" class="mt-2"><input type="hidden" name="connId" value="${conn.id}"/><button class="text-sm bg-emerald-700 text-white px-3 py-1.5 rounded-lg">Confirm connection</button></form>`;
          } else if (conn.status === 'active') {
            action = `<a href="/chat/${conn.id}" class="inline-block mt-2 text-sm text-amber-800 underline">Open conversation</a>`;
          }
        }
        return `<div class="border rounded-xl p-3 mb-2 bg-white">
<p class="text-sm">${esc(otherUser?.name || 'Neighbor')}: ${esc((otherPost?.body || '').slice(0,100))}…</p>
<p class="text-xs text-stone-500 mt-1">${esc(m.reason)}</p>${action}</div>`;
      }).join('');
    }
    let ownerActions = '';
    if (isOwner && post.status === 'open') {
      ownerActions = `<form method="POST" action="/post/${post.id}/met" class="mt-6"><button class="bg-amber-600 text-white px-5 py-2.5 rounded-lg">Mark as Met</button></form>`;
    }
    if (post.status === 'met') {
      ownerActions = `<div class="mt-6 p-4 rounded-xl bg-amber-50 border border-amber-200 text-center">
<p class="text-amber-900 font-medium">A need was met. A little more light in New Kensington.</p></div>`;
    }
    return html(res, `<div class="text-xs uppercase font-medium ${post.type==='need'?'text-sky-700':'text-emerald-700'}">${post.type} · ${esc(post.category||'')}</div>
<p class="mt-2 whitespace-pre-wrap">${esc(post.body)}</p>
<p class="mt-3 text-sm text-stone-500">${esc(author?.name)} · ${esc(post.location)} · ${esc(post.urgency||'')}</p>
${post.safetyNote ? `<p class="mt-3 text-sm bg-amber-50 border border-amber-200 rounded-lg p-3">${esc(post.safetyNote)}</p>` : ''}
${matchHtml}${ownerActions}
<a href="/home" class="inline-block mt-6 text-sm text-amber-800">← Home</a>`);
  }

  if (path.match(/^\/post\/[a-f0-9]+\/met$/) && method === 'POST') {
    const id = path.split('/')[2];
    const post = posts.find(p => p.id === id && p.authorId === user.id);
    if (post) {
      post.status = 'met';
      lightEvents.push({ id: uid(), postId: post.id, at: now() });
    }
    return redirect(res, '/post/' + id);
  }

  if (path === '/connect' && method === 'POST') {
    const b = await parseBody(req);
    let conn = connections.find(c => c.needId === b.needId && c.offerId === b.offerId);
    if (!conn) {
      conn = { id: uid(), needId: b.needId, offerId: b.offerId, interested: [user.id], status: 'pending', createdAt: now() };
      connections.push(conn);
    } else if (!conn.interested.includes(user.id)) {
      conn.interested.push(user.id);
      if (conn.interested.length >= 2) conn.status = 'active';
    }
    const back = posts.find(p => p.id === b.needId || p.id === b.offerId);
    return redirect(res, '/post/' + (back?.id || ''));
  }

  if (path === '/connect/confirm' && method === 'POST') {
    const b = await parseBody(req);
    const conn = connections.find(c => c.id === b.connId);
    if (conn && !conn.interested.includes(user.id)) conn.interested.push(user.id);
    if (conn && conn.interested.length >= 2) conn.status = 'active';
    return redirect(res, conn ? '/chat/' + conn.id : '/home');
  }

  if (path.match(/^\/chat\/[a-f0-9]+$/) && method === 'GET') {
    const id = path.split('/')[2];
    const conn = connections.find(c => c.id === id && c.status === 'active');
    if (!conn) return html(res, '<p>Conversation not found or not yet connected.</p><a href="/home">Home</a>');
    const thread = messages.filter(m => m.connId === id);
    const msgs = thread.map(m => {
      const who = users.find(u => u.id === m.fromId);
      const mine = m.fromId === user.id;
      return `<div class="mb-2 ${mine?'text-right':''}"><span class="inline-block rounded-lg px-3 py-2 text-sm ${mine?'bg-amber-100':'bg-stone-200'}">${esc(m.body)}</span>
<div class="text-xs text-stone-400 mt-0.5">${esc(who?.name||'')}</div></div>`;
    }).join('');
    return html(res, `<h1 class="text-lg font-semibold mb-4">Private conversation</h1>
<div class="border rounded-xl p-4 bg-white min-h-[200px] mb-4">${msgs || '<p class="text-sm text-stone-400">No messages yet. Say hello.</p>'}</div>
<form method="POST" action="/chat/${id}" class="flex gap-2">
<input name="body" required class="flex-1 border rounded-lg px-3 py-2" placeholder="Write a message…"/>
<button class="bg-amber-700 text-white px-4 py-2 rounded-lg">Send</button>
</form>
<a href="/home" class="inline-block mt-4 text-sm text-amber-800">← Home</a>`);
  }
  if (path.match(/^\/chat\/[a-f0-9]+$/) && method === 'POST') {
    const id = path.split('/')[2];
    const conn = connections.find(c => c.id === id && c.status === 'active');
    if (!conn) return redirect(res, '/home');
    const b = await parseBody(req);
    if (b.body) messages.push({ id: uid(), connId: id, fromId: user.id, body: b.body.trim(), at: now() });
    return redirect(res, '/chat/' + id);
  }

  if (path === '/our-light') {
    const met = posts.filter(p => p.status === 'met').length;
    const openNeeds = posts.filter(p => p.type === 'need' && p.status === 'open').length;
    const openOffers = posts.filter(p => p.type === 'offer' && p.status === 'open').length;
    return html(res, `<h1 class="text-xl font-semibold mb-2">Our Light</h1>
<p class="text-sm text-stone-600 mb-6">A shared picture of neighbors helping neighbors in New Kensington. No rankings — just collective light.</p>
<div class="grid grid-cols-3 gap-3 text-center mb-8">
<div class="border rounded-xl p-4 bg-amber-50"><div class="text-2xl font-semibold text-amber-800">${met}</div><div class="text-xs text-stone-500 mt-1">Needs met</div></div>
<div class="border rounded-xl p-4 bg-white"><div class="text-2xl font-semibold">${openNeeds}</div><div class="text-xs text-stone-500 mt-1">Open needs</div></div>
<div class="border rounded-xl p-4 bg-white"><div class="text-2xl font-semibold">${openOffers}</div><div class="text-xs text-stone-500 mt-1">Open offers</div></div>
</div>
<div class="border rounded-xl p-6 bg-stone-900 text-amber-100 text-center">
<p class="text-sm opacity-80">Stylized map of New Kensington</p>
<p class="mt-3 text-lg">The more we show up for each other,<br/>the more light pushes back the dark.</p>
</div>
<a href="/home" class="inline-block mt-6 text-sm text-amber-800">← Home</a>`);
  }

  html(res, '<p>Not found.</p><a href="/">Home</a>', 404);
}

const server = http.createServer((req, res) => {
  handler(req, res).catch(err => {
    console.error(err);
    res.writeHead(500); res.end('Server error');
  });
});
server.listen(PORT, '0.0.0.0', () => {
  console.log('The Table running on port ' + PORT);
});
