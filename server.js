const express = require('express');
const cors    = require('cors');
const { exec } = require('child_process');
const path    = require('path');
const fs      = require('fs');
const os      = require('os');

// Cargar .env si existe (desarrollo local)
try {
  const envFile = fs.readFileSync('.env', 'utf8');
  envFile.split('\n').forEach(line => {
    const [k, ...v] = line.split('=');
    if (k && v.length) process.env[k.trim()] = v.join('=').trim();
  });
} catch (_) {}

const app  = express();
const PORT = process.env.PORT || 3000;

// Rutas de ffmpeg y deno — en producción (Linux/Docker) están en el PATH
const FFMPEG_PATH = process.env.FFMPEG_PATH || 'ffmpeg';
const DENO_PATH   = process.env.DENO_PATH   || 'deno';
// En Windows local puedes setear estas variables de entorno, o editar aquí:
// const FFMPEG_PATH = 'C:\\Users\\Yukio\\AppData\\Local\\Microsoft\\WinGet\\Links\\ffmpeg.exe';
// const DENO_PATH   = 'C:\\Users\\Yukio\\AppData\\Local\\Microsoft\\WinGet\\Links\\deno.exe';

app.use(cors());
app.use(express.json());
app.use(express.static('.'));

function run(cmd) {
  return new Promise((resolve, reject) => {
    exec(cmd, { maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr || err.message));
      else resolve(stdout.trim());
    });
  });
}

// ── Obtener metadatos de Spotify via oEmbed (sin DRM, solo info) ─────────────
async function getSpotifyMeta(spotifyUrl) {
  const fetch = require('node-fetch');
  const res   = await fetch(`https://open.spotify.com/oembed?url=${encodeURIComponent(spotifyUrl)}`);
  if (!res.ok) throw new Error('No se pudo obtener info de Spotify');
  const data  = await res.json();
  // title viene como "Canción · Artista" o solo "Canción"
  const parts  = (data.title || '').split(' · ');
  return {
    title:     parts[0]?.trim() || data.title,
    artist:    parts[1]?.trim() || '',
    thumbnail: data.thumbnail_url || '',
    full:      data.title || '',
  };
}

// ── Buscar en YouTube y devolver la mejor URL ────────────────────────────────
async function findOnYouTube(query) {
  // ytsearch1: toma el primer resultado
  const raw = await run(`yt-dlp "ytsearch1:${query}" --get-url --get-title --no-playlist -q`);
  const lines = raw.split('\n').filter(Boolean);
  // yt-dlp con --get-title --get-url devuelve: título\nurl
  return { ytTitle: lines[0], ytUrl: lines[1] };
}

// ── GET /api/info?url=<spotify_url> ─────────────────────────────────────────
app.get('/api/info', async (req, res) => {
  const { url } = req.query;
  if (!url) return res.status(400).json({ error: 'Falta url' });

  try {
    const meta = await getSpotifyMeta(url);
    res.json(meta);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── GET /api/playlist?url=<spotify_url> ──────────────────────────────────────
// Usa oEmbed para el header y scrapea la página de Spotify para la lista
app.get('/api/playlist', async (req, res) => {
  const { url } = req.query;
  if (!url) return res.status(400).json({ error: 'Falta url' });

  try {
    const fetch = require('node-fetch');

    // Metadatos generales de la playlist/álbum
    const meta = await getSpotifyMeta(url);

    // Scrape de la página de Spotify para obtener tracks
    const pageRes = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
    });
    const html = await pageRes.text();

    // Spotify embebe los datos en un JSON dentro de <script id="__NEXT_DATA__">
    const match = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    let entries = [];

    if (match) {
      try {
        const json   = JSON.parse(match[1]);
        const entity = json?.props?.pageProps?.state?.data?.entity;
        const items  = entity?.trackList || entity?.tracks?.items || [];

        entries = items.map(item => {
          const t = item.track || item;
          return {
            title:     t.name || t.title || 'Desconocido',
            artist:    (t.artists || []).map(a => a.name).join(', ') || t.artist || '',
            thumbnail: t.album?.images?.[0]?.url || meta.thumbnail || '',
            id:        t.id || '',
          };
        }).filter(e => e.title !== 'Desconocido' || e.id);
      } catch (_) {}
    }

    // Fallback: si no se pudo parsear, devolver al menos la info general
    if (entries.length === 0) {
      entries = [{ title: meta.title, artist: meta.artist, thumbnail: meta.thumbnail, id: '' }];
    }

    res.json({ title: meta.title, thumbnail: meta.thumbnail, entries });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── GET /api/download?title=...&artist=...&format=mp3|mp4 ────────────────────
// Busca en YouTube por título+artista y descarga
app.get('/api/download', async (req, res) => {
  const { title, artist, format = 'mp3' } = req.query;
  if (!title) return res.status(400).json({ error: 'Falta title' });

  const query   = artist ? `${title} ${artist} official audio` : `${title} official audio`;
  const tmpDir  = os.tmpdir();
  const outTpl  = path.join(tmpDir, `spdl_%(id)s.%(ext)s`);

  const baseArgs = [
    `"ytsearch1:${query.replace(/"/g, '')}"`,
    '--no-playlist',
    '-o', `"${outTpl}"`,
    '--print', 'after_move:filepath',
    '--ffmpeg-location', `"${FFMPEG_PATH}"`,
    '--js-runtimes', `"deno:${DENO_PATH}"`,
  ];

  const fmtArgs = format === 'mp4'
    ? ['-f', 'bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best']
    : ['-x', '--audio-format', 'mp3', '--audio-quality', '0'];

  const cmd = `yt-dlp ${[...baseArgs, ...fmtArgs].join(' ')}`;

  try {
    const out       = await run(cmd);
    const filePath  = out.split('\n').pop().trim();

    if (!fs.existsSync(filePath)) {
      return res.status(500).json({ error: 'No se generó el archivo.' });
    }

    const ext      = path.extname(filePath);
    const safeName = (title || 'descarga').replace(/[<>:"/\\|?*]/g, '').trim();

    res.setHeader('Content-Disposition', `attachment; filename="${safeName}${ext}"`);
    res.setHeader('Content-Type', format === 'mp4' ? 'video/mp4' : 'audio/mpeg');

    const stream = fs.createReadStream(filePath);
    stream.pipe(res);
    stream.on('end',   () => fs.unlink(filePath, () => {}));
    stream.on('error', () => res.end());

  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.listen(PORT, () => {
  console.log(`\n🎵 Spotify Downloader → http://localhost:${PORT}\n`);
});
