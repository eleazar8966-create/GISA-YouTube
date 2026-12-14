# yt-audio-service

שירות עצמאי (Node.js + yt-dlp + ffmpeg) לחיפוש ביוטיוב והפקת קובצי MP3 בתהליך אסינכרוני.
מיועד לרוץ על Render ולהיקרא מרחוק משרת Node.js אחר.

## חשוב: מדיניות תוכן

השירות מפיק אודיו **רק מסרטונים שמסומנים ביוטיוב ברישיון Creative Commons**.

- החיפוש מסנן לפי `videoLicense=creativeCommon`.
- לפני כל הפקה השרת בודק מול YouTube API שהרישיון של הסרטון הוא Creative Commons. אחרת הוא מחזיר `403 LICENSE_NOT_ALLOWED`.
- הורדת אודיו מיוטיוב בלי רישיון כזה אסורה לפי תנאי השימוש של יוטיוב, ושירים מסחריים מוגנים בזכויות יוצרים. לכן אין בשירות אפשרות לעקוף את הבדיקה.
- שירים של אמנים מוכרים כמעט אף פעם לא מסומנים כ-CC. בשביל קו שירים כדאי לקבל אישור מהאמנים או מחברות התקליטים, או להשתמש במקור מורשה.

## מפרט ה-API

כל הנתיבים תחת `/v1` דורשים כותרת `x-api-key: <API_KEY>` (אם הוגדר `API_KEY`). `/health` וקובצי `/files/...` פתוחים. כתובת הקובץ מכילה מזהה אקראי באורך 32 תווים ולא ניתן לנחש אותה.

כל שגיאה מוחזרת בפורמט:

```json
{ "error": { "code": "MISSING_QUERY", "message": "חסר פרמטר q." } }
```

### GET /health

```json
{ "status": "ok", "running": 0, "queued": 0 }
```

### GET /v1/search?q=...

מחזיר עד 5 תוצאות (רק Creative Commons).

```bash
curl -H "x-api-key: KEY" "https://yt-audio-service.onrender.com/v1/search?q=lofi%20beats"
```

תשובה (200):

```json
{
  "query": "lofi beats",
  "count": 2,
  "license_filter": "creativeCommon",
  "results": [
    {
      "id": "dQw4w9WgXcQ",
      "title": "Example track",
      "channel": "Example Channel",
      "url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      "duration_seconds": 184,
      "downloadable": true
    }
  ]
}
```

`downloadable=false` אומר שהסרטון ארוך מ-`MAX_DURATION_SEC`.

### POST /v1/jobs

יצירת משימת הפקה.

```bash
curl -X POST -H "x-api-key: KEY" -H "Content-Type: application/json" \
  -d '{"video_id":"dQw4w9WgXcQ"}' \
  https://yt-audio-service.onrender.com/v1/jobs
```

תשובה (202):

```json
{
  "job_id": "job_9f2c1a7b3d4e5f60",
  "status": "queued",
  "video_id": "dQw4w9WgXcQ",
  "title": "Example track",
  "created_at": "2026-12-14T12:00:00.000Z"
}
```

אם אותו סרטון כבר הופק או נמצא בהפקה, מוחזרת המשימה הקיימת (200 אם הסתיימה, 202 אם עדיין רצה).

### GET /v1/jobs/:job_id

סטטוסים: `queued`, `running`, `done`, `failed`.

סיום (200):

```json
{
  "job_id": "job_9f2c1a7b3d4e5f60",
  "status": "done",
  "video_id": "dQw4w9WgXcQ",
  "title": "Example track",
  "created_at": "2026-12-14T12:00:00.000Z",
  "audio_url": "https://yt-audio-service.onrender.com/files/3b1f0c9e8a7d4c2b9e6f5a4d3c2b1a09.mp3",
  "file_size_bytes": 2950000,
  "duration_seconds": 184,
  "expires_at": "2026-12-14T13:00:30.000Z"
}
```

כישלון (200 עם סטטוס failed):

```json
{
  "job_id": "job_9f2c1a7b3d4e5f60",
  "status": "failed",
  "video_id": "dQw4w9WgXcQ",
  "title": "Example track",
  "created_at": "2026-12-14T12:00:00.000Z",
  "error": { "code": "YOUTUBE_BLOCKED", "message": "YouTube חסם את הבקשה משרת הענן (זיהוי בוט). ראו README, סעיף \"חסימות\"." }
}
```

### קודי שגיאה

| קוד | HTTP | משמעות |
|---|---|---|
| UNAUTHORIZED | 401 | מפתח API חסר או שגוי |
| MISSING_QUERY / QUERY_TOO_LONG | 400 | בעיה בפרמטר q |
| INVALID_VIDEO_ID / INVALID_JSON | 400 | קלט לא תקין |
| LICENSE_NOT_ALLOWED | 403 | הסרטון אינו ברישיון Creative Commons |
| VIDEO_NOT_FOUND / JOB_NOT_FOUND | 404 | לא נמצא |
| DURATION_TOO_LONG / LIVE_NOT_SUPPORTED | 422 | חריגה ממשך מותר או שידור חי |
| RATE_LIMITED | 429 | יותר מדי בקשות |
| YOUTUBE_QUOTA_EXCEEDED / QUEUE_FULL | 503 | מכסה נגמרה או תור מלא |
| YOUTUBE_API_ERROR / YOUTUBE_UNREACHABLE | 502 | תקלה מול YouTube |

שגיאות בתוך משימה שנכשלה: `YOUTUBE_BLOCKED`, `FILE_TOO_LARGE`, `VIDEO_UNAVAILABLE`, `CONVERSION_FAILED`, `DOWNLOAD_FAILED`, `JOB_TIMEOUT`.

## משתני סביבה

| משתנה | ברירת מחדל | הסבר |
|---|---|---|
| `YOUTUBE_API_KEY` | (חובה) | מפתח YouTube Data API v3 |
| `API_KEY` | ריק | אם מוגדר, נדרש בכותרת `x-api-key` |
| `PUBLIC_BASE_URL` | `RENDER_EXTERNAL_URL` | כתובת השירות ליצירת `audio_url` |
| `MAX_DURATION_SEC` | 600 | משך מקסימלי |
| `MAX_FILESIZE_MB` | 25 | גודל מקסימלי |
| `MAX_CONCURRENT_JOBS` | 2 | הפקות במקביל |
| `MAX_QUEUE` | 20 | אורך תור מקסימלי |
| `FILE_TTL_MIN` | 60 | זמן שמירת קובץ לפני מחיקה |
| `JOB_TIMEOUT_SEC` | 300 | זמן מקסימלי להפקה |
| `RATE_LIMIT_PER_MIN` | 60 | בקשות לדקה לכל IP |
| `YT_COOKIES_FILE` | ריק | נתיב לקובץ cookies (אופציונלי) |

## קבלת מפתח YouTube API

1. היכנסו ל-Google Cloud Console ויצרו פרויקט.
2. הפעילו את **YouTube Data API v3** תחת APIs & Services.
3. צרו Credentials, בחרו API key והעתיקו אותו.

מכסה יומית ברירת מחדל: 10,000 יחידות. חיפוש עולה 100 יחידות ובדיקת פרטי סרטון עולה 1, כלומר כ-90 חיפושים ביום.

## פריסה ב-Render

1. העלו את התיקייה ל-repository ב-GitHub.
2. ב-Render: **New + → Blueprint** (או **Web Service**) ובחרו את ה-repo. אם בחרתם Web Service, סמנו **Runtime: Docker**.
3. הגדירו Environment Variables: `YOUTUBE_API_KEY` (חובה) ו-`API_KEY` (מחרוזת אקראית ארוכה, ב-Blueprint נוצרת אוטומטית).
4. לחצו Deploy. הבנייה הראשונה לוקחת כמה דקות.
5. בדקו: `https://<שם-השירות>.onrender.com/health`.
6. אם `PUBLIC_BASE_URL` לא הוגדר, השרת משתמש ב-`RENDER_EXTERNAL_URL` שגם הוא מוגדר ב-Render אוטומטית.

הערות:

- בתוכנית החינמית השירות נרדם אחרי חוסר פעילות, והבקשה הראשונה אחרי השינה איטית (עד דקה). שימו timeout מתאים בקריאה משרת הטלפון.
- הקבצים והמשימות נשמרים בזיכרון ובדיסק זמני. הפעלה מחדש מוחקת אותם, וזה מכוון.
- כדי לעדכן את yt-dlp, בצעו Manual Deploy עם Clear build cache.

## חסימות מצד יוטיוב

יוטיוב חוסם לעיתים קרובות בקשות מכתובות IP של ספקי ענן, כולל Render, עם ההודעה "Sign in to confirm you're not a bot". במקרה כזה המשימה תיכשל עם `YOUTUBE_BLOCKED`. אפשר לנסות להעלות קובץ `cookies.txt` (ב-Render Secret Files, נתיב `/etc/secrets/cookies.txt`) ולהגדיר `YT_COOKIES_FILE=/etc/secrets/cookies.txt`, אבל אין הבטחה שזה יעזור, ושימוש בחשבון אישי עלול לגרום לחסימתו.

## שימוש משרת Node.js אחר

```js
const BASE = 'https://yt-audio-service.onrender.com';
const headers = { 'x-api-key': process.env.AUDIO_API_KEY, 'Content-Type': 'application/json' };

async function getAudioUrl(videoId) {
  let job = await (await fetch(`${BASE}/v1/jobs`, {
    method: 'POST', headers, body: JSON.stringify({ video_id: videoId }),
  })).json();
  if (job.error) throw new Error(job.error.message);

  while (job.status === 'queued' || job.status === 'running') {
    await new Promise((r) => setTimeout(r, 2000));
    job = await (await fetch(`${BASE}/v1/jobs/${job.job_id}`, { headers })).json();
  }
  if (job.status === 'failed') throw new Error(job.error.message);
  return job.audio_url;
}
```

## הרצה מקומית

דורש Node 18+, yt-dlp ו-ffmpeg מותקנים.

```bash
npm install
YOUTUBE_API_KEY=xxx API_KEY=test npm start
```
