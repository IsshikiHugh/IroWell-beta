// Videos the browser can't decode, converted here with ffmpeg (POST /convert, then GET /converted). Owns the videos
// converted until the page fetches them, in a temporary folder of this process; given nothing.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';

// ---- videos the browser can't decode: converted here, on this computer ----
// The server only hands out a file's bytes. When the page finds it can't decode a video (e.g. OpenCV's
// 'mp4v', MPEG-4 Part 2), it posts the bytes it already has to POST /convert, reads ffmpeg's progress
// back as lines ("progress 0.42", then "done <id>" or "error <message>") and fetches the result from
// GET /converted?id=<id>. Nothing is needed on the server.
const MEDIA_TMP = path.join(os.tmpdir(), `iro-media-${process.pid}`);
const MAX_VIDEO = 512 << 20;
// ffmpeg from PATH, Homebrew, conda or pip's imageio-ffmpeg; looked up on each use, so installing it needs no restart.
function findFfmpeg() {
  const home = os.homedir();
  const isExe = (p) => { try { fs.accessSync(p, fs.constants.X_OK); return fs.statSync(p).isFile(); } catch { return false; } };
  const ls = (d) => { try { return fs.readdirSync(d).map((f) => path.join(d, f)); } catch { return []; } };
  const conda = ['miniconda3', 'anaconda3', 'miniforge3', 'mambaforge', '.conda'].map((d) => path.join(home, d));
  const prefixes = [...conda, ...conda.flatMap((d) => ls(path.join(d, 'envs'))), path.join(home, '.local')];
  const dirs = [...(process.env.PATH || '').split(path.delimiter), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', path.join(home, 'bin'), ...prefixes.map((d) => path.join(d, 'bin'))];
  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  return dirs.filter(Boolean).map((d) => path.join(d, exe)).find(isExe)
    || prefixes.flatMap((d) => ls(path.join(d, 'lib')).filter((x) => /python3/.test(x))) // imageio-ffmpeg's static build
      .flatMap((d) => ls(path.join(d, 'site-packages', 'imageio_ffmpeg', 'binaries'))).find((f) => /ffmpeg[^/\\]*$/.test(path.basename(f)) && isExe(f));
}

export function createConverter() {
  const converted = new Map(); // id -> file, until the page fetches it
  process.on('exit', () => fs.rmSync(MEDIA_TMP, { recursive: true, force: true }));
  // Ctrl+C, a kill, a closed terminal: an exit of our own (with the usual 128 + signal code), as Node's own
  // for these runs no 'exit' handler, and the converted videos would stay in the temporary folder.
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => process.exit(128 + os.constants.signals[s]));
  // target 'mp4' = H.264 + AAC; 'webm' = VP9 + Opus, for a browser without H.264 (some Chromium builds).
  function convertVideo(req, res, target) {
    fs.mkdirSync(MEDIA_TMP, { recursive: true });
    const id = randomBytes(8).toString('hex');
    const src = path.join(MEDIA_TMP, `${id}.in`);
    const out = path.join(MEDIA_TMP, `${id}.${target}`);
    const line = (s) => res.write(s + '\n');
    let size = 0;
    const file = fs.createWriteStream(src);
    // Too big (413), or the upload can't be kept (500: the disk is full, no file can be opened): the rest of
    // it is read and dropped, and the answer goes once it has all arrived. A connection closed while the
    // browser still sends is reset, and the page would see that instead of the answer.
    let refused = 0;
    const answer = () => { if (!res.headersSent) res.writeHead(refused, { connection: 'close' }).end(); };
    const refuse = (status) => {
      if (refused) return;
      refused = status;
      req.unpipe(file);
      req.resume();
      file.destroy();
      fs.rmSync(src, { force: true });
      if (req.readableEnded) answer(); else req.once('end', answer);
    };
    req.on('data', (d) => { size += d.length; if (size > MAX_VIDEO) refuse(413); });
    file.on('error', (e) => {
      if (res.headersSent) return; // (all of it was written: ffmpeg has it)
      console.error(`cannot keep a video to convert: ${e.message}`);
      refuse(500);
    });
    req.pipe(file);
    // The page went away before all of it arrived: what was kept goes (once the file is closed, as the
    // stream may still be opening it), and no ffmpeg starts.
    req.on('close', () => {
      if (req.complete || refused) return;
      req.unpipe(file);
      const drop = () => fs.rmSync(src, { force: true });
      if (file.closed) drop(); else { file.once('close', drop); file.destroy(); }
    });
    file.on('finish', () => {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      let ended = false; // (ffmpeg that can't start says so in 'error', and 'close' may follow)
      const end = (s) => { if (ended) return; ended = true; fs.rmSync(src, { force: true }); res.end(s + '\n'); };
      const ffmpeg = findFfmpeg();
      if (!ffmpeg) return end('error no-ffmpeg');
      const codec = target === 'webm'
        ? ['-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-row-mt', '1', '-crf', '32', '-b:v', '0', '-c:a', 'libopus', '-f', 'webm']
        : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', '-f', 'mp4'];
      // An ffmpeg that can't run here (built for another processor, not a program at all) throws, or says
      // so in 'error': the page shows it, and opening the file again tries again.
      const broken = (e) => { fs.rmSync(out, { force: true }); end(`error ${ffmpeg} cannot run here (${e.code || e.message})`); };
      let ff;
      try {
        ff = spawn(ffmpeg, ['-y', '-nostdin', '-hide_banner', '-nostats', '-progress', 'pipe:1', '-i', src, '-map', '0:v:0', '-map', '0:a:0?',
          '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-pix_fmt', 'yuv420p', ...codec, out], { stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (e) { return broken(e); }
      ff.on('error', broken);
      if (!ff.stdout) return; // (no file descriptors left for its output: 'error' follows)
      let err = '', duration = 0, last = 0;
      ff.stderr.setEncoding('utf8');
      ff.stderr.on('data', (d) => {
        err = (err + d).slice(-4000);
        const m = !duration && /Duration: (\d+):(\d+):([\d.]+)/.exec(err);
        if (m) duration = m[1] * 3600 + m[2] * 60 + Number(m[3]);
      });
      ff.stdout.setEncoding('utf8');
      ff.stdout.on('data', (d) => {
        const us = [...d.matchAll(/out_time_us=(\d+)/g)].pop();
        if (us && duration && Date.now() - last > 300) { last = Date.now(); line(`progress ${Math.min(0.99, us[1] / 1e6 / duration).toFixed(3)}`); }
      });
      res.on('close', () => { if (ff.exitCode == null) ff.kill(); }); // the page went away
      ff.on('close', (code) => {
        if (ended) return;
        if (code !== 0) { fs.rmSync(out, { force: true }); return end(`error ${err.trim().split('\n').pop() || `ffmpeg exited with ${code}`}`); }
        converted.set(id, out);
        setTimeout(() => { if (converted.delete(id)) fs.rmSync(out, { force: true }); }, 10 * 60_000); // never fetched
        end(`done ${id}`);
      });
    });
  }
  // The converted video `id` to the page, once (GET /converted): then it goes.
  function sendConverted(req, res, id) {
    const file = req.method === 'GET' && converted.get(id);
    if (!file) return res.writeHead(404).end();
    converted.delete(id);
    res.writeHead(200, { 'content-type': file.endsWith('.webm') ? 'video/webm' : 'video/mp4', 'content-length': fs.statSync(file).size, 'cache-control': 'no-store' });
    fs.createReadStream(file).on('error', () => res.destroy()).pipe(res); // (the page then says the conversion failed)
    res.on('close', () => fs.rmSync(file, { force: true }));
  }
  return { convertVideo, sendConverted };
}
