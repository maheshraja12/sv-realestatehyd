/**
 * Authentication Routes — persistent PostgreSQL auth on Vercel, SQLite locally.
 */
const express = require('express');
const bcrypt = require('bcryptjs');
const router = express.Router();
const { getDb } = require('../database/db');
const { auditLog, getAdminPermissions } = require('../middleware/auth');
const { getPgPool } = require('../database/postgres');
const { sanitize } = require('../middleware/validation');

const DEFAULT_PERMISSIONS = {
    dashboard: false, properties: false, leads: true, appointments: true,
    interiors: false, cms: false, settings: false, crm: false, pipeline: false,
    customers: false, followups: false, employees: false, reports: false
};

function getLandingPage(userRole) {
    return userRole === 'superadmin' ? '/admin/dashboard' : '/admin/leads';
}

async function getProductionPermissions(pool) {
    const permissions = { ...DEFAULT_PERMISSIONS };
    const result = await pool.query("SELECT key, value FROM settings WHERE key LIKE 'admin_perm_%'");
    for (const row of result.rows) {
        const feature = row.key.replace('admin_perm_', '');
        if (Object.prototype.hasOwnProperty.call(permissions, feature)) {
            permissions[feature] = row.value === '1' || row.value === 'true';
        }
    }
    permissions.leads = true;
    return permissions;
}

async function writeProductionAudit(pool, user, action, details, ip) {
    try {
        await pool.query(
            'INSERT INTO admin_audit_logs(user_id, user_name, action, entity_type, entity_id, details, ip_address) VALUES($1,$2,$3,$4,$5,$6,$7)',
            [user?.id || null, user?.name || null, action, 'user', user?.id ? String(user.id) : null, details || null, ip || null]
        );
    } catch (error) {
        // Audit availability must not turn a valid login into a failed login.
        console.error('[AUTH AUDIT]', error.message);
    }
}

async function findUser(email) {
    if (process.env.VERCEL) {
        const pool = getPgPool();
        if (!pool) throw new Error('Persistent authentication database is unavailable.');
        const result = await pool.query(
            'SELECT id, name, email, password_hash, role, is_active FROM users WHERE LOWER(email) = $1 AND is_active = 1 LIMIT 1',
            [email]
        );
        return { user: result.rows[0] || null, pool, db: null };
    }
    const db = getDb();
    return {
        user: db.prepare('SELECT * FROM users WHERE email = ? AND is_active = 1').get(email) || null,
        pool: null,
        db
    };
}

async function updateLastLogin(context, user, ip, action, details) {
    if (context.pool) {
        await context.pool.query('UPDATE users SET last_login_at = NOW(), updated_at = NOW() WHERE id = $1', [user.id]);
        await writeProductionAudit(context.pool, user, action, details, ip);
        return;
    }
    context.db.prepare("UPDATE users SET last_login_at = datetime('now') WHERE id = ?").run(user.id);
    auditLog(context.db, user.id, user.name, action, 'user', user.id, details, ip);
}

// GET /admin and /admin/
router.get('/', (req, res) => {
    if (req.session && req.session.userId) {
        return res.redirect(getLandingPage(req.session.userRole));
    }
    return res.redirect('/admin/login');
});

// GET /admin/login
router.get('/login', (req, res) => {
    if (req.session && req.session.userId) {
        return res.redirect(getLandingPage(req.session.userRole));
    }
    res.render('admin/login', {
        title: 'Admin Login — SV Real Estates',
        error: null,
        returnTo: req.query.returnTo || '',
        layout: false
    });
});

// POST /admin/login
router.post('/login', async (req, res) => {
    const returnTo = req.query.returnTo || req.body.returnTo || '';
    try {
        const email = sanitize(req.body.email || '').toLowerCase();
        const password = req.body.password || '';

        if (!email || !password) {
            return res.status(400).render('admin/login', {
                title: 'Admin Login — SV Real Estates',
                error: 'Email and password are required',
                returnTo,
                layout: false
            });
        }

        const context = await findUser(email);
        const user = context.user;
        if (!user || !(await bcrypt.compare(password, user.password_hash))) {
            if (context.pool) {
                await writeProductionAudit(context.pool, user || { email, name: email }, 'login_failed', 'Invalid email or password', req.ip);
            } else if (context.db) {
                auditLog(context.db, null, email, 'login_failed', 'user', null, 'Invalid email or password', req.ip);
            }
            return res.status(401).render('admin/login', {
                title: 'Admin Login — SV Real Estates',
                error: 'Invalid email or password',
                returnTo,
                layout: false
            });
        }

        req.session.userId = user.id;
        req.session.userName = user.name;
        req.session.userEmail = user.email;
        req.session.userRole = user.role;

        await updateLastLogin(context, user, req.ip, 'login', 'Successful login');

        const defaultLanding = getLandingPage(user.role);
        let targetUrl = defaultLanding;
        if (returnTo && returnTo.startsWith('/admin/') && !returnTo.startsWith('//')) {
            const cleanTarget = returnTo.split('?')[0].replace(/\/+$/, '');
            if (cleanTarget !== '/admin/login' && cleanTarget !== '/admin/logout') {
                if (user.role === 'superadmin') {
                    targetUrl = returnTo;
                } else {
                    const perms = context.pool
                        ? await getProductionPermissions(context.pool)
                        : getAdminPermissions(context.db);
                    if (cleanTarget.startsWith('/admin/dashboard') && perms.dashboard) targetUrl = returnTo;
                    else if (cleanTarget.startsWith('/admin/properties') && perms.properties) targetUrl = returnTo;
                    else if (cleanTarget.startsWith('/admin/leads') && perms.leads) targetUrl = returnTo;
                    else if (cleanTarget.startsWith('/admin/appointments') && perms.appointments) targetUrl = returnTo;
                    else if (cleanTarget.startsWith('/admin/crm') && perms.crm) targetUrl = returnTo;
                }
            }
        }

        req.session.save((saveErr) => {
            if (saveErr) {
                console.error('[AUTH] Session persistence failed:', saveErr.message);
                req.session.destroy(() => {});
                return res.status(503).render('admin/login', {
                    title: 'Admin Login — SV Real Estates',
                    error: 'Login service is temporarily unavailable. Please try again.',
                    returnTo,
                    layout: false
                });
            }
            return res.redirect(targetUrl);
        });
    } catch (err) {
        console.error('[AUTH] Login failed:', err.message);
        return res.status(503).render('admin/login', {
            title: 'Admin Login — SV Real Estates',
            error: 'Login service is temporarily unavailable. Please try again.',
            returnTo,
            layout: false
        });
    }
});

// GET /admin/logout
router.get('/logout', async (req, res) => {
    try {
        if (req.session && req.session.userId) {
            const user = {
                id: req.session.userId,
                name: req.session.userName
            };
            if (process.env.VERCEL) {
                const pool = getPgPool();
                if (pool) await writeProductionAudit(pool, user, 'logout', 'User logged out', req.ip);
            } else {
                auditLog(getDb(), user.id, user.name, 'logout', 'user', user.id, null, req.ip);
            }
        }
    } catch (error) {
        console.error('[AUTH] Logout audit failed:', error.message);
    }
    req.session.destroy(() => {
        res.clearCookie('sv.sid');
        res.redirect('/admin/login');
    });
});

module.exports = router;
