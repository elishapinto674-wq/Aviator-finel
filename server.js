const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(__dirname));
app.get('/', (req, res) => {
  res.sendFile(__dirname + '/index.html');
});

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

const SECRET = process.env.JWT_SECRET || 'aviator-strong-secret-2026';
const users = {}; // username -> { passwordHash, balance, totalWon }
const activeBets = {}; // socketId -> { username, amount, cashedOut }
let currentMultiplier = 1.00;
let gamePhase = 'waiting'; // waiting | flying | crashed
let crashPoint = 2.00;
let roundId = 1;
let history = [2.45, 1.24, 5.67, 1.08, 3.20, 12.45];

function generateCrashPoint() {
  const r = Math.random();
  if (r < 0.05) return +(10 + Math.random() * 90).toFixed(2);
  if (r < 0.20) return +(3 + Math.random() * 7).toFixed(2);
  if (r < 0.50) return +(1.5 + Math.random() * 1.5).toFixed(2);
  return +(1.01 + Math.random() * 0.9).toFixed(2);
}

function authMiddleware(req, res, next) {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'No token. Please login.' });
  try { req.user = jwt.verify(token, SECRET); next(); }
  catch { return res.status(401).json({ error: 'Invalid token. Please login again.' }); }
}

// REGISTER
app.post('/api/register', async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) return res.status(400).json({ error: 'Username and password are required.' });
  if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });
  if (users[username.toLowerCase()]) return res.status(400).json({ error: 'Username already taken. Try another.' });
  const hash = await bcrypt.hash(password, 10);
  users[username.toLowerCase()] = { username, passwordHash: hash, balance: 10000, totalWon: 0 };
  res.json({ success: true, message: 'Account created! You got 10,000 FREE bonus. Now click LOGIN.' });
});

// LOGIN
app.post('/api/login', async (req, res) => {
  const { username, password } = req.body;
  const user = users[username?.toLowerCase()];
  if (!user) return res.status(400).json({ error: 'User not found. Please register first.' });
  const ok = await bcrypt.compare(password, user.passwordHash);
  if (!ok) return res.status(400).json({ error: 'Wrong password.' });
  const token = jwt.sign({ username: user.username }, SECRET, { expiresIn: '7d' });
  res.json({ success: true, token, username: user.username, balance: user.balance });
});

// BALANCE + DEPOSIT + WITHDRAW
app.get('/api/balance', authMiddleware, (req, res) => {
  const u = users[req.user.username.toLowerCase()];
  res.json({ balance: u.balance });
});
app.post('/api/deposit', authMiddleware, (req, res) => {
  const u = users[req.user.username.toLowerCase()];
  const amount = Number(req.body.amount);
  if (!amount || amount < 100) return res.status(400).json({ error: 'Minimum deposit is 100' });
  u.balance += amount;
  res.json({ success: true, balance: u.balance, message: `Deposit successful! +${amount}` });
});
app.post('/api/withdraw', authMiddleware, (req, res) => {
  const u = users[req.user.username.toLowerCase()];
  const amount = Number(req.body.amount);
  if (!amount || amount > u.balance) return res.status(400).json({ error: 'Insufficient balance' });
  u.balance -= amount;
  res.json({ success: true, balance: u.balance, message: `Withdraw request sent! ${amount}` });
});

// SOCKET GAME
io.on('connection', (socket) => {
  const token = socket.handshake.auth?.token;
  let username = 'Guest';
  if (token) { try { username = jwt.verify(token, SECRET).username; } catch {} }
  const user = users[username.toLowerCase()];
  socket.emit('gameState', { phase: gamePhase, multiplier: currentMultiplier, balance: user?.balance || 0, history, roundId });
  socket.on('placeBet', ({ amount }) => {
    if (gamePhase !== 'waiting') return socket.emit('error', 'Round already started. Wait for next round.');
    if (!user) return socket.emit('error', 'Please login first.');
    amount = Number(amount);
    if (!amount || amount < 100) return socket.emit('error', 'Minimum bet is 100');
    if (amount > user.balance) return socket.emit('error', 'Insufficient balance. Please deposit.');
    user.balance -= amount;
    activeBets[socket.id] = { username, amount, cashedOut: false };
    socket.emit('betPlaced', { amount, balance: user.balance });
    socket.emit('balance', user.balance);
    io.emit('newBet', { username: username.slice(0,4)+'***', amount });
  });
  socket.on('cashout', ({ multiplier }) => {
    const bet = activeBets[socket.id];
    if (!bet || bet.cashedOut) return socket.emit('error', 'No active bet.');
    if (gamePhase !== 'flying') return socket.emit('error', 'Round ended.');
    const mult = multiplier || currentMultiplier;
    const win = Math.floor(bet.amount * mult);
    user.balance += win;
    user.totalWon += win;
    bet.cashedOut = true;
    delete activeBets[socket.id];
    socket.emit('cashoutSuccess', { win, multiplier: mult, balance: user.balance });
  });
  socket.on('disconnect', () => { delete activeBets[socket.id]; });
});

// GAME LOOP
async function startRound() {
  gamePhase = 'waiting';
  currentMultiplier = 1.00;
  crashPoint = generateCrashPoint();
  io.emit('roundWaiting', { roundId, nextIn: 5 });
  await new Promise(r => setTimeout(r, 5000));
  gamePhase = 'flying';
  io.emit('roundStarted', { roundId, crashPoint: '?' });
  const start = Date.now();
  const interval = setInterval(() => {
    const elapsed = (Date.now() - start) / 1000;
    currentMultiplier = +(1 + elapsed * 0.18 + elapsed * elapsed * 0.015).toFixed(2);
    if (currentMultiplier >= crashPoint) {
      clearInterval(interval);
      gamePhase = 'crashed';
      history.unshift(crashPoint); if (history.length > 20) history.pop();
      io.emit('roundEnded', { crashPoint, roundId });
      for (let id in activeBets) delete activeBets[id];
      roundId++;
      setTimeout(startRound, 3000);
    } else {
      io.emit('multiplier', currentMultiplier);
    }
  }, 100);
}
startRound();

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('AVIATOR STRONG running on ' + PORT));
