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
