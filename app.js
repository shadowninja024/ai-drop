const dropZone = document.getElementById('dropZone');
const fileInput = document.getElementById('fileInput');
const filePreview = document.getElementById('filePreview');
const fileNameEl = document.getElementById('fileName');
const fileSizeEl = document.getElementById('fileSize');
const clearFileBtn = document.getElementById('clearFileBtn');
const retentionSelect = document.getElementById('retentionSelect');
const uploadBtn = document.getElementById('uploadBtn');
const statusBar = document.getElementById('statusBar');
const progressFill = document.getElementById('progressFill');
const statusText = document.getElementById('statusText');
const resultBox = document.getElementById('resultBox');
const directUrlOutput = document.getElementById('directUrlOutput');
const copyBtn = document.getElementById('copyBtn');
const expiryNote = document.getElementById('expiryNote');
const historyList = document.getElementById('historyList');
const activeCount = document.getElementById('activeCount');

let selectedFile = null;
const STORAGE_KEY = 'nexus_drop_relays';

const getConfig = () => ({
  MODE: window.NEXUS_CONFIG?.MODE || 'demo',
  UPLOAD_ENDPOINT: window.NEXUS_CONFIG?.UPLOAD_ENDPOINT || '',
  MAX_FILE_SIZE_MB: window.NEXUS_CONFIG?.MAX_FILE_SIZE_MB || 100,
});

const formatBytes = (bytes) => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1048576).toFixed(2)} MB`;
};

const formatRemaining = (expiresAt) => {
  const diff = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
  if (diff === 0) return 'EXPIRED';
  const h = Math.floor(diff / 3600);
  const m = Math.floor((diff % 3600) / 60);
  const s = diff % 60;
  return h > 0 ? `${h}h ${m}m left` : `${m}m ${s}s left`;
};

const copyText = async (text) => {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const temp = document.createElement('textarea');
    temp.value = text;
    document.body.appendChild(temp);
    temp.select();
    document.execCommand('copy');
    document.body.removeChild(temp);
  }
};

const loadHistory = () => {
  const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
  const active = raw.filter((item) => item.expiresAt > Date.now());
  localStorage.setItem(STORAGE_KEY, JSON.stringify(active));
  activeCount.textContent = `${active.length} file${active.length === 1 ? '' : 's'}`;

  if (!active.length) {
    historyList.innerHTML = '<p class="empty-state">No active files yet. Upload one to test.</p>';
    return;
  }

  historyList.innerHTML = '';
  active.forEach((item) => {
    const row = document.createElement('div');
    row.className = 'history-item';

    const info = document.createElement('div');
    info.className = 'history-info';

    const link = document.createElement('a');
    link.href = item.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = item.name;

    const meta = document.createElement('span');
    meta.className = 'mono';
    meta.textContent = `${formatBytes(item.size)} • ${formatRemaining(item.expiresAt)}`;

    const btn = document.createElement('button');
    btn.className = 'btn-secondary';
    btn.textContent = 'COPY';
    btn.addEventListener('click', async () => {
      await copyText(item.url);
      btn.textContent = 'COPIED!';
      setTimeout(() => {
        btn.textContent = 'COPY';
      }, 1500);
    });

    info.appendChild(link);
    info.appendChild(meta);
    row.appendChild(info);
    row.appendChild(btn);
    historyList.appendChild(row);
  });
};

const setFile = (file) => {
  if (!file) return;
  const { MAX_FILE_SIZE_MB } = getConfig();
  const maxBytes = MAX_FILE_SIZE_MB * 1024 * 1024;
  if (file.size > maxBytes) {
    alert(`File exceeds ${MAX_FILE_SIZE_MB} MB limit.`);
    return;
  }
  selectedFile = file;
  fileNameEl.textContent = file.name;
  fileSizeEl.textContent = formatBytes(file.size);
  filePreview.classList.remove('hidden');
  uploadBtn.disabled = false;
  resultBox.classList.add('hidden');
};

dropZone.addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', (e) => setFile(e.target.files[0]));
dropZone.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropZone.classList.add('dragover');
});
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragover'));
dropZone.addEventListener('drop', (e) => {
  e.preventDefault();
  dropZone.classList.remove('dragover');
  setFile(e.dataTransfer.files[0]);
});

clearFileBtn.addEventListener('click', () => {
  selectedFile = null;
  fileInput.value = '';
  filePreview.classList.add('hidden');
  uploadBtn.disabled = true;
});

const uploadWithProgress = (url, formData, onProgress) =>
  new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url, true);

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && typeof onProgress === 'function') {
        const pct = Math.min(95, Math.round((event.loaded / event.total) * 95));
        onProgress(pct);
      }
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText));
        } catch {
          reject(new Error('Invalid JSON response from backend.'));
        }
      } else {
        let detail = `Upload failed (HTTP ${xhr.status})`;
        try {
          const errJson = JSON.parse(xhr.responseText);
          if (errJson.detail) detail = errJson.detail;
        } catch {}
        reject(new Error(detail));
      }
    };

    xhr.onerror = () => reject(new Error('Network error while uploading (server may be waking up).'));
    xhr.send(formData);
  });

uploadBtn.addEventListener('click', async () => {
  if (!selectedFile) return;
  const cfg = getConfig();
  const ttlSeconds = parseInt(retentionSelect.value, 10);
  let expiresAt = Date.now() + ttlSeconds * 1000;

  uploadBtn.disabled = true;
  statusBar.classList.remove('hidden');
  progressFill.style.width = '15%';
  statusText.textContent =
    cfg.MODE === 'backend' ? 'Uploading to relay server...' : 'Simulating direct relay...';

  try {
    let directUrl = '';

    if (cfg.MODE === 'backend') {
      if (!cfg.UPLOAD_ENDPOINT) {
        throw new Error('UPLOAD_ENDPOINT is missing in config.js.');
      }
      const formData = new FormData();
      formData.append('file', selectedFile);
      formData.append('ttl', String(ttlSeconds));

      const data = await uploadWithProgress(cfg.UPLOAD_ENDPOINT, formData, (pct) => {
        progressFill.style.width = `${pct}%`;
        statusText.textContent = `Uploading... ${pct}%`;
      });

      if (data.url) {
        directUrl = data.url;
      } else if (data.path) {
        const baseOrigin = new URL(cfg.UPLOAD_ENDPOINT).origin;
        directUrl = `${baseOrigin}${data.path}`;
      } else {
        throw new Error('Backend did not return a file path or url.');
      }

      if (data.expires_at) {
        expiresAt = Number(data.expires_at) * 1000;
      }
    } else {
      await new Promise((r) => setTimeout(r, 500));
      progressFill.style.width = '65%';
      await new Promise((r) => setTimeout(r, 400));
      const slug = encodeURIComponent(selectedFile.name);
      directUrl = `https://shadowninja024.github.io/ai-drop/demo/${Date.now()}-${slug}`;
    }

    progressFill.style.width = '100%';
    statusText.textContent = 'Direct link ready (bot-accessible)';
    directUrlOutput.value = directUrl;
    expiryNote.textContent = `Auto-deletes: ${new Date(expiresAt).toLocaleString()}`;
    resultBox.classList.remove('hidden');

    const history = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
    history.unshift({
      name: selectedFile.name,
      size: selectedFile.size,
      url: directUrl,
      expiresAt,
    });
    localStorage.setItem(STORAGE_KEY, JSON.stringify(history));
    loadHistory();
  } catch (err) {
    progressFill.style.width = '0%';
    statusText.textContent = `Error: ${err.message}`;
  } finally {
    uploadBtn.disabled = false;
  }
});

copyBtn.addEventListener('click', async () => {
  await copyText(directUrlOutput.value);
  copyBtn.textContent = 'COPIED!';
  setTimeout(() => {
    copyBtn.textContent = 'COPY';
  }, 1500);
});

loadHistory();
setInterval(loadHistory, 10000);
