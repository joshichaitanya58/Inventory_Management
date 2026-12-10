const express = require('express');
const path = require('path');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');

require('dotenv').config();
const db = require('./config/db');
const initializeDatabase = require('./config/setupDb');
const MySQLSessionStore = require('./config/mysqlSessionStore');
const { multipartBusinessUpload, saveUploadedImage, removeLocalUpload } = require('./config/multipart');
const { generateDefaultStampSvg } = require('./config/stamp');

const app = express();
const port = Number(process.env.PORT || 3000);
const isVercel = Boolean(process.env.VERCEL);
const isProduction = process.env.NODE_ENV === 'production' || isVercel;
const sessionMaxAge = 8 * 60 * 60 * 1000;
const publicDir = path.join(__dirname, 'public');
const uploadDir = path.join(publicDir, 'uploads');

function resolveSessionSecret() {
  if (process.env.SESSION_SECRET && Buffer.byteLength(process.env.SESSION_SECRET) >= 32) {
    return process.env.SESSION_SECRET;
  }
  if (isProduction && !isVercel) {
    throw new Error('SESSION_SECRET must contain at least 32 bytes in production.');
  }
  if (isVercel) {
    console.warn('WARNING: SESSION_SECRET is missing or shorter than 32 bytes on Vercel. Using derived fallback secret — please set SESSION_SECRET in Vercel Environment Variables.');
    return crypto
      .createHash('sha256')
      .update(`${process.env.DB_PASSWORD || ''}:${process.env.VERCEL_PROJECT_ID || process.env.VERCEL_URL || 'autobill'}`)
      .digest('hex');
  }
  return 'development-only-change-me';
}

const sessionSecret = resolveSessionSecret();

if (!Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error('PORT must be a valid TCP port.');
}
if (isProduction) app.set('trust proxy', 1);

app.disable('x-powered-by');
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.locals.generateDefaultStampSvg = generateDefaultStampSvg;
app.locals.vercelDeployment = isVercel;

app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()'
  });
  next();
});

app.use(express.static(publicDir, {
  maxAge: isProduction ? '1d' : 0,
  etag: true
}));

// Vercel runs this app as a serverless function: initialize DB lazily once per warm instance,
// resetting on failure so transient errors don't brick the instance, and keep /health & unauthenticated GET / safe.
let vercelDatabaseReady = null;
if (isVercel) {
  app.use((req, res, next) => {
    if (req.path === '/health') return next();
    if (!process.env.DB_HOST || !process.env.DB_USER) {
      if (req.method === 'GET' && req.path === '/') {
        return res.render('index', { title: 'Auto Bill Generator', user: null, csrfToken: '' });
      }
      return res.status(503).send(
        '<h1>Database Not Configured</h1><p>Please configure <code>DB_HOST</code>, <code>DB_PORT</code>, <code>DB_USER</code>, <code>DB_PASSWORD</code>, <code>DB_NAME</code>, and <code>SESSION_SECRET</code> in Vercel Project Settings &rarr; Environment Variables, then redeploy.</p>'
      );
    }
    if (!vercelDatabaseReady) {
      vercelDatabaseReady = initializeDatabase()
        .then(() => db.testConnection())
        .catch(err => {
          vercelDatabaseReady = null;
          throw err;
        });
    }
    vercelDatabaseReady.then(() => next()).catch(error => {
      console.error('Vercel DB initialization failed:', error.message);
      if (req.method === 'GET' && req.path === '/') {
        return res.render('index', { title: 'Auto Bill Generator', user: null, csrfToken: '' });
      }
      next(error);
    });
  });
}

app.use(express.urlencoded({ extended: false, limit: '32kb', parameterLimit: 100 }));
app.use(express.json({ limit: '32kb' }));
app.use((req, res, next) => {
  req.body = req.body || {};
  next();
});
app.use((req, res, next) => {
  // Skip MySQL session store for /health and static health checks
  if (req.path === '/health') return next();
  return session({
    name: 'autobill.sid',
    secret: sessionSecret,
    store: new MySQLSessionStore(db),
    resave: false,
    saveUninitialized: false,
    rolling: false,
    cookie: {
      maxAge: sessionMaxAge,
      httpOnly: true,
      sameSite: 'lax',
      secure: isProduction
    }
  })(req, res, next);
});

// Parse multipart business uploads before CSRF verification so _csrf field is verified
app.use(multipartBusinessUpload);

app.use((req, res, next) => {
  if (req.path === '/health') return next();
  if (!req.session.csrfToken) req.session.csrfToken = crypto.randomBytes(32).toString('hex');
  res.locals.csrfToken = req.session.csrfToken;
  res.locals.user = req.session.user || null;

  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    const submittedToken = req.get('x-csrf-token') || (req.body && req.body._csrf);
    const expectedToken = req.session.csrfToken;
    if (typeof submittedToken !== 'string' || submittedToken.length !== expectedToken.length ||
        !crypto.timingSafeEqual(Buffer.from(submittedToken), Buffer.from(expectedToken))) {
      return res.status(403).send('Invalid or missing CSRF token.');
    }
  }
  next();
});

// Lightweight per-IP sliding-window rate limiter for auth endpoints
const authRateMap = new Map();
const authRateCleanup = setInterval(() => {
  const cutoff = Date.now() - 60000;
  for (const [ip, hits] of authRateMap.entries()) {
    const recent = hits.filter(ts => ts > cutoff);
    if (recent.length) authRateMap.set(ip, recent);
    else authRateMap.delete(ip);
  }
}, 60000);
authRateCleanup.unref();

function rateLimitAuth(maxRequests = 40, windowMs = 60000) {
  return (req, res, next) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const cutoff = now - windowMs;
    const recent = (authRateMap.get(ip) || []).filter(ts => ts > cutoff);
    if (recent.length >= maxRequests) {
      return res.status(429).send('Too many requests. Please wait a minute and try again.');
    }
    recent.push(now);
    authRateMap.set(ip, recent);
    next();
  };
}

function renderError(res, view, title, error, status = 400, locals = {}) {
  return res.status(status).render(view, { title, error, ...locals });
}

function isValidMobile(mobile) {
  if (typeof mobile !== 'string') return false;
  const value = mobile.trim();
  const digits = value.replace(/\D/g, '').length;
  return value.length <= 15 && digits >= 7 && digits <= 15 && /^[+\d][\d\s()-]*$/.test(value);
}

function isValidDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
}

function isValidAssetUrl(value) {
  if (!value) return true;
  if (value.startsWith('/uploads/')) return /^\/uploads\/[A-Za-z0-9_.-]+$/.test(value);
  if (value.startsWith('data:image/')) return /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(value);
  return /^https?:\/\//i.test(value);
}

function getOrderCode() {
  return `ORD${crypto.randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase()}`;
}

function getEmployeeCode() {
  return `EMP${crypto.randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase()}`;
}

async function getBusinessId(managerId) {
  const [businesses] = await db.query('SELECT id FROM business_info WHERE manager_id = ?', [managerId]);
  return businesses.length ? businesses[0].id : null;
}

async function getBusinessIdForRole(sessionUser) {
  if (sessionUser.role === 'inventory') {
    const [users] = await db.query('SELECT business_id FROM users WHERE id = ?', [sessionUser.id]);
    return users.length ? users[0].business_id : null;
  }
  if (sessionUser.role === 'manager') {
    return getBusinessId(sessionUser.id);
  }
  return null;
}

async function loadProducts(businessId) {
  const [products] = await db.query(
    'SELECT * FROM products WHERE business_id = ? AND stock_quantity > 0 ORDER BY name',
    [businessId]
  );
  return products;
}

const requireRole = (...roles) => async (req, res, next) => {
  if (!req.session.user) return res.redirect('/login');
  res.set('Cache-Control', 'no-store');
  try {
    const [users] = await db.query(
      'SELECT role, account_status, employee_id, business_id FROM users WHERE id = ?',
      [req.session.user.id]
    );
    const currentUser = users[0];
    if (!currentUser || currentUser.account_status !== 'active') {
      return req.session.destroy(() => res.redirect('/login'));
    }
    if (!roles.includes(currentUser.role)) return res.status(403).send('Access denied.');

    if (currentUser.role === 'admin') {
      const [activeSessions] = await db.query(
        'SELECT id FROM active_sessions WHERE user_id = ? AND session_token = ? AND is_active = TRUE',
        [req.session.user.id, req.session.adminToken || '']
      );
      if (!activeSessions.length) return req.session.destroy(() => res.redirect('/login'));
    }

    req.session.user = {
      ...req.session.user,
      role: currentUser.role,
      employee_id: currentUser.employee_id,
      business_id: currentUser.business_id
    };
    res.locals.user = req.session.user;
    next();
  } catch (error) {
    next(error);
  }
};

// Health check for load balancers / Vercel / high-concurrency deployments
app.get('/health', async (req, res) => {
  if (!process.env.DB_HOST || !process.env.DB_USER) {
    return res.status(503).json({ status: 'error', db: 'unconfigured', message: 'Missing DB_HOST or DB_USER environment variables.' });
  }
  try {
    await db.query('SELECT 1');
    res.json({ status: 'ok', db: 'connected' });
  } catch (error) {
    res.status(503).json({ status: 'error', db: 'disconnected', message: error.message });
  }
});

app.get('/', (req, res) => {
  res.render('index', { title: 'Auto Bill Generator', user: req.session.user || null });
});

app.get('/login', (req, res) => {
  if (req.session.user) return res.redirect('/redirect');
  res.render('login', { title: 'Login', error: null });
});

// ===== LOGIN =====
app.post('/login', rateLimitAuth(50, 60000), async (req, res, next) => {
  const username = typeof req.body.username === 'string' ? req.body.username.trim() : '';
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  if (!username || username.length > 50 || !password || Buffer.byteLength(password, 'utf8') > 72) {
    return renderError(res, 'login', 'Login', 'Username is required (maximum 50 characters) and password must be 1-72 bytes.');
  }

  try {
    const [users] = await db.query(
      'SELECT id, username, password, role, account_status, employee_id, business_id FROM users WHERE username = ?',
      [username]
    );
    const user = users[0];
    if (!user || !(await bcrypt.compare(password, user.password))) {
      return renderError(res, 'login', 'Login', 'Invalid credentials.', 401);
    }
    if (user.account_status !== 'active') {
      return renderError(res, 'login', 'Login', 'Account inactive. Contact your manager.', 403);
    }

    let adminToken = null;
    if (user.role === 'admin') {
      await db.query(
        'UPDATE active_sessions SET is_active = FALSE WHERE user_id = ? AND is_active = TRUE AND login_time < NOW() - INTERVAL 8 HOUR',
        [user.id]
      );
      const [active] = await db.query(
        'SELECT id FROM active_sessions WHERE user_id = ? AND is_active = TRUE',
        [user.id]
      );
      if (active.length) {
        return renderError(res, 'login', 'Login', 'This admin account is already active on another device.', 403);
      }
      adminToken = crypto.randomUUID();
      const deviceInfo = String(req.headers['user-agent'] || 'Unknown').slice(0, 255);
      await db.query(
        'INSERT INTO active_sessions (user_id, session_token, device_info) VALUES (?, ?, ?)',
        [user.id, adminToken, deviceInfo]
      );
    }

    req.session.regenerate(error => {
      if (error) return next(error);
      req.session.user = {
        id: user.id,
        username: user.username,
        role: user.role,
        employee_id: user.employee_id,
        business_id: user.business_id
      };
      req.session.adminToken = adminToken;
      res.redirect('/redirect');
    });
  } catch (error) {
    next(error);
  }
});

app.get('/manager/signup', (req, res) => {
  if (req.session.user) return res.redirect('/redirect');
  res.render('manager_signup', { title: 'Manager Signup', error: null });
});

app.post('/manager/signup', rateLimitAuth(30, 60000), async (req, res, next) => {
  const username = typeof req.body.username === 'string' ? req.body.username.trim() : '';
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  const confirmPassword = typeof req.body.confirm_password === 'string' ? req.body.confirm_password : '';
  if (username.length < 3 || username.length > 50 || password.length < 8 ||
      Buffer.byteLength(password, 'utf8') > 72 || password !== confirmPassword) {
    return renderError(
      res, 'manager_signup', 'Manager Signup',
      'Username must be 3-50 characters, password must be 8-72 bytes, and passwords must match.'
    );
  }

  try {
    const passwordHash = await bcrypt.hash(password, 10);
    await db.query(
      "INSERT INTO users (username, password, role) VALUES (?, ?, 'manager')",
      [username, passwordHash]
    );
    res.redirect('/login');
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') {
      return renderError(res, 'manager_signup', 'Manager Signup', 'That username is already in use.', 409);
    }
    next(error);
  }
});

// ===== REDIRECT LOGIC =====
app.get('/redirect', requireRole('admin', 'manager', 'employee', 'inventory'), async (req, res, next) => {
  try {
    if (req.session.user.role === 'manager' && !(await getBusinessId(req.session.user.id))) {
      return res.redirect('/manager/business-info');
    }
    if (req.session.user.role === 'inventory') return res.redirect('/inventory/dashboard');
    if (req.session.user.role === 'employee') return res.redirect('/employee/dashboard');
    res.redirect('/manager/dashboard');
  } catch (error) {
    next(error);
  }
});

app.post('/logout', async (req, res, next) => {
  try {
    if (req.session.user && req.session.adminToken) {
      await db.query('UPDATE active_sessions SET is_active = FALSE WHERE session_token = ?', [req.session.adminToken]);
    }
    req.session.destroy(error => {
      if (error) return next(error);
      res.clearCookie('autobill.sid', { httpOnly: true, sameSite: 'lax', secure: isProduction });
      res.redirect('/');
    });
  } catch (error) {
    next(error);
  }
});

// ===== BUSINESS INFO (Supports image upload OR URL, plus default round stamp) =====
app.get('/manager/business-info', requireRole('manager'), async (req, res, next) => {
  try {
    const [businesses] = await db.query('SELECT * FROM business_info WHERE manager_id = ?', [req.session.user.id]);
    res.render('business_info', {
      title: 'Business Info',
      business: businesses[0] || null,
      error: null
    });
  } catch (error) {
    next(error);
  }
});

app.post('/manager/business-info', requireRole('manager'), async (req, res, next) => {
  const fields = ['business_name', 'owner_name', 'mobile', 'email', 'address', 'gst_number', 'logo_url', 'stamp_url'];
  const business = Object.fromEntries(fields.map(field => [
    field, typeof req.body[field] === 'string' ? req.body[field].trim() : ''
  ]));

  const renderBizErr = (msg, status = 400) =>
    renderError(res, 'business_info', 'Business Info', msg, status, { business });

  if (!business.business_name || !business.owner_name || !isValidMobile(business.mobile)) {
    return renderBizErr('Business name, owner name, and a valid mobile number are required.');
  }
  if (business.business_name.length > 150 || business.owner_name.length > 100 ||
      business.mobile.length > 15 || business.email.length > 100 ||
      (business.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(business.email)) ||
      business.gst_number.length > 50 || business.logo_url.length > 255 || business.stamp_url.length > 255) {
    return renderBizErr('One or more business details exceed the allowed format or length.');
  }

  try {
    const [existingRows] = await db.query('SELECT * FROM business_info WHERE manager_id = ?', [req.session.user.id]);
    const existing = existingRows[0] || null;
    const files = req.files || {};

    // Logo resolution: uploaded file > remove flag > typed URL > existing uploaded image
    let finalLogoUrl = business.logo_url;
    if (files.logo_file) {
      finalLogoUrl = saveUploadedImage(files.logo_file, uploadDir, { inlineDataUri: isVercel });
      if (existing && existing.logo_url) removeLocalUpload(existing.logo_url, publicDir);
    } else if (req.body.remove_logo === '1') {
      if (existing && existing.logo_url) removeLocalUpload(existing.logo_url, publicDir);
      finalLogoUrl = '';
    } else if (!finalLogoUrl && existing && existing.logo_url && existing.logo_url.startsWith('data:image/')) {
      finalLogoUrl = existing.logo_url;
    } else if (!isValidAssetUrl(finalLogoUrl)) {
      return renderBizErr('Logo URL must start with http://, https://, or be an uploaded image.');
    }

    // Stamp resolution: uploaded file > remove/default flag > typed URL > existing uploaded image
    let finalStampUrl = business.stamp_url;
    if (files.stamp_file) {
      finalStampUrl = saveUploadedImage(files.stamp_file, uploadDir, { inlineDataUri: isVercel });
      if (existing && existing.stamp_url) removeLocalUpload(existing.stamp_url, publicDir);
    } else if (req.body.remove_stamp === '1') {
      if (existing && existing.stamp_url) removeLocalUpload(existing.stamp_url, publicDir);
      finalStampUrl = '';
    } else if (!finalStampUrl && existing && existing.stamp_url && existing.stamp_url.startsWith('data:image/')) {
      finalStampUrl = existing.stamp_url;
    } else if (!isValidAssetUrl(finalStampUrl)) {
      return renderBizErr('Stamp URL must start with http://, https://, or be an uploaded image.');
    }

    business.logo_url = finalLogoUrl;
    business.stamp_url = finalStampUrl;

    if (existing) {
      await db.query(
        'UPDATE business_info SET business_name = ?, owner_name = ?, mobile = ?, email = ?, address = ?, gst_number = ?, logo_url = ?, stamp_url = ? WHERE manager_id = ?',
        [...fields.map(field => business[field] || null), req.session.user.id]
      );
    } else {
      await db.query(
        'INSERT INTO business_info (business_name, owner_name, mobile, email, address, gst_number, logo_url, stamp_url, manager_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [...fields.map(field => business[field] || null), req.session.user.id]
      );
    }
    res.redirect('/manager/dashboard?type=success&message=' + encodeURIComponent('Business information saved'));
  } catch (error) {
    if (error.status && error.status < 500) {
      return renderBizErr(error.message, error.status);
    }
    next(error);
  }
});

// ===== MANAGER DASHBOARD =====
app.get('/manager/dashboard', requireRole('admin', 'manager'), async (req, res, next) => {
  try {
    const isManager = req.session.user.role === 'manager';
    const businessId = isManager ? await getBusinessId(req.session.user.id) : null;
    if (isManager && !businessId) return res.redirect('/manager/business-info');

    const filter = businessId ? 'WHERE business_id = ?' : '';
    const params = businessId ? [businessId] : [];
    const [employeeCount] = await db.query(`SELECT COUNT(*) AS count FROM employees ${filter}`, params);
    const [orderCount] = await db.query(
      `SELECT COUNT(*) AS count FROM orders ${filter ? `${filter} AND` : 'WHERE'} status = 'completed'`,
      params
    );
    const [todayCount] = await db.query(
      `SELECT COUNT(*) AS count FROM orders ${filter ? `${filter} AND` : 'WHERE'} status = 'completed' AND DATE(created_at) = CURDATE()`,
      params
    );
    const [sales] = await db.query(
      `SELECT COALESCE(SUM(total_amount + total_gst), 0) AS total FROM orders ${filter ? `${filter} AND` : 'WHERE'} status = 'completed'`,
      params
    );
    const [lowStock] = await db.query(
      `SELECT * FROM products ${businessId ? 'WHERE business_id = ? AND' : 'WHERE'} stock_quantity <= 2 ORDER BY stock_quantity, name LIMIT 10`,
      params
    );
    const [recentOrders] = await db.query(
      `SELECT o.*, e.full_name AS employee_name FROM orders o JOIN employees e ON e.id = o.employee_id ${businessId ? 'WHERE o.business_id = ?' : ''} ORDER BY o.created_at DESC LIMIT 10`,
      params
    );
    const [employees] = await db.query(
      `SELECT e.*, u.username, u.account_status FROM employees e JOIN users u ON u.id = e.user_id ${businessId ? 'WHERE e.business_id = ?' : ''} ORDER BY e.id DESC`,
      params
    );

    const [inventoryMgr] = businessId
      ? await db.query("SELECT id, username, account_status FROM users WHERE business_id = ? AND role = 'inventory' LIMIT 1", [businessId])
      : [[]];

    res.render('manager_dashboard', {
      title: 'Manager Dashboard',
      stats: {
        totalEmployees: employeeCount[0].count,
        totalOrders: orderCount[0].count,
        todayOrders: todayCount[0].count,
        totalSales: Number(sales[0].total).toFixed(2)
      },
      lowStock,
      recentOrders,
      employees,
      inventoryMgr: inventoryMgr[0] || null,
      message: typeof req.query.message === 'string' ? req.query.message : null,
      messageType: req.query.type === 'error' ? 'error' : 'success'
    });
  } catch (error) {
    next(error);
  }
});

// ===== INVENTORY MANAGER MANAGEMENT =====
app.post('/manager/add-inventory-manager', requireRole('manager'), async (req, res, next) => {
  const username = typeof req.body.username === 'string' ? req.body.username.trim() : '';
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  if (username.length < 3 || username.length > 50 || password.length < 8 || Buffer.byteLength(password, 'utf8') > 72) {
    return res.redirect('/manager/dashboard?type=error&message=' + encodeURIComponent('Username must be 3-50 chars and password 8-72 bytes'));
  }
  try {
    const businessId = await getBusinessId(req.session.user.id);
    if (!businessId) return res.redirect('/manager/business-info');
    const [existingInv] = await db.query("SELECT id FROM users WHERE business_id = ? AND role = 'inventory' LIMIT 1", [businessId]);
    if (existingInv.length) {
      return res.redirect('/manager/dashboard?type=error&message=' + encodeURIComponent('Inventory manager already exists for this store'));
    }
    const passwordHash = await bcrypt.hash(password, 10);
    await db.query(
      "INSERT INTO users (username, password, role, business_id) VALUES (?, ?, 'inventory', ?)",
      [username, passwordHash, businessId]
    );
    res.redirect('/manager/dashboard?type=success&message=' + encodeURIComponent('Inventory Manager added'));
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') {
      return res.redirect('/manager/dashboard?type=error&message=' + encodeURIComponent('Username already exists'));
    }
    next(error);
  }
});

app.post('/manager/toggle-inventory/:userId', requireRole('manager'), async (req, res, next) => {
  const userId = Number(req.params.userId);
  if (!Number.isInteger(userId) || userId <= 0) {
    return res.redirect('/manager/dashboard?type=error&message=' + encodeURIComponent('Inventory manager not found'));
  }
  try {
    const businessId = await getBusinessId(req.session.user.id);
    if (!businessId) return res.redirect('/manager/business-info');
    const [rows] = await db.query(
      "SELECT account_status FROM users WHERE id = ? AND role = 'inventory' AND business_id = ?",
      [userId, businessId]
    );
    if (!rows.length) {
      return res.redirect('/manager/dashboard?type=error&message=' + encodeURIComponent('Inventory manager not found'));
    }
    const nextStatus = rows[0].account_status === 'active' ? 'inactive' : 'active';
    await db.query("UPDATE users SET account_status = ? WHERE id = ?", [nextStatus, userId]);
    res.redirect('/manager/dashboard?type=success&message=' + encodeURIComponent(`Inventory Manager ${nextStatus}`));
  } catch (error) {
    next(error);
  }
});

// ===== PRODUCT MANAGEMENT (Manager & Inventory) =====
app.get('/manager/products', requireRole('manager', 'inventory'), async (req, res, next) => {
  try {
    const businessId = await getBusinessIdForRole(req.session.user);
    if (!businessId) {
      return res.redirect(req.session.user.role === 'manager' ? '/manager/business-info' : '/inventory/dashboard');
    }

    const [products] = await db.query('SELECT * FROM products WHERE business_id = ? ORDER BY id DESC', [businessId]);
    res.render('manager_products', {
      title: 'Products',
      products,
      message: typeof req.query.message === 'string' ? req.query.message : null,
      messageType: req.query.type === 'error' ? 'error' : 'success'
    });
  } catch (error) {
    next(error);
  }
});

app.post('/manager/products/add', requireRole('manager', 'inventory'), async (req, res, next) => {
  const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
  const price = typeof req.body.price === 'string' && req.body.price.trim() ? Number(req.body.price) : NaN;
  const gstPercent = typeof req.body.gst_percent === 'string' && req.body.gst_percent.trim() ? Number(req.body.gst_percent) : 0;
  const stockQuantity = typeof req.body.stock_quantity === 'string' && req.body.stock_quantity.trim() ? Number(req.body.stock_quantity) : NaN;

  if (!name || name.length > 150 || !Number.isFinite(price) || price < 0 || price > 99999999.99 ||
      !Number.isFinite(gstPercent) || gstPercent < 0 || gstPercent > 100 ||
      !Number.isInteger(stockQuantity) || stockQuantity < 0 || stockQuantity > 100000000) {
    return res.redirect('/manager/products?type=error&message=' + encodeURIComponent('Invalid product details'));
  }
  try {
    const businessId = await getBusinessIdForRole(req.session.user);
    if (!businessId) {
      return res.redirect('/manager/products?type=error&message=' + encodeURIComponent('Business not configured'));
    }
    await db.query(
      'INSERT INTO products (business_id, name, price, gst_percent, stock_quantity) VALUES (?, ?, ?, ?, ?)',
      [businessId, name, price.toFixed(2), gstPercent.toFixed(2), stockQuantity]
    );
    res.redirect('/manager/products?type=success&message=' + encodeURIComponent('Product added'));
  } catch (error) {
    next(error);
  }
});

app.post('/manager/products/update/:id', requireRole('manager', 'inventory'), async (req, res, next) => {
  const productId = Number(req.params.id);
  const stockQuantity = typeof req.body.stock_quantity === 'string' && req.body.stock_quantity.trim() ? Number(req.body.stock_quantity) : NaN;
  if (!Number.isInteger(productId) || productId <= 0 || !Number.isInteger(stockQuantity) || stockQuantity < 0 || stockQuantity > 100000000) {
    return res.redirect('/manager/products?type=error&message=' + encodeURIComponent('Invalid stock quantity'));
  }
  try {
    const businessId = await getBusinessIdForRole(req.session.user);
    if (!businessId) {
      return res.redirect('/manager/products?type=error&message=' + encodeURIComponent('Business not configured'));
    }
    const [result] = await db.query(
      'UPDATE products SET stock_quantity = ? WHERE id = ? AND business_id = ?',
      [stockQuantity, productId, businessId]
    );
    const msg = result.affectedRows ? 'Stock updated' : 'Product not found';
    const type = result.affectedRows ? 'success' : 'error';
    res.redirect(`/manager/products?type=${type}&message=${encodeURIComponent(msg)}`);
  } catch (error) {
    next(error);
  }
});

app.post('/manager/products/delete/:id', requireRole('manager', 'inventory'), async (req, res, next) => {
  const productId = Number(req.params.id);
  if (!Number.isInteger(productId) || productId <= 0) {
    return res.redirect('/manager/products?type=error&message=' + encodeURIComponent('Invalid product'));
  }
  try {
    const businessId = await getBusinessIdForRole(req.session.user);
    if (!businessId) {
      return res.redirect('/manager/products?type=error&message=' + encodeURIComponent('Business not configured'));
    }
    const [used] = await db.query('SELECT id FROM order_items WHERE product_id = ? LIMIT 1', [productId]);
    if (used.length) {
      return res.redirect('/manager/products?type=error&message=' + encodeURIComponent('Cannot delete product that has existing orders. Set stock to 0 instead.'));
    }
    const [result] = await db.query('DELETE FROM products WHERE id = ? AND business_id = ?', [productId, businessId]);
    res.redirect(`/manager/products?type=${result.affectedRows ? 'success' : 'error'}&message=${encodeURIComponent(result.affectedRows ? 'Product deleted' : 'Product not found')}`);
  } catch (error) {
    next(error);
  }
});

// ===== EMPLOYEE MANAGEMENT (Manager & Admin) =====
app.post('/manager/add-employee', requireRole('manager'), async (req, res, next) => {
  const fullName = typeof req.body.full_name === 'string' ? req.body.full_name.trim() : '';
  const mobile = typeof req.body.mobile === 'string' ? req.body.mobile.trim() : '';
  const username = typeof req.body.username === 'string' ? req.body.username.trim() : '';
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  const address = typeof req.body.address === 'string' ? req.body.address.trim() : '';
  const joiningDate = typeof req.body.joining_date === 'string' ? req.body.joining_date : '';
  if (!fullName || fullName.length > 100 || !isValidMobile(mobile) ||
      username.length < 3 || username.length > 50 || password.length < 8 ||
      Buffer.byteLength(password, 'utf8') > 72 || !isValidDate(joiningDate)) {
    return res.redirect('/manager/dashboard?type=error&message=' + encodeURIComponent('Invalid employee details (password min 8 chars)'));
  }

  let connection;
  try {
    const businessId = await getBusinessId(req.session.user.id);
    if (!businessId) return res.redirect('/manager/business-info');
    connection = await db.getConnection();
    await connection.beginTransaction();
    const passwordHash = await bcrypt.hash(password, 10);
    const [userResult] = await connection.query(
      "INSERT INTO users (username, password, role, business_id) VALUES (?, ?, 'employee', ?)",
      [username, passwordHash, businessId]
    );
    const [employeeResult] = await connection.query(
      'INSERT INTO employees (employee_code, full_name, mobile, address, joining_date, user_id, business_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [getEmployeeCode(), fullName, mobile, address || null, joiningDate, userResult.insertId, businessId]
    );
    await connection.query('UPDATE users SET employee_id = ? WHERE id = ?', [employeeResult.insertId, userResult.insertId]);
    await connection.commit();
    res.redirect('/manager/dashboard?type=success&message=' + encodeURIComponent('Employee added'));
  } catch (error) {
    if (connection) await connection.rollback();
    if (error.code === 'ER_DUP_ENTRY') {
      return res.redirect('/manager/dashboard?type=error&message=' + encodeURIComponent('Username already exists'));
    }
    next(error);
  } finally {
    if (connection) connection.release();
  }
});

app.post('/manager/toggle-employee/:userId', requireRole('admin', 'manager'), async (req, res, next) => {
  const userId = Number(req.params.userId);
  if (!Number.isInteger(userId) || userId <= 0) {
    return res.redirect('/manager/dashboard?type=error&message=' + encodeURIComponent('Employee not found'));
  }
  try {
    const isManager = req.session.user.role === 'manager';
    const businessId = isManager ? await getBusinessId(req.session.user.id) : null;
    if (isManager && !businessId) return res.redirect('/manager/business-info');

    const query = businessId
      ? "SELECT account_status FROM users WHERE id = ? AND role = 'employee' AND business_id = ?"
      : "SELECT account_status FROM users WHERE id = ? AND role = 'employee'";
    const params = businessId ? [userId, businessId] : [userId];
    const [rows] = await db.query(query, params);
    if (!rows.length) {
      return res.redirect('/manager/dashboard?type=error&message=' + encodeURIComponent('Employee not found'));
    }
    const newStatus = rows[0].account_status === 'active' ? 'inactive' : 'active';
    await db.query("UPDATE users SET account_status = ? WHERE id = ? AND role = 'employee'", [newStatus, userId]);
    res.redirect('/manager/dashboard?type=success&message=' + encodeURIComponent(`Employee marked ${newStatus}`));
  } catch (error) {
    next(error);
  }
});

app.get('/manager/employee/:id', requireRole('admin', 'manager'), async (req, res, next) => {
  const empId = Number(req.params.id);
  if (!Number.isInteger(empId) || empId <= 0) return res.status(404).send('Employee not found.');
  try {
    const isManager = req.session.user.role === 'manager';
    const businessId = isManager ? await getBusinessId(req.session.user.id) : null;
    if (isManager && !businessId) return res.redirect('/manager/business-info');

    const empSql = businessId
      ? 'SELECT e.*, u.username, u.account_status FROM employees e JOIN users u ON e.user_id = u.id WHERE e.id = ? AND e.business_id = ?'
      : 'SELECT e.*, u.username, u.account_status FROM employees e JOIN users u ON e.user_id = u.id WHERE e.id = ?';
    const empParams = businessId ? [empId, businessId] : [empId];
    const [empRows] = await db.query(empSql, empParams);
    if (!empRows.length) return res.status(404).send('Employee not found.');

    const [orders] = await db.query(
      'SELECT * FROM orders WHERE employee_id = ? ORDER BY created_at DESC LIMIT 100',
      [empId]
    );
    const totalSales = orders
      .filter(o => o.status === 'completed')
      .reduce((sum, o) => sum + Number(o.total_amount) + Number(o.total_gst), 0)
      .toFixed(2);
    res.render('employee_details', {
      title: 'Employee Details',
      employee: empRows[0],
      orders,
      totalSales
    });
  } catch (error) {
    next(error);
  }
});

// ===== MANAGER ORDERS (Search, Filter, Pagination, Cancel with stock restore) =====
app.get('/manager/orders', requireRole('admin', 'manager'), async (req, res, next) => {
  try {
    const isManager = req.session.user.role === 'manager';
    const businessId = isManager ? await getBusinessId(req.session.user.id) : null;
    if (isManager && !businessId) return res.redirect('/manager/business-info');

    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const from = isValidDate(req.query.from) ? req.query.from : '';
    const to = isValidDate(req.query.to) ? req.query.to : '';
    const statusFilter = ['completed', 'cancelled'].includes(req.query.status) ? req.query.status : '';
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = 25;
    const offset = (page - 1) * limit;

    const where = [];
    const params = [];
    if (businessId) {
      where.push('o.business_id = ?');
      params.push(businessId);
    }
    if (search) {
      where.push('(o.customer_name LIKE ? OR o.customer_mobile LIKE ? OR o.order_code LIKE ?)');
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }
    if (from) {
      where.push('DATE(o.created_at) >= ?');
      params.push(from);
    }
    if (to) {
      where.push('DATE(o.created_at) <= ?');
      params.push(to);
    }
    if (statusFilter) {
      where.push('o.status = ?');
      params.push(statusFilter);
    }

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const [countRows] = await db.query(`SELECT COUNT(*) AS total FROM orders o ${whereSql}`, params);
    const totalCount = countRows[0].total;
    const totalPages = Math.max(1, Math.ceil(totalCount / limit));

    const [orders] = await db.query(
      `SELECT o.*, e.full_name AS employee_name, e.employee_code
       FROM orders o
       JOIN employees e ON o.employee_id = e.id
       ${whereSql}
       ORDER BY o.created_at DESC
       LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );

    res.render('manager_orders', {
      title: 'Orders',
      orders,
      filters: { search, from, to, status: statusFilter },
      pagination: { page, totalPages, totalCount },
      message: typeof req.query.message === 'string' ? req.query.message : null,
      messageType: req.query.type === 'error' ? 'error' : 'success'
    });
  } catch (error) {
    next(error);
  }
});

app.post('/manager/orders/cancel/:id', requireRole('admin', 'manager'), async (req, res, next) => {
  const orderId = Number(req.params.id);
  if (!Number.isInteger(orderId) || orderId <= 0) {
    return res.redirect('/manager/orders?type=error&message=' + encodeURIComponent('Order not found'));
  }

  let connection;
  try {
    const isManager = req.session.user.role === 'manager';
    const businessId = isManager ? await getBusinessId(req.session.user.id) : null;
    if (isManager && !businessId) return res.redirect('/manager/business-info');

    connection = await db.getConnection();
    await connection.beginTransaction();

    const lockSql = businessId
      ? 'SELECT id, status, business_id FROM orders WHERE id = ? AND business_id = ? FOR UPDATE'
      : 'SELECT id, status, business_id FROM orders WHERE id = ? FOR UPDATE';
    const [orderRows] = await connection.query(lockSql, businessId ? [orderId, businessId] : [orderId]);
    if (!orderRows.length) {
      await connection.rollback();
      return res.redirect('/manager/orders?type=error&message=' + encodeURIComponent('Order not found'));
    }
    if (orderRows[0].status === 'cancelled') {
      await connection.rollback();
      return res.redirect('/manager/orders?type=error&message=' + encodeURIComponent('Order is already cancelled'));
    }

    const [items] = await connection.query('SELECT product_id, quantity FROM order_items WHERE order_id = ?', [orderId]);
    for (const item of items) {
      await connection.query(
        'UPDATE products SET stock_quantity = stock_quantity + ? WHERE id = ? AND business_id = ?',
        [item.quantity, item.product_id, orderRows[0].business_id]
      );
    }
    await connection.query("UPDATE orders SET status = 'cancelled' WHERE id = ?", [orderId]);
    await connection.commit();
    res.redirect('/manager/orders?type=success&message=' + encodeURIComponent('Order cancelled and stock restored'));
  } catch (error) {
    if (connection) await connection.rollback();
    next(error);
  } finally {
    if (connection) connection.release();
  }
});

// ===== MANAGER REPORTS =====
app.get('/manager/reports', requireRole('admin', 'manager'), async (req, res, next) => {
  try {
    const isManager = req.session.user.role === 'manager';
    const businessId = isManager ? await getBusinessId(req.session.user.id) : null;
    if (isManager && !businessId) return res.redirect('/manager/business-info');

    const orderFilter = businessId ? 'WHERE business_id = ? AND status = \'completed\'' : "WHERE status = 'completed'";
    const orderParams = businessId ? [businessId] : [];

    const [daily] = await db.query(
      `SELECT DATE(created_at) AS d, COUNT(*) AS c, COALESCE(SUM(total_amount + total_gst), 0) AS s
       FROM orders
       ${orderFilter}
       GROUP BY DATE(created_at)
       ORDER BY d DESC
       LIMIT 30`,
      orderParams
    );

    const empSql = businessId
      ? `SELECT e.employee_code, e.full_name, COUNT(o.id) AS orders, COALESCE(SUM(o.total_amount + o.total_gst), 0) AS sales
         FROM employees e
         LEFT JOIN orders o ON e.id = o.employee_id AND o.status = 'completed'
         WHERE e.business_id = ?
         GROUP BY e.id, e.employee_code, e.full_name
         ORDER BY sales DESC`
      : `SELECT e.employee_code, e.full_name, COUNT(o.id) AS orders, COALESCE(SUM(o.total_amount + o.total_gst), 0) AS sales
         FROM employees e
         LEFT JOIN orders o ON e.id = o.employee_id AND o.status = 'completed'
         GROUP BY e.id, e.employee_code, e.full_name
         ORDER BY sales DESC`;
    const [empWise] = await db.query(empSql, orderParams);

    const topProdSql = businessId
      ? `SELECT oi.item_name, SUM(oi.quantity) AS total_qty, COALESCE(SUM(oi.subtotal + oi.gst_amount), 0) AS total_revenue
         FROM order_items oi
         JOIN orders o ON o.id = oi.order_id
         WHERE o.business_id = ? AND o.status = 'completed'
         GROUP BY oi.product_id, oi.item_name
         ORDER BY total_qty DESC
         LIMIT 10`
      : `SELECT oi.item_name, SUM(oi.quantity) AS total_qty, COALESCE(SUM(oi.subtotal + oi.gst_amount), 0) AS total_revenue
         FROM order_items oi
         JOIN orders o ON o.id = oi.order_id
         WHERE o.status = 'completed'
         GROUP BY oi.product_id, oi.item_name
         ORDER BY total_qty DESC
         LIMIT 10`;
    const [topProducts] = await db.query(topProdSql, orderParams);

    res.render('manager_reports', { title: 'Reports', daily, empWise, topProducts });
  } catch (error) {
    next(error);
  }
});

// ===== INVENTORY MANAGER DASHBOARD =====
app.get('/inventory/dashboard', requireRole('inventory'), async (req, res, next) => {
  try {
    const businessId = await getBusinessIdForRole(req.session.user);
    if (!businessId) return res.status(404).send('Store profile not found for this inventory account.');
    const [products] = await db.query('SELECT * FROM products WHERE business_id = ? ORDER BY stock_quantity ASC, name ASC', [businessId]);
    const lowStock = products.filter(p => p.stock_quantity <= 2);
    res.render('inventory_dashboard', { title: 'Inventory Dashboard', products, lowStock });
  } catch (error) {
    next(error);
  }
});

// ===== EMPLOYEE DASHBOARD =====
app.get('/employee/dashboard', requireRole('employee'), async (req, res, next) => {
  try {
    const [employees] = await db.query(
      'SELECT e.*, b.business_name FROM employees e JOIN business_info b ON b.id = e.business_id WHERE e.id = ?',
      [req.session.user.employee_id]
    );
    if (!employees.length) return res.status(404).send('Employee profile not found.');

    const empId = employees[0].id;
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';

    const [statsRows] = await db.query(
      `SELECT
        COUNT(*) AS totalOrders,
        SUM(CASE WHEN DATE(created_at) = CURDATE() THEN 1 ELSE 0 END) AS todayOrders,
        COALESCE(SUM(total_amount + total_gst), 0) AS totalSales
       FROM orders WHERE employee_id = ? AND status = 'completed'`,
      [empId]
    );

    let ordersSql = 'SELECT * FROM orders WHERE employee_id = ?';
    const orderParams = [empId];
    if (search) {
      ordersSql += ' AND (order_code LIKE ? OR customer_name LIKE ? OR customer_mobile LIKE ?)';
      orderParams.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }
    ordersSql += ' ORDER BY created_at DESC LIMIT 20';
    const [orders] = await db.query(ordersSql, orderParams);

    res.render('employee_dashboard', {
      title: 'Employee Dashboard',
      employee: employees[0],
      stats: {
        totalOrders: statsRows[0].totalOrders || 0,
        todayOrders: statsRows[0].todayOrders || 0,
        totalSales: Number(statsRows[0].totalSales || 0).toFixed(2)
      },
      recentOrders: orders,
      search
    });
  } catch (error) {
    next(error);
  }
});

// ===== CREATE ORDER =====
app.get('/employee/create-order', requireRole('employee'), async (req, res, next) => {
  try {
    const [employees] = await db.query('SELECT business_id FROM employees WHERE id = ?', [req.session.user.employee_id]);
    if (!employees.length) return res.status(404).send('Employee profile not found.');
    const products = await loadProducts(employees[0].business_id);
    res.render('create_order', { title: 'Create Order', products, error: null });
  } catch (error) {
    next(error);
  }
});

app.post('/employee/create-order', requireRole('employee'), async (req, res, next) => {
  const customerName = typeof req.body.customer_name === 'string' ? req.body.customer_name.trim() : '';
  const customerMobile = typeof req.body.customer_mobile === 'string' ? req.body.customer_mobile.trim() : '';
  const customerAddress = typeof req.body.customer_address === 'string' ? req.body.customer_address.trim() : '';

  const renderOrderErr = async (msg, status = 400) => {
    let products = [];
    if (req.session.user.employee_id) {
      const [emp] = await db.query('SELECT business_id FROM employees WHERE id = ?', [req.session.user.employee_id]);
      if (emp.length) products = await loadProducts(emp[0].business_id);
    }
    return renderError(res, 'create_order', 'Create Order', msg, status, { products });
  };

  let requestedItems;
  try {
    requestedItems = JSON.parse(typeof req.body.items === 'string' ? req.body.items : '');
  } catch (error) {
    return renderOrderErr('Please select valid products and quantities.');
  }
  if (!customerName || customerName.length > 100 || !isValidMobile(customerMobile) ||
      customerAddress.length > 2000 || !Array.isArray(requestedItems) ||
      requestedItems.length < 1 || requestedItems.length > 50) {
    return renderOrderErr('Enter valid customer details and between 1 and 50 items.');
  }

  const quantities = new Map();
  for (const item of requestedItems) {
    const productId = Number(item && item.id);
    const quantity = Number(item && item.qty);
    if (!Number.isInteger(productId) || productId <= 0 || !Number.isInteger(quantity) || quantity <= 0 || quantity > 100000) {
      return renderOrderErr('Each item must have a valid product and positive whole-number quantity.');
    }
    quantities.set(productId, (quantities.get(productId) || 0) + quantity);
  }

  let connection;
  try {
    const [employees] = await db.query('SELECT business_id FROM employees WHERE id = ?', [req.session.user.employee_id]);
    if (!employees.length) return res.status(404).send('Employee profile not found.');
    const businessId = employees[0].business_id;
    connection = await db.getConnection();
    await connection.beginTransaction();

    const orderLines = [];
    let subtotalCents = 0;
    let totalGstCents = 0;
    for (const [productId, quantity] of quantities) {
      const [products] = await connection.query(
        'SELECT id, name, price, gst_percent, stock_quantity FROM products WHERE id = ? AND business_id = ? FOR UPDATE',
        [productId, businessId]
      );
      const product = products[0];
      if (!product || Number(product.stock_quantity) < quantity) {
        const error = new Error('One or more products are unavailable or have insufficient stock.');
        error.status = 409;
        throw error;
      }

      const priceCents = Math.round(Number(product.price) * 100);
      const lineSubtotalCents = priceCents * quantity;
      const gstBasisPoints = Math.round(Number(product.gst_percent) * 100);
      const lineGstCents = Math.round(lineSubtotalCents * gstBasisPoints / 10000);
      subtotalCents += lineSubtotalCents;
      totalGstCents += lineGstCents;
      if (lineSubtotalCents > 9999999999 || subtotalCents > 9999999999 || totalGstCents > 9999999999) {
        const error = new Error('Order total exceeds the supported invoice limit.');
        error.status = 400;
        throw error;
      }
      orderLines.push({
        product,
        quantity,
        price: (priceCents / 100).toFixed(2),
        subtotal: (lineSubtotalCents / 100).toFixed(2),
        gst: (lineGstCents / 100).toFixed(2)
      });

      const [stockResult] = await connection.query(
        'UPDATE products SET stock_quantity = stock_quantity - ? WHERE id = ? AND business_id = ? AND stock_quantity >= ?',
        [quantity, productId, businessId, quantity]
      );
      if (!stockResult.affectedRows) throw new Error('Stock changed while creating the order. Please try again.');
    }

    const [orderResult] = await connection.query(
      'INSERT INTO orders (order_code, business_id, customer_name, customer_mobile, customer_address, employee_id, total_amount, total_gst) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [
        getOrderCode(), businessId, customerName, customerMobile, customerAddress || null,
        req.session.user.employee_id, (subtotalCents / 100).toFixed(2), (totalGstCents / 100).toFixed(2)
      ]
    );
    for (const line of orderLines) {
      await connection.query(
        'INSERT INTO order_items (order_id, product_id, item_name, quantity, price_per_unit, gst_amount, subtotal) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [orderResult.insertId, line.product.id, line.product.name, line.quantity, line.price, line.gst, line.subtotal]
      );
    }

    await connection.commit();
    res.redirect(`/employee/bill/${orderResult.insertId}`);
  } catch (error) {
    if (connection) await connection.rollback();
    if (error.status) {
      return renderOrderErr(error.message, error.status);
    }
    next(error);
  } finally {
    if (connection) connection.release();
  }
});

// ===== BILL VIEW =====
app.get('/employee/bill/:orderId', requireRole('employee', 'admin', 'manager'), async (req, res, next) => {
  const orderId = Number(req.params.orderId);
  if (!Number.isInteger(orderId) || orderId <= 0) return res.status(404).send('Order not found.');
  try {
    const businessId = req.session.user.role === 'manager' ? await getBusinessId(req.session.user.id) : null;
    const conditions = ['o.id = ?'];
    const params = [orderId];
    if (req.session.user.role === 'employee') {
      conditions.push('o.employee_id = ?');
      params.push(req.session.user.employee_id);
    } else if (req.session.user.role === 'manager') {
      if (!businessId) return res.status(404).send('Order not found.');
      conditions.push('o.business_id = ?');
      params.push(businessId);
    }
    const [orders] = await db.query(
      `SELECT o.*, e.full_name AS employee_name, e.employee_code, e.signature_url,
              b.business_name, b.address AS biz_address, b.mobile AS biz_mobile, b.email AS biz_email,
              b.gst_number, b.logo_url, b.stamp_url
       FROM orders o
       JOIN employees e ON e.id = o.employee_id
       JOIN business_info b ON b.id = o.business_id
       WHERE ${conditions.join(' AND ')}`,
      params
    );
    if (!orders.length) return res.status(404).send('Order not found.');
    const [items] = await db.query('SELECT * FROM order_items WHERE order_id = ? ORDER BY id', [orderId]);
    res.set('Cache-Control', 'no-store');
    res.render('bill', { title: 'Bill', order: orders[0], items });
  } catch (error) {
    next(error);
  }
});

// ===== 404 & ERROR HANDLER =====
app.use((req, res) => {
  res.status(404).send('<h1>404 - Page Not Found</h1><p>The page you requested does not exist.</p><a href="/">Go Home</a>');
});

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  const status = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 500;
  if (status >= 500) console.error(error);
  res.status(status).send(status < 500 ? error.message : (isProduction ? 'Internal server error.' : error.message));
});

// ===== SERVER START =====
if (require.main === module) {
  initializeDatabase()
    .then(() => db.testConnection())
    .then(() => {
      const server = app.listen(port, () => console.log(`Auto Bill Generator listening on port ${port}.`));
      server.keepAliveTimeout = 65000;
      server.headersTimeout = 66000;
      const shutdown = () => server.close(() => db.end().then(() => process.exit(0)));
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    })
    .catch(error => {
      console.error('Application startup failed:', error.message);
      process.exitCode = 1;
    });
}

module.exports = app;
