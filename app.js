/**
 * app.js
 * Frontend puro para GitHub Pages con lectura/escritura vía API de GitHub Contents.
 *
 * Claves de arquitectura:
 * - Lectura: SIEMPRE por /repos/{owner}/{repo}/contents/{path}?ref={branch} con cache: 'no-store'.
 *   Nunca se lee desde rutas relativas ni desde la URL de Pages para evitar datos desactualizados.
 * - SHA: se guarda el sha devuelto por GET y se envía en PUT. Tras cada subida se actualiza.
 * - Base64 UTF-8: se usa TextEncoder / TextDecoder para preservar tildes, ñ y emojis.
 * - Dos niveles de guardado:
 *   1) Borrador local (localStorage): guarda SOLO cambios pendientes de subir (nunca copia datos del servidor).
 *   2) Servidor (GitHub): solo al pulsar "Guardar (git)".
 * - Seguridad del token: nunca se escribe en código, nunca se muestra completo y nunca se imprime en consola.
 */

const STORAGE_KEYS = {
  config: 'gm_gh_config_v1',
  token: 'gm_gh_token_v1',
  draft: 'gm_unsaved_draft_v1', // SOLO cambios sin subir
};

const DEFAULT_CONFIG = {
  owner: '',
  repo: '',
  branch: 'data',
  path: 'data/datos.json',
};

const state = {
  lang: 'es',
  serverData: null,
  workingData: null,
  remoteSha: null,
  hasUnsavedDraft: false,
  isUploading: false,
  config: { ...DEFAULT_CONFIG },
  token: '',
  pendingRetrySave: false,
};

// --- Utilidades Base64 UTF-8 (soporta tildes y ñ) ---
function encodeUtf8ToBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function decodeBase64ToUtf8(base64Clean) {
  const binary = atob(base64Clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

// --- Autodetección desde URL de GitHub Pages ---
function detectRepoFromUrl() {
  const host = window.location.hostname || '';
  const pathParts = (window.location.pathname || '/').split('/').filter(Boolean);
  if (host.endsWith('.github.io')) {
    const owner = host.replace('.github.io', '');
    const repo = pathParts[0] || '';
    return { owner, repo };
  }
  return { owner: '', repo: '' };
}

// --- Configuración y token (nunca en consola) ---
function loadConfigAndToken() {
  const detected = detectRepoFromUrl();
  let savedConfig = {};
  try {
    savedConfig = JSON.parse(localStorage.getItem(STORAGE_KEYS.config) || '{}');
  } catch {
    savedConfig = {};
  }

  state.config = {
    owner: savedConfig.owner || detected.owner || '',
    repo: savedConfig.repo || detected.repo || '',
    branch: savedConfig.branch || 'data',
    path: savedConfig.path || 'data/datos.json',
  };
  state.token = localStorage.getItem(STORAGE_KEYS.token) || '';
}

function saveConfigToStorage(newConfig, newToken) {
  state.config = {
    owner: newConfig.owner.trim(),
    repo: newConfig.repo.trim(),
    branch: (newConfig.branch || 'data').trim(),
    path: (newConfig.path || 'data/datos.json').trim(),
  };
  localStorage.setItem(STORAGE_KEYS.config, JSON.stringify(state.config));

  if (typeof newToken === 'string' && newToken.trim() !== '') {
    state.token = newToken.trim();
    localStorage.setItem(STORAGE_KEYS.token, state.token);
  }
}

function forgetTokenOnly() {
  state.token = '';
  localStorage.removeItem(STORAGE_KEYS.token);
  updateTokenPreview();
  updateStatusUI();
}

function maskToken(token) {
  if (!token) return 'Sin token guardado';
  if (token.length <= 8) return '••••••••';
  return `${token.slice(0, 4)}…${token.slice(-4)}`;
}

// --- Borrador local (SOLO cambios sin subir) ---
function readDraftFromStorage() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.draft);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function writeDraftToStorage(dataObj) {
  localStorage.setItem(STORAGE_KEYS.draft, JSON.stringify(dataObj));
  state.hasUnsavedDraft = true;
  updateStatusUI();
}

function clearDraftFromStorage() {
  localStorage.removeItem(STORAGE_KEYS.draft);
  state.hasUnsavedDraft = false;
  updateStatusUI();
}

// --- Estado visual ---
function setStatus(label, hint = '', tone = 'neutral') {
  const dot = document.getElementById('status-dot');
  const textEl = document.getElementById('status-text');
  const hintEl = document.getElementById('status-hint');

  textEl.textContent = label;
  hintEl.textContent = hint;
  dot.className = 'status-dot';
  if (tone !== 'neutral') dot.classList.add(tone);
}

function updateStatusUI() {
  const saveBtn = document.getElementById('save-git-btn');
  saveBtn.disabled = state.isUploading;
  saveBtn.classList.toggle('has-changes', state.hasUnsavedDraft && !state.isUploading);

  if (state.isUploading) {
    setStatus('Subiendo…', 'Enviando commit a GitHub', 'dirty');
    return;
  }

  if (state.hasUnsavedDraft) {
    setStatus(
      'Cambios guardados en este equipo',
      state.token ? 'Listo para subir con Guardar (git)' : 'Modo lectura: cargá tu token para guardar en git',
      'dirty'
    );
    return;
  }

  if (!state.token) {
    setStatus('Modo lectura', 'Modo lectura: cargá tu token para guardar en git', 'neutral');
  } else {
    setStatus('Modo lectura', 'Token configurado (sin cambios pendientes)', 'ok');
  }
}

// --- API de GitHub Contents ---
function buildContentsUrl() {
  const { owner, repo, path, branch } = state.config;
  const encodedPath = path.split('/').map(encodeURIComponent).join('/');
  return `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`;
}

function buildHeaders(includeAuth) {
  const headers = {
    Accept: 'application/vnd.github+json',
  };
  if (includeAuth && state.token) {
    headers.Authorization = `Bearer ${state.token}`;
  }
  return headers;
}

async function fetchJsonFromGitHub() {
  if (!state.config.owner || !state.config.repo) {
    throw new Error('NO_CONFIG');
  }

  const url = buildContentsUrl();
  const response = await fetch(url, {
    method: 'GET',
    cache: 'no-store',
    headers: buildHeaders(Boolean(state.token)),
  });

  if (!response.ok) {
    const err = new Error(`HTTP_${response.status}`);
    err.status = response.status;
    throw err;
  }

  const payload = await response.json();
  state.remoteSha = payload.sha || null;
  const cleanBase64 = (payload.content || '').replace(/\n/g, '');
  const jsonText = decodeBase64ToUtf8(cleanBase64);
  return JSON.parse(jsonText);
}

function formatCommitMessage() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
  return `Actualización de datos – ${stamp}`;
}

async function uploadJsonToGitHub() {
  const { owner, repo, path, branch } = state.config;
  const encodedPath = path.split('/').map(encodeURIComponent).join('/');
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}`;

  // Consultar sha actual si aún no lo tenemos (por ejemplo, si el archivo no existía)
  let shaToSend = state.remoteSha;
  if (!shaToSend) {
    const checkRes = await fetch(`${url}?ref=${encodeURIComponent(branch)}`, {
      method: 'GET',
      cache: 'no-store',
      headers: buildHeaders(true),
    });
    if (checkRes.ok) {
      const checkJson = await checkRes.json();
      shaToSend = checkJson.sha;
    }
  }

  const jsonFormatted = `${JSON.stringify(state.workingData, null, 2)}\n`;
  const body = {
    message: formatCommitMessage(),
    content: encodeUtf8ToBase64(jsonFormatted),
    branch,
  };
  if (shaToSend) {
    body.sha = shaToSend;
  }

  const response = await fetch(url, {
    method: 'PUT',
    cache: 'no-store',
    headers: {
      ...buildHeaders(true),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const err = new Error(`HTTP_${response.status}`);
    err.status = response.status;
    throw err;
  }

  const result = await response.json();
  state.remoteSha = result.content?.sha || state.remoteSha;
  state.serverData = structuredClone(state.workingData);
  clearDraftFromStorage();

  const now = new Date();
  const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  setStatus(`Subido a las ${hhmm}`, 'Commit creado en GitHub', 'ok');
}

// --- Manejo de errores claros ---
function handleApiError(err, isWrite) {
  if (!navigator.onLine || err.message === 'Failed to fetch') {
    setStatus('Sin conexión', 'Revisá tu red. El borrador local se conservó.', 'error');
    return;
  }

  const status = err.status;
  if (status === 401) {
    setStatus('Error 401', 'Token inválido o vencido.', 'error');
    if (isWrite) openConfigModal(true);
    return;
  }
  if (status === 403) {
    setStatus(
      'Error 403',
      isWrite
        ? 'Sin permiso de escritura en el repositorio.'
        : 'Límite de lecturas sin token alcanzado.',
      'error'
    );
    if (isWrite) openConfigModal(true);
    return;
  }
  if (status === 404) {
    setStatus('Error 404', 'Revisar configuración (usuario, repo, rama o ruta).', 'error');
    if (isWrite) openConfigModal(true);
    return;
  }
  if (status === 409) {
    setStatus(
      'Error 409',
      'El archivo cambió en el servidor: no se pisó nada. Recargá para sincronizar.',
      'error'
    );
    return;
  }

  setStatus('Error al comunicar con GitHub', 'El borrador local se conservó.', 'error');
  if (isWrite) openConfigModal(true);
}

// --- Renderizado del portfolio ---
function t(obj) {
  if (!obj) return '';
  if (typeof obj === 'string') return obj;
  return obj[state.lang] || obj.es || '';
}

function renderPortfolio() {
  const d = state.workingData;
  if (!d) return;

  document.title = d.meta?.title || document.title;
  document.getElementById('brand-link').textContent = d.meta?.brand || 'Glenda Inés Mangia';
  document.getElementById('footer-brand').textContent = d.meta?.brand || 'Glenda Inés Mangia';
  document.getElementById('footer-right').textContent = d.meta?.footerRight || '';

  document.getElementById('hero-eyebrow').textContent = t(d.hero?.eyebrow);
  document.getElementById('hero-title').innerHTML = t(d.hero?.titleHtml);
  document.getElementById('hero-lead').textContent = t(d.hero?.lead);
  document.getElementById('hero-img').src = d.hero?.image || 'foto-cop17.webp.jpg';
  document.getElementById('hero-img').alt = d.hero?.imageAlt || '';
  document.getElementById('hero-note').textContent = t(d.hero?.note);

  document.getElementById('about-kicker').textContent = t(d.about?.kicker);
  document.getElementById('about-title').innerHTML = t(d.about?.titleHtml);
  document.getElementById('about-aside-title').textContent = t(d.about?.asideTitle);

  const asideParas = document.getElementById('about-aside-paragraphs');
  asideParas.innerHTML = (d.about?.asideParagraphs || []).map((p) => `<p>${t(p)}</p>`).join('');

  const copyParas = document.getElementById('about-copy-paragraphs');
  copyParas.innerHTML = (d.about?.copyParagraphs || []).map((p) => `<p>${t(p)}</p>`).join('');

  const pills = document.getElementById('about-pills');
  pills.innerHTML = (d.about?.pills || []).map((pill) => `<span class="pill">${pill}</span>`).join('');

  document.getElementById('projects-grid').innerHTML = (d.projects || [])
    .map(
      (proj) => `
      <article class="card">
        <span class="num">${proj.num || ''}</span>
        <h3>${proj.title || ''}</h3>
        <p>${t(proj.description)}</p>
        <a href="${proj.url || '#'}" target="_blank" rel="noopener">${proj.cta || 'VER ↗'}</a>
      </article>`
    )
    .join('');

  document.getElementById('timeline-list').innerHTML = (d.timeline || [])
    .map(
      (ev) => `
      <div class="event">
        <small>${ev.period || ''}</small>
        <h3>${ev.title || ''}</h3>
        <p>${t(ev.description)}</p>
      </div>`
    )
    .join('');

  document.getElementById('publications-grid').innerHTML = (d.publications || [])
    .map(
      (pub) => `
      <article class="pub">
        <div class="cover">${pub.cover || pub.title || ''}</div>
        <h3>${pub.title || ''}</h3>
        <p>${pub.meta || ''}</p>
        <a href="${pub.url || '#'}" target="_blank" rel="noopener">${pub.cta || 'ABRIR ↗'}</a>
      </article>`
    )
    .join('');

  document.getElementById('media-list').innerHTML = (d.media || [])
    .map(
      (item) => `
      <div class="media-item">
        <small>${item.meta || ''}</small>
        <h3>${item.title || ''}</h3>
        <a href="${item.url || '#'}" target="_blank" rel="noopener">${item.cta || 'LEER ↗'}</a>
      </div>`
    )
    .join('');

  document.getElementById('cn-logo').src = d.concienciaNutritiva?.logo || 'GlendaCN_LogoColor.png';
  document.getElementById('cn-text').textContent = t(d.concienciaNutritiva?.text);
  document.getElementById('cn-ig').href = d.concienciaNutritiva?.instagramUrl || '#';

  document.getElementById('life-title').textContent = t(d.life?.title);
  document.getElementById('life-text').textContent = t(d.life?.text);

  document.getElementById('contact-title').innerHTML = t(d.contact?.titleHtml);
  document.getElementById('contact-text').textContent = t(d.contact?.text);

  const c = d.contact || {};
  document.getElementById('contact-links').innerHTML = `
    <a href="mailto:${c.email || ''}">Email ↗</a>
    <a href="${c.linkedin || '#'}" target="_blank" rel="noopener">LinkedIn ↗</a>
    <a href="${c.instagram || '#'}" target="_blank" rel="noopener">Instagram ↗</a>
    <a href="${c.whatsapp || '#'}" target="_blank" rel="noopener">WhatsApp ↗</a>
  `;

  document.querySelectorAll('[data-es][data-en]').forEach((el) => {
    el.innerHTML = el.dataset[state.lang];
  });
}

// --- Modal de configuración ---
function updateTokenPreview() {
  document.getElementById('cfg-token-preview').textContent = `Token actual: ${maskToken(state.token)}`;
}

function openConfigModal(retryAfterSave = false) {
  state.pendingRetrySave = retryAfterSave;
  document.getElementById('cfg-owner').value = state.config.owner;
  document.getElementById('cfg-repo').value = state.config.repo;
  document.getElementById('cfg-branch').value = state.config.branch || 'data';
  document.getElementById('cfg-path').value = state.config.path || 'data/datos.json';
  document.getElementById('cfg-token').value = '';
  updateTokenPreview();
  document.getElementById('config-modal').classList.remove('hidden');
}

function closeConfigModal() {
  state.pendingRetrySave = false;
  document.getElementById('config-modal').classList.add('hidden');
}

// --- Acciones principales ---
async function triggerSaveGit() {
  if (state.isUploading) return;

  if (!state.config.owner || !state.config.repo || !state.token) {
    openConfigModal(true);
    return;
  }

  state.isUploading = true;
  updateStatusUI();

  try {
    await uploadJsonToGitHub();
  } catch (err) {
    handleApiError(err, true);
  } finally {
    state.isUploading = false;
    updateStatusUI();
  }
}

function syncEditorFromWorkingData() {
  const d = state.workingData || {};
  document.getElementById('edit-hero-title-es').value = d.hero?.titleHtml?.es || '';
  document.getElementById('edit-hero-lead-es').value = d.hero?.lead?.es || '';
  document.getElementById('edit-contact-email').value = d.contact?.email || '';
  document.getElementById('edit-json-raw').value = JSON.stringify(d, null, 2);
  document.getElementById('editor-error').textContent = '';
}

function initEvents() {
  document.getElementById('year').textContent = new Date().getFullYear();

  document.getElementById('lang').addEventListener('click', () => {
    state.lang = state.lang === 'es' ? 'en' : 'es';
    document.documentElement.lang = state.lang;
    document.getElementById('lang').textContent = state.lang === 'es' ? 'EN' : 'ES';
    renderPortfolio();
  });

  document.getElementById('toggle-edit-btn').addEventListener('click', () => {
    syncEditorFromWorkingData();
    document.getElementById('editor-drawer').classList.remove('hidden');
  });

  document.getElementById('close-edit-btn').addEventListener('click', () => {
    document.getElementById('editor-drawer').classList.add('hidden');
  });

  document.getElementById('apply-editor-btn').addEventListener('click', () => {
    const errEl = document.getElementById('editor-error');
    const rawJson = document.getElementById('edit-json-raw').value;
    try {
      const parsed = JSON.parse(rawJson);
      parsed.hero = parsed.hero || {};
      parsed.hero.titleHtml = parsed.hero.titleHtml || {};
      parsed.hero.titleHtml.es = document.getElementById('edit-hero-title-es').value;
      parsed.hero.lead = parsed.hero.lead || {};
      parsed.hero.lead.es = document.getElementById('edit-hero-lead-es').value;
      parsed.contact = parsed.contact || {};
      parsed.contact.email = document.getElementById('edit-contact-email').value.trim();

      state.workingData = parsed;
      writeDraftToStorage(parsed);
      renderPortfolio();
      errEl.textContent = '';
    } catch {
      errEl.textContent = 'El JSON tiene un error de sintaxis. Revisá comas y comillas.';
    }
  });

  document.getElementById('save-git-btn').addEventListener('click', triggerSaveGit);

  document.getElementById('recover-draft-btn').addEventListener('click', () => {
    const draft = readDraftFromStorage();
    if (draft) {
      state.workingData = draft;
      state.hasUnsavedDraft = true;
      renderPortfolio();
      updateStatusUI();
    }
    document.getElementById('draft-banner').classList.add('hidden');
  });

  document.getElementById('discard-draft-btn').addEventListener('click', () => {
    clearDraftFromStorage();
    state.workingData = structuredClone(state.serverData);
    renderPortfolio();
    updateStatusUI();
    document.getElementById('draft-banner').classList.add('hidden');
  });

  document.getElementById('forget-token-btn').addEventListener('click', forgetTokenOnly);
  document.getElementById('cancel-config-btn').addEventListener('click', closeConfigModal);

  document.getElementById('config-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    saveConfigToStorage(
      {
        owner: document.getElementById('cfg-owner').value,
        repo: document.getElementById('cfg-repo').value,
        branch: document.getElementById('cfg-branch').value,
        path: document.getElementById('cfg-path').value,
      },
      document.getElementById('cfg-token').value
    );
    const shouldRetry = state.pendingRetrySave;
    closeConfigModal();
    updateStatusUI();
    if (shouldRetry) {
      await triggerSaveGit();
    }
  });

  window.addEventListener('beforeunload', (e) => {
    if (state.hasUnsavedDraft) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
}

async function boot() {
  loadConfigAndToken();
  initEvents();

  const existingDraft = readDraftFromStorage();
  state.hasUnsavedDraft = Boolean(existingDraft);

  try {
    const serverData = await fetchJsonFromGitHub();
    state.serverData = serverData;
    state.workingData = existingDraft ? structuredClone(serverData) : structuredClone(serverData);
    renderPortfolio();

    if (existingDraft) {
      document.getElementById('draft-banner').classList.remove('hidden');
    }
  } catch (err) {
    handleApiError(err, false);
    if (existingDraft) {
      state.workingData = existingDraft;
      renderPortfolio();
    }
  }

  updateStatusUI();
}

boot();
