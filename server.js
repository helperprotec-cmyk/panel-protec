// ============================================
// 🛡️ PANEL PROTEC - EKYYXPLOIT EDITION
// Manajemen Bot WhatsApp dengan Proteksi
// ============================================

const express = require('express');
const session = require('express-session');
const socketIo = require('socket.io');
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason } = require('@whiskeysockets/baileys');
const { Boom } = require('@hapi/boom');
const fs = require('fs-extra');
const path = require('path');
const QRCode = require('qrcode');
const bcrypt = require('bcrypt');

const app = express();
const server = require('http').createServer(app);
const io = socketIo(server);

// ============ KONFIGURASI ============
const PORT = process.env.PORT || 3000;
const SESSIONS_DIR = './auth';
const USERS_FILE = './users.json';

fs.ensureDirSync(SESSIONS_DIR);

// ============ USER AUTH ============
let users = {};
if (fs.existsSync(USERS_FILE)) {
    users = fs.readJsonSync(USERS_FILE);
} else {
    const salt = bcrypt.genSaltSync(10);
    users['admin'] = {
        password: bcrypt.hashSync('admin123', salt),
        role: 'admin'
    };
    fs.writeJsonSync(USERS_FILE, users);
}

// ============ MIDDLEWARE ============
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static('public'));

app.use(session({
    secret: 'protec-panel-secret-key',
    resave: false,
    saveUninitialized: true,
    cookie: { maxAge: 24 * 60 * 60 * 1000 }
}));

function isAuth(req, res, next) {
    if (req.session.user) {
        next();
    } else {
        res.status(401).json({ error: 'Unauthorized' });
    }
}

// ============ BOT MANAGER ============
class BotManager {
    constructor() {
        this.bots = {};
        this.loadBots();
    }

    loadBots() {
        const dirs = fs.readdirSync(SESSIONS_DIR);
        for (const dir of dirs) {
            if (fs.statSync(path.join(SESSIONS_DIR, dir)).isDirectory()) {
                this.bots[dir] = {
                    id: dir,
                    status: 'disconnected',
                    qr: null,
                    info: {},
                    sock: null
                };
            }
        }
    }

    async createBot(id) {
        if (this.bots[id]) return this.bots[id];
        const sessionDir = path.join(SESSIONS_DIR, id);
        fs.ensureDirSync(sessionDir);
        this.bots[id] = {
            id: id,
            status: 'connecting',
            qr: null,
            info: {},
            sock: null
        };
        await this.startBot(id);
        return this.bots[id];
    }

    async startBot(id) {
        const sessionDir = path.join(SESSIONS_DIR, id);
        const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
        const sock = makeWASocket({
            auth: state,
            printQRInTerminal: false,
            browser: ['Protec Panel', 'Chrome', '110.0.0.0'],
            syncFullHistory: false,
            markOnlineOnConnect: false,
        });
        this.bots[id].sock = sock;

        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;
            if (qr) {
                const qrImage = await QRCode.toDataURL(qr);
                this.bots[id].qr = qrImage;
                this.bots[id].status = 'waiting_qr';
                io.emit('bot_update', this.bots[id]);
            }
            if (connection === 'close') {
                const shouldReconnect = (lastDisconnect.error instanceof Boom)?.output?.statusCode !== DisconnectReason.loggedOut;
                this.bots[id].status = 'disconnected';
                io.emit('bot_update', this.bots[id]);
                if (shouldReconnect) {
                    setTimeout(() => this.startBot(id), 3000);
                }
            } else if (connection === 'open') {
                this.bots[id].status = 'connected';
                this.bots[id].qr = null;
                try {
                    const info = await sock.getProfileInfo('status@broadcast');
                    this.bots[id].info = {
                        name: info.name || 'Unknown',
                        status: info.status || '',
                        platform: state.creds.platform,
                        device: state.creds.device,
                    };
                } catch {}
                io.emit('bot_update', this.bots[id]);
            }
        });
        sock.ev.on('creds.update', saveCreds);
        return sock;
    }

    async sendMessage(id, to, text) {
        const bot = this.bots[id];
        if (!bot || bot.status !== 'connected') throw new Error('Bot not connected');
        const jid = to.includes('@') ? to : to + '@s.whatsapp.net';
        await bot.sock.sendMessage(jid, { text });
        return true;
    }

    async disconnectBot(id) {
        const bot = this.bots[id];
        if (bot && bot.sock) {
            bot.sock.ws.close();
            bot.status = 'disconnected';
            io.emit('bot_update', bot);
        }
    }

    async deleteBot(id) {
        await this.disconnectBot(id);
        const sessionDir = path.join(SESSIONS_DIR, id);
        if (fs.existsSync(sessionDir)) fs.removeSync(sessionDir);
        delete this.bots[id];
    }
}

const botManager = new BotManager();

// ============ API ROUTES ============
app.post('/api/login', async (req, res) => {
    const { username, password } = req.body;
    if (!username || !password) return res.status(400).json({ error: 'Username dan password wajib!' });
    const user = users[username];
    if (!user) return res.status(401).json({ error: 'Username tidak ditemukan' });
    const valid = await bcrypt.compare(password, user.password);
    if (!valid) return res.status(401).json({ error: 'Password salah' });
    req.session.user = { username, role: user.role };
    res.json({ success: true, username, role: user.role });
});

app.post('/api/logout', (req, res) => {
    req.session.destroy();
    res.json({ success: true });
});

app.get('/api/bots', isAuth, (req, res) => {
    res.json(Object.values(botManager.bots));
});

app.post('/api/bots', isAuth, async (req, res) => {
    const { id } = req.body;
    if (!id) return res.status(400).json({ error: 'Bot ID required' });
    try {
        const bot = await botManager.createBot(id);
        res.json(bot);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.delete('/api/bots/:id', isAuth, async (req, res) => {
    const { id } = req.params;
    await botManager.deleteBot(id);
    res.json({ success: true });
});

app.post('/api/bots/:id/send', isAuth, async (req, res) => {
    const { id } = req.params;
    const { to, text } = req.body;
    try {
        await botManager.sendMessage(id, to, text);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/change-password', isAuth, async (req, res) => {
    const { oldPassword, newPassword } = req.body;
    const username = req.session.user.username;
    const user = users[username];
    if (!user) return res.status(401).json({ error: 'User not found' });
    const valid = await bcrypt.compare(oldPassword, user.password);
    if (!valid) return res.status(401).json({ error: 'Password lama salah' });
    const salt = bcrypt.genSaltSync(10);
    user.password = bcrypt.hashSync(newPassword, salt);
    fs.writeJsonSync(USERS_FILE, users);
    res.json({ success: true });
});

io.on('connection', (socket) => {
    socket.emit('bots', Object.values(botManager.bots));
});

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ============ ERROR HANDLER ============
process.on('uncaughtException', (err) => {
    console.log('❌ Uncaught Exception:', err);
});

process.on('unhandledRejection', (err) => {
    console.log('❌ Unhandled Rejection:', err);
});

// ============ START SERVER ============
server.listen(PORT, () => {
    console.log(`🛡️ PANEL PROTEC running on http://localhost:${PORT}`);
    console.log(`🔑 Login: admin / admin123`);
    console.log(`📁 Bots: ${Object.keys(botManager.bots).length}`);
});