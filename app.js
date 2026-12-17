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

const loadHistory = () => {
  const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
  const active = raw.filter((item) => item.expiresAt > Date.now());
  localStorage.setItem(STORAGE_KEY, JSON.stringify(active));
  activeCount.textContent = `${active.length} file${active.length === 1 ? '' : 's'}`;

  if (!active.length) {
    historyList.innerHTML = '<p class="empty-state">No active files yet. Upload one to test.</p>';
    return;
  }

  historyList.innerHTML = active
    .map(
      (item) => `
      <div class="history-item">
        <div class="history-info">
          <a href="${item.url}" target="_blank" rel="noopener">${item.name}</a>
          <span class="mono">${formatBytes(item.size)} • ${formatRemaining(item.expiresAt)}</span>
        </div>
        <button class="btn-secondary" onclick="navigator.clipboard.writeText('${item.url}')">COPY</button>
      </div>`
    )
    .join('');
};

const setFile = (file) => {
  if (!file) return;
  const maxBytes = window.NEXUS_CONFIG.MAX_FILE_SIZE_MB * 1024 * 1024;
  if (file.size > maxBytes) {
    alert(`File exceeds ${window.NEXUS_CONFIG.MAX_FILE_SIZE_MB} MB limit.`);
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

uploadBtn.addEventListener('click', async () => {
  if (!selectedFile) return;
  const ttlSeconds = parseInt(retentionSelect.value, 10);
  const expiresAt = Date.now() + ttlSeconds * 1000;

  uploadBtn.disabled = true;
  statusBar.classList.remove('hidden');
  progressFill.style.width = '30%';
  statusText.textContent = 'Preparing direct relay...';

  try {
    let directUrl = '';

    if (window.NEXUS_CONFIG.MODE === 'backend') {
      const formData = new FormData();
      formData.append('file', selectedFile);
      formData.append('ttl', ttlSeconds);

      const res = await fetch(window.NEXUS_CONFIG.UPLOAD_ENDPOINT, {
        method: 'POST',
        body: formData,
      });
      if (!res.ok) throw new Error('Upload failed');
      const data = await res.json();
      directUrl = data.url;
    } else {
      // Demo simulation so you can deploy and test the UI immediately on GitHub Pages
      await new Promise((r) => setTimeout(r, 700));
      progressFill.style.width = '80%';
      await new Promise((r) => setTimeout(r, 500));
      const slug = encodeURIComponent(selectedFile.name);
      directUrl = `https://raw.githubusercontent.com/<your-username>/ai-drop/main/uploads/${Date.now()}-${slug}`;
    }

    progressFill.style.width = '100%';
    statusText.textContent = 'Direct link ready (bot-accessible)';
    directUrlOutput.value = directUrl;
    expiryNote.textContent = `Auto-deletes: ${new Date(expiresAt).toLocaleString()}`;
    resultBox.classList.remove('hidden');

    const history = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
    history.unshift({ name: selectedFile.name, size: selectedFile.size, url: directUrl, expiresAt });
    localStorage.setItem(STORAGE_KEY, JSON.stringify(history));
    loadHistory();
  } catch (err) {
    statusText.textContent = `Error: ${err.message}`;
  } finally {
    uploadBtn.disabled = false;
  }
});

copyBtn.addEventListener('click', () => {
  navigator.clipboard.writeText(directUrlOutput.value);
  copyBtn.textContent = 'COPIED!';
  setTimeout(() => (copyBtn.textContent = 'COPY'), 1500);
});

loadHistory();
setInterval(loadHistory, 10000);
