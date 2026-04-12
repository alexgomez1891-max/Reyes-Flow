const express = require('express');
const cors = require('cors');
const { createClient } = require('@supabase/supabase-js'); // NEW: Supabase Client
const helmet = require('helmet'); // Mandatory: Secure HTTP headers
// REMOVED: const jwt = require('jsonwebtoken'); // Handled by Supabase SDK
const nodemailer = require('nodemailer');
const crypto = require('crypto'); // Sec-Op: Cryptographic utilities
require('dotenv').config();
const { Resend } = require('resend');
const resend = new Resend(process.env.RESEND_API_KEY);

const app = express();
const PORT = process.env.PORT || 3000;
app.use(cors({
    origin: ['https://og-reyes.online', 'https://reyes-flow-production.up.railway.app', 'https://www.og-reyes.online', 'http://localhost:3000', 'http://127.0.0.1:5500'],
    methods: ['GET', 'POST', 'PUT', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization']
}));
app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'", "'unsafe-inline'", "https://*.supabase.co"],
            connectSrc: ["'self'", "https://*.supabase.co"],
            styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
            fontSrc: ["'self'", "https://fonts.gstatic.com"],
            imgSrc: ["'self'", "data:", "https://images.unsplash.com"]
        }
    }
}));


// Email Transporter Setup
const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: {
        user: process.env.ADMIN_EMAIL,
        pass: process.env.EMAIL_APP_PASSWORD
    }
});

// Sec-Op: Insecure anon key rejected on backend. Secure alternative below:
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

// Sec-Op: Configured CSP to allow necessary inline scripts/styles, external images/fonts, and Supabase




app.use(express.json({ limit: '10kb' })); // Mandatory: Payload size limit
app.use(express.urlencoded({ extended: true }));
app.use(express.static('public')); // Serve static files from 'public' directory

const requireAuth = async (req, res, next) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ error: "Unauthorized: Missing token." });
    }
    const token = authHeader.split(' ')[1];

    // Sec-Op: Verify token using Supabase Auth instead of local JWT secret
    const { data: { user }, error } = await supabase.auth.getUser(token);

    if (error || !user) {
        return res.status(403).json({ error: "Forbidden: Invalid or expired token." });
    }

    // Optional: Check for admin role if using Supabase roles (RBAC)
    // For now, we assume if they have a valid session user from Supabase, they are authorized.
    req.user = user;
    next();
};

app.get('/api/inventory', async function (request, response) {
    const { data: row, error } = await supabase
        .from('products')
        .select('*')
        .eq('name', 'Hugo Boss Blazer')
        .single();

    if (error) return response.status(500).json({ error: "Server Error" });
    if (row) {
        response.json({ item: row.name, stock: row.stock, status: row.stock > 0 ? "Available" : "Sold Out" });
    } else {
        response.json({ item: 'Hugo Boss Blazer', stock: 0, status: "Sold Out" });
    }
});

app.post('/api/checkout', async function (request, response) {
    // 1. We now expect customerEmail from the frontend
    const { items: purchasedItems, contactName, whatsappNumber, customerEmail } = request.body;

    // --- Validation & Sanitization ---
    if (!Array.isArray(purchasedItems) || purchasedItems.length === 0) return response.status(400).json({ error: "Invalid payload format." });
    if (typeof contactName !== 'string' || contactName.trim().length === 0) return response.status(400).json({ error: "Valid contact name required." });
    if (typeof whatsappNumber !== 'string' || !/^\+?[0-9]{10,15}$/.test(whatsappNumber.replace(/[\s-]/g, ''))) return response.status(400).json({ error: "Valid WhatsApp required." });

    // Validate the new email format
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!customerEmail || !emailRegex.test(customerEmail)) return response.status(400).json({ error: "Valid email address required." });

    const cleanName = contactName.replace(/[&<>"']/g, match => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#x27;' }[match]));
    const cleanPhone = whatsappNumber.replace(/[^\d+]/g, '');
    const cleanEmail = customerEmail.toLowerCase().trim();

    // --- NEW SECURITY CHECK: 30-Minute Cooldown ---
    const thirtyMinutesAgo = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    const { data: recentOrders, error: cooldownError } = await supabase
        .from('orders')
        .select('ticket_id')
        .eq('customer_email', cleanEmail)
        .gte('created_at', thirtyMinutesAgo);

    if (cooldownError) return response.status(500).json({ error: "Server Error during security check." });

    // If we found an order in the last 30 mins, reject the request!
    if (recentOrders && recentOrders.length > 0) {
        return response.status(429).json({ error: "Spam Protection: You can only place one order every 30 minutes." });
    }

    // --- Database Fetch & Math ---
    const { data: rows, error: priceError } = await supabase.from('products').select('name, price').in('name', purchasedItems);
    if (priceError) return response.status(500).json({ error: "Server Error" });

    let calculatedTotal = 0;
    let formattedItemsList = [];
    let jsonbItems = [];

    purchasedItems.forEach(item => {
        const dbItem = rows.find(r => r.name === item);
        if (dbItem) {
            calculatedTotal += Number(dbItem.price);
            formattedItemsList.push(`${item} ($${Number(dbItem.price).toFixed(2)})`);
            jsonbItems.push({ name: item, formatted: `${item} ($${Number(dbItem.price).toFixed(2)})` });
        }
    });

    const ticketId = `TCK-${Math.floor(1000 + Math.random() * 9000)}`;
    const ticketData = { ticketId, customer: cleanName, whatsapp: cleanPhone, email: cleanEmail, items: formattedItemsList, total: calculatedTotal.toFixed(2), message: "Items reserved successfully." };

    // --- Save to Database (Now including email!) ---
    const { error: insertError } = await supabase.from('orders').insert({
        ticket_id: ticketId, customer_name: cleanName, whatsapp: cleanPhone, customer_email: cleanEmail, items: jsonbItems, total_price: calculatedTotal
    });
    if (insertError) return response.status(500).json({ error: "Server Error saving order" });

    // --- Resend Emails ---
    try {
        // 1. Correo de alerta para ti (El administrador)
        await resend.emails.send({
            from: 'Sistema OG Reyes <admin@og-reyes.online>',
            to: [process.env.ADMIN_EMAIL],
            subject: `🚨 Nueva Orden: ${ticketId}`,
            html: `<p>Nueva orden de ${cleanName} (${cleanEmail}). Total: $${calculatedTotal.toFixed(2)}</p>`
        });

        // 2. Recibo para el cliente
        await resend.emails.send({
            from: 'OG Reyes <ventas@og-reyes.online>',
            to: [cleanEmail],
            reply_to: 'OGREYES@gmail.com',
            subject: `OG Reyes - Tu Recibo Oficial [${ticketId}]`,
            html: `<h2>¡Gracias por tu compra, ${cleanName}!</h2><p>Tu número de ticket es <strong>${ticketId}</strong>.</p><p>Total pagado: $${calculatedTotal.toFixed(2)}</p><p>Nos pondremos en contacto contigo pronto.</p>`
        });
    } catch (emailError) {
        console.error("Error al enviar correos con Resend:", emailError);
    }

    return response.json(ticketData);
});

app.listen(PORT, function () {
    console.log(`Server is running live on http://localhost:${PORT}`);
});

app.get('/api/admin/orders', requireAuth, async function (request, response) {
    const { data, error } = await supabase.from('orders').select('*').order('id', { ascending: false });
    if (error) return response.status(500).json({ error: "Server Error" });

    const formattedOrders = data.map(order => ({
        ...order,
        items: Array.isArray(order.items) ? order.items.map(i => i.formatted || i.name).join('<br>') : ''
    }));
    response.json({ orders: formattedOrders });
});

app.put('/api/admin/orders/:id/status', requireAuth, async (request, response) => {
    const { id } = request.params;
    const { status } = request.body;
    const validStatuses = ['Pending', 'Confirmed', 'Paid', 'Complete', 'Cancelled'];
    if (!validStatuses.includes(status)) return response.status(400).json({ error: "Invalid status provided." });

    const { error: updateError } = await supabase.from('orders').update({ status }).eq('id', id);
    if (updateError) return response.status(500).json({ error: "Server Error" });

    response.json({ message: "Status updated successfully.", status });
});

app.delete('/api/admin/orders/:id', requireAuth, async (req, res) => {
    const { error } = await supabase.from('orders').delete().eq('id', req.params.id);
    if (error) return res.status(500).json({ error: "Server Error" });
    res.json({ success: true, message: "Order deleted successfully!" });
});

app.put('/api/admin/products/:id/stock', requireAuth, async (req, res) => {
    const { error } = await supabase.from('products').update({ stock: req.body.stock }).eq('id', req.params.id);
    if (error) return res.status(500).json({ error: "Server Error" });
    res.json({ success: true, message: "Stock updated!" });
});

app.get('/api/products', async (req, res) => {
    try {
        // Query Supabase instead of local SQLite
        const { data, error } = await supabase
            .from('products')
            .select('*')
            .order('id', { ascending: true });

        if (error) throw error;

        // Secure Headers (Anti-XSS)
        res.setHeader('Content-Type', 'application/json');
        res.json({ products: data }); // Sec-Op: Wrapped in object for compatibility with index.html
    } catch (err) {
        console.error("Supabase Fetch Error:", err.message);
        res.status(500).json({ error: "Internal Server Error" });
    }
});

app.get('/api/admin/products', requireAuth, async (req, res) => {
    const { data: rows, error } = await supabase.from('products').select('*').order('id', { ascending: false });
    if (error) return res.status(500).json({ error: "Server Error" });
    res.json({ products: rows });
});

app.post('/api/admin/products', requireAuth, async (req, res) => {
    const { name, price, image_url, description, category } = req.body;
    const safeCategory = ['Upper Body', 'Lower Body', 'Accessories', 'Others'].includes(category) ? category : 'Others';
    const { data, error } = await supabase.from('products').insert([{ name, price, image_url, description, category: safeCategory }]).select('id').single();
    if (error) return res.status(500).json({ error: "Server Error" });
    res.json({ success: true, message: "Product added!", id: data.id });
});

app.put('/api/admin/products/:id', requireAuth, async (req, res) => {
    const { name, price, image_url, description, category, stock } = req.body;
    const safeCategory = ['Upper Body', 'Lower Body', 'Accessories', 'Others'].includes(category) ? category : 'Others';
    const { error } = await supabase.from('products').update({ name, price, image_url, description, category: safeCategory, stock }).eq('id', req.params.id);
    if (error) return res.status(500).json({ error: "Server Error" });
    res.json({ success: true, message: "Product updated!" });
});

app.delete('/api/admin/products/:id', requireAuth, async (req, res) => {
    const { error } = await supabase.from('products').delete().eq('id', req.params.id);
    if (error) return res.status(500).json({ error: "Server Error" });
    res.json({ success: true, message: "Product deleted!" });
});