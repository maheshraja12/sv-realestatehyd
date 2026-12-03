/**
 * Persistent PostgreSQL appointments API for Vercel.
 * Production never falls back to instance-local SQLite.
 */
const express = require('express');
const crypto = require('node:crypto');
const router = express.Router();
const { getPgPool } = require('../../database/postgres');
const { requireAuth } = require('../../middleware/auth');
const { sanitizeObject, validatePhone } = require('../../middleware/validation');

const poolFor = res => {
    const pool = getPgPool();
    if (!pool) res.status(503).json({ error: 'Persistent appointments database unavailable.' });
    return pool;
};
const idOf = value => {
    const id = Number(value);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
};
const roleOf = req => String(req.session?.userRole || '').toLowerCase();
const isAgent = req => roleOf(req) === 'agent';
const isPrivileged = req => ['superadmin', 'admin'].includes(roleOf(req));
const validStatuses = new Set(['requested', 'confirmed', 'rescheduled', 'completed', 'cancelled', 'no_show']);

async function canAdminManage(pool, req) {
    if (roleOf(req) === 'superadmin') return true;
    if (roleOf(req) !== 'admin') return false;
    const result = await pool.query('SELECT value FROM settings WHERE key = $1', ['admin_perm_appointments']);
    return result.rows.length === 0 || ['1', 'true'].includes(result.rows[0].value);
}

async function appointmentAccess(pool, req, appointment) {
    if (isPrivileged(req)) return canAdminManage(pool, req);
    if (!isAgent(req)) return false;
    if (Number(appointment.assigned_agent_id) === Number(req.session.userId)) return true;
    if (!appointment.lead_id) return false;
    const lead = await pool.query(
        'SELECT id FROM leads WHERE id = $1 AND (assigned_to = $2 OR assigned_agent_id = $2)',
        [appointment.lead_id, req.session.userId]
    );
    return lead.rows.length > 0;
}

router.post('/public', async (req, res) => {
    const pool = poolFor(res);
    if (!pool) return;
    const data = sanitizeObject(req.body);
    const customerName = String(data.customer_name || data.full_name || data.name || '').trim();
    const phone = String(data.phone || data.phone_number || '').trim();
    const requestedDate = String(data.requested_date || data.preferred_date || data.appointment_date || '').trim();
    const requestedTime = String(data.requested_time || data.preferred_time || data.appointment_time || '').trim();
    if (!customerName || !phone || !requestedDate) {
        return res.status(400).json({ error: 'Name, phone, and preferred date are required.' });
    }
    if (!validatePhone(phone)) return res.status(400).json({ error: 'Invalid phone number.' });

    try {
        const propertyId = data.property_id ? idOf(data.property_id) : null;
        const leadId = data.lead_id ? idOf(data.lead_id) : null;
        if (data.property_id && !propertyId) return res.status(400).json({ error: 'Invalid property ID.' });
        if (data.lead_id && !leadId) return res.status(400).json({ error: 'Invalid lead ID.' });
        if (propertyId) {
            const property = await pool.query('SELECT id FROM properties WHERE id = $1', [propertyId]);
            if (!property.rows.length) return res.status(404).json({ error: 'Property not found.' });
        }
        if (leadId) {
            const lead = await pool.query('SELECT id FROM leads WHERE id = $1', [leadId]);
            if (!lead.rows.length) return res.status(404).json({ error: 'Lead not found.' });
        }

        const code = 'SV-VISIT-' + Date.now().toString(36).toUpperCase() + '-' + crypto.randomBytes(3).toString('hex').toUpperCase();
        const result = await pool.query(
            'INSERT INTO appointments(appointment_code,lead_id,property_id,customer_name,phone,notes,requested_date,requested_time,status) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id,appointment_code',
            [code, leadId, propertyId, customerName, phone, data.notes || null, requestedDate, requestedTime || null, 'requested']
        );
        return res.status(201).json({
            message: 'Site visit request submitted. Our team will confirm your visit shortly.',
            appointment_code: result.rows[0].appointment_code
        });
    } catch (error) {
        console.error('[CLOUD APPOINTMENT CREATE]', error.message);
        return res.status(503).json({ error: 'Could not save the site visit request. Please try again.' });
    }
});

router.get('/', requireAuth, async (req, res) => {
    const pool = poolFor(res);
    if (!pool) return;
    try {
        if (!isAgent(req) && !(await canAdminManage(pool, req))) {
            return res.status(403).json({ error: 'Appointment access is disabled for this account.' });
        }
        const values = [];
        const where = [];
        if (req.query.status) {
            values.push(String(req.query.status).slice(0, 30));
            where.push('LOWER(a.status) = LOWER($' + values.length + ')');
        }
        if (isAgent(req)) {
            values.push(req.session.userId);
            where.push('(a.assigned_agent_id = $' + values.length + ' OR a.lead_id IN (SELECT id FROM leads WHERE assigned_to = $' + values.length + ' OR assigned_agent_id = $' + values.length + '))');
        }
        const sqlWhere = where.length ? 'WHERE ' + where.join(' AND ') : '';
        const result = await pool.query(
            'SELECT a.*, p.title AS property_title, p.property_code, u.name AS agent_name FROM appointments a LEFT JOIN properties p ON p.id = a.property_id LEFT JOIN users u ON u.id = a.assigned_agent_id ' + sqlWhere + ' ORDER BY a.requested_date ASC, a.id DESC',
            values
        );
        return res.json({ appointments: result.rows });
    } catch (error) {
        console.error('[CLOUD APPOINTMENT LIST]', error.message);
        return res.status(503).json({ error: 'Could not load persistent appointments.' });
    }
});

router.patch('/:id', requireAuth, async (req, res) => {
    const pool = poolFor(res);
    if (!pool) return;
    const id = idOf(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid appointment ID.' });
    const allowed = ['status', 'confirmed_date', 'confirmed_time', 'result_notes', 'feedback_rating', 'feedback_notes', 'customer_id', 'assigned_agent_id'];
    const patch = {};
    allowed.forEach(key => {
        if (Object.prototype.hasOwnProperty.call(req.body, key)) patch[key] = req.body[key];
    });
    if (!Object.keys(patch).length) return res.status(400).json({ error: 'No updates provided.' });
    if (patch.status && !validStatuses.has(String(patch.status))) {
        return res.status(400).json({ error: 'Invalid appointment status.' });
    }
    if (isAgent(req) && Object.prototype.hasOwnProperty.call(patch, 'assigned_agent_id')) {
        return res.status(403).json({ error: 'Agents cannot reassign appointments.' });
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const found = await client.query('SELECT * FROM appointments WHERE id = $1 FOR UPDATE', [id]);
        const appointment = found.rows[0];
        if (!appointment) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Appointment not found.' });
        }
        if (!(await appointmentAccess(client, req, appointment))) {
            await client.query('ROLLBACK');
            return res.status(403).json({ error: 'You cannot manage this appointment.' });
        }
        if (Object.prototype.hasOwnProperty.call(patch, 'assigned_agent_id') && patch.assigned_agent_id !== null && patch.assigned_agent_id !== '') {
            const agentId = idOf(patch.assigned_agent_id);
            if (!agentId) {
                await client.query('ROLLBACK');
                return res.status(400).json({ error: 'Invalid agent ID.' });
            }
            const agent = await client.query("SELECT id FROM users WHERE id = $1 AND role = 'agent' AND is_active = 1", [agentId]);
            if (!agent.rows.length) {
                await client.query('ROLLBACK');
                return res.status(400).json({ error: 'Select an active Agent account.' });
            }
            patch.assigned_agent_id = agentId;
        } else if (patch.assigned_agent_id === '') {
            patch.assigned_agent_id = null;
        }

        const keys = Object.keys(patch);
        const values = keys.map(key => patch[key]);
        const sets = keys.map((key, index) => key + ' = $' + (index + 1));
        sets.push('updated_at = NOW()');
        values.push(id);
        const updated = await client.query(
            'UPDATE appointments SET ' + sets.join(', ') + ' WHERE id = $' + values.length + ' RETURNING *',
            values
        );

        const leadId = appointment.lead_id;
        if (leadId && patch.status && ['confirmed', 'completed'].includes(patch.status)) {
            const nextStage = patch.status === 'confirmed' ? 'site_visit_scheduled' : 'site_visit_completed';
            const lead = await client.query('SELECT id,status,customer_id FROM leads WHERE id = $1 FOR UPDATE', [leadId]);
            if (lead.rows.length) {
                const current = lead.rows[0].status;
                const allowedStages = patch.status === 'confirmed'
                    ? ['new', 'not_contacted', 'contacted', 'qualified', 'interested']
                    : ['new', 'not_contacted', 'contacted', 'qualified', 'interested', 'site_visit_scheduled'];
                if (allowedStages.includes(current)) {
                    await client.query('UPDATE leads SET status = $1, updated_at = NOW() WHERE id = $2', [nextStage, leadId]);
                    await client.query(
                        'INSERT INTO lead_activities(lead_id,customer_id,user_id,user_name,activity_type,title,notes,metadata) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb)',
                        [leadId, lead.rows[0].customer_id, req.session.userId, req.session.userName || 'Staff', 'status_change', 'Lead Pipeline Auto-Progressed: ' + nextStage, 'Site visit ' + appointment.appointment_code + ' updated to ' + patch.status, JSON.stringify({ old_status: current, new_status: nextStage, appointment_id: id })]
                    );
                }
            }
        }
        await client.query(
            'INSERT INTO admin_audit_logs(user_id,user_name,action,entity_type,entity_id,details,ip_address) VALUES($1,$2,$3,$4,$5,$6,$7)',
            [req.session.userId, req.session.userName || 'Staff', 'update', 'appointment', String(id), 'Updated site visit ' + appointment.appointment_code, req.ip || null]
        );
        await client.query('COMMIT');
        return res.json({ message: 'Appointment updated.', appointment: updated.rows[0] });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('[CLOUD APPOINTMENT UPDATE]', error.message);
        return res.status(500).json({ error: 'Could not update the appointment.' });
    } finally {
        client.release();
    }
});

module.exports = router;
