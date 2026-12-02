const Database = require('better-sqlite3');
const path = require('node:path');
const db = new Database(path.join(__dirname, 'aviator.db'));

// Washa WAL mode - database isiharibike hata ukizima ghafla
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('synchronous = NORMAL');

db.exec(`
	CREATE TABLE IF NOT EXISTS users (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		username TEXT UNIQUE NOT NULL,
		pass_hash TEXT NOT NULL,
		balance INTEGER NOT NULL DEFAULT 10000,
		cheat_count INTEGER DEFAULT 0,
		is_banned INTEGER DEFAULT 0,
		created_at DATETIME DEFAULT CURRENT_TIMESTAMP
	);
	CREATE TABLE IF NOT EXISTS rounds (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		round_number INTEGER UNIQUE NOT NULL,
		crash_point REAL NOT NULL,
		hash TEXT NOT NULL,
		server_seed_hash TEXT NOT NULL,
		server_seed TEXT,
		created_at DATETIME DEFAULT CURRENT_TIMESTAMP
	);
	CREATE TABLE IF NOT EXISTS bets (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		user_id INTEGER NOT NULL,
		round_number INTEGER NOT NULL,
		amount INTEGER NOT NULL,
		cashout_at REAL,
		win INTEGER DEFAULT 0,
		status TEXT DEFAULT 'pending', -- pending, won, lost
		created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
		FOREIGN KEY(user_id) REFERENCES users(id)
	);
	CREATE TABLE IF NOT EXISTS audit_log (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		username TEXT,
		action TEXT NOT NULL,
		details TEXT,
		ip TEXT,
		created_at DATETIME DEFAULT CURRENT_TIMESTAMP
	);
`);

const roundColumns = db.prepare('PRAGMA table_info(rounds)').all().map((column) => column.name);
if (!roundColumns.includes('server_seed_hash')) db.exec('ALTER TABLE rounds ADD COLUMN server_seed_hash TEXT');
if (!roundColumns.includes('server_seed')) db.exec('ALTER TABLE rounds ADD COLUMN server_seed TEXT');

const userColumns = db.prepare('PRAGMA table_info(users)').all().map((column) => column.name);
if (!userColumns.includes('is_banned')) db.exec('ALTER TABLE users ADD COLUMN is_banned INTEGER NOT NULL DEFAULT 0');

const betColumns = db.prepare('PRAGMA table_info(bets)').all().map((column) => column.name);
if (!betColumns.includes('status')) db.exec("ALTER TABLE bets ADD COLUMN status TEXT NOT NULL DEFAULT 'pending'");
db.exec('CREATE INDEX IF NOT EXISTS bets_round_status_idx ON bets(round_number, status)');
db.exec('CREATE INDEX IF NOT EXISTS bets_user_round_idx ON bets(user_id, round_number)');
db.exec('CREATE INDEX IF NOT EXISTS idx_bets_user ON bets(user_id)');
db.exec('CREATE INDEX IF NOT EXISTS idx_bets_round ON bets(round_number)');

const createUser = db.prepare('INSERT INTO users (username, pass_hash, balance) VALUES (?, ?, 10000)');
const getUser = db.prepare('SELECT * FROM users WHERE username = ?');
const getUserById = db.prepare('SELECT * FROM users WHERE id = ?');
const getBalance = db.prepare('SELECT balance FROM users WHERE id = ?');
const getHistory = db.prepare('SELECT crash_point FROM rounds ORDER BY round_number DESC LIMIT 15');
const getLastRound = db.prepare('SELECT MAX(round_number) AS round_number FROM rounds');
const audit = db.prepare('INSERT INTO audit_log (username, action, details, ip) VALUES (?, ?, ?, ?)');
const banUser = db.prepare('UPDATE users SET is_banned = 1 WHERE id = ?');

const placeBetTx = db.transaction((userId, roundNumber, amount) => {
	const user = getUserById.get(userId);
	if (!user || user.is_banned) throw new Error('Account unavailable.');
	if (user.balance < amount) throw new Error('Insufficient balance.');
	if (db.prepare('SELECT 1 FROM bets WHERE user_id = ? AND round_number = ?').get(userId, roundNumber)) {
		throw new Error('A bet has already been placed this round.');
	}
	db.prepare('UPDATE users SET balance = balance - ? WHERE id = ?').run(amount, userId);
	const result = db.prepare('INSERT INTO bets (user_id, round_number, amount, status) VALUES (?, ?, ?, ?)')
		.run(userId, roundNumber, amount, 'pending');
	return Number(result.lastInsertRowid);
});

const cashoutTx = db.transaction((betId, userId, cashoutAt, win) => {
	const result = db.prepare(`UPDATE bets SET cashout_at = ?, win = ?, status = 'won'
		WHERE id = ? AND user_id = ? AND status = 'pending'`).run(cashoutAt, win, betId, userId);
	if (result.changes !== 1) throw new Error('Bet already settled or not found.');
	db.prepare('UPDATE users SET balance = balance + ? WHERE id = ?').run(win, userId);
	return true;
});

const settleRoundTx = db.transaction((roundNumber, crashPoint, commitment, seed) => {
	const seedHash = require('node:crypto').createHash('sha256').update(seed).digest('hex');
	db.prepare(`INSERT INTO rounds (round_number, crash_point, hash, server_seed_hash, server_seed)
		VALUES (?, ?, ?, ?, ?)`).run(roundNumber, crashPoint, commitment, seedHash, seed);
	db.prepare("UPDATE bets SET status = 'lost' WHERE round_number = ? AND status = 'pending'").run(roundNumber);
});

const recoverPendingBetsTx = db.transaction(() => {
	const pending = db.prepare("SELECT id, user_id, amount FROM bets WHERE status = 'pending'").all();
	const refund = db.prepare('UPDATE users SET balance = balance + ? WHERE id = ?');
	const markRefunded = db.prepare("UPDATE bets SET status = 'refunded' WHERE id = ? AND status = 'pending'");
	for (const bet of pending) {
		refund.run(bet.amount, bet.user_id);
		markRefunded.run(bet.id);
	}
	return pending.length;
});

// ===== FUNCTIONS NGUMU - Zote zinatumia Prepared Statements =====
module.exports = {
	db,
	createUser,
	getUser,
	getUserById,
	getBalance,
	getHistory,
	getLastRound,
	audit,
	banUser,
	placeBetTx,
	cashoutTx,
	settleRoundTx,
	recoverPendingBetsTx,
};
