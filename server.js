/**
 * SV Real Estates Hyderabad — Main Server
 */
require('dotenv').config();



const express = require('express');
const session = require('express-session');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const cookieParser = require('cookie-parser');
const path = require('path');
const fs = require('fs');

const { initializeDb } = require('./database/db');
const { initializeMySql, isMySqlConfigured } = require('./database/mysql');
const { loadUser } = require('./middleware/auth');

// Initialize database
try {
    initializeDb();
} catch (e) {
    console.warn('DB init notice:', e.message);
}
if (isMySqlConfigured()) {
    try {
        initializeMySql().catch(err => console.warn('MySQL init notice:', err.message));
    } catch (e) {
        console.warn('MySQL init notice:', e.message);
    }
}

const app = express();
app.set('trust proxy', 1);
const PORT = process.env.PORT || 3000;

// ── Security ──────────────────────────────────────────────
app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'", "https://cdn.jsdelivr.net", "https://cdnjs.cloudflare.com", "https://fonts.googleapis.com"],
            styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com", "https://cdnjs.cloudflare.com", "https://cdn.jsdelivr.net"],
            fontSrc: ["'self'", "https://fonts.gstatic.com", "https://cdnjs.cloudflare.com"],
            imgSrc: ["'self'", "data:", "blob:", "https:"],
            connectSrc: ["'self'"],
            frameSrc: ["'self'", "https://www.google.com", "https://maps.google.com"]
        }
    },
    crossOriginEmbedderPolicy: false
}));

// ── Rate Limiting ─────────────────────────────────────────
const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 10,
    message: { error: 'Too many login attempts. Please try again after 15 minutes.' },
    standardHeaders: true,
    legacyHeaders: false
});

const apiLimiter = rateLimit({
    windowMs: 1 * 60 * 1000,
    max: 5000,
    standardHeaders: true,
    legacyHeaders: false
});

const enquiryLimiter = rateLimit({
    windowMs: 5 * 60 * 1000,
    max: process.env.NODE_ENV === 'test' ? 500 : 15,
    message: { error: 'Too many enquiries submitted. Please wait a few minutes or call our office directly.' }
});

// ── Parsing ───────────────────────────────────────────────
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));
app.use(cookieParser());

// ── Session (SQLite backed via node:sqlite) ───────────────
const Store = session.Store;
class SqliteSessionStore extends Store {
    constructor(database) {
        super();
        this.database = database;
        this.database.exec(`
            CREATE TABLE IF NOT EXISTS sessions (
                sid TEXT PRIMARY KEY,
                sess TEXT NOT NULL,
                expired_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_sessions_expired ON sessions(expired_at);
        `);
    }

    get(sid, cb) {
        try {
            const row = this.database.prepare('SELECT sess FROM sessions WHERE sid = ? AND expired_at > ?').get(sid, Date.now());
            if (!row) return cb(null, null);
            cb(null, JSON.parse(row.sess));
        } catch (err) {
            cb(err);
        }
    }

    set(sid, sess, cb) {
        try {
            const maxAge = (sess.cookie && sess.cookie.maxAge) ? sess.cookie.maxAge : 86400000;
            const expiredAt = Date.now() + maxAge;
            this.database.prepare(`
                INSERT INTO sessions (sid, sess, expired_at) VALUES (?, ?, ?)
                ON CONFLICT(sid) DO UPDATE SET sess = excluded.sess, expired_at = excluded.expired_at
            `).run(sid, JSON.stringify(sess), expiredAt);
            if (cb) cb(null);
        } catch (err) {
            if (cb) cb(err);
        }
    }

    destroy(sid, cb) {
        try {
            this.database.prepare('DELETE FROM sessions WHERE sid = ?').run(sid);
            if (cb) cb(null);
        } catch (err) {
            if (cb) cb(err);
        }
    }

    touch(sid, sess, cb) {
        try {
            const maxAge = (sess.cookie && sess.cookie.maxAge) ? sess.cookie.maxAge : 86400000;
            const expiredAt = Date.now() + maxAge;
            this.database.prepare('UPDATE sessions SET expired_at = ? WHERE sid = ?').run(expiredAt, sid);
            if (cb) cb(null);
        } catch (err) {
            if (cb) cb(err);
        }
    }
}

const { getDb } = require('./database/db');
const { isPostgresConfigured, getPgPool } = require('./database/postgres');

let sessionStore;
const pgPool = getPgPool();
if (pgPool) {
    try {
        const PgSession = require('connect-pg-simple')(session);
        sessionStore = new PgSession({
            pool: pgPool,
            tableName: 'session',
            createTableIfMissing: true
        });
        console.log('✅ [SESSION] Persistent PostgreSQL/Supabase session store active');
    } catch (pgSessErr) {
        console.warn('⚠️ [SESSION] PgSession fallback to memory:', pgSessErr.message);
        sessionStore = new session.MemoryStore();
    }
} else if (process.env.VERCEL) {
    sessionStore = new session.MemoryStore();
} else {
    try {
        sessionStore = new SqliteSessionStore(getDb());
    } catch (e) {
        sessionStore = new session.MemoryStore();
    }
}

app.use(session({
    store: sessionStore,
    secret: process.env.SESSION_SECRET || 'dev-secret-change-in-production',
    resave: false,
    saveUninitialized: false,
    cookie: {
        httpOnly: true,
        secure: 'auto', // Automatically uses Secure on HTTPS and plain on localhost HTTP
        maxAge: 24 * 60 * 60 * 1000, // 24 hours
        sameSite: 'lax'
    },
    name: 'sv.sid'
}));


// ── View Engine ───────────────────────────────────────────
app.set('view engine', 'ejs');
const viewsDir = fs.existsSync(path.join(__dirname, 'views'))
    ? path.join(__dirname, 'views')
    : path.join(process.cwd(), 'views');
app.set('views', viewsDir);

// ── Static Files ──────────────────────────────────────────
const publicDir = fs.existsSync(path.join(__dirname, 'public'))
    ? path.join(__dirname, 'public')
    : path.join(process.cwd(), 'public');
app.use(express.static(publicDir, { maxAge: 0, etag: false }));
if (process.env.VERCEL) {
    app.use('/uploads', express.static('/tmp/uploads', { maxAge: 0, etag: false }));
}

// ── Global Middleware ─────────────────────────────────────
app.use(loadUser);

// Make common data available to all views from dynamic CMS settings with sensible fallbacks
app.use((req, res, next) => {
    let dbSettings = {};
    try {
        const db = getDb();
        if (db && typeof db.prepare === 'function') {
            const rows = db.prepare("SELECT key, value FROM settings").all();
            rows.forEach(r => { dbSettings[r.key] = r.value; });
        }
    } catch (e) {}

    res.locals.businessName = dbSettings.business_name || process.env.BUSINESS_NAME || 'Sri Venkateswara Real Estates & Building Materials';
    res.locals.businessTagline = dbSettings.tagline || process.env.BUSINESS_TAGLINE || 'Luxury Properties, Gated Communities & Building Construction';
    res.locals.businessPhone = dbSettings.business_phone || dbSettings.phone || process.env.BUSINESS_PHONE || '+91 9390230040';
    res.locals.businessEmail = dbSettings.email || process.env.BUSINESS_EMAIL || 'svsrivenkateswara99@gmail.com';
    res.locals.businessWhatsapp = dbSettings.business_whatsapp || dbSettings.whatsapp || process.env.BUSINESS_WHATSAPP || '919390230040';
    res.locals.businessAddress = dbSettings.address || process.env.BUSINESS_ADDRESS || '# MIG-2/183, 9th Phase, KPHB Colony, Kukatpally, Hyderabad - 500085';
    res.locals.businessInstagram = dbSettings.instagram || process.env.BUSINESS_INSTAGRAM || 'https://instagram.com/sv.realestatehyd?cplk=MWtva2tubm11NDB0Ng%3D%3D&utm_source=qr';
    res.locals.heroTitle = dbSettings.hero_title || '';
    res.locals.heroSubtitle = dbSettings.hero_subtitle || '';
    res.locals.themeAccentGold = dbSettings.theme_accent_gold || '#d4af37';
    res.locals.themePrimaryColor = dbSettings.theme_primary_color || '#0b0c10';
    res.locals.whatsappFloating = dbSettings.whatsapp_floating !== '0';
    res.locals.announcementBar = dbSettings.announcement_bar || '';
    res.locals.settings = dbSettings;
    res.locals.path = req.path;
    res.locals.csrfToken = ''; // Placeholder, set per-form as needed

    // Universal reliable date formatters (supports SQLite dates without Invalid Date bugs)
    res.locals.formatDate = (dateVal) => {
        if (!dateVal) return '—';
        try {
            const str = String(dateVal);
            const safe = str.includes(' ') && !str.includes('T') ? str.replace(' ', 'T') + 'Z' : str;
            const d = new Date(safe);
            if (isNaN(d.getTime())) return str;
            return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
        } catch {
            return String(dateVal);
        }
    };

    res.locals.formatDateTime = (dateVal) => {
        if (!dateVal) return '—';
        try {
            const str = String(dateVal);
            const safe = str.includes(' ') && !str.includes('T') ? str.replace(' ', 'T') + 'Z' : str;
            const d = new Date(safe);
            if (isNaN(d.getTime())) return str;
            return d.toLocaleString('en-IN', {
                day: '2-digit', month: 'short', year: 'numeric',
                hour: '2-digit', minute: '2-digit', hour12: true
            });
        } catch {
            return String(dateVal);
        }
    };

    next();
});

// ── Routes ────────────────────────────────────────────────
const publicRoutes = require('./routes/public');
const authRoutes = require('./routes/auth');
const adminRoutes = require('./routes/admin');
const adminCrmCloudRoutes = process.env.VERCEL ? require('./routes/admin-crm-cloud') : null;
const adminAppointmentsCloudRoutes = process.env.VERCEL ? require('./routes/admin-appointments-cloud') : null;
const apiPropertyRoutes = require('./routes/api/properties');
const apiLeadRoutes = require('./routes/api/leads');
const apiAppointmentRoutes = process.env.VERCEL
    ? require('./routes/api/appointments-cloud')
    : require('./routes/api/appointments');
const apiDashboardRoutes = require('./routes/api/dashboard');
const apiNotificationRoutes = require('./routes/api/notifications');
const apiCrmRoutes = process.env.VERCEL
    ? require('./routes/api/crm-cloud')
    : require('./routes/api/crm');

// Apply rate limiters
app.use('/admin/login', loginLimiter);
app.use('/api/', apiLimiter);
app.use('/api/leads/public', enquiryLimiter);
app.use('/api/appointments/public', enquiryLimiter);

// Mount routes
const { getAdminPermissions } = require('./middleware/auth');
const handleAdminRoot = (req, res) => {
    if (req.session && req.session.userId) {
        if (req.session.userRole === 'superadmin') {
            return res.redirect('/admin/dashboard');
        }
        const db = getDb();
        const perms = getAdminPermissions(db);
        return res.redirect(perms.dashboard ? '/admin/dashboard' : '/admin/leads');
    }
    return res.redirect('/admin/login');
};
app.get('/admin', handleAdminRoot);
app.get('/admin/', handleAdminRoot);
app.use('/', publicRoutes);
app.use('/admin', authRoutes);
if (adminCrmCloudRoutes) app.use('/admin', adminCrmCloudRoutes);
if (adminAppointmentsCloudRoutes) app.use('/admin', adminAppointmentsCloudRoutes);
app.use('/admin', adminRoutes);
app.use('/api/properties', apiPropertyRoutes);
app.use('/api/leads', apiLeadRoutes);
app.use('/api/appointments', apiAppointmentRoutes);
app.use('/api/dashboard', apiDashboardRoutes);
app.use('/api/notifications', apiNotificationRoutes);
app.use('/api/crm', apiCrmRoutes);

// GET /api/health — System health check (safe, no secret leakage)
app.get('/api/health', (req, res) => {
    let cloudConfigured = false;
    try {
        const { cloudLeadsConfigured } = require('./database/cloud-leads');
        cloudConfigured = cloudLeadsConfigured();
    } catch (e) {
        cloudConfigured = false;
    }
    res.json({
        status: 'ok',
        service: 'SV Real Estates Hyderabad API',
        timestamp: new Date().toISOString(),
        environment: process.env.VERCEL ? 'production-vercel' : (process.env.NODE_ENV || 'development'),
        database: {
            cloud_configured: cloudConfigured,
            engine: process.env.VERCEL ? 'supabase-edge' : 'sqlite-local'
        },
        uptime_seconds: Math.floor(process.uptime())
    });
});

// ── 404 ───────────────────────────────────────────────────
app.use((req, res) => {
    try {
        res.status(404).render('public/404', { title: 'Page Not Found' });
    } catch (e) {
        res.status(404).send('<!DOCTYPE html><html><head><title>404 - Not Found</title></head><body style="font-family:sans-serif;text-align:center;padding:50px;"><h1>404 - Page Not Found</h1><p><a href="/">Return to Home</a></p></body></html>');
    }
});

// ── Error Handler ─────────────────────────────────────────
app.use((err, req, res, next) => {
    console.error('Server Error:', err);
    if (req.path.startsWith('/api/')) {
        return res.status(500).json({ error: 'Internal server error' });
    }
    try {
        res.status(500).render('public/error', {
            title: 'Error',
            error: process.env.NODE_ENV === 'development' ? err.message : 'Something went wrong'
        });
    } catch (renderErr) {
        res.status(500).send(`<!DOCTYPE html><html><head><title>500 - Server Error</title></head><body style="font-family:sans-serif;text-align:center;padding:50px;"><h1>500 - Server Error</h1><p>${err.message || 'Something went wrong.'}</p><p><a href="/">Return to Home</a></p></body></html>`);
    }
});

// ── Start (Dual Port Binding: Listen on 3000 and 4000) ────
if (require.main === module && !process.env.VERCEL && process.env.NODE_ENV !== 'test') {
    const PRIMARY_PORT = parseInt(process.env.PORT) || 5000;
    const ALT_PORT = parseInt(process.env.ALT_PORT) || (PRIMARY_PORT === 3000 ? 4000 : PRIMARY_PORT + 1);

    const primaryServer = app.listen(PRIMARY_PORT, () => {
        console.log(`
╔══════════════════════════════════════════════════╗
║   SV Real Estates Hyderabad                      ║
║   Primary Server: http://localhost:${PRIMARY_PORT}        ║
║   Admin Leads:    http://localhost:${PRIMARY_PORT}/admin/leads  ║
╚══════════════════════════════════════════════════╝`);
    });
    primaryServer.on('error', (err) => {
        console.error(`Primary port ${PRIMARY_PORT} error:`, err.message);
    });

    try {
        const mirrorServer = app.listen(ALT_PORT, () => {
            console.log(`🚀 Also listening on mirror port: http://localhost:${ALT_PORT}`);
            console.log(`🔑 Mirror Admin: http://localhost:${ALT_PORT}/admin/leads`);
        });
        mirrorServer.on('error', (err) => {
            // Silently ignore if alt port is occupied
        });
    } catch (e) {
        // Silently continue with primary server
    }
}

module.exports = app;
