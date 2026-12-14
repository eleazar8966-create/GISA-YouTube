'use strict';

/**
 * yt-audio-service
 * חיפוש ביוטיוב + הפקת MP3 אסינכרונית - רק לסרטונים ברישיון Creative Commons.
 */

const express = require('express');
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

// ---------- הגדרות ----------
const PORT = parseInt(process.env.PORT || '3000', 10);
const API_KEY = process.env.API_KEY || '';
const YT_KEY = process.env.YOUTUBE_API_KEY || '';
const BASE_URL = (
  process.env.PUBLIC_BASE_URL ||
  process.env.RENDER_EXTERNAL_URL ||
  `http://localhost:${PORT}`
).replace(/\/$/, '');
const MAX_DURATION_SEC = parseInt(process.env.MAX_DURATION_SEC || '600', 10); // 10 דקות
const MAX_FILESIZE_MB = parseInt(process.env.MAX_FILESIZE_MB || '25', 10);
const MAX_CONCURRENT = parseInt(process.env.MAX_CONCURRENT_JOBS || '2', 10);
const MAX_QUEUE = parseInt(process.env.MAX_QUEUE || '20', 10);
const FILE_TTL_MIN = parseInt(process.env.FILE_TTL_MIN || '60', 10);
const JOB_TIMEOUT_MS = parseInt(process.env.JOB_TIMEOUT_SEC || '300', 10) * 1000;
const AUDIO_DIR = process.env.AUDIO_DIR || path.join(os.tmpdir(), 'audio');
const COOKIES_FILE = process.env.YT_COOKIES_FILE || '';
const YTDLP_BIN = process.env.YTDLP_BIN || 'yt-dlp';

fs.mkdirSync(AUDIO_DIR, { recursive: true });

// ---------- שגיאות ----------
class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// ---------- עזרים ----------
const decodeHtml = (s = '') =>
  s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(parseInt(n, 10)));

function parseIsoDuration(iso = '') {
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso);
  if (!m) return null;
  return (parseInt(m[1] || 0, 10) * 3600) + (parseInt(m[2] || 0, 10) * 60) + parseInt(m[3] || 0, 10);
}

async function ytApi(endpoint, params) {
  if (!YT_KEY) {
    throw new ApiError(500, 'SERVER_NOT_CONFIGURED', 'חסר YOUTUBE_API_KEY בהגדרות השרת.');
  }
  const url = new URL(`https://www.googleapis.com/youtube/v3/${endpoint}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set('key', YT_KEY);
  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(15000) });
  } catch (e) {
    throw new ApiError(502, 'YOUTUBE_UNREACHABLE', 'לא ניתן להגיע ל-YouTube API כרגע.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const reason = data?.error?.errors?.[0]?.reason;
    if (reason === 'quotaExceeded' || reason === 'dailyLimitExceeded') {
      throw new ApiError(503, 'YOUTUBE_QUOTA_EXCEEDED', 'מכסת YouTube API היומית נגמרה. נסו שוב מחר.');
    }
    throw new ApiError(502, 'YOUTUBE_API_ERROR', `שגיאה מ-YouTube API: ${data?.error?.message || res.status}`);
  }
  return data;
}

// ---------- ניהול משימות ----------
const jobs = new Map();
const queue = [];
let running = 0;

const publicJob = (j) => {
  const out = {
    job_id: j.id,
    status: j.status,
    video_id: j.videoId,
    title: j.title,
    created_at: new Date(j.createdAt).toISOString(),
  };
  if (j.status === 'done') {
    out.audio_url = `${BASE_URL}/files/${j.fileId}.mp3`;
    out.file_size_bytes = j.size;
    out.duration_seconds = j.duration;
    out.expires_at = new Date(j.expiresAt).toISOString();
  }
  if (j.status === 'failed') out.error = j.error;
  return out;
};

function mapYtdlpError(stderr) {
  const s = stderr.toLowerCase();
  if (s.includes('sign in to confirm') || s.includes('not a bot'))
    return { code: 'YOUTUBE_BLOCKED', message: 'YouTube חסם את הבקשה משרת הענן (זיהוי בוט). ראו README, סעיף "חסימות".' };
  if (s.includes('larger than max-filesize') || s.includes('file is larger'))
    return { code: 'FILE_TOO_LARGE', message: `הקובץ גדול מהמותר (${MAX_FILESIZE_MB}MB).` };
  if (s.includes('video unavailable') || s.includes('private video') || s.includes('removed'))
    return { code: 'VIDEO_UNAVAILABLE', message: 'הסרטון אינו זמין.' };
  if (s.includes('ffmpeg'))
    return { code: 'CONVERSION_FAILED', message: 'המרה ל-MP3 נכשלה.' };
  return { code: 'DOWNLOAD_FAILED', message: 'הורדת האודיו נכשלה.' };
}

function removeFile(fileId) {
  for (const ext of ['mp3', 'part', 'webm', 'm4a', 'opus']) {
    fs.rm(path.join(AUDIO_DIR, `${fileId}.${ext}`), { force: true }, () => {});
  }
}

function runJob(job) {
  job.status = 'running';
  job.startedAt = Date.now();
  running++;

  const args = [
    '-x',
    '--audio-format', 'mp3',
    '--audio-quality', '5',
    '--no-playlist',
    '--no-progress',
    '--max-filesize', `${MAX_FILESIZE_MB}M`,
    '--socket-timeout', '20',
    '-o', path.join(AUDIO_DIR, `${job.fileId}.%(ext)s`),
  ];
  if (COOKIES_FILE && fs.existsSync(COOKIES_FILE)) args.push('--cookies', COOKIES_FILE);
  args.push(`https://www.youtube.com/watch?v=${job.videoId}`);

  const proc = spawn(YTDLP_BIN, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', (d) => { stderr = (stderr + d.toString()).slice(-4000); });

  const timer = setTimeout(() => {
    job.timedOut = true;
    proc.kill('SIGKILL');
  }, JOB_TIMEOUT_MS);

  const finish = () => {
    clearTimeout(timer);
    running--;
    pump();
  };

  proc.on('error', () => {
    job.status = 'failed';
    job.error = { code: 'SERVER_NOT_CONFIGURED', message: 'yt-dlp לא מותקן בשרת.' };
    finish();
  });

  proc.on('close', (code) => {
    if (job.status === 'failed') return; // כבר טופל ב-error
    const file = path.join(AUDIO_DIR, `${job.fileId}.mp3`);
    if (job.timedOut) {
      job.status = 'failed';
      job.error = { code: 'JOB_TIMEOUT', message: 'ההפקה ארכה יותר מדי זמן ובוטלה.' };
      removeFile(job.fileId);
    } else if (code === 0 && fs.existsSync(file)) {
      const size = fs.statSync(file).size;
      if (size > MAX_FILESIZE_MB * 1024 * 1024) {
        job.status = 'failed';
        job.error = { code: 'FILE_TOO_LARGE', message: `הקובץ גדול מהמותר (${MAX_FILESIZE_MB}MB).` };
        removeFile(job.fileId);
      } else {
        job.status = 'done';
        job.size = size;
        job.expiresAt = Date.now() + FILE_TTL_MIN * 60 * 1000;
      }
    } else {
      job.status = 'failed';
      job.error = mapYtdlpError(stderr);
      removeFile(job.fileId);
    }
    finish();
  });
}

function pump() {
  while (running < MAX_CONCURRENT && queue.length) runJob(queue.shift());
}

// ניקוי תקופתי
setInterval(() => {
  const now = Date.now();
  for (const [id, j] of jobs) {
    const expired = j.status === 'done' && now > j.expiresAt;
    const staleFailed = j.status === 'failed' && now - j.createdAt > 30 * 60 * 1000;
    if (expired || staleFailed) {
      removeFile(j.fileId);
      jobs.delete(id);
    }
  }
  // קבצים יתומים (למשל אחרי הפעלה מחדש)
  fs.readdir(AUDIO_DIR, (err, files) => {
    if (err) return;
    for (const f of files) {
      const p = path.join(AUDIO_DIR, f);
      fs.stat(p, (e, st) => {
        if (!e && now - st.mtimeMs > (FILE_TTL_MIN + 10) * 60 * 1000) fs.rm(p, { force: true }, () => {});
      });
    }
  });
}, 5 * 60 * 1000).unref();

// ---------- אפליקציה ----------
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '10kb' }));

// Express 4 לא תופס שגיאות של פונקציות async - עוטפים ידנית
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// בדיקת תקינות - ללא מפתח
app.get('/health', (req, res) => {
  res.json({ status: 'ok', running, queued: queue.length });
});

// קבצי MP3 - כתובת לא ניתנת לניחוש, ללא מפתח (כדי שמערכת הטלפון תוכל לנגן ישירות)
app.use('/files', express.static(AUDIO_DIR, {
  index: false,
  dotfiles: 'deny',
  extensions: false,
  setHeaders: (res) => res.setHeader('Cache-Control', 'private, max-age=300'),
}));

// הגבלת קצב + אימות
app.use('/v1', rateLimit({
  windowMs: 60 * 1000,
  limit: parseInt(process.env.RATE_LIMIT_PER_MIN || '60', 10),
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) =>
    res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'יותר מדי בקשות. נסו שוב בעוד דקה.' } }),
}));

app.use('/v1', (req, res, next) => {
  if (!API_KEY) return next(); // אבטחה אופציונלית
  const given = Buffer.from(String(req.get('x-api-key') || ''));
  const expected = Buffer.from(API_KEY);
  const ok = given.length === expected.length && crypto.timingSafeEqual(given, expected);
  if (!ok) throw new ApiError(401, 'UNAUTHORIZED', 'מפתח API חסר או שגוי (כותרת x-api-key).');
  next();
});

// --- חיפוש ---
app.get('/v1/search', wrap(async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) throw new ApiError(400, 'MISSING_QUERY', 'חסר פרמטר q.');
  if (q.length > 100) throw new ApiError(400, 'QUERY_TOO_LONG', 'מחרוזת החיפוש ארוכה מדי (מקסימום 100 תווים).');

  const search = await ytApi('search', {
    part: 'snippet',
    type: 'video',
    q,
    maxResults: '5',
    safeSearch: 'strict',
  });

  const ids = (search.items || []).map((i) => i.id.videoId).filter(Boolean);
  const durations = {};
  if (ids.length) {
    const details = await ytApi('videos', { part: 'contentDetails', id: ids.join(',') });
    for (const v of details.items || []) durations[v.id] = parseIsoDuration(v.contentDetails?.duration);
  }

  const results = (search.items || []).filter((i) => i.id.videoId).map((i) => {
    const d = durations[i.id.videoId] ?? null;
    return {
      id: i.id.videoId,
      title: decodeHtml(i.snippet.title),
      channel: decodeHtml(i.snippet.channelTitle),
      url: `https://www.youtube.com/watch?v=${i.id.videoId}`,
      duration_seconds: d,
      downloadable: d !== null && d > 0 && d <= MAX_DURATION_SEC,
    };
  });

  res.json({ query: q, count: results.length, license_filter: 'creativeCommon', results });
}));

// --- יצירת משימה ---
app.post('/v1/jobs', wrap(async (req, res) => {
  const videoId = String(req.body?.video_id || '').trim();
  if (!/^[\w-]{11}$/.test(videoId)) {
    throw new ApiError(400, 'INVALID_VIDEO_ID', 'video_id חייב להיות מזהה יוטיוב תקין (11 תווים).');
  }

  // מחזירים משימה קיימת אם כבר הופקה / בהפקה
  for (const j of jobs.values()) {
    if (j.videoId === videoId && ['queued', 'running', 'done'].includes(j.status)) {
      return res.status(j.status === 'done' ? 200 : 202).json(publicJob(j));
    }
  }

  const info = await ytApi('videos', { part: 'status,contentDetails,snippet', id: videoId });
  const v = info.items?.[0];
  if (!v) throw new ApiError(404, 'VIDEO_NOT_FOUND', 'הסרטון לא נמצא או שאינו ציבורי.');
  if (v.status?.license !== 'creativeCommon') {
    throw new ApiError(403, 'LICENSE_NOT_ALLOWED',
      'השירות מפיק אודיו רק מסרטונים ברישיון Creative Commons. לסרטון זה יש רישיון יוטיוב רגיל.');
  }
  if (v.snippet?.liveBroadcastContent && v.snippet.liveBroadcastContent !== 'none') {
    throw new ApiError(422, 'LIVE_NOT_SUPPORTED', 'שידורים חיים אינם נתמכים.');
  }
  const duration = parseIsoDuration(v.contentDetails?.duration);
  if (!duration || duration > MAX_DURATION_SEC) {
    throw new ApiError(422, 'DURATION_TOO_LONG',
      `משך הסרטון חורג מהמותר (מקסימום ${MAX_DURATION_SEC} שניות).`);
  }
  if (queue.length >= MAX_QUEUE) {
    throw new ApiError(503, 'QUEUE_FULL', 'התור מלא כרגע. נסו שוב בעוד כמה דקות.');
  }

  const job = {
    id: `job_${crypto.randomBytes(8).toString('hex')}`,
    fileId: crypto.randomBytes(16).toString('hex'),
    videoId,
    title: decodeHtml(v.snippet.title),
    duration,
    status: 'queued',
    createdAt: Date.now(),
  };
  jobs.set(job.id, job);
  queue.push(job);
  pump();
  res.status(202).json(publicJob(job));
}));

// --- סטטוס משימה ---
app.get('/v1/jobs/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) throw new ApiError(404, 'JOB_NOT_FOUND', 'משימה לא נמצאה (ייתכן שפג תוקפה).');
  res.json(publicJob(job));
});

// ---------- טיפול בשגיאות ----------
app.use((req, res) => {
  res.status(404).json({ error: { code: 'NOT_FOUND', message: 'נתיב לא קיים.' } });
});

app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (err instanceof ApiError) {
    return res.status(err.status).json({ error: { code: err.code, message: err.message } });
  }
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: { code: 'INVALID_JSON', message: 'גוף הבקשה אינו JSON תקין.' } });
  }
  console.error(err);
  res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'שגיאה פנימית בשרת.' } });
});

app.listen(PORT, () => {
  console.log(`yt-audio-service listening on :${PORT}`);
  if (!YT_KEY) console.warn('WARNING: YOUTUBE_API_KEY is not set');
  if (!API_KEY) console.warn('WARNING: API_KEY is not set - the API is open to everyone');
});
