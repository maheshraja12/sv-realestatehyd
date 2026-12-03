/**
 * Persistent PostgreSQL appointments page for Vercel.
 * Agents see only appointments assigned to them or to their leads.
 */
const express = require('express');
const router = express.Router();
const { getPgPool } = require('../database/postgres');
const { requireAuth } = require('../middleware/auth');

router.use(requireAuth);

router.get('/appointments', async (req, res) => {
    const pool = getPgPool();
    if (!pool) return res.status(503).send('Persistent appointments database unavailable.');
    const role = String(req.session?.userRole || '').toLowerCase();
    const isAgent = role === 'agent';
    if (!['superadmin', 'admin', 'agent'].includes(role)) return res.status(403).send('Appointment access denied.');

    try {
        if (role === 'admin') {
            const permission = await pool.query('SELECT value FROM settings WHERE key = $1', ['admin_perm_appointments']);
            if (permission.rows.length && !['1', 'true'].includes(permission.rows[0].value)) {
                return res.redirect('/admin/leads');
            }
        }

        const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
        const limit = 25;
        const offset = (page - 1) * limit;
        const status = req.query.status ? String(req.query.status).slice(0, 30) : null;
        const agentId = isAgent ? req.session.userId : null;
        const where = 'WHERE ($1::text IS NULL OR LOWER(a.status) = LOWER($1)) AND ($2::bigint IS NULL OR a.assigned_agent_id = $2 OR a.lead_id IN (SELECT id FROM leads WHERE assigned_to = $2 OR assigned_agent_id = $2))';

        const [totalResult, appointmentResult, agentResult] = await Promise.all([
            pool.query('SELECT COUNT(*)::int AS count FROM appointments a ' + where, [status, agentId]),
            pool.query(
                'SELECT a.*, p.title AS property_title, p.property_code, u.name AS agent_name FROM appointments a LEFT JOIN properties p ON p.id = a.property_id LEFT JOIN users u ON u.id = a.assigned_agent_id ' + where + ' ORDER BY a.requested_date ASC, a.id DESC LIMIT $3 OFFSET $4',
                [status, agentId, limit, offset]
            ),
            isAgent
                ? Promise.resolve({ rows: [{ id: req.session.userId, name: req.session.userName }] })
                : pool.query("SELECT id, name FROM users WHERE role = 'agent' AND is_active = 1 ORDER BY name")
        ]);

        const total = Number(totalResult.rows[0]?.count || 0);
        return res.render('admin/appointments', {
            title: 'Site Visits — SV Real Estates Admin',
            appointments: appointmentResult.rows,
            agents: agentResult.rows,
            page,
            totalPages: Math.ceil(total / limit) || 1,
            total,
            status: status || '',
            unreadNotifications: 0
        });
    } catch (error) {
        console.error('[CLOUD APPOINTMENTS PAGE]', error.message);
        return res.status(503).send('Could not load persistent appointments.');
    }
});

module.exports = router;
