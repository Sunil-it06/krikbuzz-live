const { createHash, randomBytes, scrypt, timingSafeEqual } = require('node:crypto');
const { promisify } = require('node:util');

const derive = promisify(scrypt);
const COOKIE = 'krikbuzz_session';
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const WINDOW_MS = 15 * 60 * 1000;

const sha256 = value => createHash('sha256').update(value).digest('hex');
const fail = (status, error) => ({ status, error });

async function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  return { salt, hash: (await derive(password, salt, 64)).toString('hex') };
}
async function passwordMatches(password, user) {
  const { hash } = await hashPassword(password, user.salt);
  return timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(user.hash, 'hex'));
}
function sessionToken(req) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const [name, value] = part.trim().split('=');
    if (name === COOKIE) return value || null;
  }
  return null;
}
function cookie(req, value, maxAge) {
  const secure = process.env.COOKIE_SECURE === '1' || req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https';
  return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

function createAuth(db) {
  // Failed logins and signups are counted per process.
  const attempts = new Map();
  function recent(key) {
    const list = (attempts.get(key) || []).filter(t => Date.now() - t < WINDOW_MS);
    if (list.length) attempts.set(key, list); else attempts.delete(key);
    return list;
  }
  function record(key) {
    attempts.set(key, [...recent(key), Date.now()]);
    if (attempts.size > 10000) attempts.delete(attempts.keys().next().value);
  }
  const findUser = name => db.prepare('SELECT * FROM users WHERE username=?').get(name);

  function startSession(req, user) {
    const token = randomBytes(32).toString('hex');
    db.prepare('DELETE FROM sessions WHERE expires<=?').run(Date.now());
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(sha256(token), user.id, Date.now() + SESSION_MS);
    return { user: { username: user.username, role: user.role }, cookie: cookie(req, token, SESSION_MS / 1000) };
  }

  return {
    async signup(req, { username, password } = {}) {
      if (typeof username !== 'string' || !/^[A-Za-z0-9_]{3,20}$/.test(username)) return fail(422, 'Username must be 3–20 letters, numbers or underscores');
      if (typeof password !== 'string' || password.length < 8 || password.length > 128) return fail(422, 'Password must be 8–128 characters');
      const key = 'signup:' + req.socket.remoteAddress;
      if (recent(key).length >= 20) return fail(429, 'Too many new accounts. Try again later');
      record(key);
      const { salt, hash } = await hashPassword(password);
      try {
        // The role is fixed here. Nothing in the request can choose it.
        db.prepare("INSERT INTO users(username, salt, hash, role, created) VALUES (?, ?, ?, 'fan', ?)").run(username, salt, hash, new Date().toISOString());
      } catch (error) {
        if ((error.errcode & 0xff) === 19) return fail(409, 'That username is taken');
        throw error;
      }
      return startSession(req, findUser(username));
    },
    async login(req, { username, password } = {}) {
      if (typeof username !== 'string' || typeof password !== 'string' || username.length > 20 || password.length > 128) return fail(401, 'Wrong username or password');
      const key = 'login:' + req.socket.remoteAddress + ':' + username.toLowerCase();
      if (recent(key).length >= 10) return fail(429, 'Too many failed attempts. Try again in 15 minutes');
      const user = findUser(username);
      // Hash even for unknown names so response time does not reveal which exist.
      const ok = await passwordMatches(password, user || { salt: '00', hash: '00'.repeat(64) });
      if (!user || !ok) { record(key); return fail(401, 'Wrong username or password'); }
      attempts.delete(key);
      return startSession(req, user);
    },
    logout(req) {
      const token = sessionToken(req);
      if (token) db.prepare('DELETE FROM sessions WHERE token=?').run(sha256(token));
      return { cookie: cookie(req, '', 0) };
    },
    // The role is read from the database on every request.
    userFor(req) {
      const token = sessionToken(req);
      if (!token) return null;
      return db.prepare('SELECT u.username, u.role FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.expires>?').get(sha256(token), Date.now()) || null;
    },
    // Creates the admin, or takes over the name, using credentials from the environment.
    async ensureAdmin(username, password) {
      if (!username && !password) return;
      if (!/^[A-Za-z0-9_]{3,20}$/.test(username || '') || String(password || '').length < 8 || password.length > 128) {
        throw Error('ADMIN_USERNAME must be 3–20 letters, numbers or underscores and ADMIN_PASSWORD 8–128 characters');
      }
      const user = findUser(username);
      if (user?.role === 'admin' && await passwordMatches(password, user)) return;
      const { salt, hash } = await hashPassword(password);
      db.prepare(`INSERT INTO users(username, salt, hash, role, created) VALUES (?, ?, ?, 'admin', ?)
        ON CONFLICT(username) DO UPDATE SET salt=excluded.salt, hash=excluded.hash, role='admin'`).run(username, salt, hash, new Date().toISOString());
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(findUser(username).id);
    }
  };
}
module.exports = { createAuth };
