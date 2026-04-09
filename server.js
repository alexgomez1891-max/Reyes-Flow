const express = require('express');
const cors = require('cors');
const { createClient } = require('@supabase/supabase-js'); // NEW: Supabase Client
const helmet = require('helmet'); // Mandatory: Secure HTTP headers
// REMOVED: const jwt = require('jsonwebtoken'); // Handled by Supabase SDK
const nodemailer = require('nodemailer');
const crypto = require('crypto'); // Sec-Op: Cryptographic utilities
require('dotenv').config();
const { Resend } = require('resend');
const resend = new Resend("re_QhkE1GuM_HpSiPQqAYF4Dm7vZuJBh5bKw"); // Ej: 're_...'

const app = express();
const PORT = process.env.PORT || 3000;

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

app.use(cors({
    origin: process.env.CORS_ORIGIN ? process.env.CORS_ORIGIN.split(',') : ['http://127.0.0.1:5500', 'http://localhost:3000', 'null'],
    methods: ['GET', 'POST', 'PUT', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization']
}));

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
    const { items: purchasedItems, contactName, whatsappNumber } = request.body;

    // --- 1. Validation & Sanitization ---
    if (!Array.isArray(purchasedItems) || purchasedItems.length === 0) {
        return response.status(400).json({ error: "Invalid payload format." });
    }
    if (typeof contactName !== 'string' || contactName.trim().length === 0 || contactName.length > 100) {
        return response.status(400).json({ error: "Valid contact name required." });
    }
    if (typeof whatsappNumber !== 'string' || !/^\+?[0-9]{10,15}$/.test(whatsappNumber.replace(/[\s-]/g, ''))) {
        return response.status(400).json({ error: "Valid WhatsApp number required." });
    }

    const cleanName = contactName.replace(/[&<>"']/g, match => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#x27;' }[match]));
    const cleanPhone = whatsappNumber.replace(/[^\d+]/g, '');

    // --- 2. Database Fetch & Math ---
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
    const ticketData = { ticketId, customer: cleanName, whatsapp: cleanPhone, items: formattedItemsList, total: calculatedTotal.toFixed(2), message: "Items reserved successfully." };

    // --- 3. Save to Database ---
    const { error: insertError } = await supabase.from('orders').insert({
        ticket_id: ticketId, customer_name: cleanName, whatsapp: cleanPhone, items: jsonbItems, total_price: calculatedTotal
    });
    if (insertError) return response.status(500).json({ error: "Server Error" });

    // --- 4. NEW RESEND EMAIL LOGIC ---
    try {
        await resend.emails.send({
            from: 'Lumina Notifications <onboarding@resend.dev>', // MUST be this exact email on the free tier!
            to: [process.env.ADMIN_EMAIL], // MUST be the email you registered with Resend!
            subject: `🚨 New Order: ${ticketId}`,
            html: `
                <div style="font-family: Arial, sans-serif; padding: 20px; border: 1px solid #eaeaea; border-radius: 8px; max-width: 500px;">
                    <h2 style="color: #1a1a1a; margin-top: 0;">New Reservation Received! 🎉</h2>
                    <p><strong>Customer:</strong> ${cleanName}</p>
                    <p><strong>WhatsApp:</strong> <a href="https://wa.me/${cleanPhone}">${cleanPhone}</a></p>
                    <hr style="border: 1px solid #eaeaea; margin: 20px 0;">
                    <h3 style="color: #333;">Items Ordered:</h3>
                    <ul style="color: #555;">
                        ${formattedItemsList.map(item => `<li>${item}</li>`).join('')}
                    </ul>
                    <h3 style="color: #1a1a1a;">Grand Total: $${calculatedTotal.toFixed(2)}</h3>
                    <p style="color: #888; font-size: 12px; margin-top: 30px;">Log in to the Admin Portal to manage this order.</p>
                </div>
            `,
            text: `New reservation from ${cleanName}!\n\nWhatsApp: ${cleanPhone}\n\nItems Ordered:\n${formattedItemsList.join('\n')}\n\nGrand Total: $${calculatedTotal.toFixed(2)}`
        });
    } catch (emailError) {
        // We log the error, but we don't crash the server. 
        // If the email fails, the customer still successfully checked out!
        console.error("Resend Email failed:", emailError);
    }

    // --- 5. Final Response ---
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