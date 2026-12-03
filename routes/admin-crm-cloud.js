/**
 * PostgreSQL-backed admin CRM pages.
 * Mounted before the legacy SQLite admin router on Vercel.
 */
const express = require('express');
const router = express.Router();
const { getPgPool } = require('../database/postgres');
const { requireAuth, requireSuperAdmin } = require('../middleware/auth');

router.use(requireAuth);

const STAGES = [
    ['new', 'New Lead', '#3b82f6'],
    ['not_contacted', 'Not Contacted', '#64748b'],
    ['contacted', 'Contacted', '#0ea5e9'],
    ['qualified', 'Qualified', '#8b5cf6'],
    ['interested', 'Interested', '#ec4899'],
    ['site_visit_scheduled', 'Site Visit Scheduled', '#f59e0b'],
    ['site_visit_completed', 'Site Visit Completed', '#10b981'],
    ['negotiation', 'Negotiation', '#f97316'],
    ['booking_in_progress', 'Booking in Progress', '#d97706'],
    ['converted', 'Converted', '#059669'],
    ['lost', 'Lost', '#ef4444'],
    ['spam', 'Invalid / Spam', '#6b7280']
];

const isAgent = req => String(req.session?.userRole || '').toLowerCase() === 'agent';
const idOf = value => {
    const id = Number(value);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
};
const pageOf = value => Math.max(1, Number.parseInt(value, 10) || 1);
const poolFor = res => {
    const pool = getPgPool();
    if (!pool) res.status(503).send('Persistent CRM database unavailable.');
    return pool;
};
const rangeDays = value => {
    if (value === 'today') return 1;
    if (value === '7d') return 7;
    if (value === 'this_month') return 31;
    if (value === 'all') return 36500;
    return 30;
};
const rangeLabel = value => ({
    today: 'Today',
    '7d': '7 Days',
    this_month: 'This Month',
    all: 'All Time'
}[value] || '30 Days');

async function gate(req, res, next, feature, agentsAllowed = false) {
    const role = String(req.session?.userRole || '').toLowerCase();
    if (role === 'superadmin') return next();
    if (role === 'agent') return agentsAllowed ? next() : res.redirect('/admin/leads');
    if (role !== 'admin') return res.redirect('/admin/login');

    const pool = poolFor(res);
    if (!pool) return;
    try {
        const result = await pool.query('SELECT value FROM settings WHERE key = $1', ['admin_perm_' + feature]);
        if (feature === 'leads' || (feature === 'appointments' && !result.rows[0]) || ['1', 'true'].includes(result.rows[0]?.value)) return next();
        return res.redirect('/admin/leads');
    } catch (error) {
        console.error('[CRM PAGE PERMISSION]', error.message);
        return res.status(503).send('Could not verify CRM permissions.');
    }
}

function buildLeadFilters(req, startIndex = 1) {
    const values = [];
    const conditions = ['TRUE'];
    if (isAgent(req)) {
        values.push(req.session.userId);
        conditions.push('(l.assigned_to = $' + (startIndex + values.length - 1) + ' OR l.assigned_agent_id = $' + (startIndex + values.length - 1) + ')');
    }
    if (req.query.status) {
        values.push(String(req.query.status).slice(0, 40));
        conditions.push('l.status = $' + (startIndex + values.length - 1));
    }
    if (req.query.category) {
        values.push(String(req.query.category).slice(0, 80));
        conditions.push('(l.property_category = $' + (startIndex + values.length - 1) + ' OR l.property_requirement = $' + (startIndex + values.length - 1) + ')');
    }
    if (req.query.search) {
        values.push('%' + String(req.query.search).slice(0, 100) + '%');
        const n = startIndex + values.length - 1;
        conditions.push('(l.customer_name ILIKE $' + n + ' OR l.phone ILIKE $' + n + ' OR l.lead_code ILIKE $' + n + ')');
    }
    return { values, where: conditions.join(' AND ') };
}

// Super Admin settings and Admin module permissions.
router.get('/settings', requireSuperAdmin, async (req, res) => {
    const pool = poolFor(res);
    if (!pool) return;
    try {
        const [settingRows, staffRows] = await Promise.all([
            pool.query('SELECT key, value FROM settings'),
            pool.query("SELECT id, name, email, role, last_login_at FROM users WHERE role = 'admin' ORDER BY id LIMIT 1")
        ]);
        const settings = {};
        settingRows.rows.forEach(row => { settings[row.key] = row.value; });
        const adminPermissions = {
            dashboard: false, properties: false, leads: true, appointments: true,
            interiors: false, cms: false, settings: false, crm: false, pipeline: false,
            customers: false, followups: false, employees: false, reports: false
        };
        Object.keys(adminPermissions).forEach(key => {
            if (key !== 'leads') adminPermissions[key] = ['1', 'true'].includes(settings['admin_perm_' + key]);
        });
        return res.render('admin/settings', {
            title: 'Settings & Permissions — SV Real Estates Admin',
            settings,
            message: req.query.msg || null,
            error: req.query.err || null,
            staffUser: staffRows.rows[0] || null,
            adminPermissions,
            postgresConfigured: true,
            unreadNotifications: 0
        });
    } catch (error) {
        console.error('[CRM SETTINGS PAGE]', error.message);
        return res.status(500).send('Could not load persistent settings.');
    }
});

router.post('/settings/permissions', requireSuperAdmin, async (req, res) => {
    const pool = poolFor(res);
    if (!pool) return;
    const keys = ['dashboard', 'properties', 'appointments', 'interiors', 'cms', 'settings', 'crm', 'pipeline', 'customers', 'followups', 'employees', 'reports'];
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        for (const key of keys) {
            await client.query(
                'INSERT INTO settings(key, value, updated_at) VALUES($1, $2, NOW()) ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()',
                ['admin_perm_' + key, req.body['perm_' + key] ? '1' : '0']
            );
        }
        await client.query("INSERT INTO settings(key, value, updated_at) VALUES('admin_perm_leads', '1', NOW()) ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = NOW()");
        await client.query(
            "INSERT INTO admin_audit_logs(user_id, user_name, action, entity_type, entity_id, details, ip_address) VALUES($1, $2, 'update', 'permissions', 'admin', 'Updated Normal Admin module permissions', $3)",
            [req.session.userId, req.session.userName || 'Super Admin', req.ip || null]
        );
        await client.query('COMMIT');
        return res.redirect('/admin/settings?msg=Permissions+saved+successfully');
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('[CRM SETTINGS SAVE]', error.message);
        return res.redirect('/admin/settings?err=Failed+to+save+permissions');
    } finally {
        client.release();
    }
});

// Persistent lead inbox. Agents can only see records assigned to them.
router.get('/leads', (req, res, next) => gate(req, res, next, 'leads', true), async (req, res) => {
    const pool = poolFor(res);
    if (!pool) return;
    try {
        const page = pageOf(req.query.page);
        const limit = 25;
        const offset = (page - 1) * limit;
        const filters = buildLeadFilters(req);
        const values = [...filters.values];
        const limitParam = values.length + 1;
        const offsetParam = values.length + 2;
        const [countResult, leadResult, agentResult] = await Promise.all([
            pool.query('SELECT COUNT(*)::int AS count FROM leads l WHERE ' + filters.where, filters.values),
            pool.query(
                'SELECT l.*, p.title AS property_title, p.property_code, u.name AS agent_name FROM leads l LEFT JOIN properties p ON p.id = l.property_id LEFT JOIN users u ON u.id = COALESCE(l.assigned_to, l.assigned_agent_id) WHERE ' + filters.where + ' ORDER BY l.created_at DESC LIMIT $' + limitParam + ' OFFSET $' + offsetParam,
                [...values, limit, offset]
            ),
            isAgent(req) ? Promise.resolve({ rows: [{ id: req.session.userId, name: req.session.userName }] }) : pool.query("SELECT id, name FROM users WHERE is_active = 1 AND role = 'agent' ORDER BY name")
        ]);
        const total = countResult.rows[0]?.count || 0;
        return res.render('admin/leads', {
            title: 'Leads — SV Real Estates Admin',
            leads: leadResult.rows,
            agents: agentResult.rows,
            page,
            totalPages: Math.ceil(total / limit) || 1,
            total,
            search: req.query.search || '',
            status: req.query.status || '',
            category: req.query.category || '',
            unreadNotifications: 0
        });
    } catch (error) {
        console.error('[CLOUD LEAD INBOX]', error.message);
        return res.status(500).send('Could not load leads.');
    }
});

router.get('/leads/:id', (req, res, next) => gate(req, res, next, 'leads', true), async (req, res) => {
    const pool = poolFor(res);
    if (!pool) return;
    const id = idOf(req.params.id);
    if (!id) return res.redirect('/admin/leads');
    try {
        const result = await pool.query(
            'SELECT l.*, p.title AS property_title, p.property_code, p.price AS property_price, p.category AS property_cat, p.locality AS property_locality, u.name AS agent_name FROM leads l LEFT JOIN properties p ON p.id = l.property_id LEFT JOIN users u ON u.id = COALESCE(l.assigned_to, l.assigned_agent_id) WHERE l.id = $1',
            [id]
        );
        const lead = result.rows[0];
        if (!lead || (isAgent(req) && Number(lead.assigned_to) !== Number(req.session.userId) && Number(lead.assigned_agent_id) !== Number(req.session.userId))) {
            return res.redirect('/admin/leads');
        }
        const [activityResult, appointmentResult, agentResult] = await Promise.all([
            pool.query('SELECT a.*, u.name AS staff_name FROM lead_activities a LEFT JOIN users u ON u.id = a.user_id WHERE a.lead_id = $1 ORDER BY a.created_at DESC', [id]),
            pool.query('SELECT * FROM appointments WHERE lead_id = $1 ORDER BY created_at DESC', [id]),
            isAgent(req) ? Promise.resolve({ rows: [{ id: req.session.userId, name: req.session.userName }] }) : pool.query("SELECT id, name FROM users WHERE is_active = 1 AND role = 'agent' ORDER BY name")
        ]);
        const notes = activityResult.rows
            .filter(item => item.activity_type !== 'status_change')
            .map(item => ({ id: item.id, note: item.notes || item.title, note_type: item.activity_type, user_name: item.staff_name || item.user_name, created_at: item.created_at }));
        const statusHistory = activityResult.rows
            .filter(item => item.activity_type === 'status_change')
            .map(item => ({ old_status: item.metadata?.old_status || '', new_status: item.metadata?.new_status || item.title, changed_by_name: item.staff_name || item.user_name, created_at: item.created_at }));
        return res.render('admin/lead-detail', {
            title: 'Lead: ' + (lead.customer_name || lead.full_name || lead.lead_code) + ' — SV Real Estates Admin',
            lead, notes, statusHistory, appointments: appointmentResult.rows,
            agents: agentResult.rows, unreadNotifications: 0
        });
    } catch (error) {
        console.error('[CLOUD LEAD DETAIL]', error.message);
        return res.status(500).send('Could not load lead details.');
    }
});

// CRM overview.
router.get('/crm', (req, res, next) => gate(req, res, next, 'crm', true), async (req, res) => {
    const pool = poolFor(res);
    if (!pool) return;
    try {
        const days = rangeDays(req.query.range);
        const agentId = isAgent(req) ? req.session.userId : null;
        const [stats, stageRows, tasks, activities, visits, overdue, today] = await Promise.all([
            pool.query("SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE status = 'converted')::int AS converted, COALESCE(SUM(estimated_budget_val) FILTER (WHERE status NOT IN ('converted','lost','spam')), 0)::numeric AS pipeline_value FROM leads WHERE created_at >= NOW() - ($1::int * INTERVAL '1 day') AND ($2::bigint IS NULL OR assigned_to = $2 OR assigned_agent_id = $2)", [days, agentId]),
            pool.query('SELECT status, COUNT(*)::int AS count FROM leads WHERE ($1::bigint IS NULL OR assigned_to = $1 OR assigned_agent_id = $1) GROUP BY status', [agentId]),
            pool.query("SELECT t.*, l.customer_name, l.phone FROM follow_up_tasks t LEFT JOIN leads l ON l.id = t.lead_id WHERE t.status = 'pending' AND ($1::bigint IS NULL OR t.assigned_to = $1 OR l.assigned_to = $1 OR l.assigned_agent_id = $1) ORDER BY t.scheduled_at ASC LIMIT 6", [agentId]),
            pool.query('SELECT a.* FROM lead_activities a WHERE ($1::bigint IS NULL OR a.user_id = $1 OR a.lead_id IN (SELECT id FROM leads WHERE assigned_to = $1 OR assigned_agent_id = $1)) ORDER BY a.created_at DESC LIMIT 6', [agentId]),
            pool.query("SELECT COUNT(*)::int AS count FROM appointments a LEFT JOIN leads l ON l.id = a.lead_id WHERE a.status IN ('requested','confirmed') AND ($1::bigint IS NULL OR a.assigned_agent_id = $1 OR l.assigned_to = $1 OR l.assigned_agent_id = $1)", [agentId]),
            pool.query("SELECT COUNT(*)::int AS count FROM follow_up_tasks t LEFT JOIN leads l ON l.id = t.lead_id WHERE t.scheduled_at < NOW() AND t.status = 'pending' AND ($1::bigint IS NULL OR t.assigned_to = $1 OR l.assigned_to = $1 OR l.assigned_agent_id = $1)", [agentId]),
            pool.query("SELECT COUNT(*)::int AS count FROM follow_up_tasks t LEFT JOIN leads l ON l.id = t.lead_id WHERE t.scheduled_at::date = CURRENT_DATE AND t.status = 'pending' AND ($1::bigint IS NULL OR t.assigned_to = $1 OR l.assigned_to = $1 OR l.assigned_agent_id = $1)", [agentId])
        ]);
        const summary = stats.rows[0] || {};
        const stages = STAGES.map(stage => ({
            id: stage[0], name: stage[1], color: stage[2],
            count: Number(stageRows.rows.find(row => row.status === stage[0])?.count || 0)
        }));
        const total = Number(summary.total || 0);
        return res.render('admin/crm-overview', {
            title: 'CRM Overview — SV Real Estates Admin',
            range: req.query.range || '30d',
            rangeName: rangeLabel(req.query.range),
            kpis: {
                totalLeads: total,
                pipelineValue: Number(summary.pipeline_value || 0),
                overdueFollowups: Number(overdue.rows[0]?.count || 0),
                todayFollowups: Number(today.rows[0]?.count || 0),
                siteVisits: Number(visits.rows[0]?.count || 0),
                conversionRate: total ? ((Number(summary.converted || 0) / total) * 100).toFixed(1) : '0.0'
            },
            stages, pendingTasks: tasks.rows, recentActivities: activities.rows
        });
    } catch (error) {
        console.error('[CRM PAGE OVERVIEW]', error.message);
        return res.status(500).send('Could not load CRM overview.');
    }
});

// Sales pipeline.
router.get('/crm/pipeline', (req, res, next) => gate(req, res, next, 'pipeline', true), async (req, res) => {
    const pool = poolFor(res);
    if (!pool) return;
    try {
        const result = isAgent(req)
            ? { rows: [{ id: req.session.userId, name: req.session.userName }] }
            : await pool.query("SELECT id, name FROM users WHERE is_active = 1 AND role = 'agent' ORDER BY name");
        return res.render('admin/crm-pipeline', { title: 'Sales Pipeline (12 Stages) — SV Real Estates Admin', agents: result.rows });
    } catch (error) {
        console.error('[CRM PAGE PIPELINE]', error.message);
        return res.status(500).send('Could not load sales pipeline.');
    }
});

// Customer directory and 360-degree profile.
router.get('/crm/customers', (req, res, next) => gate(req, res, next, 'customers', true), async (req, res) => {
    const pool = poolFor(res);
    if (!pool) return;
    try {
        const page = pageOf(req.query.page);
        const limit = 20;
        const offset = (page - 1) * limit;
        const values = [];
        let where = "c.deal_status <> 'inactive'";
        if (isAgent(req)) {
            values.push(req.session.userId);
            where += ' AND c.assigned_to = $' + values.length;
        }
        if (req.query.search) {
            values.push('%' + String(req.query.search).slice(0, 100) + '%');
            const n = values.length;
            where += ' AND (c.full_name ILIKE $' + n + ' OR c.phone ILIKE $' + n + ' OR c.customer_code ILIKE $' + n + ')';
        }
        if (req.query.deal_status) {
            values.push(String(req.query.deal_status).slice(0, 40));
            where += ' AND c.deal_status = $' + values.length;
        }
        const [totalResult, rows] = await Promise.all([
            pool.query('SELECT COUNT(*)::int AS count FROM customer_profiles c WHERE ' + where, values),
            pool.query('SELECT c.*, u.name AS assigned_agent_name FROM customer_profiles c LEFT JOIN users u ON u.id = c.assigned_to WHERE ' + where + ' ORDER BY c.updated_at DESC LIMIT ' + limit + ' OFFSET ' + offset, values)
        ]);
        const total = Number(totalResult.rows[0]?.count || 0);
        return res.render('admin/crm-customers', {
            title: 'Customer Management — SV Real Estates Admin',
            customers: rows.rows, total, page, totalPages: Math.ceil(total / limit) || 1,
            search: req.query.search || '', deal_status: req.query.deal_status || ''
        });
    } catch (error) {
        console.error('[CRM PAGE CUSTOMERS]', error.message);
        return res.status(500).send('Could not load customer directory.');
    }
});

router.get('/crm/customers/:id', (req, res, next) => gate(req, res, next, 'customers', true), async (req, res) => {
    const pool = poolFor(res);
    if (!pool) return;
    const id = idOf(req.params.id);
    if (!id) return res.redirect('/admin/crm/customers');
    try {
        const result = await pool.query('SELECT c.*, u.name AS assigned_agent_name FROM customer_profiles c LEFT JOIN users u ON u.id = c.assigned_to WHERE c.id = $1', [id]);
        const customer = result.rows[0];
        if (!customer || (isAgent(req) && Number(customer.assigned_to) !== Number(req.session.userId))) return res.redirect('/admin/crm/customers');
        const agentId = isAgent(req) ? req.session.userId : null;
        const [leads, appointments, followups, activities] = await Promise.all([
            pool.query('SELECT l.*, p.title AS property_title FROM leads l LEFT JOIN properties p ON p.id = l.property_id WHERE (l.customer_id = $1 OR l.phone = $2) AND ($3::bigint IS NULL OR l.assigned_to = $3 OR l.assigned_agent_id = $3) ORDER BY l.created_at DESC', [id, customer.phone, agentId]),
            pool.query('SELECT a.*, p.title AS property_title, u.name AS agent_name FROM appointments a LEFT JOIN properties p ON p.id = a.property_id LEFT JOIN users u ON u.id = a.assigned_agent_id WHERE (a.customer_id = $1 OR a.phone = $2) AND ($3::bigint IS NULL OR a.assigned_agent_id = $3 OR a.lead_id IN (SELECT id FROM leads WHERE assigned_to = $3 OR assigned_agent_id = $3)) ORDER BY a.requested_date DESC', [id, customer.phone, agentId]),
            pool.query('SELECT t.*, u.name AS assigned_agent_name FROM follow_up_tasks t LEFT JOIN users u ON u.id = t.assigned_to WHERE (t.customer_id = $1 OR t.lead_id IN (SELECT id FROM leads WHERE customer_id = $1)) AND ($2::bigint IS NULL OR t.assigned_to = $2 OR t.lead_id IN (SELECT id FROM leads WHERE assigned_to = $2 OR assigned_agent_id = $2)) ORDER BY t.scheduled_at DESC', [id, agentId]),
            pool.query('SELECT a.*, u.name AS staff_name FROM lead_activities a LEFT JOIN users u ON u.id = a.user_id WHERE (a.customer_id = $1 OR a.lead_id IN (SELECT id FROM leads WHERE customer_id = $1)) AND ($2::bigint IS NULL OR a.user_id = $2 OR a.lead_id IN (SELECT id FROM leads WHERE assigned_to = $2 OR assigned_agent_id = $2)) ORDER BY a.created_at DESC', [id, agentId])
        ]);
        return res.render('admin/crm-customer-detail', {
            title: customer.full_name + ' — Customer 360', customer,
            leads: leads.rows, appointments: appointments.rows, followups: followups.rows, activities: activities.rows
        });
    } catch (error) {
        console.error('[CRM PAGE CUSTOMER DETAIL]', error.message);
        return res.status(500).send('Could not load customer profile.');
    }
});

// Follow-up manager.
router.get('/crm/followups', (req, res, next) => gate(req, res, next, 'followups', true), async (req, res) => {
    const pool = poolFor(res);
    if (!pool) return;
    try {
        const tab = String(req.query.tab || 'today');
        const values = [];
        let where = 'TRUE';
        if (isAgent(req)) {
            values.push(req.session.userId);
            where += ' AND (t.assigned_to = $1 OR l.assigned_to = $1 OR l.assigned_agent_id = $1)';
        }
        if (tab === 'today') where += " AND t.scheduled_at::date = CURRENT_DATE AND t.status = 'pending'";
        else if (tab === 'overdue') where += " AND t.scheduled_at < NOW() AND t.status = 'pending'";
        else if (tab === 'upcoming') where += " AND t.scheduled_at > NOW() AND t.status = 'pending'";
        else if (tab === 'completed') where += " AND t.status = 'completed'";
        const [tasks, counts] = await Promise.all([
            pool.query('SELECT t.*, l.lead_code, l.customer_name, l.phone, l.status AS lead_status, u.name AS assigned_agent_name FROM follow_up_tasks t LEFT JOIN leads l ON l.id = t.lead_id LEFT JOIN users u ON u.id = t.assigned_to WHERE ' + where + ' ORDER BY t.scheduled_at ASC LIMIT 500', values),
            pool.query(
                "SELECT COUNT(*) FILTER (WHERE t.scheduled_at::date = CURRENT_DATE AND t.status = 'pending')::int AS today, COUNT(*) FILTER (WHERE t.scheduled_at < NOW() AND t.status = 'pending')::int AS overdue, COUNT(*) FILTER (WHERE t.scheduled_at > NOW() AND t.status = 'pending')::int AS upcoming, COUNT(*) FILTER (WHERE t.status = 'completed')::int AS completed, COUNT(*)::int AS all FROM follow_up_tasks t LEFT JOIN leads l ON l.id = t.lead_id WHERE " + (isAgent(req) ? '(t.assigned_to = $1 OR l.assigned_to = $1 OR l.assigned_agent_id = $1)' : 'TRUE'),
                isAgent(req) ? [req.session.userId] : []
            )
        ]);
        return res.render('admin/crm-followups', { title: 'Follow-up Manager — SV Real Estates Admin', tasks: tasks.rows, counts: counts.rows[0], currentTab: tab });
    } catch (error) {
        console.error('[CRM PAGE FOLLOWUPS]', error.message);
        return res.status(500).send('Could not load follow-up manager.');
    }
});

// Super Admin staff directory.
router.get('/crm/employees', requireSuperAdmin, async (req, res) => {
    const pool = poolFor(res);
    if (!pool) return;
    try {
        const result = await pool.query(
            "SELECT u.id, u.name, u.email, u.role, u.is_active, u.phone, u.designation, u.team_id, t.name AS team_name, (SELECT COUNT(*)::int FROM leads l WHERE l.assigned_to = u.id OR l.assigned_agent_id = u.id) AS assigned_leads_count, (SELECT COUNT(*)::int FROM follow_up_tasks f WHERE f.assigned_to = u.id AND f.status = 'pending') AS pending_tasks_count, (SELECT COUNT(*)::int FROM appointments a WHERE a.assigned_agent_id = u.id AND a.status = 'completed') AS completed_visits_count, (SELECT COUNT(*)::int FROM leads l WHERE (l.assigned_to = u.id OR l.assigned_agent_id = u.id) AND l.status = 'converted') AS converted_count FROM users u LEFT JOIN crm_teams t ON t.id = u.team_id ORDER BY CASE u.role WHEN 'superadmin' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, u.id"
        );
        return res.render('admin/crm-employees', { title: 'Employees & Teams — SV Real Estates Admin', employees: result.rows });
    } catch (error) {
        console.error('[CRM PAGE EMPLOYEES]', error.message);
        return res.status(500).send('Could not load staff accounts.');
    }
});

// Admin reports.
router.get('/crm/reports', (req, res, next) => gate(req, res, next, 'reports', false), async (req, res) => {
    const pool = poolFor(res);
    if (!pool) return;
    try {
        const days = rangeDays(req.query.range);
        const [stats, stageRows, sources, leaders, visits] = await Promise.all([
            pool.query("SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE status = 'converted')::int AS converted, COUNT(*) FILTER (WHERE status IN ('negotiation','booking_in_progress','interested'))::int AS active FROM leads WHERE created_at >= NOW() - ($1::int * INTERVAL '1 day')", [days]),
            pool.query('SELECT status, COUNT(*)::int AS count FROM leads GROUP BY status'),
            pool.query("SELECT COALESCE(source, 'website') AS source_name, COUNT(*)::int AS count FROM leads WHERE created_at >= NOW() - ($1::int * INTERVAL '1 day') GROUP BY source ORDER BY count DESC", [days]),
            pool.query("SELECT u.id, u.name, COUNT(DISTINCT l.id)::int AS total_handled, COUNT(DISTINCT l.id) FILTER (WHERE l.status = 'converted')::int AS converted_count, COUNT(DISTINCT l.id) FILTER (WHERE l.status IN ('site_visit_scheduled','site_visit_completed'))::int AS visits_count FROM users u JOIN leads l ON (l.assigned_to = u.id OR l.assigned_agent_id = u.id) WHERE l.created_at >= NOW() - ($1::int * INTERVAL '1 day') GROUP BY u.id, u.name ORDER BY converted_count DESC, total_handled DESC LIMIT 5", [days]),
            pool.query("SELECT COUNT(*)::int AS count FROM appointments WHERE status = 'completed' AND created_at >= NOW() - ($1::int * INTERVAL '1 day')", [days])
        ]);
        const total = Number(stats.rows[0]?.total || 0);
        const converted = Number(stats.rows[0]?.converted || 0);
        const funnel = STAGES.map(stage => ({
            id: stage[0], name: stage[1], color: stage[2],
            count: Number(stageRows.rows.find(row => row.status === stage[0])?.count || 0)
        }));
        return res.render('admin/crm-reports', {
            title: 'CRM Reports & Analytics — SV Real Estates Admin',
            range: req.query.range || '30d',
            analytics: {
                kpis: {
                    totalLeads: total,
                    conversionRate: total ? ((converted / total) * 100).toFixed(1) : '0.0',
                    siteVisitsDone: Number(visits.rows[0]?.count || 0),
                    activeDeals: Number(stats.rows[0]?.active || 0)
                },
                funnel,
                sources: sources.rows.length ? sources.rows : [{ source_name: 'website', count: total }],
                leaderboard: leaders.rows
            }
        });
    } catch (error) {
        console.error('[CRM PAGE REPORTS]', error.message);
        return res.status(500).send('Could not load CRM reports.');
    }
});

router.get('/crm/import-export', (req, res, next) => gate(req, res, next, 'crm', false), async (req, res) => {
    const pool = poolFor(res);
    if (!pool) return;
    try {
        const result = await pool.query('SELECT COUNT(*)::int AS count FROM leads');
        return res.render('admin/crm-import-export', { title: 'Import & Export — SV Real Estates Admin', totalLeads: result.rows[0].count });
    } catch (error) {
        console.error('[CRM PAGE IMPORT/EXPORT]', error.message);
        return res.status(500).send('Could not load CRM import/export.');
    }
});

router.get('/crm/audit-logs', requireSuperAdmin, async (req, res) => {
    const pool = poolFor(res);
    if (!pool) return;
    try {
        const page = pageOf(req.query.page);
        const limit = 25;
        const offset = (page - 1) * limit;
        const [total, rows] = await Promise.all([
            pool.query('SELECT COUNT(*)::int AS count FROM admin_audit_logs'),
            pool.query('SELECT * FROM admin_audit_logs ORDER BY created_at DESC LIMIT $1 OFFSET $2', [limit, offset])
        ]);
        const count = Number(total.rows[0]?.count || 0);
        return res.render('admin/crm-audit-logs', { title: 'Audit Logs — SV Real Estates Admin', logs: rows.rows, total: count, page, totalPages: Math.ceil(count / limit) || 1 });
    } catch (error) {
        console.error('[CRM PAGE AUDIT]', error.message);
        return res.status(500).send('Could not load audit logs.');
    }
});


// Persistent appointments page. Agents see only visits assigned to them or their leads.
router.get('/appointments', (req, res, next) => gate(req, res, next, 'appointments', true), async (req, res) => {
    const pool = poolFor(res);
    if (!pool) return;
    try {
        const page = pageOf(req.query.page);
        const limit = 25;
        const offset = (page - 1) * limit;
        const values = [];
        const conditions = [];
        if (req.query.status) {
            values.push(String(req.query.status).slice(0, 30));
            conditions.push('LOWER(a.status) = LOWER(
 + values.length + ')');
        }
        if (isAgent(req)) {
            values.push(req.session.userId);
            conditions.push('(a.assigned_agent_id = 
 + values.length + ' OR a.lead_id IN (SELECT id FROM leads WHERE assigned_to = 
 + values.length + ' OR assigned_agent_id = 
 + values.length + '))');
        }
        const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';
        const [totalResult, appointmentResult, agentResult] = await Promise.all([
            pool.query('SELECT COUNT(*)::int AS count FROM appointments a' + where, values),
            pool.query(
                'SELECT a.*, p.title AS property_title, p.property_code, u.name AS agent_name FROM appointments a LEFT JOIN properties p ON p.id = a.property_id LEFT JOIN users u ON u.id = a.assigned_agent_id' + where + ' ORDER BY a.requested_date ASC, a.id DESC LIMIT 
 + (values.length + 1) + ' OFFSET 
 + (values.length + 2),
                [...values, limit, offset]
            ),
            isAgent(req)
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
            status: req.query.status || '',
            unreadNotifications: 0
        });
    } catch (error) {
        console.error('[CLOUD APPOINTMENTS PAGE]', error.message);
        return res.status(503).send('Could not load persistent appointments.');
    }
});

module.exports = router;
