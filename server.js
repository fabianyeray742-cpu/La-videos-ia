require('dotenv').config();
const express = require('express');
const session = require('express-session');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

const DATA_DIR = path.join(__dirname, 'data');
const HISTORY_FILE = path.join(DATA_DIR, 'history.json');

function ensureHistoryFile() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(HISTORY_FILE)) {
    fs.writeFileSync(HISTORY_FILE, JSON.stringify({}, null, 2), 'utf8');
  }
}

function readHistory() {
  ensureHistoryFile();
  try {
    const raw = fs.readFileSync(HISTORY_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeHistory(data) {
  ensureHistoryFile();
  fs.writeFileSync(HISTORY_FILE, JSON.stringify(data, null, 2), 'utf8');
}

function saveVideoToHistory(username, entry) {
  const all = readHistory();
  if (!Array.isArray(all[username])) {
    all[username] = [];
  }
  const exists = all[username].some((item) => item.id === entry.id);
  if (!exists) {
    all[username].unshift(entry);
    all[username] = all[username].slice(0, 30);
    writeHistory(all);
  }
}

app.set('trust proxy', 1);
app.use(express.json({ limit: '25mb' }));
app.use(
  session({
    secret: process.env.SESSION_SECRET || 'cambia-este-secreto',
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      maxAge: 1000 * 60 * 60 * 24 * 7,
    },
  })
);

function parseAllowedUsers() {
  const raw = process.env.ALLOWED_USERS || '';
  const map = new Map();
  for (const pair of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    const idx = pair.indexOf(':');
    if (idx > 0) {
      map.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
    }
  }
  return map;
}

function requireAuth(req, res, next) {
  if (!req.session || !req.session.user) {
    return res.status(401).json({ error: 'No autenticado.' });
  }
  next();
}

app.post('/api/login', (req, res) => {
  const { username, password } = req.body || {};
  const users = parseAllowedUsers();
  if (!username || !password || users.get(username) !== password) {
    return res.status(401).json({ error: 'Usuario o contraseña inválidos.' });
  }
  req.session.user = username;
  res.json({ ok: true, user: username });
});

app.post('/api/logout', (req, res) => {
  req.session.destroy(() => {
    res.json({ ok: true });
  });
});

app.get('/api/me', (req, res) => {
  if (!req.session || !req.session.user) {
    return res.json({ authenticated: false });
  }
  res.json({ authenticated: true, user: req.session.user });
});

app.get('/api/history', requireAuth, (req, res) => {
  const all = readHistory();
  const list = Array.isArray(all[req.session.user]) ? all[req.session.user] : [];
  res.json({ history: list });
});

app.delete('/api/history/:id', requireAuth, (req, res) => {
  const all = readHistory();
  const userList = Array.isArray(all[req.session.user]) ? all[req.session.user] : [];
  all[req.session.user] = userList.filter((item) => item.id !== req.params.id);
  writeHistory(all);
  res.json({ ok: true });
});

function extractVideoUrl(output) {
  if (!output) return null;
  if (typeof output === 'string') return output;
  if (Array.isArray(output)) {
    for (const item of output) {
      const found = extractVideoUrl(item);
      if (found) return found;
    }
  }
  if (typeof output === 'object') {
    if (typeof output.url === 'string') return output.url;
    if (typeof output.video === 'string') return output.video;
  }
  return null;
}

const pendingMeta = new Map();

app.post('/api/generate', requireAuth, async (req, res) => {
  const token = process.env.REPLICATE_API_TOKEN;
  if (!token) {
    return res.status(500).json({ error: 'Falta REPLICATE_API_TOKEN en el servidor.' });
  }

  const { prompt, imageDataUrl } = req.body || {};
  if (!prompt || !String(prompt).trim()) {
    return res.status(400).json({ error: 'Escribe una descripción para el video.' });
  }

  const model = process.env.REPLICATE_MODEL || 'minimax/video-01';
  const input = { prompt: String(prompt).trim() };
  if (imageDataUrl) {
    input.first_frame_image = imageDataUrl;
  }

  try {
    const response = await fetch(
      `https://api.replicate.com/v1/models/${model}/predictions`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ input }),
      }
    );

    const data = await response.json();
    if (!response.ok) {
      return res.status(response.status).json({
        error: data.detail || data.error || 'Error al crear la predicción en Replicate.',
      });
    }

    pendingMeta.set(data.id, {
      user: req.session.user,
      prompt: String(prompt).trim(),
      hasImage: Boolean(imageDataUrl),
      createdAt: new Date().toISOString(),
    });

    res.json({ id: data.id, status: data.status });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Error de red con Replicate.' });
  }
});

app.get('/api/status/:id', requireAuth, async (req, res) => {
  const token = process.env.REPLICATE_API_TOKEN;
  if (!token) {
    return res.status(500).json({ error: 'Falta REPLICATE_API_TOKEN en el servidor.' });
  }

  try {
    const response = await fetch(
      `https://api.replicate.com/v1/predictions/${req.params.id}`,
      {
        headers: { Authorization: `Bearer ${token}` },
      }
    );

    const data = await response.json();
    if (!response.ok) {
      return res.status(response.status).json({
        error: data.detail || 'Error consultando estado.',
      });
    }

    const videoUrl = extractVideoUrl(data.output);

    if (data.status === 'succeeded' && videoUrl) {
      const meta = pendingMeta.get(data.id) || {
        user: req.session.user,
        prompt: data.input?.prompt || 'Video generado',
        hasImage: Boolean(data.input?.first_frame_image),
        createdAt: new Date().toISOString(),
      };
      saveVideoToHistory(meta.user, {
        id: data.id,
        prompt: meta.prompt,
        hasImage: meta.hasImage,
        videoUrl,
        createdAt: meta.createdAt,
      });
      pendingMeta.delete(data.id);
    }

    res.json({
      id: data.id,
      status: data.status,
      videoUrl,
      error: data.error || null,
    });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Error consultando Replicate.' });
  }
});

app.use(express.static(path.join(__dirname, 'public')));

app.listen(PORT, () => {
  ensureHistoryFile();
  console.log(`Servidor activo en puerto ${PORT}`);
});
