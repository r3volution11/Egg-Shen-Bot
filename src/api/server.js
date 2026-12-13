import express from 'express';
import { STATUS_CODES } from 'http';
import cors from 'cors';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import cookieParser from 'cookie-parser';
import multer from 'multer';
import { loadGuildConfig, getPublicBotUrl } from '../utils/guildConfig.js';
import {
  saveUploadedImage,
  saveOriginalImage,
  getOriginalImagePath,
  renameImageKey,
  getImagePath,
  deleteImage,
  recordEventDate,
  applyImageStatusToEmbed,
} from '../utils/eventImageStore.js';
import { verifyCropToken, consumeCropToken } from '../utils/cropLinkToken.js';
import { fetchImageUrl } from '../utils/fetchImageUrl.js';
import { loadQuotes, addQuote, updateQuote, deleteQuote, replaceAllQuotes } from '../utils/movieQuotesStore.js';
import { loadPending, approvePending, rejectPending } from '../utils/pendingQuotesStore.js';
import { consumeQuotesAdminLinkToken, peekQuotesAdminLinkToken } from '../utils/quotesAdminLinkToken.js';
import { registerTournamentSetupRoutes } from './tournamentSetupRoutes.js';
import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { getEventRequestGuidance } from '../utils/eventRequestGuidance.js';
import { signSession, readSession, SESSION_COOKIE, SESSION_MAX_AGE_MS } from '../utils/sessionCookie.js';
import { createOAuthState, readOAuthState, OAUTH_STATE_COOKIE, OAUTH_STATE_MAX_AGE_MS, OAUTH_STATE_COOKIE_PATH } from '../utils/oauthState.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Paths to persist event requests and in-progress channel selections (the
// approve flow's step before event creation). Both are overridable by env var
// so parallel Jest workers (each test file runs in its own process) can point
// at unique files instead of racing on the same real ones — unset in
// production, where the defaults apply.
const EVENT_REQUESTS_FILE = process.env.EVENT_REQUESTS_FILE || path.join(__dirname, '../../pending_event_requests.json');
const EVENT_CHANNEL_SELECTIONS_FILE = process.env.EVENT_CHANNEL_SELECTIONS_FILE || path.join(__dirname, '../../pending_event_channel_selections.json');

/**
 * Save event requests to disk
 */
async function saveEventRequests() {
  try {
    if (!global.eventRequests) {
      global.eventRequests = new Map();
    }
    const requestsData = Object.fromEntries(global.eventRequests);
    await fs.writeFile(EVENT_REQUESTS_FILE, JSON.stringify(requestsData, null, 2), 'utf8');
  } catch (error) {
    console.error('[EventRequests] Error saving requests:', error);
  }
}

/**
 * Load event requests from disk on bot startup
 */
async function loadEventRequests() {
  try {
    const data = await fs.readFile(EVENT_REQUESTS_FILE, 'utf8');
    const requestsData = JSON.parse(data);
    
    if (!global.eventRequests) {
      global.eventRequests = new Map();
    }
    
    let loadedCount = 0;
    let expiredCount = 0;
    const now = Date.now();
    
    for (const [requestId, request] of Object.entries(requestsData)) {
      // Parse requestId to get timestamp (format: timestamp_randomstring)
      const timestamp = parseInt(requestId.split('_')[0]);
      const age = now - timestamp;
      const sevenDays = 7 * 24 * 60 * 60 * 1000;
      
      // Skip requests older than 7 days
      if (age > sevenDays) {
        expiredCount++;
        continue;
      }
      
      global.eventRequests.set(requestId, request);
      loadedCount++;
    }
    
    console.log(`✓ Restored ${loadedCount} pending event request(s) from previous session`);
    if (expiredCount > 0) {
      console.log(`  Cleaned up ${expiredCount} expired request(s)`);
      // Save again to remove expired requests from file
      await saveEventRequests();
    }
  } catch (error) {
    if (error.code === 'ENOENT') {
      // File doesn't exist yet, that's fine
      console.log('ℹ️ No pending event requests to restore');
      return;
    }
    console.error('[EventRequests] Error loading requests:', error);
  }
}

/**
 * Save in-progress event-approval channel selections to disk.
 * Without this, a bot restart between selecting a channel and clicking
 * "Create Event" silently wipes the selection while the underlying event
 * request (which IS persisted) survives — producing a misleading
 * "please select a text channel" error even though one was clearly chosen.
 */
async function saveEventChannelSelections() {
  try {
    if (!global.eventChannelSelections) {
      global.eventChannelSelections = new Map();
    }
    const selectionsData = Object.fromEntries(global.eventChannelSelections);
    await fs.writeFile(EVENT_CHANNEL_SELECTIONS_FILE, JSON.stringify(selectionsData, null, 2), 'utf8');
  } catch (error) {
    console.error('[EventRequests] Error saving channel selections:', error);
  }
}

/**
 * Load in-progress event-approval channel selections from disk on bot startup.
 */
async function loadEventChannelSelections() {
  if (!global.eventChannelSelections) {
    global.eventChannelSelections = new Map();
  }

  try {
    const data = await fs.readFile(EVENT_CHANNEL_SELECTIONS_FILE, 'utf8');
    const selectionsData = JSON.parse(data);

    for (const [key, selection] of Object.entries(selectionsData)) {
      global.eventChannelSelections.set(key, selection);
    }
  } catch (error) {
    if (error.code === 'ENOENT') {
      return;
    }
    console.error('[EventRequests] Error loading channel selections:', error);
  }
}

/**
 * Create and configure Express API server for event requests
 * @param {Client} client - Discord.js client instance
 * @returns {express.Application} Express app instance
 */
/**
 * Whether a login cookie is HTTPS-only: whenever the request came in over
 * https. Behind nginx on this machine (trust proxy 'loopback'), req.secure
 * reads the X-Forwarded-Proto it passes.
 *
 * It used to follow NODE_ENV === 'production' alone, and Shudder's bot was
 * started with plain `pm2 start src/index.js`, which sets no NODE_ENV: both
 * cookies, the 24-hour login among them, went out without Secure, and with
 * no HSTS a first visit to http:// could carry them in the clear (found
 * 2026-12-13). NODE_ENV=production still forces it, for a proxy this can't
 * see is https.
 */
function secureCookie(req) {
  return req.secure || process.env.NODE_ENV === 'production';
}

/**
 * The last word on any error a route didn't answer itself: a malformed JSON
 * body, one over the size limit, a route that threw. Just the status and its
 * standard text, never the error.
 *
 * Without this, Express's own handler answers, and outside NODE_ENV=production
 * it sends the stack trace: on Shudder (no NODE_ENV) a malformed body to
 * /api/event-request came back with the bot's file paths and library
 * internals (found 2026-12-13). Client mistakes (4xx) aren't logged; they're
 * mostly scanners. Anything else is, in full, for us.
 */
export function apiErrorHandler(err, req, res, next) {
  const status = Number(err?.status || err?.statusCode);
  const code = status >= 400 && status < 600 ? status : 500;
  if (code >= 500) console.error(`[API] Unhandled error on ${req.method} ${req.path}:`, err);
  if (res.headersSent) return next(err);
  return res.status(code).json({ error: STATUS_CODES[code] || 'Error' });
}

/**
 * What a browser gets from the login callback when the login can't be
 * finished: a plain page saying so, with a way back. The link is relative
 * because the form is served from the root of the domain the callback is
 * on; nothing from the request is echoed into the page.
 */
function loginProblemPage() {
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Log in again</title></head>
<body style="font-family: system-ui, sans-serif; max-width: 32rem; margin: 4rem auto; padding: 0 1rem; line-height: 1.5;">
<h1 style="font-size: 1.4rem;">This login link has expired</h1>
<p>It's more than 10 minutes old, or it was started in a different browser. Go back to the form and log in with Discord again.</p>
<p><a href="/">Back to the form</a></p>
</body>
</html>`;
}

export function createApiServer(client) {
  const app = express();
  
  /**
   * Check if a Discord user is a member of a specific guild
   * @param {string} guildId - Guild ID to check
   * @param {string} userId - Discord user ID
   * @returns {Promise<{isMember: boolean, guild: Guild|null}>}
   */
  async function checkGuildMembership(guildId, userId) {
    try {
      const guild = client.guilds.cache.get(guildId);
      if (!guild) {
        return { isMember: false, guild: null };
      }
      
      // Try to fetch the member from the guild
      const member = await guild.members.fetch(userId).catch(() => null);
      return { isMember: !!member, guild };
    } catch (error) {
      console.error('[Guild Membership] Error checking membership:', error);
      return { isMember: false, guild: null };
    }
  }
  
  // Middleware
  // Which X-Forwarded-For entry is the visitor: trust only a proxy on this
  // machine (nginx in front of the bot), so req.ip, and every per-IP limit
  // keyed on it, is the address that proxy saw and appended: the right-most
  // entry. It was `true`, which takes the LEFT-most entry, and that one is
  // whatever the visitor sent: nginx's $proxy_add_x_forwarded_for keeps the
  // visitor's own header and appends after it, and a request straight to the
  // bot's port can send anything. Changing it on each request dodged the
  // event-request, upload, artwork, quotes-admin and tournament-setup
  // limits. A request from anywhere but loopback now has its header ignored.
  // A proxy on another machine or in another container isn't trusted either:
  // every request through one would share the proxy's address, so such a
  // setup needs that proxy's address here instead of 'loopback'.
  app.set('trust proxy', 'loopback');
  app.use(cors({
    origin: process.env.ALLOWED_ORIGINS?.split(',') || ['http://localhost:3000'],
    credentials: true
  }));
  app.use(express.json());
  app.use(cookieParser());
  
  // Keys rate limits per (domain + IP) instead of just IP, since dev.* and
  // the production domain are served by this same process — an IP-only key
  // would make a submission on one domain burn the other's budget too.
  const hostAndIpKeyGenerator = (req) => `${req.get('host') || 'unknown-host'}:${ipKeyGenerator(req.ip)}`;

  // Rate limiting for event submissions (1 per 5 minutes per IP, per domain)
  const eventRequestLimiter = rateLimit({
    windowMs: 5 * 60 * 1000, // 5 minutes
    max: 1,
    message: { error: 'Too many event requests. Please wait 5 minutes before submitting another.' },
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: hostAndIpKeyGenerator,
  });

  // Rate limiting for channel fetching (10 per minute per IP, per domain)
  const channelFetchLimiter = rateLimit({
    windowMs: 60 * 1000, // 1 minute
    max: 10,
    message: { error: 'Too many requests. Please try again later.' },
    keyGenerator: hostAndIpKeyGenerator,
  });

  // Rate limiting for image uploads (5 per 5 minutes per IP, per domain —
  // generous enough for retries after a rejected file, tight enough to
  // bound abuse)
  const imageUploadLimiter = rateLimit({
    windowMs: 5 * 60 * 1000,
    max: 5,
    message: { error: 'Too many image uploads. Please wait a few minutes before trying again.' },
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: hostAndIpKeyGenerator,
  });

  // Artwork suggestions as someone types a title (30 a minute per IP, per
  // domain — a few per title as they type, never a TMDB firehose)
  const titleArtLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    message: { error: 'Too many artwork lookups. Please wait a minute.' },
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: hostAndIpKeyGenerator,
  });

  // Rate limiting for the quotes-admin API (20 per minute per IP, per
  // domain — generous for normal editing, tight enough to bound brute-
  // forcing QUOTES_ADMIN_SECRET)
  const quotesAdminLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 20,
    message: { error: 'Too many requests. Please try again in a minute.' },
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: hostAndIpKeyGenerator,
  });

  const ALLOWED_IMAGE_MIMETYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
  const upload = multer({
    storage: multer.memoryStorage(), // buffer only — saveUploadedImage() writes it to disk itself
    // 8MB cap per file; up to 2 files total (the cropped "image" plus an
    // optional raw "original" preserved for later re-cropping) — each
    // field is still capped at 1 via upload.fields()'s own maxCount.
    limits: { fileSize: 8 * 1024 * 1024, files: 2 },
    fileFilter: (req, file, cb) => {
      if (!ALLOWED_IMAGE_MIMETYPES.includes(file.mimetype)) {
        return cb(new Error('Unsupported image type. Use PNG, JPEG, GIF, or WebP.'));
      }
      cb(null, true);
    },
  });

  // Health check endpoint
  app.get('/api/health', (req, res) => {
    res.json({ 
      status: 'ok', 
      bot: client.user?.tag || 'Not ready',
      guilds: client.guilds.cache.size 
    });
  });
  
  // Get guild configuration for event requests
  app.get('/api/guild-config/:guildId', async (req, res) => {
    try {
      const { guildId } = req.params;
      const guildConfig = await loadGuildConfig(guildId);
      const eventRequestConfig = guildConfig.eventRequests || {};
      
      if (!eventRequestConfig.enabled) {
        return res.status(404).json({ 
          error: 'Event requests are not enabled for this server',
          config: null
        });
      }
      
      res.json({
        config: {
          serverName: eventRequestConfig.serverName || 'Discord Server',
          inviteUrl: eventRequestConfig.inviteUrl || null,
          websiteUrl: guildConfig.website?.url || null,
          allowUserChannelSelection: eventRequestConfig.allowUserChannelSelection === true,
          allowVoiceRequests: eventRequestConfig.allowVoiceRequests !== false,
          // This server's own advice for its form (eventRequestGuidance.js)
          guidance: getEventRequestGuidance(guildConfig),
        }
      });
    } catch (error) {
      console.error('[API] Error fetching guild config:', error);
      res.status(500).json({ error: 'Failed to fetch guild configuration' });
    }
  });
  
  // Discord OAuth - Redirect to Discord authorization
  app.get('/api/auth/discord', (req, res) => {
    const { guildId } = req.query;

    if (!guildId) {
      return res.status(400).json({ error: 'guildId parameter required' });
    }

    const clientId = process.env.DISCORD_CLIENT_ID;

    // Derived from the actual incoming request rather than a single static
    // env var, so this works correctly when the same bot process serves
    // the form from more than one domain (e.g. a prod + dev deployment) —
    // each domain's login flow lands back on itself, not on whichever
    // domain happened to be in OAUTH_REDIRECT_URI. Falls back to the env
    // var only when neither is derivable (shouldn't happen behind nginx,
    // which sets Host/X-Forwarded-Proto on every proxied request).
    const origin = req.get('host') ? `${req.protocol}://${req.get('host')}` : null;
    const redirectUriRaw = origin
      ? `${origin}/api/auth/discord/callback`
      : (process.env.OAUTH_REDIRECT_URI || 'http://localhost:3000/api/auth/discord/callback');
    const redirectUri = encodeURIComponent(redirectUriRaw);
    const scope = 'identify';

    // Store guildId and the originating domain in state so the callback
    // (which may be hit by Discord regardless of which domain started the
    // flow) knows where to redirect the user back to. The state also carries
    // a nonce that's set in a cookie here, so the callback accepts it only
    // from this browser (oauthState.js: login CSRF).
    const { state, nonce } = createOAuthState({ guildId, origin });
    res.cookie(OAUTH_STATE_COOKIE, nonce, {
      httpOnly: true,
      secure: secureCookie(req),
      // Lax still sends it on the top-level redirect back from discord.com
      sameSite: 'lax',
      maxAge: OAUTH_STATE_MAX_AGE_MS,
      path: OAUTH_STATE_COOKIE_PATH,
    });

    const authUrl = `https://discord.com/api/oauth2/authorize?client_id=${clientId}&redirect_uri=${redirectUri}&response_type=code&scope=${scope}&state=${encodeURIComponent(state)}`;

    res.redirect(authUrl);
  });
  
  // Discord OAuth - Handle callback
  app.get('/api/auth/discord/callback', async (req, res) => {
    const { code, state, error } = req.query;

    // The nonce is single-use: whatever happens next, this login is over
    const nonce = req.cookies[OAUTH_STATE_COOKIE];
    res.clearCookie(OAUTH_STATE_COOKIE, { path: OAUTH_STATE_COOKIE_PATH });

    if (!code && !error) {
      return res.status(400).send('Authorization code missing');
    }

    // Decode state to get guildId and the domain the login flow started
    // on — needed so this callback (which Discord always hits at whatever
    // redirect_uri was used to start the flow) sends the user back to the
    // SAME domain, not a different one this bot process also happens to
    // serve. Null when this browser didn't start this login: a link from
    // someone else, one that sat past the cookie's 10 minutes, or a link
    // replayed with its values scrambled, which is what Shudder's logs
    // showed (a 500 and a stack trace each time, before this).
    const login = readOAuthState(state, nonce);
    if (!login) {
      console.warn(`[OAuth] Login callback with a state this browser didn't start (${nonce ? 'nonce mismatch or malformed state' : 'no login cookie'}); asked to log in again`);
      return res.status(400).type('html').send(loginProblemPage());
    }
    const { guildId, origin } = login;
    const formUrl = origin || process.env.FORM_URL || 'http://localhost:8080';

    // Cancelled on Discord's consent screen: back to the form, still logged out
    if (!code) {
      return res.redirect(formUrl);
    }

    try {
      const redirectUri = origin
        ? `${origin}/api/auth/discord/callback`
        : (process.env.OAUTH_REDIRECT_URI || 'http://localhost:3000/api/auth/discord/callback');

      // Exchange code for access token
      const tokenResponse = await fetch('https://discord.com/api/oauth2/token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: new URLSearchParams({
          client_id: process.env.DISCORD_CLIENT_ID,
          client_secret: process.env.DISCORD_CLIENT_SECRET,
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri
        })
      });
      
      const tokenData = await tokenResponse.json();
      
      if (!tokenResponse.ok) {
        console.error('[OAuth] Token exchange failed:', tokenData);
        return res.status(500).send('Failed to exchange authorization code');
      }
      
      // Fetch user info
      const userResponse = await fetch('https://discord.com/api/users/@me', {
        headers: {
          Authorization: `Bearer ${tokenData.access_token}`
        }
      });
      
      const userData = await userResponse.json();
      
      if (!userResponse.ok) {
        console.error('[OAuth] User fetch failed:', userData);
        return res.status(500).send('Failed to fetch user information');
      }
      
      // Check if user is a member of the guild
      const { isMember, guild } = await checkGuildMembership(guildId, userData.id);
      
      if (!isMember) {
        console.log(`[OAuth] User ${userData.username} (${userData.id}) is not a member of guild ${guildId}`);
        
        // Load guild config to get invite URL
        const guildConfig = await loadGuildConfig(guildId);
        const inviteUrl = guildConfig.eventRequests?.inviteUrl;
        const serverName = guildConfig.eventRequests?.serverName || (guild?.name || 'this server');

        // Redirect with error parameters
        const errorParams = new URLSearchParams({
          error: 'not_member',
          serverName,
          ...(inviteUrl && { inviteUrl })
        });
        
        return res.redirect(`${formUrl}?${errorParams.toString()}`);
      }
      
      // A signed session (sessionCookie.js): who this is can't be forged
      const sessionToken = signSession({
        userId: userData.id,
        username: userData.username,
        discriminator: userData.discriminator,
        avatar: userData.avatar,
        guildId,
      });
      
      // Set cookie and redirect back to form
      res.cookie(SESSION_COOKIE, sessionToken, {
        httpOnly: true,
        secure: secureCookie(req),
        sameSite: 'lax',
        maxAge: SESSION_MAX_AGE_MS
      });
      
      // Redirect back to event request form
      res.redirect(`${formUrl}?guildId=${guildId}&auth=success`);
      
    } catch (error) {
      console.error('[OAuth] Callback error:', error);
      res.status(500).send('Authentication failed');
    }
  });
  
  // Get current session info
  app.get('/api/auth/session', (req, res) => {
    const session = readSession(req.cookies[SESSION_COOKIE]);
    if (!session) {
      // Missing, expired, or not signed by this bot (including every
      // cookie from before signing): log in again
      if (req.cookies[SESSION_COOKIE]) res.clearCookie(SESSION_COOKIE);
      return res.json({ authenticated: false });
    }
    res.json({
      authenticated: true,
      user: {
        id: session.userId,
        username: session.username,
        discriminator: session.discriminator,
        avatar: session.avatar
      }
    });
  });
  
  // Logout
  app.post('/api/auth/logout', (req, res) => {
    res.clearCookie(SESSION_COOKIE);
    res.json({ success: true });
  });
  
  // Get available channels for a guild
  app.get('/api/channels/:guildId', channelFetchLimiter, async (req, res) => {
    try {
      const { guildId } = req.params;
      
      const guild = client.guilds.cache.get(guildId);
      if (!guild) {
        return res.status(404).json({ error: 'Guild not found' });
      }
      
      // Get guild config to check allowed channels
      const guildConfig = await loadGuildConfig(guildId);
      const eventRequestConfig = guildConfig.eventRequests || {};
      const allowedTextChannels = eventRequestConfig.allowedTextChannels || [];
      const allowedVoiceChannels = eventRequestConfig.allowedVoiceChannels || [];
      
      // Get text, voice, and stage channels
      const allChannels = guild.channels.cache
        .filter(channel => 
          channel.type === 0 ||  // Text channel
          channel.type === 2 ||  // Voice channel
          channel.type === 13    // Stage channel
        )
        .map(channel => ({
          id: channel.id,
          name: channel.name,
          type: channel.type === 0 ? 'text' : 
                channel.type === 13 ? 'stage' : 'voice'
        }));
      
      // Filter channels based on allowed lists (empty array = all channels allowed)
      const channels = allChannels
        .filter(channel => {
          if (channel.type === 'text') {
            return allowedTextChannels.length === 0 || allowedTextChannels.includes(channel.id);
          } else {
            return allowedVoiceChannels.length === 0 || allowedVoiceChannels.includes(channel.id);
          }
        })
        .sort((a, b) => {
          // Sort by type (text first, then voice, then stage), then by name
          if (a.type !== b.type) {
            const order = { text: 0, voice: 1, stage: 2 };
            return order[a.type] - order[b.type];
          }
          return a.name.localeCompare(b.name);
        });
      
      res.json({ channels });
    } catch (error) {
      console.error('[API] Error fetching channels:', error);
      res.status(500).json({ error: 'Failed to fetch channels' });
    }
  });
  
  // Upload an event image ahead of submitting the actual request — the form
  // doesn't have a real requestId yet at this point, so the upload is
  // stored under a token, returned to the client, and later renamed to the
  // real requestId once POST /api/event-request succeeds (see
  // renameImageKey below). An image uploaded but never followed by a
  // successful submission is cleaned up by eventImageStore's orphan sweep.
  //
  // Two distinct call shapes share this one endpoint:
  //  1. Original upload (right after a file is picked or a URL is fetched):
  //     only "original" is sent, no imageToken — mints a fresh token, and
  //     saves the original as both the preserved original AND the initial
  //     "image" (an uncropped default), so a valid, usable image exists on
  //     the server immediately, before the user has touched the crop box.
  //  2. Crop upload (at Submit): "image" (the crop box's current framing)
  //     plus an existing imageToken from step 1 — saves the crop under that
  //     SAME token, replacing only the "image" half; the preserved original
  //     is untouched, so a moderator re-cropping later still starts from
  //     the true original, not a re-crop of a crop.
  // Dragging/resizing the crop box between these two calls is purely local
  // Cropper.js rendering — see public/app.js — so no matter how many times
  // it's adjusted, only these two requests ever happen per submission.
  const uploadWithOriginal = upload.fields([
    { name: 'image', maxCount: 1 },
    { name: 'original', maxCount: 1 },
  ]);
  app.post('/api/event-request/upload-image', imageUploadLimiter, (req, res) => {
    // multer's own errors (file too large, wrong type, etc) arrive via a
    // callback rather than a thrown exception a normal try/catch would see,
    // so they're handled explicitly here rather than via Express's generic
    // error middleware, to keep the response shape consistent with the
    // rest of this API (a JSON { error } body, not an HTML error page).
    uploadWithOriginal(req, res, async (err) => {
      if (err) {
        const message = err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE'
          ? 'Image is too large (8MB max).'
          : err.message || 'Failed to upload image.';
        return res.status(400).json({ error: message });
      }

      try {
        const croppedFile = req.files?.image?.[0];
        const originalFile = req.files?.original?.[0];
        const existingToken = req.body?.imageToken;

        if (!croppedFile && !originalFile) {
          return res.status(400).json({ error: 'No image file provided' });
        }

        // Reuse the caller-supplied token (the crop-upload step, sent
        // alongside a request that already has an original on the server)
        // if it matches the exact format this endpoint itself generates —
        // 32 hex characters — so a client can only ever "reuse" a token it
        // was actually handed, never point this at an arbitrary key (e.g.
        // path-traversal characters, or another request's requestId).
        // Otherwise mint a fresh one (the original-upload step, the first
        // call of a session).
        const imageToken = (typeof existingToken === 'string' && /^[0-9a-f]{32}$/.test(existingToken))
          ? existingToken
          : crypto.randomBytes(16).toString('hex');

        if (croppedFile) {
          await saveUploadedImage(imageToken, croppedFile.buffer, croppedFile.mimetype);
        }

        if (originalFile) {
          await saveOriginalImage(imageToken, originalFile.buffer, originalFile.mimetype);
          // The original-upload step has no crop yet — use the original
          // itself as the initial image so a valid, usable image exists on
          // the server right away, before the user has touched the crop box.
          if (!croppedFile) {
            await saveUploadedImage(imageToken, originalFile.buffer, originalFile.mimetype);
          }
        }

        res.json({ imageToken });
      } catch (error) {
        console.error('[API] Error uploading event image:', error);
        res.status(500).json({ error: 'Failed to upload image' });
      }
    });
  });

  // Fetches a submitter-pasted image URL server-side (same content-type/
  // size validation as resolveEventImageBuffer, which runs this same check
  // at approval time) and hands the bytes back as a data URL — this lets
  // the browser load it straight into the SAME crop UI a file upload uses
  // (img.src = dataUrl, then Cropper.js), rather than the URL being a
  // completely separate, uncroppable path. The actual crop-and-upload
  // still goes through POST /api/event-request/upload-image afterward,
  // same as a picked file — this endpoint only bridges "URL" to "bytes the
  // browser can crop," it never itself produces an imageToken.
  // Artwork suggestions for the title being typed (titleArtwork.js): TMDB
  // backdrops and posters to pick from and crop. Logged-in members of the
  // server only, so it isn't an open TMDB proxy. The images themselves load
  // straight from TMDB in the browser, which allows it.
  app.get('/api/event-request/title-art', titleArtLimiter, async (req, res) => {
    const { guildId, title } = req.query;
    if (typeof title !== 'string' || title.trim().length < 2 || typeof guildId !== 'string') {
      return res.status(400).json({ error: 'A title and server are needed' });
    }
    const session = readSession(req.cookies[SESSION_COOKIE]);
    if (!session) {
      return res.status(401).json({ error: 'Log in with Discord first' });
    }
    const { isMember } = await checkGuildMembership(guildId, session.userId);
    if (!isMember) {
      return res.status(403).json({ error: 'Only members of this server can look up artwork' });
    }
    try {
      const { findTitleArtwork } = await import('../utils/titleArtwork.js');
      res.json(await findTitleArtwork(title.slice(0, 200)));
    } catch (error) {
      console.error('[API] Artwork lookup failed:', error.message);
      res.json({ titles: [] });
    }
  });

  app.post('/api/event-request/fetch-image-url', imageUploadLimiter, async (req, res) => {
    const { imageUrl } = req.body;

    if (!imageUrl || typeof imageUrl !== 'string') {
      return res.status(400).json({ error: 'No image URL provided' });
    }

    const result = await fetchImageUrl(imageUrl);
    if (!result.ok) {
      return res.status(400).json({ error: result.error });
    }

    const dataUrl = `data:${result.contentType};base64,${result.buffer.toString('base64')}`;
    res.json({ dataUrl });
  });

  // Serve the moderator crop page's own JS/CSS from a scoped subfolder —
  // deliberately NOT a blanket express.static('public') mount, since that
  // would newly expose index.html/app.js/style.css from the bot's own
  // origin as a side effect (today those are only reachable via each
  // operator's separately-hosted deployment). Scoping to public/crop/ avoids
  // that question entirely.
  app.use('/crop-assets', express.static(path.join(__dirname, '../../public/crop')));

  // Serves the built Bootstrap CSS/JS (public/css/, public/js/ — see
  // scripts/build-web-assets.js) + favicon files so the crop and
  // quotes-admin pages (below) can reference them without widening either
  // scoped mount above to their parent directory — same reasoning: only
  // public/css, public/js, and public/img are exposed, never public/
  // itself (which would also expose index.html/app.js/style.css).
  app.use('/shared-assets', express.static(path.join(__dirname, '../../public/css')));
  app.use('/shared-assets', express.static(path.join(__dirname, '../../public/js')));
  app.use('/shared-assets', express.static(path.join(__dirname, '../../public/img')));

  const EXTENSION_MIMETYPES = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
  };

  // Moderator crop page — reached via the "Crop Image" link button on the
  // moderation-channel message, gated by a signed single-use token instead
  // of a login (a moderator is clicking a link from a Discord message, not
  // authenticating). GET requests use verifyCropToken (not consumeCropToken)
  // so reloading the page doesn't burn the token — only a successful save does.
  //
  // Serves crop.html with its one CSS href swapped to the requesting
  // guild's assigned theme (resolved from the event request's own guildId,
  // already being read here to confirm the request exists — no new
  // plumbing needed) instead of res.sendFile, so a moderator sees the same
  // theme their guild's event-request form uses.
  app.get('/crop/:requestId', async (req, res) => {
    const { requestId } = req.params;
    const { token } = req.query;

    const result = verifyCropToken(token, requestId);
    if (!result.valid) {
      return res.status(403).type('text/plain').send('This crop link is invalid or has expired. Ask a moderator to open Edit on the request again for a fresh link.');
    }

    const eventRequest = global.eventRequests && global.eventRequests.get(requestId);
    if (!eventRequest) {
      return res.status(404).type('text/plain').send('This event request no longer exists (it may have already been approved or denied).');
    }

    try {
      const config = await loadGuildConfig(eventRequest.guildId);
      const theme = config.website?.theme || 'default';
      const html = await fs.readFile(path.join(__dirname, '../../public/crop/crop.html'), 'utf8');
      const themed = html.replace('/shared-assets/bootstrap.min.css', `/shared-assets/themes/${theme}/bootstrap.min.css`);
      res.type('html').send(themed);
    } catch (error) {
      console.error('[EventRequests] Error serving themed crop page:', error);
      res.sendFile(path.join(__dirname, '../../public/crop/crop.html'));
    }
  });

  // Streams the request's currently-attached uploaded image (if any) so the
  // crop page can pre-load it into the cropper. Token-gated the same way as
  // the page itself; does not consume the token.
  app.get('/crop/:requestId/current-image', async (req, res) => {
    const { requestId } = req.params;
    const { token } = req.query;

    const result = verifyCropToken(token, requestId);
    if (!result.valid) {
      return res.status(403).json({ error: 'Invalid or expired token' });
    }

    try {
      // Prefer the preserved uncropped original, if one exists, so a
      // moderator crops from the true source image rather than re-cropping
      // an already-cropped result. Falls back to the cropped copy for
      // requests with no separate original on file (e.g. a mod-added image
      // uploaded directly through this same crop page).
      const filePath = (await getOriginalImagePath(requestId)) || (await getImagePath(requestId));
      if (!filePath) {
        // A request whose image is a link (pasted on the form, or set via
        // the Edit modal) has no file on disk — this used to 404, and the
        // page told the moderator the request had no image at all. Fetch
        // the link instead so it loads into the cropper like any other.
        // X-Image-Source tells the page these bytes aren't stored yet, so
        // it sends them as the new original on save.
        const eventRequest = global.eventRequests?.get(requestId);
        if (eventRequest?.imageUrl) {
          const fetched = await fetchImageUrl(eventRequest.imageUrl);
          if (fetched.ok) {
            res.set('X-Image-Source', 'url');
            return res.type(fetched.contentType).send(fetched.buffer);
          }
          console.error(`[EventRequests] Crop page couldn't load the request's image link: ${fetched.error} (${eventRequest.imageUrl})`);
          return res.status(404).json({ error: `The request's image link couldn't be loaded: ${fetched.error}` });
        }
        return res.status(404).json({ error: 'No image uploaded for this request yet' });
      }

      const ext = path.extname(filePath).toLowerCase();
      res.type(EXTENSION_MIMETYPES[ext] || 'application/octet-stream');
      res.sendFile(filePath);
    } catch (error) {
      console.error('[EventRequests] Error serving current crop image:', error);
      res.status(500).json({ error: 'Failed to load current image' });
    }
  });

  // The crop page's "Fetch & Crop" for a pasted image URL — the same
  // URL-to-bytes bridge as /api/event-request/fetch-image-url on the request
  // form, so a moderator can add or replace an image by link and still crop
  // it. Gated by the crop token (verified, not consumed — only a save burns
  // it) instead of the public form's per-IP limiter.
  app.post('/crop/:requestId/fetch-image-url', async (req, res) => {
    const { requestId } = req.params;
    const { token, imageUrl } = req.body || {};

    if (!verifyCropToken(token, requestId).valid) {
      return res.status(403).json({ error: 'This crop link is invalid or has expired.' });
    }
    if (!imageUrl || typeof imageUrl !== 'string') {
      return res.status(400).json({ error: 'No image URL provided' });
    }

    const result = await fetchImageUrl(imageUrl);
    if (!result.ok) {
      return res.status(400).json({ error: result.error });
    }
    res.json({ dataUrl: `data:${result.contentType};base64,${result.buffer.toString('base64')}` });
  });

  // Saves a moderator's cropped image, replacing whatever image (if any)
  // the request had before. Not behind imageUploadLimiter — a valid
  // single-use token is a much stronger, more specific control than a
  // per-IP rate limit meant for anonymous public submitters.
  const uploadCropSave = upload.fields([
    { name: 'image', maxCount: 1 },
    { name: 'original', maxCount: 1 },
  ]);
  app.post('/crop/:requestId/save', (req, res) => {
    const { requestId } = req.params;

    uploadCropSave(req, res, async (err) => {
      if (err) {
        const message = err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE'
          ? 'Image is too large (8MB max).'
          : err.message || 'Failed to upload image.';
        return res.status(400).json({ error: message });
      }

      try {
        const token = req.body.token;
        const result = consumeCropToken(token, requestId);
        if (!result.valid) {
          return res.status(403).json({ error: 'This crop link is invalid, expired, or has already been used.' });
        }

        if (!global.eventRequests || !global.eventRequests.has(requestId)) {
          return res.status(404).json({ error: 'This event request no longer exists.' });
        }

        const croppedFile = req.files?.image?.[0];
        const newOriginalFile = req.files?.original?.[0];

        if (!croppedFile) {
          return res.status(400).json({ error: 'No image file provided' });
        }

        const requestData = global.eventRequests.get(requestId);

        // Delete before overwrite: saveUploadedImage only overwrites the
        // manifest entry, not a prior file under a different extension
        // (e.g. replacing a .jpg with a .png would otherwise leave the old
        // .jpg orphaned on disk, invisible to the prune functions since
        // they iterate the manifest, not the directory).
        await deleteImage(requestId);
        await saveUploadedImage(requestId, croppedFile.buffer, croppedFile.mimetype);

        // If the moderator picked a brand new source image (rather than
        // re-cropping the pre-loaded one), that file becomes the new
        // preserved original — so a future re-crop starts from it too.
        if (newOriginalFile) {
          await saveOriginalImage(requestId, newOriginalFile.buffer, newOriginalFile.mimetype);
        }

        // saveUploadedImage always resets eventDate to null — re-record it
        // immediately so the freshly-cropped image doesn't regress to
        // "no event date" and become permanently un-prunable.
        const eventDateMs = new Date(requestData.endTime || requestData.startTime).getTime();
        await recordEventDate(requestId, eventDateMs);

        requestData.hasUploadedImage = true;
        requestData.imageUrl = null; // cropping only makes sense against a concrete file
        await saveEventRequests();

        // Refresh the moderation-channel embed's image-status field and
        // thumbnail so it reflects the crop without a moderator needing to
        // reload/guess.
        try {
          if (requestData.channelMessageId && requestData.messageId) {
            const modChannel = await client.channels.fetch(requestData.channelMessageId).catch(() => null);
            const modMessage = await modChannel?.messages.fetch(requestData.messageId).catch(() => null);
            if (modMessage && modMessage.embeds[0]) {
              const { EmbedBuilder, AttachmentBuilder } = await import('discord.js');
              const refreshedEmbed = applyImageStatusToEmbed(new EmbedBuilder(modMessage.embeds[0]), requestData);

              const croppedPath = await getImagePath(requestId);
              const attachmentName = `event-image${path.extname(croppedPath || '.jpg')}`;
              refreshedEmbed.setThumbnail(`attachment://${attachmentName}`);
              const refreshedAttachment = croppedPath ? new AttachmentBuilder(croppedPath, { name: attachmentName }) : null;

              await modMessage.edit({
                embeds: [refreshedEmbed],
                ...(refreshedAttachment ? { files: [refreshedAttachment] } : {})
              });
            }
          }
        } catch (embedError) {
          console.error('[EventRequests] Failed to refresh embed after crop save:', embedError.message);
        }

        res.json({ success: true });
      } catch (error) {
        console.error('[EventRequests] Error saving cropped image:', error);
        res.status(500).json({ error: 'Failed to save cropped image' });
      }
    });
  });

  // Serve the quotes-admin page's own JS/CSS from a scoped subfolder, same
  // reasoning as /crop-assets above — avoids exposing a blanket
  // express.static('public') mount as a side effect.
  app.use('/quotes-assets', express.static(path.join(__dirname, '../../public/quotes-admin')));

  // Gates the quotes-admin API routes behind a single shared secret set via
  // QUOTES_ADMIN_SECRET — this bot is meant to be run by other server
  // owners, not just this one, so auth here can't assume a specific
  // Discord server/role; a per-deployment secret (same pattern as
  // EVENT_CROP_LINK_SECRET) is the simplest thing that works for anyone
  // self-hosting. The page itself (GET /quotes-admin) is unauthenticated —
  // it's just a static shell with a password prompt; every actual read/
  // write goes through this middleware.
  function requireQuotesAdmin(req, res, next) {
    const configuredSecret = process.env.QUOTES_ADMIN_SECRET;
    if (!configuredSecret) {
      return res.status(503).json({ error: 'Quote editing is not configured on this server (QUOTES_ADMIN_SECRET is not set).' });
    }

    const authHeader = req.get('authorization') || '';
    const bearerMatch = authHeader.match(/^Bearer (.+)$/);
    const providedSecret = bearerMatch ? bearerMatch[1] : req.get('x-admin-secret');

    if (!providedSecret || providedSecret !== configuredSecret) {
      return res.status(401).json({ error: 'Invalid or missing admin secret.' });
    }

    next();
  }

  // Quotes-admin page shell — unauthenticated at the route level (see
  // requireQuotesAdmin above for why); loads and prompts for the secret
  // client-side before making any API call, unless a signed one-time link
  // token is present in the URL (see /eggshen-config-quotes admin-link and
  // the exchange route below) — the page's own JS handles reading ?token=
  // and calling the exchange route to auto-unlock.
  //
  // Serves quotes-admin.html with its one CSS href swapped to the theme
  // embedded in ?token= (peekQuotesAdminLinkToken — non-consuming, safe to
  // call on every load/reload, unlike the real exchange below). No/invalid
  // token (including a direct visit with no link at all) falls back to the
  // "default" theme, since there's no guild context to resolve otherwise.
  app.get('/quotes-admin', async (req, res) => {
    const { token } = req.query;
    const peeked = token ? peekQuotesAdminLinkToken(token) : { valid: false };
    const theme = (peeked.valid && peeked.theme) || 'default';

    try {
      const html = await fs.readFile(path.join(__dirname, '../../public/quotes-admin/quotes-admin.html'), 'utf8');
      const themed = html.replace('/shared-assets/bootstrap.min.css', `/shared-assets/themes/${theme}/bootstrap.min.css`);
      res.type('html').send(themed);
    } catch (error) {
      console.error('[QuotesAdmin] Error serving themed quotes-admin page:', error);
      res.sendFile(path.join(__dirname, '../../public/quotes-admin/quotes-admin.html'));
    }
  });

  // Exchanges a signed, single-use admin-link token (from
  // /eggshen-config-quotes admin-link) for the real QUOTES_ADMIN_SECRET, so
  // a moderator can click a Discord link straight into an unlocked
  // /quotes-admin instead of being handed the secret to type in themselves.
  // Deliberately not behind requireQuotesAdmin (the token itself is the
  // credential here) but still rate-limited the same as every other
  // quotes-admin route to bound brute-forcing.
  app.post('/api/quotes-admin-link/exchange', quotesAdminLimiter, (req, res) => {
    const { token } = req.body || {};
    const result = consumeQuotesAdminLinkToken(token);

    if (!result.valid) {
      const messages = {
        'not-configured': 'Quote editing is not configured on this server (QUOTES_ADMIN_SECRET is not set).',
        expired: 'This link has expired. Ask for a fresh one with /eggshen-config-quotes admin-link.',
        'already-used': 'This link has already been used. Ask for a fresh one with /eggshen-config-quotes admin-link.',
      };
      const status = result.reason === 'not-configured' ? 503 : 403;
      return res.status(status).json({ error: messages[result.reason] || 'This link is invalid.' });
    }

    res.json({ secret: process.env.QUOTES_ADMIN_SECRET });
  });

  app.get('/api/quotes', quotesAdminLimiter, requireQuotesAdmin, async (req, res) => {
    try {
      const quotes = await loadQuotes();
      res.json({ quotes });
    } catch (error) {
      console.error('[API] Error loading quotes:', error);
      res.status(500).json({ error: 'Failed to load quotes' });
    }
  });

  app.post('/api/quotes', quotesAdminLimiter, requireQuotesAdmin, async (req, res) => {
    try {
      const { title, text, author } = req.body;
      const quotes = await addQuote({ title, text, author });
      res.json({ quotes });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  // Bulk replace — backs the quotes-admin page's paste-many-at-once editor.
  // Validates every row before writing anything; on failure, returns which
  // row failed and why so the UI can point the admin at the exact typo
  // without discarding the rest of their edit. Registered before the
  // `/api/quotes/:index` routes below — Express matches routes in
  // registration order, and "bulk" would otherwise be captured as an
  // (invalid, NaN) :index by the more general route.
  app.put('/api/quotes/bulk', quotesAdminLimiter, requireQuotesAdmin, async (req, res) => {
    try {
      const { quotes: incoming } = req.body;
      if (!Array.isArray(incoming)) {
        return res.status(400).json({ error: 'quotes must be an array' });
      }
      const quotes = await replaceAllQuotes(incoming);
      res.json({ quotes });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  app.put('/api/quotes/:index', quotesAdminLimiter, requireQuotesAdmin, async (req, res) => {
    try {
      const { title, text, author } = req.body;
      const quotes = await updateQuote(Number(req.params.index), { title, text, author });
      res.json({ quotes });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  app.delete('/api/quotes/:index', quotesAdminLimiter, requireQuotesAdmin, async (req, res) => {
    try {
      const quotes = await deleteQuote(Number(req.params.index));
      res.json({ quotes });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  // Pending quote-suggestion queue — approve/reject moves reviewed via
  // /suggest-quote's web-page fallback path (Discord moderation-channel
  // buttons, see buttonHandler.js, operate on the same store).
  app.get('/api/quotes/pending', quotesAdminLimiter, requireQuotesAdmin, async (req, res) => {
    try {
      const pending = await loadPending();
      res.json({ pending });
    } catch (error) {
      console.error('[API] Error loading pending quotes:', error);
      res.status(500).json({ error: 'Failed to load pending quotes' });
    }
  });

  app.post('/api/quotes/pending/:id/approve', quotesAdminLimiter, requireQuotesAdmin, async (req, res) => {
    try {
      const { title, text, author } = req.body || {};
      const hasOverrides = title !== undefined || text !== undefined || author !== undefined;
      await approvePending(req.params.id, hasOverrides ? { title, text, author } : {});
      const [pending, quotes] = await Promise.all([loadPending(), loadQuotes()]);
      res.json({ pending, quotes });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  app.post('/api/quotes/pending/:id/reject', quotesAdminLimiter, requireQuotesAdmin, async (req, res) => {
    try {
      await rejectPending(req.params.id);
      const pending = await loadPending();
      res.json({ pending });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  // Submit event request
  app.post('/api/event-request', eventRequestLimiter, async (req, res) => {
    try {
      const {
        guildId,
        title,
        description,
        channelId,
        voiceChannelId,
        startTime,
        endTime,
        frequency,
        imageToken,
        imageUrl
      } = req.body;

      // Who's asking comes from the signed login cookie, never the body:
      // the form still sends a submitter id and name, but trusting them
      // let anyone submit as any member
      const session = readSession(req.cookies[SESSION_COOKIE]);
      if (!session) {
        return res.status(401).json({ error: 'Your login has expired. Log in with Discord again, then resubmit.' });
      }
      const submitterDiscordId = session.userId;
      const submitterUsername = !session.discriminator || session.discriminator === '0'
        ? session.username
        : `${session.username}#${session.discriminator}`;

      // Get guild config for event requests
      const guildConfig = await loadGuildConfig(guildId);
      const eventRequestConfig = guildConfig.eventRequests || {};

      // Validate required fields (channelId is optional if users can't select channels)
      if (!guildId || !title || !startTime) {
        return res.status(400).json({
          error: 'Missing required fields: guildId, title, startTime'
        });
      }

      // imageToken (uploaded file) and imageUrl (pasted link) are mutually
      // exclusive image sources from the form — an uploaded file takes
      // priority if somehow both were sent.
      const effectiveImageUrl = imageToken ? null : (imageUrl || null);
      
      // Revalidate guild membership at submission time
      const { isMember } = await checkGuildMembership(guildId, submitterDiscordId);
      
      if (!isMember) {
        const serverName = eventRequestConfig.serverName || 'this server';
        const inviteUrl = eventRequestConfig.inviteUrl;
        
        return res.status(403).json({
          error: 'not_member',
          message: `This page is only for members of ${serverName}. Your Discord account isn't a member of that server, so you can't submit requests here.`,
          serverName,
          inviteUrl: inviteUrl || null
        });
      }
      
      // If user channel selection is enabled, channelId is required
      if (eventRequestConfig.allowUserChannelSelection === true && !channelId) {
        return res.status(400).json({ 
          error: 'Missing required field: channelId (user must select location channel)' 
        });
      }
      
      // Get guild
      const guild = client.guilds.cache.get(guildId);
      if (!guild) {
        return res.status(404).json({ error: 'Guild not found' });
      }
      
      if (!eventRequestConfig.enabled) {
        return res.status(403).json({ error: 'Event requests are not enabled for this server' });
      }
      
      const moderationChannelId = eventRequestConfig.moderationChannel;
      if (!moderationChannelId) {
        return res.status(500).json({ error: 'Moderation channel not configured' });
      }
      
      // Get moderation channel
      const modChannel = guild.channels.cache.get(moderationChannelId);
      if (!modChannel || !modChannel.isTextBased()) {
        return res.status(500).json({ error: 'Moderation channel not found or invalid' });
      }
      
      // Get channel names for display (if provided by user)
      let textChannel = null;
      let textChannelName = null;
      let voiceChannel = null;
      let voiceChannelName = null;
      
      if (channelId) {
        textChannel = guild.channels.cache.get(channelId);
        textChannelName = textChannel?.name || 'Unknown Channel';
      }
      
      if (voiceChannelId) {
        voiceChannel = guild.channels.cache.get(voiceChannelId);
        voiceChannelName = voiceChannel?.name || null;
      }
      
      // Create embed for mod channel
      const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = await import('discord.js');

      const requestId = `${Date.now()}_${Math.random().toString(36).substring(7)}`;

      const embed = new EmbedBuilder()
        .setColor(0xFF6B6B)
        .setTitle('🎬 New Event Request')
        .setDescription(`**${title}**`)
        .addFields(
          {
            name: '📝 Description',
            // Discord's field limit; past it the whole request used to fail
            value: (description || 'No description provided').slice(0, 1024),
            inline: false
          }
        );

      // Where the title streams, among this server's services, so mods see
      // it before approving; approval adds it to the event's description
      // (eventStreaming.js). Awaited, with a time limit, rather than edited
      // in afterwards: no write racing the stored request.
      const { streamingLookupOn, streamingTextFor, chosenTitleFrom } = await import('../utils/eventStreaming.js');
      // Picked artwork names the exact title, so nothing has to be guessed
      const chosenTitle = chosenTitleFrom(req.body.tmdbTitle);
      const streamingText = streamingLookupOn(guildConfig) ? await streamingTextFor(title, guildConfig, { chosen: chosenTitle }) : null;
      if (streamingLookupOn(guildConfig)) {
        embed.addFields({
          name: '📺 Where to watch',
          value: streamingText || 'Couldn\'t identify the title, so nothing will be added. Including the year helps, e.g. "Tragedy Girls (2017)".',
          inline: false
        });
      }
      
      // Add channel information based on what was provided
      if (channelId) {
        // User selected channels
        embed.addFields({
          name: '📍 Location (Text Channel)',
          value: `<#${channelId}> (${textChannelName})`,
          inline: true
        });
        
        if (voiceChannelId && voiceChannel) {
          embed.addFields({
            name: '🔊 Voice Channel',
            value: `<#${voiceChannelId}> (${voiceChannelName})`,
            inline: true
          });
        }
      } else {
        // Moderator will assign channels
        embed.addFields({
          name: '🎯 Channels',
          value: '⚠️ **Moderator will assign during approval**',
          inline: false
        });
      }
      
      embed.addFields({
        name: '📅 Start Time',
        value: `<t:${Math.floor(new Date(startTime).getTime() / 1000)}:F>`,
        inline: true
      });
      
      if (endTime) {
        embed.addFields({
          name: '⏱️ End Time',
          value: `<t:${Math.floor(new Date(endTime).getTime() / 1000)}:F>`,
          inline: true
        });
      }
      
      if (frequency) {
        embed.addFields({
          name: '🔁 Frequency',
          value: frequency,
          inline: true
        });
      }
      
      embed.addFields(
        {
          name: '👤 Submitted By',
          value: submitterDiscordId ? `<@${submitterDiscordId}> (${submitterUsername})` : submitterUsername,
          inline: false
        }
      );

      applyImageStatusToEmbed(embed, { hasUploadedImage: !!imageToken, imageUrl: effectiveImageUrl });

      // Show the actual image in the moderation message (not just the
      // status text above) so a moderator can see it at a glance instead of
      // clicking Crop Image or waiting until after approval. A pasted URL is
      // already public, so it's referenced directly; an uploaded file has
      // to be attached to this message (embed.setThumbnail can't point at a
      // local file path), referenced back via the attachment:// scheme.
      let imageAttachment = null;
      if (effectiveImageUrl) {
        embed.setThumbnail(effectiveImageUrl);
      } else if (imageToken) {
        try {
          const filePath = await getImagePath(imageToken);
          if (filePath) {
            const attachmentName = `event-image${path.extname(filePath)}`;
            const { AttachmentBuilder } = await import('discord.js');
            imageAttachment = new AttachmentBuilder(filePath, { name: attachmentName });
            embed.setThumbnail(`attachment://${attachmentName}`);
          }
        } catch (error) {
          console.error('[EventRequests] Failed to attach uploaded image thumbnail:', error.message);
        }
      }

      embed.setFooter({ text: `Guild: ${guild.name}` });
      embed.setTimestamp();

      // Create approval buttons
      // A regular button, not a link: the crop link is signed per click
      // (crop_event_ in buttonHandler.js). It used to be a link signed once
      // here, at submission — it expired after 30 minutes and died after
      // one save, so by the time a moderator got to most requests the
      // button opened "invalid or has expired" and nothing renewed it.
      let cropImageButton = null;
      // This server's own address when it has one (see getPublicBotUrl)
      if (getPublicBotUrl(guildConfig) && process.env.EVENT_CROP_LINK_SECRET) {
        cropImageButton = new ButtonBuilder()
          .setCustomId(`crop_event_${requestId}`)
          .setLabel('Crop Image')
          .setStyle(ButtonStyle.Secondary)
          .setEmoji('🖼️');
      }

      let buttons;
      if (voiceChannelId) {
        // If voice channel requested, offer granular approval options
        buttons = new ActionRowBuilder()
          .addComponents(
            new ButtonBuilder()
              .setCustomId(`approve_event_both_${requestId}`)
              .setLabel('Approve Both')
              .setStyle(ButtonStyle.Success)
              .setEmoji('✅'),
            new ButtonBuilder()
              .setCustomId(`approve_event_text_${requestId}`)
              .setLabel('Text Only')
              .setStyle(ButtonStyle.Primary)
              .setEmoji('💬'),
            new ButtonBuilder()
              .setCustomId(`edit_event_${requestId}`)
              .setLabel('Edit')
              .setStyle(ButtonStyle.Secondary)
              .setEmoji('✏️'),
            new ButtonBuilder()
              .setCustomId(`deny_event_${requestId}`)
              .setLabel('Deny')
              .setStyle(ButtonStyle.Danger)
              .setEmoji('❌'),
            ...(cropImageButton ? [cropImageButton] : [])
          );
      } else {
        // Text-only request, simple approve/deny
        buttons = new ActionRowBuilder()
          .addComponents(
            new ButtonBuilder()
              .setCustomId(`approve_event_${requestId}`)
              .setLabel('Approve & Create Event')
              .setStyle(ButtonStyle.Success)
              .setEmoji('✅'),
            new ButtonBuilder()
              .setCustomId(`edit_event_${requestId}`)
              .setLabel('Edit')
              .setStyle(ButtonStyle.Secondary)
              .setEmoji('✏️'),
            new ButtonBuilder()
              .setCustomId(`deny_event_${requestId}`)
              .setLabel('Deny')
              .setStyle(ButtonStyle.Danger)
              .setEmoji('❌'),
            ...(cropImageButton ? [cropImageButton] : [])
          );
      }

      // Send to moderation channel
      const message = await modChannel.send({
        embeds: [embed],
        components: [buttons],
        ...(imageAttachment ? { files: [imageAttachment] } : {})
      });
      
      // Store request data (we'll need it when the button is clicked)
      if (!global.eventRequests) {
        global.eventRequests = new Map();
      }
      
      global.eventRequests.set(requestId, {
        guildId,
        title,
        description,
        channelId,
        voiceChannelId: voiceChannelId || null,
        startTime: new Date(startTime).toISOString(),
        endTime: endTime ? new Date(endTime).toISOString() : null,
        frequency,
        submitterUsername,
        submitterDiscordId,
        messageId: message.id,
        channelMessageId: moderationChannelId,
        hasUploadedImage: !!imageToken,
        imageUrl: effectiveImageUrl,
        // What the lookup found, and for which title: approval reuses it
        // unless a moderator's edit changed the title
        streaming: streamingLookupOn(guildConfig) ? { forTitle: title, text: streamingText } : null
      });

      // The image (if any) was uploaded under a placeholder token before
      // this request existed — rename it to the real requestId now so
      // later lookups (approval, retention) can find it by requestId alone.
      if (imageToken) {
        await renameImageKey(imageToken, requestId).catch(err => {
          console.error('[EventRequests] Failed to rename uploaded image:', err);
        });
      }

      // Save to disk
      await saveEventRequests();

      // Clean up old requests after 7 days. unref(): this must not keep the
      // process alive by itself (it held every test run open for a week's
      // timeout); loadEventRequests drops anything past 7 days on startup
      // anyway, so a restart loses nothing.
      setTimeout(async () => {
        global.eventRequests.delete(requestId);
        await saveEventRequests();
      }, 7 * 24 * 60 * 60 * 1000).unref();
      
      res.json({ 
        success: true, 
        message: 'Event request submitted successfully. Moderators will review it shortly.',
        requestId
      });
      
    } catch (error) {
      console.error('[API] Error submitting event request:', error);
      res.status(500).json({ error: 'Failed to submit event request' });
    }
  });
  
  // Test-only: lets the e2e harness reset event-request-related rate
  // limiters for the calling host+IP without waiting out their real
  // windows. See tests/e2e/README.md.
  //
  // Registered only when NODE_ENV is exactly 'test' (the e2e harness,
  // tests/e2e/harness/serve.js, and Jest both set it). It used to be on
  // whenever NODE_ENV wasn't 'production', and plain `npm start` sets no
  // NODE_ENV at all — so on a self-hosted bot started that way anyone could
  // POST here and clear their own limits, and the 1-request-per-5-minutes
  // event-request limit (and the image-upload one) didn't hold.
  //
  // Resets both eventRequestLimiter (the main submission limit) and
  // imageUploadLimiter (shared by /upload-image and /fetch-image-url,
  // 5 per 5 minutes) — a suite with several image-related tests in one
  // worker session can otherwise exhaust the real 5-request window across
  // tests that each look independent.
  //
  // Must use the same hostAndIpKeyGenerator each limiter is keyed on
  // (which subnet-masks IPv6 via express-rate-limit's own ipKeyGenerator
  // helper) — resetKey(req.ip) alone would silently no-op, both because it
  // skips that transform and because it omits the host prefix.
  if (process.env.NODE_ENV === 'test') {
    app.post('/api/__test__/reset-rate-limit', async (req, res) => {
      const key = hostAndIpKeyGenerator(req);
      await eventRequestLimiter.resetKey(key);
      await imageUploadLimiter.resetKey(key);
      res.sendStatus(204);
    });
  }

  // Tournament setup form (/bracket-setup setup-link) — its own module
  registerTournamentSetupRoutes(app, client);

  // 404 handler
  app.use((req, res) => {
    res.status(404).json({ error: 'Endpoint not found' });
  });

  // Errors, last of all (four arguments is how Express knows): never the stack
  app.use(apiErrorHandler);

  return app;
}

/**
 * Start the API server
 * @param {Client} client - Discord.js client instance
 * @param {number} port - Port to listen on
 */
export async function startApiServer(client, port = 3000) {
  // Load pending event requests from disk
  await loadEventRequests();
  await loadEventChannelSelections();
  
  const app = createApiServer(client);
  
  const server = app.listen(port, () => {
    console.log(`✓ API server listening on port ${port}`);
  });
  
  return server;
}

// Export persistence functions for manual use if needed
export { loadEventRequests, saveEventRequests, saveEventChannelSelections, loadEventChannelSelections };
