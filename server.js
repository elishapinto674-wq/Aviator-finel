require('dotenv').config();

const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { Server } = require('socket.io');
const DB = require('./db.JS');
const app = express();app.use(express.static(__dirname));
app.get('/', (req, res) => {
  res.sendFile(__dirname + '/index.html');
});
const server = http.createServer(app);
const port = Number(process.env.PORT) || 3000;
const clientOrigin = process.env.CLIENT_ORIGIN || `http://localhost:${port}`;
const jwtSecret = process.env.JWT_SECRET;
const adminUsername = process.env.ADMIN_USERNAME || 'admin';
const configuredAdminPassword = process.env.ADMIN_PASSWORD;
const adminPasswordHash = configuredAdminPassword &&
  configuredAdminPassword !== 'badilasha-hii' && configuredAdminPassword.length >= 12
  ? bcrypt.hash(configuredAdminPassword, 12)
  : null;

if (!jwtSecret || jwtSecret.length < 32) {
  throw new Error('Set a unique JWT_SECRET of at least 32 characters in .env');
}

const RULES = Object.freeze({
  MIN_BET: 200,
  MAX_BET: 10_000,
  MAX_WIN: 200_000,
  MAX_MULTI: 50,
  HOUSE_EDGE: 0.06,
  MIN_CASH: 1.05,
  BET_COOLDOWN: 1_000,
  TICK_MS: 100,
  MULTIPLIER_RATE: 0.16,
});

const io = new Server(server, {
  cors: { origin: clientOrigin, methods: ['GET', 'POST'] },
});

let round = (DB.getLastRound.get().round_number || 0) + 1;
let multiplier = 1;
let crashPoint = 1;
let state = 'waiting';
let serverSeed = crypto.randomBytes(32).toString('hex');
let roundStart = 0;
let roundTimer;
let activeBets = new Map();
const lastBetTime = new Map();

function audit(username, action, details, ip) {
  try {
    DB.audit.run(username, action, details, ip || 'unknown');
  } catch (error) {
    console.error('Audit write failed:', error.message);
  }
}

function getCommitment(seed = serverSeed, roundNumber = round) {
  return crypto.createHash('sha256').update(`${seed}:${roundNumber}`).digest('hex');
}

function getCrashPoint(seed = serverSeed, roundNumber = round) {
  const hash = crypto.createHmac('sha256', seed).update(String(roundNumber)).digest('hex');
  const random = parseInt(hash.slice(0, 13), 16) / 2 ** 52;
  const point = Math.min(RULES.MAX_MULTI, (1 - RULES.HOUSE_EDGE) / (1 - random));
  return Math.max(1, Math.floor(point * 100) / 100);
}

function currentMultiplier() {
  return Number((1 + ((Date.now() - roundStart) / 1000) * RULES.MULTIPLIER_RATE).toFixed(2));
}

function startRound() {
  state = 'flying';
  multiplier = 1;
  crashPoint = getCrashPoint();
  roundStart = Date.now();
  activeBets = new Map();
  io.emit('round-start', { round, hash: getCommitment() });

  roundTimer = setInterval(() => {
    multiplier = currentMultiplier();
    if (multiplier >= crashPoint) {
      finishRound();
      return;
    }
    io.emit('tick', { m: multiplier });
  }, RULES.TICK_MS);
}

function finishRound() {
  if (state !== 'flying') return;
  clearInterval(roundTimer);
  multiplier = crashPoint;
  state = 'crashed';

  try {
    DB.settleRoundTx(round, crashPoint, getCommitment(), serverSeed);
  } catch (error) {
    console.error('Could not settle round; stopping game loop:', error.message);
    state = 'error';
    io.emit('server-error', 'Round settlement failed. The game has paused.');
    return;
  }

  for (const [socketId, bet] of activeBets) {
    if (!bet.cashedOut) io.to(socketId).emit('lost', { amount: bet.amount, crashPoint });
  }
  const history = DB.getHistory.all().map((entry) => entry.crash_point);
  io.emit('crash', { crashPoint, history, serverSeed });
  activeBets.clear();

  roundTimer = setTimeout(() => {
    round += 1;
    serverSeed = crypto.randomBytes(32).toString('hex');
    startRound();
  }, 5_000);
}

app.use(helmet());
app.use(cors({ origin: clientOrigin }));
app.use(express.json({ limit: '10kb' }));
app.get('/admin', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.use(express.static(path.join(__dirname, 'public')));
app.use(rateLimit({ windowMs: 60_000, limit: 100, standardHeaders: true, legacyHeaders: false }));
const authLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 10, standardHeaders: true, legacyHeaders: false });
const adminLoginLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 5, standardHeaders: true, legacyHeaders: false });

app.get('/api/health', (_req, res) => {
  res.json({ status: state === 'error' ? 'degraded' : 'ok', gameState: state, round });
});

app.post('/api/register', authLimiter, async (req, res) => {
  const { username, password } = req.body || {};
  if (typeof username !== 'string' || typeof password !== 'string' ||
      !/^[a-zA-Z0-9_]{4,24}$/.test(username) || password.length < 8 || password.length > 128) {
    return res.status(400).json({ ok: false, msg: 'Username must be 4–24 characters; password 8–128.' });
  }

  try {
    const passHash = await bcrypt.hash(password, 12);
    DB.createUser.run(username.toLowerCase(), passHash);
    audit(username, 'REGISTER', 'New account', req.ip);
    return res.status(201).json({ ok: true });
  } catch (error) {
    if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      return res.status(409).json({ ok: false, msg: 'Username is already taken.' });
    }
    throw error;
  }
});

app.post('/api/login', authLimiter, async (req, res) => {
  const { username, password } = req.body || {};
  if (typeof username !== 'string' || typeof password !== 'string') {
    return res.status(400).json({ ok: false, msg: 'Username and password are required.' });
  }

  const user = DB.getUser.get(username.toLowerCase());
  if (!user || user.is_banned || !(await bcrypt.compare(password, user.pass_hash))) {
    return res.status(401).json({ ok: false, msg: 'Invalid username or password.' });
  }

  const token = jwt.sign({ id: user.id, username: user.username }, jwtSecret, { expiresIn: '2h' });
  return res.json({ ok: true, token });
});

app.post('/api/admin-login', adminLoginLimiter, async (req, res) => {
  const { username, password } = req.body || {};
  if (!adminPasswordHash) {
    return res.status(503).json({ ok: false, msg: 'Admin login is disabled. Configure a unique ADMIN_PASSWORD (12+ characters) in .env.' });
  }
  if (typeof username !== 'string' || typeof password !== 'string' || username !== adminUsername ||
      !(await bcrypt.compare(password, await adminPasswordHash))) {
    return res.status(401).json({ ok: false, msg: 'Invalid admin credentials.' });
  }
  const token = jwt.sign({ username: adminUsername, role: 'admin' }, jwtSecret, { expiresIn: '2h' });
  return res.json({ ok: true, token });
});

function checkAdmin(req, res, next) {
  try {
    const authorization = req.headers.authorization || '';
    const [scheme, token] = authorization.split(' ');
    if (scheme !== 'Bearer' || !token) throw new Error('Missing bearer token');
    const decoded = jwt.verify(token, jwtSecret);
    if (decoded.role !== 'admin' || decoded.username !== adminUsername) throw new Error('Admin access required');
    req.admin = decoded;
    return next();
  } catch {
    return res.status(401).json({ ok: false, msg: 'Admin login required.' });
  }
}

app.get('/api/admin/stats', checkAdmin, (_req, res) => {
  const users = DB.db.prepare('SELECT COUNT(*) AS total, COALESCE(SUM(balance), 0) AS totalBalance FROM users').get();
  const bets = DB.db.prepare('SELECT COUNT(*) AS totalBets, COALESCE(SUM(amount), 0) AS totalBet, COALESCE(SUM(win), 0) AS totalWin FROM bets').get();
  const lastBets = DB.db.prepare('SELECT b.*, u.username FROM bets b JOIN users u ON b.user_id = u.id ORDER BY b.id DESC LIMIT 20').all();
  const allUsers = DB.db.prepare('SELECT id, username, balance, is_banned, created_at FROM users ORDER BY id DESC LIMIT 50').all();
  const auditEntries = DB.db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT 20').all();
  return res.json({ ok: true, users, bets, lastBets, allUsers, audit: auditEntries, currentRound: round, currentMulti: multiplier, gameState: state });
});

app.post('/api/admin/ban', checkAdmin, (req, res) => {
  const { username, ban } = req.body || {};
  if (typeof username !== 'string' || typeof ban !== 'boolean') {
    return res.status(400).json({ ok: false, msg: 'Provide a username and boolean ban value.' });
  }
  const result = DB.db.prepare('UPDATE users SET is_banned = ? WHERE username = ?').run(ban ? 1 : 0, username.toLowerCase());
  if (result.changes === 0) return res.status(404).json({ ok: false, msg: 'User not found.' });
  const target = DB.getUser.get(username.toLowerCase());
  audit(adminUsername, ban ? 'BAN' : 'UNBAN', username, req.ip);
  if (ban && target) io.in(`user:${target.id}`).disconnectSockets(true);
  return res.json({ ok: true });
});

app.post('/api/admin/add-balance', checkAdmin, (req, res) => {
  const { username } = req.body || {};
  const amount = Number(req.body?.amount);
  if (typeof username !== 'string' || !Number.isSafeInteger(amount) || amount < 1 || amount > 1_000_000) {
    return res.status(400).json({ ok: false, msg: 'Provide a username and an amount from 1 to 1000000 demo credits.' });
  }
  const result = DB.db.prepare('UPDATE users SET balance = balance + ? WHERE username = ?').run(amount, username.toLowerCase());
  if (result.changes === 0) return res.status(404).json({ ok: false, msg: 'User not found.' });
  audit(adminUsername, 'ADD_BALANCE', `Added ${amount} demo credits to ${username}`, req.ip);
  return res.json({ ok: true, balance: DB.getUser.get(username.toLowerCase()).balance });
});

io.use((socket, next) => {
  try {
    const token = socket.handshake.auth?.token;
    if (!token) return next(new Error('Authentication required'));
    const decoded = jwt.verify(token, jwtSecret);
    const user = DB.getUserById.get(decoded.id);
    if (!user || user.is_banned || user.username !== decoded.username) return next(new Error('Account unavailable'));
    socket.userId = user.id;
    socket.username = user.username;
    return next();
  } catch {
    return next(new Error('Invalid or expired token'));
  }
});

io.on('connection', (socket) => {
  const user = DB.getUserById.get(socket.userId);
  if (!user || user.is_banned) return socket.disconnect(true);
  socket.join(`user:${user.id}`);
  socket.emit('init', {
    balance: user.balance,
    username: user.username,
    history: DB.getHistory.all().map((entry) => entry.crash_point),
    round,
    state,
  });

  socket.on('place-bet', (data = {}) => {
    const now = Date.now();
    if (now - (lastBetTime.get(socket.id) || 0) < RULES.BET_COOLDOWN) {
      return socket.emit('error', 'Please wait before placing another bet.');
    }
    const amount = Number(data.amount);
    if (state !== 'flying') return socket.emit('error', 'Wait for the next round.');
    if (activeBets.has(socket.id)) return socket.emit('error', 'You already placed a bet this round.');
    if (!Number.isSafeInteger(amount) || amount < RULES.MIN_BET || amount > RULES.MAX_BET) {
      return socket.emit('error', `Bet must be ${RULES.MIN_BET}–${RULES.MAX_BET} credits.`);
    }

    try {
      const betId = DB.placeBetTx(user.id, round, amount);
      lastBetTime.set(socket.id, now);
      const bet = { betId, userId: user.id, amount, username: user.username, cashedOut: false };
      activeBets.set(socket.id, bet);
      audit(user.username, 'BET', `Bet ${amount}; round ${round}`, socket.handshake.address);
      return socket.emit('bet-ok', { amount, balance: DB.getBalance.get(user.id).balance });
    } catch (error) {
      return socket.emit('error', error.message);
    }
  });

  socket.on('cashout', () => {
    const bet = activeBets.get(socket.id);
    if (!bet) return socket.emit('error', 'No active bet.');
    if (bet.cashedOut) return socket.emit('error', 'This bet has already been paid.');
    if (state !== 'flying') return socket.emit('error', 'The round has ended.');

    const cashoutAt = currentMultiplier();
    if (cashoutAt >= crashPoint) {
      multiplier = cashoutAt;
      finishRound();
      return socket.emit('error', 'The plane has crashed.');
    }
    if (cashoutAt < RULES.MIN_CASH) return socket.emit('error', `Cashout starts at ${RULES.MIN_CASH}x.`);

    const win = Math.min(RULES.MAX_WIN, Math.floor(bet.amount * cashoutAt));
    try {
      DB.cashoutTx(bet.betId, bet.userId, cashoutAt, win);
      bet.cashedOut = true;
      audit(user.username, 'WIN', `Win ${win} at ${cashoutAt}x`, socket.handshake.address);
      return socket.emit('won', {
        win,
        at: cashoutAt,
        balance: DB.getBalance.get(user.id).balance,
      });
    } catch {
      return socket.emit('error', 'Bet already settled or not found.');
    }
  });

  socket.on('disconnect', () => {
    lastBetTime.delete(socket.id);
  });
});

const interruptedBets = DB.recoverPendingBetsTx();
if (interruptedBets) console.warn(`Refunded ${interruptedBets} pending demo bet(s) from the previous process.`);

server.listen(port, () => {
  console.log(`Aviator Strong listening at http://localhost:${port}`);
  roundTimer = setTimeout(startRound, 1_000);
});

function shutdown() {
  clearInterval(roundTimer);
  clearTimeout(roundTimer);
  server.close(() => {
    DB.db.close();
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
