// GET & POST /api/smtp-config
// Admin SMTP / Brevo / Resend dispatch configuration & live test endpoint
const fs = require('fs');
const path = require('path');
const { verifyAdmin } = require('./authMiddleware');
const {
  normalizeBrevoKey,
  dispatchEmail,
  checkBrevoKeyHealth,
  getActiveEmailConfig,
  recordOutboxEmail
} = require('./emailService');

const ROOT_DIR = fs.existsSync(path.join(__dirname, '..', '..', 'email_config.json'))
  ? path.join(__dirname, '..', '..')
  : (fs.existsSync(path.join(__dirname, '..', 'email_config.json'))
      ? path.join(__dirname, '..')
      : process.cwd());
const CONFIG_FILE = path.join(ROOT_DIR, 'email_config.json');
const TMP_CONFIG_FILE = path.join('/tmp', 'email_config.json');
const ENV_FILE = path.join(ROOT_DIR, '.env');

function loadConfig() {
  const active = getActiveEmailConfig();
  let fileConfig = {};
  for (const p of [CONFIG_FILE, TMP_CONFIG_FILE]) {
    if (fs.existsSync(p)) {
      try {
        fileConfig = Object.assign(fileConfig, JSON.parse(fs.readFileSync(p, 'utf-8')));
      } catch (e) {}
    }
  }
  return {
    provider: active.provider || 'brevo',
    brevo_api_key: active.brevoKey || '',
    brevo_from_email: active.brevoFrom || 'campus2career7@gmail.com',
    resend_api_key: active.resendKey || '',
    resend_from_email: active.resendFrom || 'onboarding@resend.dev',
    sender_name: active.senderName || 'Campus2Career Verification',
    sender_email: fileConfig.sender_email || active.brevoFrom || 'campus2career7@gmail.com',
    smtp_enabled: fileConfig.smtp_enabled !== undefined ? Boolean(fileConfig.smtp_enabled) : true,
    smtp_server: active.smtpHost || 'smtp.gmail.com',
    smtp_port: active.smtpPort || 587,
    smtp_user: active.smtpUser || 'campus2career7@gmail.com',
    smtp_password: active.smtpPass || ''
  };
}

function saveConfig(config) {
  let saved = false;
  // Write non-secret metadata to tracked email_config.json so secrets are never committed to Git
  try {
    const publicConfig = Object.assign({}, config, {
      brevo_api_key: '',
      resend_api_key: '',
      smtp_password: ''
    });
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(publicConfig, null, 2), 'utf-8');
    saved = true;
  } catch (e) {}
  try {
    fs.writeFileSync(TMP_CONFIG_FILE, JSON.stringify(config, null, 2), 'utf-8');
    saved = true;
  } catch (e) {}

  // Sync in-memory env vars for immediate effect across all handlers
  if (config.brevo_api_key) process.env.BREVO_API_KEY = config.brevo_api_key;
  if (config.brevo_from_email) process.env.BREVO_FROM_EMAIL = config.brevo_from_email;
  if (config.resend_api_key) process.env.RESEND_API_KEY = config.resend_api_key;
  if (config.smtp_server) process.env.SMTP_HOST = config.smtp_server;
  if (config.smtp_port) process.env.SMTP_PORT = String(config.smtp_port);
  if (config.smtp_user) process.env.SMTP_USER = config.smtp_user;
  if (config.smtp_password) process.env.SMTP_PASSWORD = config.smtp_password;

  // Update local .env file if writable so local restarts keep updated credentials
  if (fs.existsSync(ENV_FILE)) {
    try {
      let envText = fs.readFileSync(ENV_FILE, 'utf-8');
      const upsertEnv = (key, val) => {
        if (val === undefined || val === null) return;
        const re = new RegExp(`^${key}=.*$`, 'm');
        if (re.test(envText)) {
          envText = envText.replace(re, `${key}=${val}`);
        } else {
          envText += `\n${key}=${val}`;
        }
      };
      if (config.brevo_api_key) upsertEnv('BREVO_API_KEY', config.brevo_api_key);
      if (config.brevo_from_email) upsertEnv('BREVO_FROM_EMAIL', config.brevo_from_email);
      if (config.resend_api_key) upsertEnv('RESEND_API_KEY', config.resend_api_key);
      if (config.smtp_server) upsertEnv('SMTP_HOST', config.smtp_server);
      if (config.smtp_port) upsertEnv('SMTP_PORT', String(config.smtp_port));
      if (config.smtp_user) upsertEnv('SMTP_USER', config.smtp_user);
      if (config.smtp_password) upsertEnv('SMTP_PASSWORD', config.smtp_password);
      fs.writeFileSync(ENV_FILE, envText, 'utf-8');
    } catch (e) {}
  }

  return saved;
}

module.exports = async (req, res) => {
  const origin = (req.headers && req.headers.origin) || '*';
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Credentials', 'true');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  // GET: Return current email configuration & live Brevo health check
  if (req.method === 'GET') {
    const config = loadConfig();
    const brevoHealth = await checkBrevoKeyHealth(config.brevo_api_key);

    const sanitized = {
      provider: config.provider,
      brevo_active: Boolean(brevoHealth.active),
      brevo_status: brevoHealth.active
        ? `Active (${brevoHealth.credits !== null && brevoHealth.credits !== undefined ? `${brevoHealth.credits} credits` : 'Verified'})`
        : (brevoHealth.error || 'Key disabled or missing'),
      brevo_credits: brevoHealth.credits ?? null,
      brevo_from_email: config.brevo_from_email,
      has_brevo_key: Boolean(config.brevo_api_key),
      brevo_key_masked: config.brevo_api_key ? `${config.brevo_api_key.substring(0, 10)}...${config.brevo_api_key.slice(-6)}` : '',
      has_resend_key: Boolean(config.resend_api_key),
      smtp_enabled: config.smtp_enabled,
      smtp_server: config.smtp_server,
      smtp_port: config.smtp_port,
      smtp_user: config.smtp_user,
      has_password: Boolean(config.smtp_password),
      sender_name: config.sender_name,
      sender_email: config.sender_email
    };
    return res.status(200).json({ success: true, config: sanitized });
  }

  // POST: Update configuration & optionally run live delivery test
  if (req.method === 'POST') {
    verifyAdmin(req);
    const payload = req.body || {};
    const curConfig = loadConfig();

    if (payload.provider) curConfig.provider = payload.provider.trim().toLowerCase();
    if (payload.brevo_api_key && !payload.brevo_api_key.includes('••••') && !payload.brevo_api_key.includes('...')) {
      curConfig.brevo_api_key = normalizeBrevoKey(payload.brevo_api_key);
    }
    if (payload.brevo_from_email) {
      curConfig.brevo_from_email = payload.brevo_from_email.trim();
      if (!payload.sender_email) curConfig.sender_email = payload.brevo_from_email.trim();
    }
    if (payload.resend_api_key && !payload.resend_api_key.includes('••••') && !payload.resend_api_key.includes('...')) {
      curConfig.resend_api_key = payload.resend_api_key.trim();
    }
    if (payload.resend_from_email) curConfig.resend_from_email = payload.resend_from_email.trim();
    if (payload.smtp_server) curConfig.smtp_server = payload.smtp_server.trim();
    if (payload.smtp_port) curConfig.smtp_port = Number(payload.smtp_port);
    if (payload.smtp_user) curConfig.smtp_user = payload.smtp_user.trim();
    if (payload.smtp_password && !payload.smtp_password.includes('••••')) {
      curConfig.smtp_password = payload.smtp_password.trim();
    }
    if (payload.sender_name) curConfig.sender_name = payload.sender_name.trim();
    if (payload.sender_email) curConfig.sender_email = payload.sender_email.trim();
    if (typeof payload.smtp_enabled === 'boolean') curConfig.smtp_enabled = payload.smtp_enabled;

    saveConfig(curConfig);

    // Execute live delivery test if test_email was requested
    let test_result = null;
    if (payload.test_email) {
      const testTo = payload.test_email.trim();
      const subject = 'Campus2Career Email System Verification';
      const textContent = `Congratulations! Real-time email dispatching is active for Campus2Career.\nTimestamp: ${new Date().toISOString()}`;
      const htmlContent = `<div style="font-family:sans-serif;padding:24px;background:#0F172A;color:#FFF;border-radius:12px;border:1px solid #1E293B;"><h2 style="color:#2DD4BF;margin-top:0;">Campus2Career Email Verified &check;</h2><p>Real-time email delivery to <strong>${testTo}</strong> is active!</p><p style="color:#94A3B8;font-size:12px;">Timestamp: ${new Date().toISOString()}</p></div>`;

      const dispatchRes = await dispatchEmail({
        to: testTo,
        subject,
        htmlContent,
        textContent
      });

      recordOutboxEmail({
        to: testTo,
        subject,
        type: 'admin_test',
        name: 'Admin Test',
        body: textContent,
        delivered: Boolean(dispatchRes.delivered),
        smtp_status: dispatchRes.delivered
          ? `Dispatched via ${dispatchRes.provider} (ID: ${dispatchRes.messageId})`
          : `Test failed: ${dispatchRes.error}`,
        message_id: dispatchRes.messageId || null,
        provider: dispatchRes.provider || 'none',
        verified: false
      });

      test_result = {
        delivered: Boolean(dispatchRes.delivered),
        info: dispatchRes.delivered
          ? `Dispatched via ${String(dispatchRes.provider || 'email').toUpperCase()} (ID: ${dispatchRes.messageId})`
          : (dispatchRes.error || 'Delivery failed'),
        provider: dispatchRes.provider || 'none',
        message_id: dispatchRes.messageId || null
      };
    }

    const brevoHealth = await checkBrevoKeyHealth(curConfig.brevo_api_key);

    return res.status(200).json({
      success: true,
      message: 'Email configuration updated successfully.',
      brevo_active: Boolean(brevoHealth.active),
      brevo_status: brevoHealth.active ? 'Active' : (brevoHealth.error || 'Disabled'),
      test_result
    });
  }

  return res.status(405).json({ success: false, error: 'Method not allowed' });
};
