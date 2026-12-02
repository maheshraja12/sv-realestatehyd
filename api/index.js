let app;
let initError = null;

try {
    app = require('../server');
} catch (err) {
    initError = err;
    console.error('Fatal server boot error:', err);
}

module.exports = (req, res) => {
    function sendError(code) {
        const title = 'Service temporarily unavailable';
        const html = `<!DOCTYPE html><html><head><title>${code} - ${title}</title></head><body style="font-family:system-ui,-apple-system,sans-serif;padding:40px;line-height:1.6;"><main style="max-width:680px;margin:0 auto;"><h1>${title}</h1><p>Please try again shortly.</p></main></body></html>`;
        if (typeof res.status === 'function') return res.status(code).send(html);
        res.statusCode = code;
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.end(html);
    }

    if (initError) return sendError(500);

    // Normalize path if Vercel serverless rewrite prepends /api/index.js or /api
    const matchedPath = req.headers['x-matched-path'] || req.headers['x-vercel-matched-path'];
    if (matchedPath && (req.url === '/api' || req.url.startsWith('/api/index.js'))) {
        req.url = matchedPath;
    } else if (req.url && req.url.startsWith('/api/index.js')) {
        req.url = req.url.replace(/^\\/api\\/index\\.js/, '') || '/';
    } else if (req.url === '/api') {
        req.url = '/';
    } else if (req.url && req.url.startsWith('/api/admin')) {
        req.url = req.url.replace(/^\\/api/, '');
    }

    try {
        return app(req, res);
    } catch (reqErr) {
        console.error('Serverless request error:', reqErr);
        return sendError(500);
    }
};
