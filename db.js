// 账号持久化（Supabase Postgres），未配置时退回内存
const URL = process.env.SUPABASE_URL || '';
const KEY = process.env.SUPABASE_SERVICE_KEY || '';

function configured() { return !!(URL && KEY); }
function headers() {
  return {
    apikey: KEY,
    Authorization: 'Bearer ' + KEY,
    'Content-Type': 'application/json',
    Prefer: 'return=representation',
  };
}

async function findByUsername(username) {
  if (!configured()) return null;
  const r = await fetch(URL + '/rest/v1/users?username=eq.' + encodeURIComponent(username) + '&select=id,pass_hash,salt', { headers: headers() });
  if (!r.ok) throw new Error('db find ' + r.status);
  const arr = await r.json();
  return arr[0] || null;
}

async function createUser(username, passHash, salt) {
  if (!configured()) return { ok: true, id: null };
  const r = await fetch(URL + '/rest/v1/users', {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({ username, pass_hash: passHash, salt }),
  });
  if (r.status === 409) return { ok: false, error: 'exists' };
  if (!r.ok) throw new Error('db create ' + r.status);
  const arr = await r.json();
  return { ok: true, id: arr[0] ? arr[0].id : null };
}

async function touchLogin(userId) {
  if (!configured() || !userId) return;
  try {
    await fetch(URL + '/rest/v1/users?id=eq.' + userId, {
      method: 'PATCH',
      headers: headers(),
      body: JSON.stringify({ last_login: new Date().toISOString() }),
    });
  } catch (e) {}
}

module.exports = { configured, findByUsername, createUser, touchLogin };
