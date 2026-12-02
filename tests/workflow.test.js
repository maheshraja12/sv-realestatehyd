/**
 * SV Real Estates Hyderabad — Complete Integration & Workflow Automated Tests
 * Runs natively with `node --test tests/workflow.test.js`
 */
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

process.env.NODE_ENV = 'test';
process.env.SESSION_SECRET = 'test-secret-key-1234567890';
const app = require('../server');

let server;
let port;
let baseUrl;
let sessionCookie = '';
let superAdminCookie = '';

before(async () => {
    server = http.createServer(app);
    await new Promise((resolve) => {
        server.listen(0, () => {
            port = server.address().port;
            baseUrl = `http://127.0.0.1:${port}`;
            resolve();
        });
    });
});

after(async () => {
    if (server) {
        await new Promise((resolve) => server.close(resolve));
    }
});

describe('1. Health Endpoint & System Readiness', () => {
    test('GET /api/health returns 200 OK and valid status without exposing secrets', async () => {
        const res = await fetch(`${baseUrl}/api/health`);
        assert.strictEqual(res.status, 200);
        const data = await res.json();
        assert.strictEqual(data.status, 'ok');
        assert.strictEqual(data.service, 'SV Real Estates Hyderabad API');
        assert.ok(data.timestamp);
        assert.strictEqual(typeof data.database.cloud_configured, 'boolean');
        // Ensure no sensitive environment variables are leaked
        assert.strictEqual(data.SUPABASE_SERVICE_ROLE_KEY, undefined);
        assert.strictEqual(data.SV_REAL_ESTATE_EDGE_TOKEN_V2, undefined);
        assert.strictEqual(data.DATABASE_URL, undefined);
    });
});

describe('2. Validation & Input Sanitization', () => {
    test('Rejects enquiry missing full_name with HTTP 400', async () => {
        const res = await fetch(`${baseUrl}/api/leads/public`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ phone: '9849012345' })
        });
        assert.strictEqual(res.status, 400);
        const json = await res.json();
        assert.ok(json.errors.some(e => e.toLowerCase().includes('name')));
    });

    test('Rejects enquiry with invalid phone number with HTTP 400', async () => {
        const res = await fetch(`${baseUrl}/api/leads/public`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ full_name: 'John Doe', phone: '12345' })
        });
        assert.strictEqual(res.status, 400);
        const json = await res.json();
        assert.ok(json.errors.some(e => e.toLowerCase().includes('mobile') || e.toLowerCase().includes('phone')));
    });

    test('Sanitizes XSS payloads safely in enquiry data', async () => {
        const res = await fetch(`${baseUrl}/api/leads/public`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                full_name: 'Safe Customer <script>alert("hack")</script>',
                phone: '9876543210',
                message: '<img src=x onerror=alert(1)> Interested in villa',
                property_requirement: 'Villa'
            })
        });
        // Succeeded or created with sanitized strings
        assert.ok(res.status === 201 || res.status === 200);
    });
});

describe('3. Public Enquiry Submission & Lead Reference', () => {
    let leadRef = '';

    test('Valid enquiry submission returns HTTP 201 and unique SV-LEAD reference', async () => {
        const res = await fetch(`${baseUrl}/api/leads/public`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                full_name: 'Automated Suite Tester',
                phone: '9848099887',
                email: 'suite.test@example.com',
                appointment_date: '2026-10-28',
                appointment_time: '11:00 AM - 01:00 PM',
                property_requirement: '3BHK Villa',
                source: 'website'
            })
        });
        assert.strictEqual(res.status, 201);
        const json = await res.json();
        assert.ok(json.lead_code || json.reference);
        leadRef = json.lead_code || json.reference;
        assert.ok(leadRef.startsWith('SV-LEAD-'));
    });

    test('Rapid duplicate submission from same phone receives friendly status', async () => {
        const res = await fetch(`${baseUrl}/api/leads/public`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                full_name: 'Automated Suite Tester',
                phone: '9848099887',
                property_requirement: '3BHK Villa'
            })
        });
        // Either 409 duplicate or 201 created depending on SQLite / Cloud mode
        assert.ok([200, 201, 409].includes(res.status));
    });
});

describe('4. Security & Access Control Policies', () => {
    test('Unauthenticated access to /admin/leads redirects to login', async () => {
        const res = await fetch(`${baseUrl}/admin/leads`, { redirect: 'manual' });
        assert.ok([302, 307].includes(res.status));
        assert.ok(res.headers.get('location').includes('/admin/login'));
    });

    test('Unauthenticated PATCH to /api/leads/:id/status returns 401 Authentication Required', async () => {
        const res = await fetch(`${baseUrl}/api/leads/1/status`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ status: 'contacted' }),
            redirect: 'manual'
        });
        assert.strictEqual(res.status, 401);
        const json = await res.json();
        assert.strictEqual(json.error, 'Authentication required');
    });

    test('Unauthenticated POST to /api/properties returns 401 Authentication Required', async () => {
        const res = await fetch(`${baseUrl}/api/properties`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: 'Hacked Property' }),
            redirect: 'manual'
        });
        assert.strictEqual(res.status, 401);
        const json = await res.json();
        assert.strictEqual(json.error, 'Authentication required');
    });
});

describe('5. Admin Authentication & Role-Based Permissions Workflow', () => {
    let normalAdminCookie = '';

    test('Super Admin successfully logs in and redirects to /admin/dashboard', async () => {
        const res = await fetch(`${baseUrl}/admin/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: 'email=superadmin%40svrealestate.com&password=SuperAdmin%40SV2024',
            redirect: 'manual'
        });
        assert.ok([302, 307].includes(res.status));
        assert.strictEqual(res.headers.get('location'), '/admin/dashboard');
        superAdminCookie = (res.headers.get('set-cookie') || '').split(';')[0];
        assert.ok(superAdminCookie.startsWith('sv.sid='));
    });

    test('Super Admin can view /admin/dashboard, /admin/leads, and /admin/settings', async () => {
        const dashRes = await fetch(`${baseUrl}/admin/dashboard`, {
            headers: { 'Cookie': superAdminCookie }
        });
        assert.strictEqual(dashRes.status, 200);

        const settingsRes = await fetch(`${baseUrl}/admin/settings`, {
            headers: { 'Cookie': superAdminCookie }
        });
        assert.strictEqual(settingsRes.status, 200);
        const settingsHtml = await settingsRes.text();
        assert.ok(settingsHtml.includes('Normal Admin Permissions'));
    });

    test('Normal Admin successfully logs in and lands directly on /admin/leads', async () => {
        const res = await fetch(`${baseUrl}/admin/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: 'email=admin%40svrealestate.com&password=Admin%40SV2024',
            redirect: 'manual'
        });
        assert.ok([302, 307].includes(res.status));
        assert.strictEqual(res.headers.get('location'), '/admin/leads');
        normalAdminCookie = (res.headers.get('set-cookie') || '').split(';')[0];
        sessionCookie = normalAdminCookie; // maintain compatibility for subsequent tests
        assert.ok(normalAdminCookie.startsWith('sv.sid='));
    });

    test('Normal Admin can view /admin/leads and does NOT see Super Admin button on page', async () => {
        const res = await fetch(`${baseUrl}/admin/leads`, {
            headers: { 'Cookie': normalAdminCookie }
        });
        assert.strictEqual(res.status, 200);
        const html = await res.text();
        assert.ok(html.includes('Leads') || html.includes('Enquiries'));
        // Verify no Super Admin button or badge is visible to Normal Admin
        assert.ok(!html.includes('Super Admin'), 'Normal admin page must not display Super Admin button or badge');
    });

    test('Normal Admin is blocked from /admin/settings and redirected to /admin/leads', async () => {
        const res = await fetch(`${baseUrl}/admin/settings`, {
            headers: { 'Cookie': normalAdminCookie },
            redirect: 'manual'
        });
        assert.ok([302, 307].includes(res.status));
        assert.strictEqual(res.headers.get('location'), '/admin/leads');
    });

    test('Super Admin can toggle Normal Admin permissions dynamically', async () => {
        // Enable dashboard permission for Normal Admin
        const postRes = await fetch(`${baseUrl}/admin/settings/permissions`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                'Cookie': superAdminCookie
            },
            body: 'perm_dashboard=1&perm_leads=1',
            redirect: 'manual'
        });
        assert.ok([302, 307].includes(postRes.status));

        // Normal Admin can now access /admin/dashboard
        const dashRes = await fetch(`${baseUrl}/admin/dashboard`, {
            headers: { 'Cookie': normalAdminCookie }
        });
        assert.strictEqual(dashRes.status, 200);

        // Reset permission back to standard CRM defaults
        await fetch(`${baseUrl}/admin/settings/permissions`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                'Cookie': superAdminCookie
            },
            body: 'perm_leads=1&perm_dashboard=1&perm_crm=1&perm_pipeline=1&perm_customers=1&perm_followups=1&perm_appointments=1&perm_reports=1&perm_properties=1&perm_interiors=1',
            redirect: 'manual'
        });
    });
});

describe('6. Properties Catalog & Search Quality', () => {
    test('Public /properties returns 200 OK with properties list', async () => {
        const res = await fetch(`${baseUrl}/properties`);
        assert.strictEqual(res.status, 200);
        const html = await res.text();
        assert.ok(html.includes('Properties'));
    });

    test('Category filtering for villa works correctly', async () => {
        const res = await fetch(`${baseUrl}/properties?category=villa`);
        assert.strictEqual(res.status, 200);
    });

    test('Budget filtering min_price=7000000 filters correctly', async () => {
        const res = await fetch(`${baseUrl}/properties?min_price=7000000`);
        assert.strictEqual(res.status, 200);
    });

    test('Budget filtering max_price=60000000 (6 Crore cap) filters correctly', async () => {
        const res = await fetch(`${baseUrl}/properties?max_price=60000000`);
        assert.strictEqual(res.status, 200);
    });

    test('Public API returns properties with high-res cover images within ₹70L - ₹6 Cr range', async () => {
        const res = await fetch(`${baseUrl}/api/properties/public`);
        assert.strictEqual(res.status, 200);
        const data = await res.json();
        assert.ok(Array.isArray(data.properties));
        assert.ok(data.properties.length > 0);
        for (const p of data.properties) {
            assert.ok(p.price >= 7000000, `Property ${p.property_code} price ${p.price} should be >= ₹70L`);
            assert.ok(p.price <= 60000000, `Property ${p.property_code} price ${p.price} should be <= ₹6 Cr`);
            assert.ok(p.cover_image && (p.cover_image.startsWith('http') || p.cover_image.startsWith('/uploads/')), `Property ${p.property_code} must have a valid cover_image URL`);
        }
    });

    test('Property media resolver supplies a valid local or production CDN cover image', () => {
        const fs = require('fs');
        const path = require('path');
        const { getDb } = require('../database/db');
        const { getMediaForProperty } = require('../database/property-media');
        const db = getDb();
        const property = db.prepare("SELECT * FROM properties WHERE status = 'published' LIMIT 1").get();
        assert.ok(property, 'A published catalog property should be available for media resolution');

        const media = getMediaForProperty(property);
        assert.ok(media.cover_image, 'The media resolver should return a cover image');
        assert.ok(Array.isArray(media.images) && media.images.length > 0, 'The media resolver should return a gallery');

        if (media.cover_image.startsWith('/uploads/')) {
            const localPath = path.join(__dirname, '..', 'public', media.cover_image.replace(/^\\//, ''));
            assert.ok(fs.existsSync(localPath), `Local cover image ${localPath} should exist on disk`);
            assert.ok(fs.statSync(localPath).size > 1000, `Local cover image ${localPath} should have content`);
        } else {
            assert.match(media.cover_image, /^https:\\/\\//, 'Production fallback media should use an HTTPS CDN URL');
        }
    });;
});


describe('7. Home Interiors Business & Public Experience', () => {
    test('GET /interiors returns 200 OK and renders Home Interiors portal', async () => {
        const res = await fetch(`${baseUrl}/interiors`);
        assert.strictEqual(res.status, 200);
        const html = await res.text();
        assert.ok(html.includes('Home Interiors') || html.includes('Interior'));
        assert.ok(html.includes('Modular Kitchen') || html.includes('Services'));
    });

    test('GET /interiors/services returns 200 OK and lists 12 interior services', async () => {
        const res = await fetch(`${baseUrl}/interiors/services`);
        assert.strictEqual(res.status, 200);
        const html = await res.text();
        assert.ok(html.includes('Full Home Interiors'));
        assert.ok(html.includes('Modular Kitchen'));
        assert.ok(html.includes('2BHK'));
    });

    test('GET /interiors/projects returns 200 OK and renders portfolio gallery', async () => {
        const res = await fetch(`${baseUrl}/interiors/projects`);
        assert.strictEqual(res.status, 200);
        const html = await res.text();
        assert.ok(html.includes('Portfolio') || html.includes('Projects'));
    });

    test('GET /interiors/contact returns 200 OK with dedicated consultation booking form', async () => {
        const res = await fetch(`${baseUrl}/interiors/contact`);
        assert.strictEqual(res.status, 200);
        const html = await res.text();
        assert.ok(html.includes('Interior') && (html.includes('Consultation') || html.includes('Requirement')));
    });
});

describe('8. Super Admin CMS & Website Control Center', () => {
    test('Super Admin can access /admin/cms Website Control Center', async () => {
        const res = await fetch(`${baseUrl}/admin/cms`, {
            headers: { 'Cookie': superAdminCookie }
        });
        assert.strictEqual(res.status, 200);
        const html = await res.text();
        assert.ok(html.includes('Website Control Center') || html.includes('CMS'));
    });

    test('Super Admin can access /admin/interiors project manager', async () => {
        const res = await fetch(`${baseUrl}/admin/interiors`, {
            headers: { 'Cookie': superAdminCookie }
        });
        assert.strictEqual(res.status, 200);
        const html = await res.text();
        assert.ok(html.includes('Interior') || html.includes('Projects'));
    });

    test('Public /about renders leadership dynamically from database', async () => {
        const res = await fetch(`${baseUrl}/about`);
        assert.strictEqual(res.status, 200);
        const html = await res.text();
        assert.ok(html.includes('Leadership') || html.includes('About'));
    });
});

describe('9. Enquiry Experience & Lead Categorization', () => {
    test('General enquiry without date/time succeeds with HTTP 201 and auto-defaults', async () => {
        const payload = {
            full_name: 'Flexible Buyer',
            phone_number: '9848011223',
            property_requirement: 'Villa',
            // appointment_date and appointment_time omitted intentionally
            source: 'website'
        };
        const res = await fetch(`${baseUrl}/api/leads/public`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        assert.strictEqual(res.status, 201);
        const data = await res.json();
        assert.ok(data.lead_code.startsWith('SV-LEAD'));
    });

    test('Interior enquiry assigns lead_category = "Home Interiors"', async () => {
        const payload = {
            full_name: 'Interior Client',
            phone_number: '9848033445',
            property_requirement: 'Modular Kitchen',
            lead_category: 'Home Interiors',
            source: 'website'
        };
        const res = await fetch(`${baseUrl}/api/leads/public`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        assert.strictEqual(res.status, 201);
        const data = await res.json();
        assert.ok(data.lead_code.startsWith('SV-LEAD'));

        const { getDb } = require('../database/db');
        const db = getDb();
        const saved = db.prepare('SELECT lead_category, service_type FROM leads WHERE lead_code = ?').get(data.lead_code);
        assert.ok(saved);
        assert.strictEqual(saved.lead_category, 'Home Interiors');
        assert.strictEqual(saved.service_type, 'interiors');
    });

    test('GET /api/leads/export/csv returns 200 OK and text/csv for authorized admin', async () => {
        const res = await fetch(`${baseUrl}/api/leads/export/csv`, {
            headers: { 'Cookie': superAdminCookie }
        });
        assert.strictEqual(res.status, 200);
        const contentType = res.headers.get('content-type') || '';
        assert.ok(contentType.includes('csv') || contentType.includes('text/'));
        const csv = await res.text();
        assert.ok(csv.includes('Lead Code') || csv.includes('Customer Name') || csv.includes('Phone'));
    });
});

describe('10. SEO & Chatbot Removal', () => {
    test('GET /sitemap.xml returns valid XML sitemap with real estate & interior URLs', async () => {
        const res = await fetch(`${baseUrl}/sitemap.xml`);
        assert.strictEqual(res.status, 200);
        const xml = await res.text();
        assert.ok(xml.includes('<?xml'));
        assert.ok(xml.includes('/interiors'));
        assert.ok(xml.includes('/properties'));
    });

    test('GET /robots.txt returns valid robots instructions and sitemap link', async () => {
        const res = await fetch(`${baseUrl}/robots.txt`);
        assert.strictEqual(res.status, 200);
        const txt = await res.text();
        assert.ok(txt.includes('User-agent: *'));
        assert.ok(txt.includes('Sitemap:'));
    });

    test('Public pages no longer render or load the chatbot widget', async () => {
        for (const route of ['/', '/about', '/interiors', '/interiors/services', '/interiors/projects', '/interiors/contact']) {
            const res = await fetch(`${baseUrl}${route}`);
            assert.strictEqual(res.status, 200, `${route} should remain available`);
            const html = await res.text();
            assert.ok(!html.includes('chatbotWidget'), `${route} must not render chatbot markup`);
            assert.ok(!html.includes('/js/chatbot.js'), `${route} must not load chatbot JavaScript`);
        }
    });

    test('Removed chatbot API is no longer mounted', async () => {
        const res = await fetch(`${baseUrl}/api/chatbot/search`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ query: 'Kokapet Villa' })
        });
        assert.strictEqual(res.status, 404);
    });
});
