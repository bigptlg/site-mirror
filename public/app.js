const form = document.querySelector('#clone-form');
const startButton = document.querySelector('#start-button');
const urlInput = document.querySelector('#site-url');
const clearUrl = document.querySelector('#clear-url');
const advancedOptions = document.querySelector('#advanced-options');
const progressSection = document.querySelector('#progress-section');
const progressTitle = document.querySelector('#progress-title');
const progressSubtitle = document.querySelector('#progress-subtitle');
const progressFill = document.querySelector('#progress-fill');
const statusPill = document.querySelector('#status-pill');
const logList = document.querySelector('#log-list');
const resultActions = document.querySelector('#result-actions');
const downloadLink = document.querySelector('#download-link');
const previewLink = document.querySelector('#preview-link');
const historyList = document.querySelector('#history-list');
let activeSource = null;

function selectedMode() {
  return document.querySelector('input[name="mode"]:checked')?.value || 'page';
}

function formatBytes(bytes) {
  if (!bytes) return '0 MB';
  const mb = bytes / 1024 / 1024;
  return `${mb < 10 ? mb.toFixed(2) : mb.toFixed(1)} MB`;
}

function setModeCards() {
  document.querySelectorAll('[data-mode-card]').forEach((card) => {
    const selected = card.querySelector('input').checked;
    card.classList.toggle('selected', selected);
  });
  advancedOptions.hidden = selectedMode() !== 'site';
}

document.querySelectorAll('input[name="mode"]').forEach((input) => input.addEventListener('change', setModeCards));
setModeCards();
clearUrl.addEventListener('click', () => { urlInput.value = ''; urlInput.focus(); });

function appendLog(message, level = 'info', at = new Date()) {
  const empty = logList.querySelector('.log-empty');
  if (empty) empty.remove();
  const line = document.createElement('div');
  line.className = `log-line ${level}`;
  const time = document.createElement('span');
  time.className = 'log-time';
  time.textContent = new Date(at).toLocaleTimeString('pt-PT', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const text = document.createElement('span');
  text.textContent = message;
  line.append(time, text);
  logList.append(line);
  logList.scrollTop = logList.scrollHeight;
  while (logList.children.length > 100) logList.firstElementChild.remove();
}

function updateStats(job) {
  document.querySelector('#stat-pages').textContent = `${job.pagesDone || 0}${job.mode === 'site' && job.pagesTotal ? ` / ${job.pagesTotal}` : ''}`;
  document.querySelector('#stat-assets').textContent = job.assetsDone || 0;
  document.querySelector('#stat-size').textContent = formatBytes(job.bytes || 0);
  document.querySelector('#stat-status').textContent = job.status === 'completed' ? 'Concluído' : job.status === 'failed' ? 'Falhou' : 'Em curso';
  const total = job.pagesTotal || (job.mode === 'page' ? 1 : 0);
  const percent = job.status === 'completed' ? 100 : total ? Math.min(94, ((job.pagesDone || 0) / total) * 100) : 4;
  progressFill.style.width = `${Math.max(2, percent)}%`;
}

function setStatus(status, message) {
  statusPill.className = `status-pill ${status === 'completed' ? 'done' : status === 'failed' ? 'failed' : ''}`;
  statusPill.innerHTML = `<i></i> ${status === 'completed' ? 'CONCLUÍDO' : status === 'failed' ? 'FALHOU' : 'EM CURSO'}`;
  if (message) progressSubtitle.textContent = message;
}

function renderHistory(items) {
  if (!items.length) {
    historyList.innerHTML = '<div class="history-empty">Ainda não existem clonagens.</div>';
    return;
  }
  historyList.replaceChildren();
  for (const job of items) {
    const item = document.createElement('div');
    item.className = 'history-item';
    const main = document.createElement('div');
    main.className = 'history-main';
    const url = document.createElement('div');
    url.className = 'history-url';
    url.textContent = job.siteName || job.url;
    url.title = job.url;
    const meta = document.createElement('div');
    meta.className = 'history-meta';
    meta.textContent = new Date(job.createdAt).toLocaleString('pt-PT');
    main.append(url, meta);
    const mode = document.createElement('div');
    mode.className = 'history-mode';
    mode.textContent = job.mode === 'site' ? 'Site completo' : 'Uma página';
    const status = document.createElement('div');
    status.className = `history-status ${job.status}`;
    status.textContent = job.status === 'completed' ? 'Concluído' : job.status === 'failed' ? 'Falhou' : job.status === 'interrupted' ? 'Interrompido' : 'Em curso';
    const actions = document.createElement('div');
    actions.className = 'history-actions';
    if (job.status === 'completed') {
      const download = document.createElement('a');
      download.href = `/api/clones/${job.id}/download`;
      download.textContent = 'ZIP ↓';
      actions.append(download);
      const preview = document.createElement('a');
      preview.href = `/preview/${job.id}/${job.entryFile || ''}`;
      preview.target = '_blank';
      preview.rel = 'noopener';
      preview.textContent = 'Ver ↗';
      actions.append(preview);
    }
    item.append(main, mode, status, actions);
    historyList.append(item);
  }
}

async function loadHistory() {
  try {
    const response = await fetch('/api/jobs');
    const data = await response.json();
    renderHistory(data);
  } catch {
    historyList.innerHTML = '<div class="history-empty">Não foi possível carregar o histórico.</div>';
  }
}

document.querySelector('#refresh-history').addEventListener('click', loadHistory);

function finishJob(job, type, message) {
  if (activeSource) activeSource.close();
  activeSource = null;
  startButton.disabled = false;
  startButton.querySelector('span:first-child').textContent = 'Iniciar nova clonagem';
  if (type === 'complete') {
    setStatus('completed', 'A cópia está pronta para descarregar.');
    progressTitle.textContent = 'Clonagem concluída.';
    progressFill.style.width = '100%';
    resultActions.hidden = false;
    downloadLink.href = `/api/clones/${job.id}/download`;
    downloadLink.download = `${job.siteName || 'site'}.zip`;
    downloadLink.querySelector('span:first-child').textContent = `Descarregar ${job.siteName || 'site'}.zip`;
    previewLink.href = `/preview/${job.id}/${job.entryFile || ''}`;
    previewLink.textContent = `Pré-visualizar ${job.siteName || 'cópia'} ↗`;
    appendLog(message || 'Arquivo pronto.', 'info');
  } else {
    setStatus('failed', message || 'A clonagem não foi concluída.');
    progressTitle.textContent = 'Não foi possível concluir.';
    appendLog(message || 'Erro desconhecido.', 'error');
  }
  updateStats(job);
  loadHistory();
}

function connectToJob(job) {
  if (activeSource) activeSource.close();
  activeSource = new EventSource(`/api/clones/${job.id}/events`);
  activeSource.onmessage = (event) => {
    const payload = JSON.parse(event.data);
    const current = payload.job || job;
    updateStats(current);
    if (payload.type === 'snapshot') {
      logList.replaceChildren();
      (payload.logs || []).forEach((entry) => appendLog(entry.message, entry.level, entry.at));
      if (current.status === 'completed') finishJob(current, 'complete', 'A clonagem já estava concluída.');
      if (current.status === 'failed') finishJob(current, 'failed', current.error);
      return;
    }
    if (payload.type === 'log') appendLog(payload.message, payload.level);
    if (payload.type === 'status') {
      progressTitle.textContent = 'A preparar a clonagem…';
      setStatus('running', payload.message);
    }
    if (payload.type === 'progress') {
      progressTitle.textContent = 'A recolher páginas e recursos…';
      setStatus('running', 'A transferência está em curso.');
    }
    if (payload.type === 'complete') finishJob(current, 'complete', `Concluído: ${payload.result.pages} página(s) e ${payload.result.assets} ficheiro(s).`);
    if (payload.type === 'failed') finishJob(current, 'failed', payload.message);
  };
  activeSource.onerror = () => {
    if (activeSource && activeSource.readyState === EventSource.CLOSED) appendLog('Ligação de progresso interrompida. Actualiza a página para consultar o estado.', 'warning');
  };
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const formData = new FormData(form);
  const url = String(formData.get('url') || '').trim();
  if (!url) return;
  startButton.disabled = true;
  startButton.querySelector('span:first-child').textContent = 'A iniciar…';
  progressSection.hidden = false;
  resultActions.hidden = true;
  logList.replaceChildren();
  progressTitle.textContent = 'A iniciar clonagem…';
  progressSubtitle.textContent = 'A validar o endereço e a preparar o navegador.';
  progressFill.style.width = '2%';
  setStatus('running', 'A validar o endereço.');
  progressSection.scrollIntoView({ behavior: 'smooth', block: 'start' });

  try {
    const response = await fetch('/api/clones', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url,
        mode: formData.get('mode'),
        maxPages: formData.get('maxPages'),
        maxDepth: formData.get('maxDepth')
      })
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Não foi possível iniciar a clonagem.');
    connectToJob(data.job);
    loadHistory();
  } catch (error) {
    startButton.disabled = false;
    startButton.querySelector('span:first-child').textContent = 'Iniciar clonagem';
    setStatus('failed', error.message);
    progressTitle.textContent = 'Não foi possível iniciar.';
    appendLog(error.message, 'error');
  }
});

loadHistory();
