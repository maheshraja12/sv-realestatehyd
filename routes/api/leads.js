/**
 * Lead Management API
 */
const express = require('express');
const crypto = require('node:crypto');
const router = express.Router();
function normalizeLeadSource(src) {
    if (!src) return 'phone';
    const s = String(src).toLowerCase().trim().replace(/[\s_-]+/g, '');
    if (s.includes('phone') || s.includes('call')) return 'phone';
    if (s.includes('walk') || s.includes('office') || s.includes('visit')) return 'walkin';
    if (s.includes('refer')) return 'referral';
    if (s.includes('chat') || s.includes('bot')) return 'chatbot';
    if (s.includes('web') || s.includes('site') || s.includes('form') || s.includes('property')) return 'website';
    return 'other';
}

const { getDb } = require('../../database/db');
const { cloudLeadsConfigured, submitCloudLead, listCloudLeads } = require('../../database/cloud-leads');
const { requireAuth, auditLog, notifyAllAdmins, logLeadActivity } = require('../../middleware/auth');
const { sanitizeObject, validateEnquiryData } = require('../../middleware/validation');
const { insertEnquiry, fetchEnquiries, getEnquiryById, isMySqlConfigured, updateEnquiryStatus } = require('../../database/mysql');
const { 
    isPostgresConfigured, 
    insertLead: insertPgLead, 
    fetchLeads: fetchPgLeads, 
    getLeadById: getPgLeadById, 
    updateLeadStatus: updatePgLeadStatus,
    getPgPool 
} = require('../../database/postgres');

// Generate unique lead code
function generateLeadCode() {
    const db = getDb();
    const lastLead = db.prepare("SELECT lead_code FROM leads ORDER BY id DESC LIMIT 1").get();
    let nextNum = 1;
    if (lastLead && lastLead.lead_code) {
        const match = lastLead.lead_code.match(/SV-LEAD-(\d+)/);
        if (match) nextNum = parseInt(match[1], 10) + 1;
    }
    let code = `SV-LEAD-${String(nextNum).padStart(6, '0')}`;
    const checkStmt = db.prepare("SELECT id FROM leads WHERE lead_code = ?");
    while (checkStmt.get(code)) {
        nextNum++;
        code = `SV-LEAD-${String(nextNum).padStart(6, '0')}`;
    }
    return code;
}

// ── Public Endpoint ───────────────────────────────────────

// POST /api/leads/public — Submit enquiry (public)
router.post('/public', async (req, res) => {
    try {
        const db = process.env.VERCEL ? null : getDb();
        const data = sanitizeObject(req.body);
        const errors = validateEnquiryData(data);
        if (errors.length > 0) return res.status(400).json({ errors });

        // Production submissions must be confirmed by the persistent Supabase database.
        // Never report success from Vercel's temporary /tmp SQLite database.
        if (process.env.VERCEL) {
            if (!cloudLeadsConfigured()) {
                return res.status(503).json({ error: 'The enquiry service is temporarily unavailable. Please call our office directly.' });
            }

            const customerName = String(data.full_name || data.customer_name || 'Interested Buyer').trim();
            const rawPhone = String(data.phone_number || data.phone || '').trim();
            const digitsOnly = rawPhone.replace(/[^0-9]/g, '');
            const cleanPhone = digitsOnly.length === 12 && digitsOnly.startsWith('91')
                ? digitsOnly.slice(2)
                : (digitsOnly.length >= 10 ? digitsOnly.slice(-10) : rawPhone);
            const appointmentDate = data.appointment_date || data.preferred_visit_date || null;
            const appointmentTime = data.appointment_time || '10:00 AM - 12:00 PM';
            const propertyReq = data.property_requirement || data.property_category || 'Residential Plot';
        const leadCategory = data.lead_category || (
            propertyReq.toLowerCase().includes('interior') ||
            propertyReq.toLowerCase().includes('modular') ||
            propertyReq.toLowerCase().includes('renovation')
                ? 'Home Interiors'
                : 'Property Buying'
        );
        const serviceType = data.service_type || (leadCategory === 'Home Interiors' ? 'interiors' : 'real_estate');
            const validSources = ['website', 'chatbot', 'phone', 'walkin', 'referral', 'other'];
            const validPrefs = ['phone', 'whatsapp', 'email', 'any'];
            const source = data.source && validSources.includes(data.source) ? data.source : 'website';
            const contactPref = data.contact_preference && validPrefs.includes(data.contact_preference) ? data.contact_preference : 'phone';
            const leadCode = `SV-LEAD-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

            const saved = await submitCloudLead({
                lead_code: leadCode,
                customer_name: customerName,
                full_name: customerName,
                phone: cleanPhone,
                phone_number: cleanPhone,
                email: data.email || null,
                property_id: data.property_id || null,
                property_category: propertyReq,
                property_requirement: propertyReq,
                budget: data.budget || 'Consult / Market Price',
                preferred_location: data.preferred_location || 'Hyderabad',
                message: data.message || `Requirement: ${propertyReq}`,
                contact_preference: contactPref,
                appointment_date: appointmentDate,
                appointment_time: appointmentTime,
                source,
                status: 'new'
            });

            if (!saved.success || !saved.data) {
                console.error('[ENQUIRY] Supabase did not confirm persistence:', saved.error || 'No saved row returned');
                return res.status(503).json({ error: 'We could not confirm that your enquiry was saved. Please try again or call our office.' });
            }

            console.log(`✅ [SUPABASE] Enquiry saved: ${saved.data.lead_code || leadCode}`);
            return res.status(201).json({
                message: 'Thank you for contacting SV Real Estates Hyderabad. Your enquiry has been received.',
                lead_code: saved.data.lead_code || leadCode,
                reference: saved.data.lead_code || leadCode
            });
        }

        const leadCode = generateLeadCode();

        // Normalize customer name
        const customerName = (data.full_name || data.customer_name || 'Interested Buyer').trim();

        // Normalize phone number (handle +91, spaces, dashes)
        const rawPhone = String(data.phone_number || data.phone || '').trim();
        const digitsOnly = rawPhone.replace(/[^0-9]/g, '');
        const cleanPhone = digitsOnly.length === 12 && digitsOnly.startsWith('91') ? digitsOnly.slice(2) : (digitsOnly.length >= 10 ? digitsOnly.slice(-10) : rawPhone);

        // Normalize appointment date and time
        const appointmentDate = data.appointment_date || data.preferred_visit_date || null;
        const appointmentTime = data.appointment_time || '10:00 AM - 12:00 PM';

        // Normalize property requirement
        const propertyReq = data.property_requirement || data.property_category || 'Residential Plot';
        const leadCategory = data.lead_category || (
            propertyReq.toLowerCase().includes('interior') ||
            propertyReq.toLowerCase().includes('modular') ||
            propertyReq.toLowerCase().includes('renovation')
                ? 'Home Interiors'
                : 'Property Buying'
        );
        const serviceType = data.service_type || (leadCategory === 'Home Interiors' ? 'interiors' : 'real_estate');

        // Prevent rapid accidental double-clicks (same phone within 2 seconds)
        const recent = db.prepare(`
            SELECT id FROM leads 
            WHERE (phone = ? OR phone_number = ?) AND created_at > datetime('now', '-2 seconds')
        `).get(cleanPhone, cleanPhone);
        if (recent) {
            return res.status(409).json({ 
                error: 'Enquiry received! Our team will contact you shortly.',
                lead_code: null
            });
        }

        // Normalize source to allowed enum values in DB schema
        const validSources = ['website', 'chatbot', 'phone', 'walkin', 'referral', 'other'];
        const source = (data.source && validSources.includes(data.source)) ? data.source : 'website';

        // Normalize contact preference
        const validPrefs = ['phone', 'whatsapp', 'email', 'any'];
        const contactPref = (data.contact_preference && validPrefs.includes(data.contact_preference)) ? data.contact_preference : 'phone';

        console.log(`\n🔔 [NEW ENQUIRY RECEIVED] Code: ${leadCode} | Name: ${customerName} | Phone: ${cleanPhone} | Requirement: ${propertyReq} | Date: ${appointmentDate || 'Immediate'} ${appointmentTime}`);

        // ── PostgreSQL / Supabase Cloud Database Persistence ──────
        let pgRecord = null;
        if (isPostgresConfigured()) {
            const pgResult = await insertPgLead({
                lead_code: leadCode,
                customer_name: customerName,
                full_name: customerName,
                phone: cleanPhone,
                phone_number: cleanPhone,
                email: data.email || null,
                property_id: data.property_id,
                property_category: propertyReq,
                property_requirement: propertyReq,
                budget: data.budget || 'Consult / Market Price',
                preferred_location: data.preferred_location || 'Hyderabad',
                message: data.message || `Requirement: ${propertyReq}`,
                contact_preference: contactPref,
                appointment_date: appointmentDate,
                appointment_time: appointmentTime,
                source: source,
                status: 'new'
            });

            if (pgResult.success) {
                pgRecord = pgResult.data;
                console.log(`✅ [POSTGRES] Successfully stored cloud lead #${pgRecord ? pgRecord.id : 'OK'} for ${customerName}`);
            } else if (!pgResult.notConfigured) {
                console.error('❌ [POSTGRES] insertLead failed:', pgResult.error);
            }
        }

        // ── MySQL Database Persistence ────────────────────────────
        let mysqlRecord = null;
        if (isMySqlConfigured()) {
            const todayStr = new Date().toISOString().slice(0, 10);
            const sqlResult = await insertEnquiry({
                full_name: customerName,
                phone_number: cleanPhone,
                appointment_date: appointmentDate || todayStr,
                appointment_time: appointmentTime,
                property_requirement: propertyReq,
                email: data.email || null,
                message: data.message || null,
                status: 'New'
            });

            if (!sqlResult.success && !sqlResult.notConfigured) {
                console.error('❌ MySQL insert failed:', sqlResult.error);
                return res.status(500).json({ 
                    error: `Database error: Failed to save enquiry to MySQL (${sqlResult.error})` 
                });
            }
            mysqlRecord = sqlResult.data;
            console.log(`✅ [MYSQL] Successfully stored enquiry #${mysqlRecord ? mysqlRecord.id : 'OK'} for ${customerName}`);
        }

        let result = null;
        let finalLeadCode = leadCode;
        let attempts = 0;
        const insertStmt = db.prepare(`
            INSERT INTO leads (
                lead_code, customer_name, full_name, phone, phone_number, email, property_id,
                property_category, property_requirement, lead_category, service_type, budget, preferred_location,
                message, contact_preference, preferred_visit_date, appointment_date, appointment_time,
                consent, source, status
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 'new')
        `);

        while (!result && attempts < 5) {
            attempts++;
            try {
                result = insertStmt.run(
                    finalLeadCode,
                    customerName,
                    customerName,
                    cleanPhone,
                    cleanPhone,
                    data.email || null,
                    data.property_id ? parseInt(data.property_id) : null,
                    propertyReq,
                    propertyReq,
                    leadCategory,
                    serviceType,
                    data.budget || 'Consult / Market Price',
                    data.preferred_location || 'Hyderabad',
                    data.message || `Requirement: ${propertyReq}`,
                    contactPref,
                    appointmentDate,
                    appointmentDate,
                    appointmentTime,
                    source
                );
            } catch (insertErr) {
                if (insertErr.message && insertErr.message.includes('leads.lead_code') && attempts < 5) {
                    finalLeadCode = generateLeadCode();
                    continue;
                }
                throw insertErr;
            }
        }

        // Record initial status in history
        db.prepare(`
            INSERT INTO lead_status_history (lead_id, old_status, new_status, changed_by)
            VALUES (?, NULL, 'new', NULL)
        `).run(result.lastInsertRowid);

        // If appointment date is provided, create linked site visit appointment record
        if (appointmentDate) {
            try {
                const lastApt = db.prepare("SELECT appointment_code FROM appointments ORDER BY id DESC LIMIT 1").get();
                let aptNum = 1;
                if (lastApt && lastApt.appointment_code) {
                    const match = lastApt.appointment_code.match(/SV-VISIT-(\d+)/);
                    if (match) aptNum = parseInt(match[1]) + 1;
                }
                const aptCode = `SV-VISIT-${String(aptNum).padStart(5, '0')}`;
                db.prepare(`
                    INSERT INTO appointments (
                        appointment_code, lead_id, property_id, customer_name, phone,
                        notes, requested_date, requested_time, status
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'requested')
                `).run(
                    aptCode,
                    result.lastInsertRowid,
                    data.property_id ? parseInt(data.property_id) : null,
                    customerName,
                    cleanPhone,
                    `Customer requirement: ${propertyReq}`,
                    appointmentDate,
                    appointmentTime
                );
            } catch (aptErr) {
                console.error('Error creating linked appointment for lead:', aptErr);
            }
        }

        // Notify admins
        const propertyInfo = data.property_id 
            ? db.prepare('SELECT title FROM properties WHERE id = ?').get(data.property_id)
            : null;
        
        const visitText = appointmentDate ? ` · Visit: ${appointmentDate} (${appointmentTime})` : '';
        notifyAllAdmins(db, 'lead',
            `New Enquiry: ${customerName}`,
            `${customerName} (${cleanPhone}) · Looking for: ${propertyReq}${visitText}${propertyInfo ? ` · Prop: ${propertyInfo.title}` : ''}. Ref: ${finalLeadCode}`,
            `/admin/leads/${result.lastInsertRowid}`
        );
        
        res.status(201).json({
            message: `Thank you for contacting SV Real Estates Hyderabad. Your enquiry has been received.`,
            lead_code: finalLeadCode,
            reference: finalLeadCode
        });
    } catch (err) {
        console.error('Create lead error:', err);
        res.status(500).json({ error: 'Failed to submit enquiry. Please try again.' });
    }
});

// ── Admin Endpoints ───────────────────────────────────────

// POST /api/leads — Create new lead manually (admin/crm)
router.post('/', requireAuth, async (req, res) => {
    if (!['admin','superadmin'].includes(String(req.session.userRole || '').toLowerCase())) return res.status(403).json({ error: 'Only administrators can create leads.' });
    try {
        const data = sanitizeObject(req.body);
        if (process.env.VERCEL) {
            const pool = getPgPool();
            if (!pool) return res.status(503).json({ error: 'Persistent database unavailable; lead was not saved.' });
            const customerName = String(data.customer_name || data.full_name || '').trim();
            const rawPhone = String(data.phone || data.phone_number || '').trim();
            if (!customerName || !rawPhone) return res.status(400).json({ error: 'Customer Name and Phone Number are required.' });
            const digitsOnly = rawPhone.replace(/[^0-9]/g, '');
            const cleanPhone = digitsOnly.length === 12 && digitsOnly.startsWith('91') ? digitsOnly.slice(2) : (digitsOnly.length >= 10 ? digitsOnly.slice(-10) : rawPhone);
            const assignedAgentId = data.assigned_agent_id ? Number(data.assigned_agent_id) : (data.assigned_to ? Number(data.assigned_to) : null);
            if (assignedAgentId) {
                const agentRow = await pool.query("SELECT id FROM users WHERE id=$1 AND role='agent' AND is_active=1",[assignedAgentId]);
                if (!agentRow.rows.length) return res.status(400).json({ error: 'Choose an active agent account.' });
            }
            const leadCode = 'SV-LEAD-' + Date.now().toString(36).toUpperCase() + '-' + require('node:crypto').randomBytes(3).toString('hex').toUpperCase();
            const propertyReq = data.property_requirement || data.property_category || 'Residential Plot';
            const source = normalizeLeadSource(data.source), priority = data.priority || 'medium', status = data.status || 'new';
            const budget = data.budget || 'Consult / Market Price', preferredLocation = data.preferred_location || 'Hyderabad', notes = data.notes || data.message || null;
            const saved = await pool.query(
                'INSERT INTO leads(lead_code,customer_name,full_name,phone,phone_number,email,property_requirement,property_category,budget,preferred_location,message,source,status,priority,assigned_agent_id,assigned_to,next_follow_up,next_follow_up_date) VALUES($1,$2,$2,$3,$3,$4,$5,$5,$6,$7,$8,$9,$10,$11,$12,$12,$13,$13) RETURNING id,lead_code',
                [leadCode,customerName,cleanPhone,data.email||null,propertyReq,budget,preferredLocation,notes,source,status,priority,assignedAgentId,data.next_follow_up||null]
            );
            await pool.query("INSERT INTO lead_activities(lead_id,user_id,user_name,activity_type,title,notes) VALUES($1,$2,$3,'note','Lead Created',$4)",[saved.rows[0].id,req.session.userId,req.session.userName||'Admin','Lead created manually via CRM']);
            await pool.query("INSERT INTO admin_audit_logs(user_id,user_name,action,entity_type,entity_id,details,ip_address) VALUES($1,$2,'CREATE','lead',$3,$4,$5)",[req.session.userId,req.session.userName||'Admin',String(saved.rows[0].id),'Created '+leadCode+' for '+customerName,req.ip||null]);
            return res.status(201).json({success:true,message:'Lead created successfully',lead_id:saved.rows[0].id,lead_code:saved.rows[0].lead_code});
        }
        const db = getDb();
        const customerName = String(data.customer_name || data.full_name || '').trim();
        const rawPhone = String(data.phone || data.phone_number || '').trim();
        if (!customerName || !rawPhone) {
            return res.status(400).json({ error: 'Customer Name and Phone Number are required' });
        }

        const digitsOnly = rawPhone.replace(/[^0-9]/g, '');
        const cleanPhone = digitsOnly.length === 12 && digitsOnly.startsWith('91')
            ? digitsOnly.slice(2)
            : (digitsOnly.length >= 10 ? digitsOnly.slice(-10) : rawPhone);

        const leadCode = generateLeadCode();
        const propertyReq = data.property_requirement || data.property_category || 'Residential Plot';
        const source = normalizeLeadSource(data.source);
        const priority = data.priority || 'medium';
        const status = data.status || 'new';
        const budget = data.budget || 'Consult / Market Price';
        const preferredLocation = data.preferred_location || 'Hyderabad';
        const notes = data.notes || data.message || null;
        const assignedAgentId = data.assigned_agent_id ? parseInt(data.assigned_agent_id) : (data.assigned_to ? parseInt(data.assigned_to) : null);
        const nextFollowUp = data.next_follow_up || null;

        // 1. Insert into persistent Supabase Postgres if configured
        if (isPostgresConfigured()) {
            try {
                await insertPgLead({
                    lead_code: leadCode,
                    customer_name: customerName,
                    phone: cleanPhone,
                    email: data.email || null,
                    property_requirement: propertyReq,
                    property_category: propertyReq,
                    budget: budget,
                    preferred_location: preferredLocation,
                    message: notes,
                    source: source,
                    status: status,
                    priority: priority,
                    assigned_agent_id: assignedAgentId,
                    assigned_to: assignedAgentId,
                    next_follow_up: nextFollowUp
                });
            } catch (pgErr) {
                console.warn('Postgres lead insert notice:', pgErr.message);
            }
        }

        // 2. Insert into SQLite leads table
        let leadId = null;
        if (db && typeof db.prepare === 'function') {
            const insertStmt = db.prepare(`
                INSERT INTO leads (
                    lead_code, customer_name, full_name, phone, phone_number, email,
                    property_category, property_requirement, lead_category, budget, preferred_location,
                    message, source, status, priority, assigned_agent_id, assigned_to, next_follow_up
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `);
            const result = insertStmt.run(
                leadCode,
                customerName,
                customerName,
                cleanPhone,
                cleanPhone,
                data.email || null,
                propertyReq,
                propertyReq,
                'Property Buying',
                budget,
                preferredLocation,
                notes,
                source,
                status,
                priority,
                assignedAgentId,
                assignedAgentId,
                nextFollowUp
            );
            leadId = result.lastInsertRowid;

            // Log activity
            logLeadActivity(db, {
                leadId: leadId,
                userId: req.session ? req.session.userId : null,
                userName: req.session ? req.session.userName : 'Admin',
                type: 'note',
                title: 'Lead Created',
                notes: `Lead added manually via CRM (${source}). Initial status: ${status}`
            });

            // Status history
            db.prepare(`
                INSERT INTO lead_status_history (lead_id, old_status, new_status, changed_by)
                VALUES (?, NULL, ?, ?)
            `).run(leadId, status, req.session ? req.session.userId : null);

            // Audit log
            auditLog(
                db,
                req.session ? req.session.userId : null,
                req.session ? req.session.userName : 'Admin',
                'CREATE',
                'lead',
                leadId,
                `Created lead ${leadCode} for ${customerName} (${cleanPhone})`
            );
        }

        res.status(201).json({
            success: true,
            message: 'Lead created successfully',
            lead_id: leadId,
            lead_code: leadCode
        });
    } catch (err) {
        console.error('Admin create lead error:', err);
        res.status(500).json({ error: 'Failed to create lead: ' + err.message });
    }
});

// GET /api/leads — List leads (admin)
router.get('/', requireAuth, async (req, res) => {
    const db = process.env.VERCEL ? null : getDb();
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 25;
    const offset = (page - 1) * limit;

    // Production reads always come from the same persistent Supabase database used by public submissions.
    // Return an empty list as a valid result; never silently replace it with instance-local SQLite.
    if (process.env.VERCEL) {
        const pool = getPgPool();
        if (!pool) return res.status(503).json({ error: 'Persistent enquiry database is unavailable.' });
        const args = [];
        let where = 'TRUE';
        if (req.session.userRole === 'agent') {
            args.push(req.session.userId);
            where += ' AND (l.assigned_to = $' + args.length + ' OR l.assigned_agent_id = $' + args.length + ')';
        }
        if (req.query.status) { args.push(req.query.status); where += ' AND l.status = $' + args.length; }
        if (req.query.category) { args.push(req.query.category); where += ' AND l.property_category = $' + args.length; }
        if (req.query.search) {
            args.push('%' + String(req.query.search).slice(0, 100) + '%');
            where += ' AND (l.customer_name ILIKE $' + args.length + ' OR l.phone ILIKE $' + args.length + ' OR l.email ILIKE $' + args.length + ' OR l.lead_code ILIKE $' + args.length + ')';
        }
        try {
            const totalResult = await pool.query('SELECT COUNT(*)::int AS count FROM leads l WHERE ' + where, args);
            const total = totalResult.rows[0].count;
            const listArgs = args.concat([limit, offset]);
            const rows = await pool.query(
                'SELECT l.*, p.title AS property_title, p.property_code, u.name AS agent_name FROM leads l LEFT JOIN properties p ON p.id=l.property_id LEFT JOIN users u ON u.id=COALESCE(l.assigned_to,l.assigned_agent_id) WHERE ' + where + ' ORDER BY l.created_at DESC LIMIT $' + (args.length + 1) + ' OFFSET $' + (args.length + 2),
                listArgs
            );
            return res.json({ leads: rows.rows, total, page, totalPages: Math.ceil(total / limit) || 1 });
        } catch (cloudError) {
            console.error('[API LEADS] Persistent listing failed:', cloudError.message);
            return res.status(502).json({ error: 'Unable to load leads from the persistent database.' });
        }
    }

    // Check PostgreSQL / Supabase cloud first
    if (isPostgresConfigured()) {
        try {
            const pgResult = await fetchPgLeads({
                status: req.query.status,
                search: req.query.search,
                category: req.query.category,
                limit,
                offset
            });
            if (pgResult.success && pgResult.data.length > 0) {
                const leads = pgResult.data.map(e => ({
                    id: e.id,
                    lead_code: e.lead_code || `SV-LEAD-${String(e.id).padStart(5, '0')}`,
                    full_name: e.full_name || e.customer_name,
                    customer_name: e.customer_name || e.full_name,
                    phone_number: e.phone_number || e.phone,
                    phone: e.phone || e.phone_number,
                    email: e.email,
                    appointment_date: e.appointment_date,
                    appointment_time: e.appointment_time,
                    property_requirement: e.property_requirement,
                    property_category: e.property_category || e.property_requirement,
                    budget: e.budget,
                    preferred_location: e.preferred_location,
                    message: e.message,
                    status: (e.status || 'new').toLowerCase(),
                    created_at: e.created_at,
                    property_title: null,
                    agent_name: 'Unassigned'
                }));
                return res.json({ leads, total: pgResult.count, page, totalPages: Math.ceil(pgResult.count / limit) });
            }
        } catch (pgErr) {
            console.error('Error fetching leads from PostgreSQL in API:', pgErr);
        }
    }

    if (isMySqlConfigured()) {
        try {
            const sqlResult = await fetchEnquiries({
                status: req.query.status,
                search: req.query.search,
                limit,
                offset
            });
            if (sqlResult.success && sqlResult.data.length > 0) {
                const leads = sqlResult.data.map(e => ({
                    id: e.id,
                    lead_code: e.lead_code || `SV-ENQ-${String(e.id).padStart(5, '0')}`,
                    full_name: e.full_name,
                    customer_name: e.full_name,
                    phone_number: e.phone_number,
                    phone: e.phone_number,
                    appointment_date: e.appointment_date,
                    appointment_time: e.appointment_time,
                    property_requirement: e.property_requirement,
                    property_category: e.property_requirement,
                    status: (e.status || 'New').toLowerCase(),
                    created_at: e.created_at,
                    property_title: null,
                    agent_name: 'Unassigned'
                }));
                return res.json({ leads, total: sqlResult.count, page, totalPages: Math.ceil(sqlResult.count / limit) });
            }
        } catch (sqlErr) {
            console.error('Error fetching leads from MySQL in API:', sqlErr);
        }
    }

    let where = '1=1';
    const params = [];
    if (req.query.status) { where += ' AND l.status = ?'; params.push(req.query.status); }
    if (req.query.search) {
        where += ' AND (l.customer_name LIKE ? OR l.phone LIKE ? OR l.lead_code LIKE ?)';
        params.push(`%${req.query.search}%`, `%${req.query.search}%`, `%${req.query.search}%`);
    }

    const total = db.prepare(`SELECT COUNT(*) as count FROM leads l WHERE ${where}`).get(...params).count;
    const leads = db.prepare(`
        SELECT l.*, p.title as property_title, u.name as agent_name
        FROM leads l
        LEFT JOIN properties p ON l.property_id = p.id
        LEFT JOIN users u ON l.assigned_agent_id = u.id
        WHERE ${where}
        ORDER BY l.created_at DESC
        LIMIT ? OFFSET ?
    `).all(...params, limit, offset);

    res.json({ leads, total, page, totalPages: Math.ceil(total / limit) });
});


function safeCsvCell(val) {
    let s = String(val || '').replace(/"/g, '""');
    if (/^[=+@\-]/.test(s)) {
        s = "'" + s;
    }
    return '"' + s + '"';
}

// GET /api/leads/export/csv — Export leads to CSV (Registered before /:id)
router.get('/export/csv', requireAuth, async (req, res) => {
    const db = process.env.VERCEL ? null : getDb();
    let leads = [];

    if (process.env.VERCEL) {
        const pool = getPgPool();
        if (!pool) return res.status(503).json({ error: 'Persistent database unavailable.' });
        try {
            const params = [];
            let where = 'TRUE';
            if (req.session.userRole === 'agent') {
                params.push(req.session.userId);
                where += ' AND (l.assigned_to=$' + params.length + ' OR l.assigned_agent_id=$' + params.length + ')';
            }
            const result = await pool.query('SELECT l.lead_code,l.customer_name,l.phone,l.email,l.budget,l.message,l.status,l.contact_preference,l.created_at,l.property_category,l.property_requirement,u.name AS agent_name FROM leads l LEFT JOIN users u ON u.id=COALESCE(l.assigned_to,l.assigned_agent_id) WHERE ' + where + ' ORDER BY l.created_at DESC LIMIT 10000',params);
            leads = result.rows.map(l => ({
                lead_code:l.lead_code, customer_name:l.customer_name, phone:l.phone, email:l.email,
                budget:l.budget||'', message:l.message||'', status:l.status||'new',
                contact_preference:l.contact_preference||'phone',
                property_title:l.property_category||l.property_requirement||'General Enquiry',
                agent_name:l.agent_name||'Unassigned', created_at:l.created_at
            }));
            await pool.query("INSERT INTO admin_audit_logs(user_id,user_name,action,entity_type,entity_id,details,ip_address) VALUES($1,$2,'export','lead',NULL,$3,$4)",[req.session.userId,req.session.userName||'Staff',req.session.userRole==='agent'?'Agent exported assigned leads':'Administrator exported leads',req.ip||null]);
        } catch (pgErr) {
            console.error('Cloud CSV export failed:', pgErr.message);
            return res.status(502).json({ error: 'Could not export leads from the persistent database.' });
        }
    } else if (isPostgresConfigured()) {
        try {
            const pgResult = await fetchPgLeads({ limit: 5000, offset: 0 });
            if (pgResult && pgResult.success && pgResult.data) leads = pgResult.data.map(l => ({
                lead_code:l.lead_code, customer_name:l.customer_name||l.full_name||'Buyer',
                phone:l.phone||l.phone_number||'', email:l.email||'', budget:l.budget||'',
                message:l.message||'', status:l.status||'new', contact_preference:l.contact_preference||'phone',
                property_title:l.property_category||l.property_requirement||'General Enquiry',
                agent_name:'Unassigned', created_at:l.created_at
            }));
        } catch (pgErr) { console.error('Cloud CSV export notice:', pgErr.message); }
    }
    if (leads.length === 0 && !process.env.VERCEL) {
        try {
            leads = db.prepare(`
                SELECT l.lead_code, l.customer_name, l.phone, l.email, l.budget,
                    l.message, l.status, l.contact_preference, l.created_at,
                    p.title as property_title, u.name as agent_name
                FROM leads l
                LEFT JOIN properties p ON l.property_id = p.id
                LEFT JOIN users u ON l.assigned_agent_id = u.id
                ORDER BY l.created_at DESC
            `).all();
        } catch (e) {}
    }

    const headers = ['Lead Code', 'Customer Name', 'Phone', 'Email', 'Budget', 'Message', 'Status', 'Contact Preference', 'Property', 'Agent', 'Date'];
    const csv = [
        headers.join(','),
        ...leads.map(l => [
            safeCsvCell(l.lead_code), safeCsvCell(l.customer_name), safeCsvCell(l.phone), safeCsvCell(l.email),
            safeCsvCell(l.budget), safeCsvCell(l.message), safeCsvCell(l.status), safeCsvCell(l.contact_preference),
            safeCsvCell(l.property_title), safeCsvCell(l.agent_name), safeCsvCell(l.created_at)
        ].join(','))
    ].join('\n');

    auditLog(db, req.session.userId, req.session.userName, 'export', 'lead', null, 'CSV export', req.ip);

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename=sv-leads-${new Date().toISOString().slice(0,10)}.csv`);
    res.send(csv);
});

// GET /api/leads/:id — Lead detail (admin)
router.get('/:id', requireAuth, async (req, res) => {
    if (process.env.VERCEL && !isPostgresConfigured()) return res.status(503).json({ error: 'Persistent database unavailable.' });
    const db = process.env.VERCEL ? null : getDb();
    let lead = null;

    if (isPostgresConfigured()) {
        try {
            const pgResult = await getPgLeadById(req.params.id);
            if (pgResult.success && pgResult.data) {
                const e = pgResult.data;
                if (req.session.userRole === 'agent' && Number(e.assigned_to || e.assigned_agent_id || 0) !== Number(req.session.userId)) {
                    return res.status(403).json({ error: 'You can only access leads assigned to you.' });
                }
                lead = {
                    id: e.id,
                    lead_code: e.lead_code || `SV-LEAD-${String(e.id).padStart(5, '0')}`,
                    full_name: e.full_name || e.customer_name,
                    customer_name: e.customer_name || e.full_name,
                    phone_number: e.phone_number || e.phone,
                    phone: e.phone || e.phone_number,
                    email: e.email,
                    appointment_date: e.appointment_date,
                    appointment_time: e.appointment_time,
                    property_requirement: e.property_requirement,
                    property_category: e.property_category || e.property_requirement,
                    budget: e.budget,
                    preferred_location: e.preferred_location,
                    status: (e.status || 'new').toLowerCase(),
                    created_at: e.created_at,
                    source: e.source || 'website',
                    message: e.message || `Requirement: ${e.property_requirement}`,
                    assigned_to: e.assigned_to,
                    assigned_agent_id: e.assigned_agent_id,
                    property_title: null,
                    agent_name: 'Unassigned'
                };
                let notes = [], statusHistory = [];
                const pool = getPgPool();
                if (pool) {
                    const activityRows = await pool.query('SELECT a.*, u.name AS staff_name FROM lead_activities a LEFT JOIN users u ON u.id=a.user_id WHERE a.lead_id=$1 ORDER BY a.created_at DESC LIMIT 100', [e.id]);
                    notes = activityRows.rows.filter(a => a.activity_type !== 'status_change').map(a => ({ id:a.id, note:a.notes || a.title, note_type:a.activity_type, user_name:a.staff_name || a.user_name, created_at:a.created_at }));
                    statusHistory = activityRows.rows.filter(a => a.activity_type === 'status_change').map(a => ({ old_status:a.metadata?.old_status || '', new_status:a.metadata?.new_status || a.title, changed_by_name:a.staff_name || a.user_name, created_at:a.created_at }));
                }
                return res.json({ lead, notes, statusHistory });
            }
        } catch (pgErr) {
            console.error('Error fetching lead detail from PostgreSQL in API:', pgErr);
        }
    }

    if (process.env.VERCEL) return res.status(404).json({ error: 'Lead not found in the persistent database.' });

    if (isMySqlConfigured()) {
        try {
            const sqlResult = await getEnquiryById(req.params.id);
            if (sqlResult.success && sqlResult.data) {
                const e = sqlResult.data;
                lead = {
                    id: e.id,
                    lead_code: e.lead_code || `SV-ENQ-${String(e.id).padStart(5, '0')}`,
                    full_name: e.full_name,
                    customer_name: e.full_name,
                    phone_number: e.phone_number,
                    phone: e.phone_number,
                    appointment_date: e.appointment_date,
                    appointment_time: e.appointment_time,
                    property_requirement: e.property_requirement,
                    property_category: e.property_requirement,
                    status: (e.status || 'New').toLowerCase(),
                    created_at: e.created_at,
                    source: e.source || 'website',
                    message: e.message || `Requirement: ${e.property_requirement}`,
                    property_title: null,
                    agent_name: 'Unassigned'
                };
                return res.json({ lead, notes: [], statusHistory: [] });
            }
        } catch (sqlErr) {
            console.error('Error fetching lead detail from MySQL in API:', sqlErr);
        }
    }

    lead = db.prepare(`
        SELECT l.*, p.title as property_title, p.property_code, u.name as agent_name
        FROM leads l
        LEFT JOIN properties p ON l.property_id = p.id
        LEFT JOIN users u ON l.assigned_agent_id = u.id
        WHERE l.id = ?
    `).get(req.params.id);

    if (!lead) return res.status(404).json({ error: 'Lead not found' });

    const notes = db.prepare(`
        SELECT n.*, u.name as user_name
        FROM lead_notes n LEFT JOIN users u ON n.user_id = u.id
        WHERE n.lead_id = ? ORDER BY n.created_at DESC
    `).all(lead.id);

    const statusHistory = db.prepare(`
        SELECT h.*, u.name as changed_by_name
        FROM lead_status_history h LEFT JOIN users u ON h.changed_by = u.id
        WHERE h.lead_id = ? ORDER BY h.created_at DESC
    `).all(lead.id);

    res.json({ lead, notes, statusHistory });
});

// PATCH or PUT /api/leads/:id/status — Update lead status
const handleStatusUpdate = async (req, res) => {
    const db = process.env.VERCEL ? null : getDb();
    const { status } = req.body;
    const validStatuses = [
        'new', 'not_contacted', 'contacted', 'qualified', 'interested',
        'site_visit_scheduled', 'site_visit_completed', 'negotiation',
        'booking_in_progress', 'converted', 'lost', 'spam'
    ];
    const normalizedStatus = String(status || '').toLowerCase().trim().replace(/\s+/g, '_');
    if (!validStatuses.includes(normalizedStatus)) return res.status(400).json({ error: 'Invalid status' });
    const finalStatus = normalizedStatus;

    if (process.env.VERCEL) {
        const pool = getPgPool();
        if (!pool) return res.status(503).json({ error: 'Persistent database unavailable.' });
        try {
            const leadId = Number(req.params.id);
            const found = await pool.query('SELECT id,status,customer_id,assigned_to,assigned_agent_id FROM leads WHERE id=$1',[leadId]);
            const lead = found.rows[0];
            if (!lead) return res.status(404).json({ error: 'Lead not found' });
            if (req.session.userRole === 'agent' && Number(lead.assigned_to || lead.assigned_agent_id || 0) !== Number(req.session.userId)) {
                return res.status(403).json({ error: 'You can only update leads assigned to you.' });
            }
            await pool.query('UPDATE leads SET status=$1,updated_at=NOW() WHERE id=$2',[finalStatus,leadId]);
            await pool.query("INSERT INTO lead_activities(lead_id,customer_id,user_id,user_name,activity_type,title,notes,metadata) VALUES($1,$2,$3,$4,'status_change',$5,$6,$7::jsonb)",[leadId,lead.customer_id,req.session.userId,req.session.userName||'Staff','Status changed to '+finalStatus.replace(/_/g,' '),'Status changed from "'+lead.status+'" to "'+finalStatus+'"',JSON.stringify({old_status:lead.status,new_status:finalStatus})]);
            await pool.query("INSERT INTO admin_audit_logs(user_id,user_name,action,entity_type,entity_id,details,ip_address) VALUES($1,$2,'update_status','lead',$3,$4,$5)",[req.session.userId,req.session.userName||'Staff',String(leadId),lead.status+' → '+finalStatus,req.ip||null]);
            return res.json({ message: 'Status updated' });
        } catch (err) {
            console.error('[API LEAD STATUS]',err.message);
            return res.status(500).json({ error: 'Could not update lead status.' });
        }
    }

    let lead = null;
    try {
        lead = db.prepare('SELECT status FROM leads WHERE id = ?').get(req.params.id);
    } catch (e) {}

    // Check Cloud (Supabase / PostgreSQL) if missing from SQLite
    if (!lead && (process.env.VERCEL || isPostgresConfigured())) {
        try {
            const pgResult = await getPgLeadById(req.params.id);
            if (pgResult && pgResult.success && pgResult.data) {
                lead = pgResult.data;
            }
        } catch (e) {}
    }

    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    if (req.session.userRole === 'agent' && Number(lead.assigned_to || lead.assigned_agent_id || 0) !== Number(req.session.userId)) {
        return res.status(403).json({ error: 'You can only update leads assigned to you.' });
    }

    // Update SQLite if table exists
    try {
        db.prepare("UPDATE leads SET status = ?, updated_at = datetime('now') WHERE id = ?").run(status, req.params.id);
        db.prepare(`
            INSERT INTO lead_status_history (lead_id, old_status, new_status, changed_by)
            VALUES (?, ?, ?, ?)`).run(req.params.id, lead.status, finalStatus, req.session ? req.session.userId : null);

        // Auto-add system note
        db.prepare(`
            INSERT INTO lead_notes (lead_id, user_id, note, note_type)
            VALUES (?, ?, ?, 'status_change')
        `).run(req.params.id, req.session ? req.session.userId : null, `Status changed from "${lead.status}" to "${finalStatus}"`);

        // Record in CRM Activity Timeline
        logLeadActivity(db, {
            leadId: req.params.id,
            userId: req.session ? req.session.userId : null,
            userName: req.session ? req.session.userName : 'Admin',
            type: 'status_change',
            title: `Status changed to ${finalStatus.replace(/_/g, ' ')}`,
            notes: `Status changed from "${lead.status}" to "${finalStatus}"`
        });
    } catch (e) {}

    // Sync to PostgreSQL / Supabase if configured
    if (isPostgresConfigured()) {
        try {
            await updatePgLeadStatus(req.params.id, status);
        } catch (pgErr) {
            console.error('PostgreSQL status update error:', pgErr);
        }
    }

    // Sync to MySQL if configured
    if (isMySqlConfigured()) {
        updateEnquiryStatus(req.params.id, status).catch(sqlErr => {
            console.error('MySQL status update error:', sqlErr);
        });
    }

    auditLog(db, req.session ? req.session.userId : null, req.session ? req.session.userName : 'Admin', 'update_status', 'lead', req.params.id, `${lead.status} → ${status}`, req.ip);
    res.json({ message: 'Status updated' });
};

router.patch('/:id/status', requireAuth, handleStatusUpdate);
router.put('/:id/status', requireAuth, handleStatusUpdate);

// PATCH /api/leads/:id/assign — Assign agent
router.patch('/:id/assign', requireAuth, async (req, res) => {
    if (!['admin','superadmin'].includes(String(req.session.userRole || '').toLowerCase())) {
        return res.status(403).json({ error: 'Only administrators can assign leads.' });
    }
    const { agent_id } = req.body;
    if (process.env.VERCEL) {
        const pool = getPgPool();
        if (!pool) return res.status(503).json({ error: 'Persistent database unavailable.' });
        try {
            const leadId = Number(req.params.id);
            const targetAgentId = agent_id ? Number(agent_id) : null;
            if (targetAgentId) {
                const agentRow = await pool.query("SELECT id,name FROM users WHERE id=$1 AND role='agent' AND is_active=1", [targetAgentId]);
                if (!agentRow.rows.length) return res.status(400).json({ error: 'Choose an active agent account.' });
            }
            const updated = await pool.query('UPDATE leads SET assigned_agent_id=$1,assigned_to=$1,updated_at=NOW() WHERE id=$2 RETURNING id,customer_name', [targetAgentId, leadId]);
            if (!updated.rows.length) return res.status(404).json({ error: 'Lead not found.' });
            const agentName = targetAgentId ? (await pool.query('SELECT name FROM users WHERE id=$1',[targetAgentId])).rows[0]?.name : 'Unassigned';
            await pool.query("INSERT INTO lead_activities(lead_id,user_id,user_name,activity_type,title,notes) VALUES($1,$2,$3,'assignment',$4,$5)", [leadId,req.session.userId,req.session.userName||'Admin',targetAgentId?'Lead assigned':'Lead unassigned',agentName]);
            await pool.query("INSERT INTO admin_audit_logs(user_id,user_name,action,entity_type,entity_id,details,ip_address) VALUES($1,$2,'assign_agent','lead',$3,$4,$5)",[req.session.userId,req.session.userName||'Admin',String(leadId),'Assigned to '+agentName,req.ip||null]);
            return res.json({ message: 'Agent assigned' });
        } catch (err) {
            console.error('[API LEAD ASSIGN]',err.message);
            return res.status(500).json({ error: 'Could not assign lead.' });
        }
    }
    const db = getDb();
    db.prepare("UPDATE leads SET assigned_agent_id = ?, updated_at = datetime('now') WHERE id = ?").run(agent_id || null, req.params.id);
    if (isPostgresConfigured()) {
        try {
            const { updateLead } = require('../../database/postgres');
            await updateLead(req.params.id, { assigned_agent_id: agent_id || null, assigned_to: agent_id || null });
        } catch (e) {}
    }
    const agentName = agent_id ? db.prepare('SELECT name FROM users WHERE id = ?').get(agent_id)?.name : 'Unassigned';
    db.prepare("INSERT INTO lead_notes (lead_id, user_id, note, note_type) VALUES (?, ?, ?, 'system')").run(req.params.id, req.session.userId, 'Assigned to ' + agentName);
    auditLog(db, req.session.userId, req.session.userName, 'assign_agent', 'lead', req.params.id, 'Assigned to ' + agentName, req.ip);
    res.json({ message: 'Agent assigned' });
});

// POST /api/leads/:id/notes — Add note
router.post('/:id/notes', requireAuth, async (req, res) => {
    const { note, note_type } = req.body;
    if (!note || !String(note).trim()) return res.status(400).json({ error: 'Note is required' });
    if (process.env.VERCEL) {
        const pool = getPgPool();
        if (!pool) return res.status(503).json({ error: 'Persistent database unavailable.' });
        try {
            const leadId = Number(req.params.id);
            const found = await pool.query('SELECT id,customer_id,assigned_to,assigned_agent_id FROM leads WHERE id=$1',[leadId]);
            const lead = found.rows[0];
            if (!lead) return res.status(404).json({ error: 'Lead not found.' });
            if (req.session.userRole === 'agent' && Number(lead.assigned_to || lead.assigned_agent_id || 0) !== Number(req.session.userId)) return res.status(403).json({ error: 'You can only add notes to your assigned leads.' });
            const saved = await pool.query('INSERT INTO lead_activities(lead_id,customer_id,user_id,user_name,activity_type,title,notes,metadata) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb) RETURNING id',[leadId,lead.customer_id,req.session.userId,req.session.userName||'Staff',note_type||'note','Note added',String(note).trim(),JSON.stringify({note_type:note_type||'note'})]);
            return res.json({ id: saved.rows[0].id, message: 'Note added' });
        } catch (err) { console.error('[API LEAD NOTE]',err.message); return res.status(500).json({ error: 'Could not save note.' }); }
    }
    const db = getDb();
    const result = db.prepare('INSERT INTO lead_notes (lead_id, user_id, note, note_type) VALUES (?, ?, ?, ?)').run(req.params.id, req.session.userId, String(note).trim(), note_type || 'note');
    res.json({ id: result.lastInsertRowid, message: 'Note added' });
});

// PATCH /api/leads/:id/follow-up — Set follow-up date
router.patch('/:id/follow-up', requireAuth, async (req, res) => {
    const { next_follow_up } = req.body;
    if (process.env.VERCEL) {
        const pool = getPgPool();
        if (!pool) return res.status(503).json({ error: 'Persistent database unavailable.' });
        try {
            const leadId = Number(req.params.id);
            const found = await pool.query('SELECT id,customer_id,assigned_to,assigned_agent_id FROM leads WHERE id=$1',[leadId]);
            const lead = found.rows[0];
            if (!lead) return res.status(404).json({ error: 'Lead not found.' });
            if (req.session.userRole === 'agent' && Number(lead.assigned_to || lead.assigned_agent_id || 0) !== Number(req.session.userId)) return res.status(403).json({ error: 'You can only schedule follow-ups for your assigned leads.' });
            await pool.query('UPDATE leads SET next_follow_up=$1,next_follow_up_date=$1,updated_at=NOW() WHERE id=$2',[next_follow_up||null,leadId]);
            await pool.query("INSERT INTO lead_activities(lead_id,customer_id,user_id,user_name,activity_type,title,notes) VALUES($1,$2,$3,$4,'follow_up','Follow-up date updated',$5)",[leadId,lead.customer_id,req.session.userId,req.session.userName||'Staff',next_follow_up||'Cleared']);
            return res.json({ message: 'Follow-up date updated' });
        } catch (err) { console.error('[API LEAD FOLLOWUP]',err.message); return res.status(500).json({ error: 'Could not update follow-up date.' }); }
    }
    const db = getDb();
    db.prepare("UPDATE leads SET next_follow_up = ?, updated_at = datetime('now') WHERE id = ?").run(next_follow_up || null, req.params.id);
    if (isPostgresConfigured()) {
        try { const { updateLead } = require('../../database/postgres'); await updateLead(req.params.id, { next_follow_up_date: next_follow_up || null }); } catch (e) {}
    }
    res.json({ message: 'Follow-up date updated' });
});



module.exports = router;
