// POST /api/register
// User registration with Brevo verification (PIN + 32-byte hex token)
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const db = require('./db');
const { sendVerificationEmail } = require('./emailService');

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method not allowed. Use POST.' });
  }

  try {
    const { name, username, email, password, role, stream, skills, chosenSkills } = req.body || {};

    if (!email || !password || !name) {
      return res.status(400).json({ success: false, error: 'Name, email, and password are required.' });
    }

    const assignedRole = (role === 'recruiter') ? 'recruiter' : 'learner';
    const normalizedEmail = email.trim().toLowerCase();
    const rawStream = (stream || 'IT').toString().trim();

    // Clean and validate username
    const cleanUsername = (username ? username.trim().toLowerCase() : normalizedEmail.split('@')[0]);
    if (!cleanUsername) {
      return res.status(400).json({ success: false, error: 'Username is required.' });
    }
    if (!/^[a-zA-Z0-9_.-]{3,30}$/.test(cleanUsername)) {
      return res.status(400).json({ 
        success: false, 
        error: 'Username must be 3-30 characters long and contain only letters, numbers, underscores, dots, or dashes.' 
      });
    }

    const isWhitelisted = (normalizedEmail === 'theyareop@gmail.com' || normalizedEmail === 'karansinhrrr@gmail.com');

    // Run username and email existence checks concurrently for fast processing
    let existingUserByUsername = null;
    let existing = null;
    try {
      const [uNameRes, emailRes] = await Promise.all([
        db.getUserByUsername(cleanUsername),
        db.getUserByEmail(normalizedEmail)
      ]);
      existingUserByUsername = uNameRes;
      existing = emailRes;
    } catch (err) {
      console.error('[DB Lookup Error]:', err.message, err.detail);
      return res.status(500).json({ success: false, error: 'Registration check failed. Please try again later.' });
    }

    if (existingUserByUsername && existingUserByUsername.email.toLowerCase() !== normalizedEmail) {
      return res.status(409).json({
        success: false,
        error: 'username_taken',
        message: 'This username is already taken. Please choose another username.'
      });
    }

    // Hash password (bcrypt cost 10 is secure and takes ~100ms)
    const password_hash = await bcrypt.hash(password, 10);

    let userRecord = null;
    if (existing && !isWhitelisted) {
      if (existing.is_verified) {
        return res.status(409).json({
          success: false,
          error: 'already_registered',
          message: 'This email is already registered and verified. Please log in instead.'
        });
      }
      userRecord = (await db.updateUnverifiedUser({
        name: name.trim(),
        username: cleanUsername,
        email: normalizedEmail,
        password_hash,
        role: assignedRole,
        stream: rawStream
      })) || existing;
    }

    if (!userRecord) {
      try {
        if (isWhitelisted) {
          userRecord = await db.upsertUser({
            name: name.trim(),
            username: cleanUsername,
            email: normalizedEmail,
            password_hash,
            role: assignedRole,
            stream: rawStream,
            is_verified: false
          });
        } else {
          userRecord = await db.createUser({
            name: name.trim(),
            username: cleanUsername,
            email: normalizedEmail,
            password_hash,
            role: assignedRole,
            stream: rawStream,
            is_verified: false
          });
        }
      } catch (err) {
        if (err.message && err.message.toLowerCase().includes('unique')) {
          userRecord = await db.getUserByEmail(normalizedEmail);
          if (userRecord && userRecord.is_verified) {
            return res.status(409).json({
              success: false,
              error: 'already_registered',
              message: 'This email is already registered and verified. Please log in instead.'
            });
          }
        }
        if (!userRecord) {
          console.error('[DB Insert Error]:', err.message, err.detail || '');
          return res.status(500).json({ success: false, error: 'Failed to create user account. Please try again later.' });
        }
      }
    }

    // Generate 6-digit random PIN & 32-byte secure random hex token
    const pin = Math.floor(100000 + Math.random() * 900000).toString();
    const token = crypto.randomBytes(32).toString('hex');
    console.log(`[CAMPUS2CAREER VERIFICATION PIN]: ${pin} for ${normalizedEmail}`);

    // Store pending verification
    try {
      await db.createPendingVerification(normalizedEmail, pin, token);
    } catch (err) {
      console.error('[DB Insert Error]:', err.message, err.detail);
      return res.status(500).json({ success: false, error: 'Failed to create user account. Please try again later.' });
    }

    // Determine Base URL for email verification link
    const proto = req.headers['x-forwarded-proto'] || 'http';
    const host = req.headers.host || 'localhost:8000';
    const baseUrl = `${proto}://${host}`;

    // Dispatch verification email directly
    let emailResult = { success: false, delivered: false };
    try {
      emailResult = await sendVerificationEmail({
        to: normalizedEmail,
        name: name.trim(),
        pin,
        token,
        baseUrl
      });
      console.log(`[Registration Dispatch]: ${normalizedEmail} -> delivered=${emailResult.delivered}`);
    } catch (emailErr) {
      console.warn('[Registration Dispatch Warning]:', emailErr.message);
      emailResult = { success: false, delivered: false, error: emailErr.message };
    }

    const isDelivered = Boolean(emailResult && emailResult.delivered);
    const isProd = Boolean(process.env.VERCEL || process.env.NODE_ENV === 'production');

    if (!isDelivered) {
      if (!isProd) {
        return res.status(200).json({
          success: true,
          delivered: false,
          localFallback: true,
          fallbackPin: pin,
          emailError: emailResult.error || 'Provider unavailable',
          message: `Account created! Local verification PIN: ${pin} (email provider unavailable: ${emailResult.error || 'not configured'}).`,
          email: normalizedEmail,
          username: cleanUsername,
          role: assignedRole
        });
      }
      return res.status(500).json({
        success: false,
        delivered: false,
        error: `Email delivery failed (${emailResult.error || 'Provider rejected'}). Please check your Brevo API key or Gmail App Password.`,
        email: normalizedEmail
      });
    }

    return res.status(200).json({
      success: true,
      message: `Verification code dispatched to ${normalizedEmail}! Please check your Gmail inbox or spam folder.`,
      email: normalizedEmail,
      username: cleanUsername,
      role: assignedRole,
      delivered: true
    });
  } catch (error) {
    console.error('[Registration Error]', error);
    return res.status(500).json({ success: false, error: 'An unexpected error occurred during registration. Please try again later.' });
  }
};
