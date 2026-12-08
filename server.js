import express from 'express';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import archiver from 'archiver';
import { fileURLToPath } from 'node:url';
import { cloneSite } from './src/clone.js';
import { assertPublicHttpUrl } from './src/security.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = Number(process.env.PORT || 4173);
const HOST = process.env.HOST || '127.0.0.1';
const DATA_DIR = path.join(__dirname, 'data');
const STORAGE_DIR = path.join(__dirname, 'storage');
const JOBS_FILE = path.join(DATA_DIR, 'jobs.json');

await fs.mkdir(DATA_DIR, { recursive: true });
await fs.mkdir(STORAGE_DIR, { recursive: true });

let persistedJobs = [];
let persistQueue = Promise.resolve();

function safeSiteName(hostname) {
  return String(hostname || 'site')
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '') || 'site';
}

function siteNameForJob(job) {
  if (job.siteName) return job.siteName;
  try { return safeSiteName(new URL(job.url).hostname); } catch { return 'site'; }
}
try { persistedJobs = JSON.parse(await fs.readFile(JOBS_FILE, 'utf8')); } catch { persistedJobs = []; }
const jobs = new Map(persistedJobs.map((job) => [job.id, { ...job, status: job.status === 'running' ? 'interrupted' : job.status }]));
const subscribers = new Map();

function persistJobs() {
  const latest = [...jobs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 50);
  persistQueue = persistQueue.catch(() => {}).then(() => fs.writeFile(JOBS_FILE, JSON.stringify(latest, null, 2), 'utf8'));
  return persistQueue;
}

function publicJob(job) {
  return {
    id: job.id,
    url: job.url,
    siteName: siteNameForJob(job),
    mode: job.mode,
    status: job.status,
    createdAt: job.createdAt,
    completedAt: job.completedAt || null,
    pagesDone: job.pagesDone || 0,
    pagesTotal: job.pagesTotal || 0,
    assetsDone: job.assetsDone || 0,
    mediaDone: job.mediaDone || 0,
    bytes: job.bytes || 0,
    errorsCount: job.errorsCount || 0,
    entryFile: job.entryFile || 'index.html',
    error: job.error || null
  };
}

function publish(job, payload) {
  const message = JSON.stringify({ ...payload, job: publicJob(job) });
  for (const response of subscribers.get(job.id) || []) response.write(`data: ${message}\n\n`);
}

function update(job, payload) {
  if (payload.type === 'progress') {
    if (payload.pagesDone !== undefined) job.pagesDone = payload.pagesDone;
    if (payload.pagesTotal !== undefined) job.pagesTotal = payload.pagesTotal;
    if (payload.assetsDone !== undefined) job.assetsDone = payload.assetsDone;
    if (payload.bytes !== undefined) job.bytes = payload.bytes;
  }
  if (payload.type === 'log') {
    job.logs ||= [];
    job.logs.push({ message: payload.message, level: payload.level || 'info', at: new Date().toISOString() });
    if (job.logs.length > 300) job.logs.shift();
  }
  publish(job, payload);
  persistJobs().catch(() => {});
}

async function runJob(job) {
  job.status = 'running';
  update(job, { type: 'status', message: 'A preparar o navegador…' });
  try {
    const result = await cloneSite(job, (payload) => update(job, payload));
    job.status = 'completed';
    job.completedAt = new Date().toISOString();
    job.pagesDone = result.pages;
    job.pagesTotal = result.pages;
    job.entryFile = result.entryFile || 'index.html';
    job.assetsDone = result.assets;
    job.mediaDone = result.media || 0;
    job.bytes = result.bytes;
    job.errorsCount = result.errors.length;
    update(job, { type: 'complete', result });
  } catch (error) {
    job.status = 'failed';
    job.error = error.message || 'Ocorreu um erro durante a clonagem.';
    update(job, { type: 'failed', message: job.error });
  }
  await persistJobs();
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '100kb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/jobs', (_req, res) => {
  res.json([...jobs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 12).map(publicJob));
});

app.post('/api/clones', async (req, res) => {
  if ([...jobs.values()].some((job) => ['queued', 'running'].includes(job.status))) {
    return res.status(409).json({ error: 'Já existe uma clonagem em execução. Aguarde a conclusão antes de iniciar outra.' });
  }
  const rawUrl = String(req.body?.url || '').trim();
  const mode = req.body?.mode === 'site' ? 'site' : 'page';
  if (!rawUrl) return res.status(400).json({ error: 'Introduza o endereço do site.' });

  const normalizedInput = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
  let parsedUrl;
  try {
    parsedUrl = await assertPublicHttpUrl(normalizedInput);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }

  const requestedPages = Number.parseInt(req.body?.maxPages, 10);
  const requestedDepth = Number.parseInt(req.body?.maxDepth, 10);
  const maxPages = Math.min(250, Math.max(1, Number.isFinite(requestedPages) ? requestedPages : 50));
  const maxDepth = Math.min(10, Math.max(0, Number.isFinite(requestedDepth) ? requestedDepth : 3));
  const id = crypto.randomUUID();
  const siteName = safeSiteName(parsedUrl.hostname);
  const outputDir = path.join(STORAGE_DIR, `${siteName}--${id.slice(0, 8)}`);
  const job = {
    id,
    url: parsedUrl.href,
    siteName,
    mode,
    maxPages: mode === 'page' ? 1 : maxPages,
    maxDepth: mode === 'page' ? 0 : maxDepth,
    outputDir,
    status: 'queued',
    createdAt: new Date().toISOString(),
    pagesDone: 0,
    pagesTotal: mode === 'page' ? 1 : maxPages,
    assetsDone: 0,
    bytes: 0,
    errorsCount: 0,
    logs: []
  };
  jobs.set(id, job);
  await persistJobs();
  res.status(202).json({ job: publicJob(job) });
  runJob(job).catch(() => {});
});

app.get('/api/clones/:id/events', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).end();
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  const list = subscribers.get(job.id) || new Set();
  list.add(res);
  subscribers.set(job.id, list);
  res.write(`data: ${JSON.stringify({ type: 'snapshot', job: publicJob(job), logs: job.logs || [] })}\n\n`);
  req.on('close', () => {
    list.delete(res);
    if (!list.size) subscribers.delete(job.id);
  });
});

app.get('/api/clones/:id/download', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Clonagem não encontrada.' });
  if (job.status !== 'completed') return res.status(409).json({ error: 'A clonagem ainda não foi concluída.' });

  const siteDir = path.join(job.outputDir, 'site');
  res.setHeader('Content-Type', 'application/zip');
  const archiveName = `${siteNameForJob(job)}.zip`;
  res.setHeader('Content-Disposition', `attachment; filename="${archiveName}"; filename*=UTF-8''${encodeURIComponent(archiveName)}`);
  const archive = archiver('zip', { zlib: { level: 6 } });
  archive.on('error', (error) => res.destroy(error));
  archive.pipe(res);
  archive.directory(siteDir, false);
  archive.finalize();
});

app.get('/api/clones/:id/logs', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Clonagem não encontrada.' });
  res.json({ job: publicJob(job), logs: job.logs || [] });
});

function servePreview(req, res, next) {
  const job = jobs.get(req.params.id);
  if (!job || job.status !== 'completed') return res.status(404).send('Pré-visualização indisponível.');
  const siteDir = path.join(job.outputDir, 'site');
  // app.use('/preview/:id', ...) remove o prefixo /preview/:id de req.url.
  // Assim o express.static recebe /index.html e procura-o na raiz clonada,
  // em vez de tentar abrir siteDir/preview/:id/index.html.
  const staticSite = express.static(siteDir, {
    index: job.entryFile || 'index.html',
    extensions: ['html', 'htm'],
    fallthrough: true,
    redirect: false
  });
  staticSite(req, res, next);
}
app.use('/preview/:id', servePreview);

app.get('/health', (_req, res) => res.json({ ok: true, app: 'SiteMirror', version: '1.0.1' }));

app.listen(PORT, HOST, () => {
  console.log(`\nSiteMirror está disponível em http://${HOST}:${PORT}`);
  console.log(`Sistema: ${os.platform()} | Node.js ${process.version}\n`);
});
