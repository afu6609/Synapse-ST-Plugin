/**
 * Synapse Connector — SillyTavern Extension
 *
 * 提供悬浮球 UI、WebSocket 连接状态监控和 Synapse 服务运行时配置管理。
 */

import { extension_settings } from '../../../extensions.js';
import { saveSettingsDebounced, saveSettings } from '../../../../script.js';

/* ───────── constants ───────── */
const EXT_NAME = 'Synapse-Connector';
const DEFAULT_HOST = 'localhost';
const DEFAULT_PORT = 23456;
const PING_INTERVAL = 30000;     // 30s
const RECONNECT_BASE = 2000;     // 2s
const RECONNECT_MAX  = 30000;    // 30s

/* ───────── state ───────── */
let ws = null;
let pingTimer = null;
let reconnectTimer = null;
let reconnectDelay = RECONNECT_BASE;
let connectionState = 'disconnected'; // 'connected' | 'disconnected' | 'connecting'
let synapseConfig = {};               // latest config mirror
let pendingConfigReqId = null;

/* ───────── API Key Cache (simple obfuscation) ───────── */
const KEY_CACHE_PREFIX = 'synapse_key_';

function cacheApiKey(configKey, plaintext) {
    if (!plaintext || plaintext.includes('*')) return;
    try {
        localStorage.setItem(KEY_CACHE_PREFIX + configKey, btoa(unescape(encodeURIComponent(plaintext))));
    } catch (_) { /* ignore */ }
}

function getCachedApiKey(configKey) {
    try {
        const encoded = localStorage.getItem(KEY_CACHE_PREFIX + configKey);
        if (!encoded) return null;
        return decodeURIComponent(escape(atob(encoded)));
    } catch (_) { return null; }
}

/* ───────── settings (persisted in ST) ───────── */
function getSettings() {
    if (!extension_settings[EXT_NAME]) {
        extension_settings[EXT_NAME] = {
            host: DEFAULT_HOST,
            port: DEFAULT_PORT,
            fabRight: 30,
            fabBottom: 30,
            uiMode: 'fab', // 'fab' or 'top_bar'
        };
    }
    return extension_settings[EXT_NAME];
}

function saveSTSettings() {
    saveSettings();
}

/* ═══════════════════════════════════════════
   DOM — Build UI
   ═══════════════════════════════════════════ */

function buildUI() {
    // ---------- Panel ----------
    const panel = document.createElement('div');
    panel.id = 'synapse-panel';
    panel.innerHTML = buildPanelHTML();
    
    const uiModeSelect = panel.querySelector('#synapse-ui-mode');
    
    const s = getSettings();
    const mode = s.uiMode || 'fab';

    if (mode === 'fab') {
        // ---------- FAB MODE ----------
        const fab = document.createElement('button');
        fab.id = 'synapse-fab';
        fab.className = 'disconnected';
        fab.innerHTML = '<i class="fa-solid fa-brain"></i>';
        fab.title = 'Synapse Connector';
        
        document.body.appendChild(fab);
        document.body.appendChild(panel);

        // Restore persisted position
        fab.style.right  = s.fabRight  + 'px';
        fab.style.bottom = s.fabBottom + 'px';

        // --- Drag logic ---
        initFabDrag(fab);
    } else {
        // ---------- TOP BAR MODE ----------
        panel.classList.add('synapse-dropdown-mode');
        panel.classList.add('drawer-content');
        panel.classList.add('closedDrawer'); // ST default class for closed dropdowns

        const topBarWrapper = document.createElement('div');
        topBarWrapper.id = 'synapse-topbar-wrapper';
        topBarWrapper.className = 'drawer';
        topBarWrapper.style.position = 'relative'; // anchor dropdown
        
        const topBarBtn = document.createElement('div');
        topBarBtn.id = 'synapse-topbar-btn';
        topBarBtn.className = 'drawer-toggle';

        const topBarIcon = document.createElement('div');
        topBarIcon.className = 'drawer-icon fa-solid fa-brain fa-fw closedIcon';
        topBarIcon.title = 'Synapse Connector';
        
        topBarBtn.appendChild(topBarIcon);
        topBarWrapper.appendChild(topBarBtn);
        topBarWrapper.appendChild(panel);
        
        // Mount it to the top settings holder
        const topSettingsHolder = document.getElementById('top-settings-holder');
        if (topSettingsHolder) {
            topSettingsHolder.appendChild(topBarWrapper);
        } else {
            document.body.appendChild(topBarWrapper);
            topBarWrapper.style.position = 'fixed';
            topBarWrapper.style.top = '10px';
            topBarWrapper.style.right = '300px';
            topBarWrapper.style.zIndex = '10000';
        }

        topBarBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (panel.classList.contains('open')) {
                closePanel();
            } else {
                openPanel();
            }
        });
    }

    // --- event bindings ---
    panel.querySelector('.synapse-close-btn').addEventListener('click', closePanel);
    panel.querySelector('.synapse-reconnect-btn').addEventListener('click', () => {
        disconnect();
        connect();
    });
    panel.querySelector('#synapse-save-btn').addEventListener('click', saveConfig);

    // UI Mode Toggle
    if (uiModeSelect) {
        uiModeSelect.value = mode;
        uiModeSelect.addEventListener('change', () => {
            getSettings().uiMode = uiModeSelect.value;
            saveSTSettings();
            // Reload after small delay so fetch completes
            setTimeout(() => location.reload(), 200);
        });
    }

    // Host / port inputs
    const hostInput = panel.querySelector('#synapse-host');
    const portInput = panel.querySelector('#synapse-port');
    hostInput.value = getSettings().host;
    portInput.value = getSettings().port;
    hostInput.addEventListener('change', () => {
        getSettings().host = hostInput.value.trim() || DEFAULT_HOST;
        saveSTSettings();
        disconnect();
        connect();
    });
    portInput.addEventListener('change', () => {
        getSettings().port = parseInt(portInput.value) || DEFAULT_PORT;
        saveSTSettings();
        disconnect();
        connect();
    });

    // Section collapse toggles
    panel.querySelectorAll('.synapse-section-header').forEach(header => {
        header.addEventListener('click', () => {
            header.classList.toggle('collapsed');
            header.nextElementSibling.classList.toggle('collapsed');
        });
    });

    // Provider type toggle: hide/show fields based on local vs api
    const providerTypeSelect = panel.querySelector('[data-key="provider.type"]');
    if (providerTypeSelect) {
        providerTypeSelect.addEventListener('change', () => updateProviderTypeUI(panel));
    }

    // Fetch model buttons
    initFetchModelButtons();

    // --- Navigation buttons ---
    panel.querySelectorAll('.synapse-nav-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const view = btn.dataset.view;
            switchView(view);
        });
    });

    // Back buttons
    panel.querySelectorAll('.synapse-back-btn').forEach(btn => {
        btn.addEventListener('click', () => switchView('main'));
    });
}

function syncUIMode() {
    const s = getSettings();
    const mode = s.uiMode || 'fab';
    const fab = document.getElementById('synapse-fab');
    const topBarBtn = document.getElementById('synapse-topbar-btn');
    
    // Set visibility
    if (mode === 'fab') {
        fab.style.display = 'flex';
        topBarBtn.style.display = 'none';
    } else {
        fab.style.display = 'none';
        topBarBtn.style.display = 'flex';
    }
}

/* ═══════════════════════════════════════════
   View Switching
   ═══════════════════════════════════════════ */

function switchView(viewName) {
    const panel = document.getElementById('synapse-panel');
    if (!panel) return;
    panel.querySelectorAll('.synapse-view').forEach(v => {
        v.style.display = v.dataset.view === viewName ? '' : 'none';
    });
}

function buildPanelHTML() {
    return `
    <!-- Header -->
    <div class="synapse-header">
        <span class="synapse-header-title"><i class="fa-solid fa-brain"></i> Synapse</span>
        <button class="synapse-close-btn"><i class="fa-solid fa-xmark"></i></button>
    </div>

    <!-- ====== Main View ====== -->
    <div class="synapse-view" data-view="main">
        <!-- Status Bar -->
        <div class="synapse-status-bar">
            <span class="synapse-status-dot disconnected" id="synapse-status-dot"></span>
            <span class="synapse-status-text" id="synapse-status-text">未连接</span>
            <button class="synapse-reconnect-btn">重连</button>
        </div>

        <!-- Connection Settings -->
        <div class="synapse-conn-settings">
            <label>Host</label>
            <input type="text" id="synapse-host" placeholder="localhost">
            <label>Port</label>
            <input type="number" id="synapse-port" class="synapse-port-input" placeholder="23456">
        </div>

        <div class="synapse-conn-settings" style="margin-top: 10px; border-top: 1px solid rgba(255,255,255,0.06); padding-top: 10px;">
            <label>UI 模式</label>
            <select id="synapse-ui-mode" style="flex: 1; padding: 4px; background: rgba(0,0,0,0.2); color: white; border: 1px solid rgba(255,255,255,0.1); border-radius: 4px;">
                <option value="fab">悬浮球 (FAB)</option>
                <option value="top_bar">顶部菜单 (Top Bar)</option>
            </select>
        </div>

        <!-- Navigation Menu -->
        <div class="synapse-nav-menu">
            <button class="synapse-nav-btn" data-view="vectors">
                <i class="fa-solid fa-database"></i>
                <span>向量化管理</span>
            </button>
            <button class="synapse-nav-btn" data-view="topology">
                <i class="fa-solid fa-diagram-project"></i>
                <span>记忆拓扑</span>
            </button>
            <button class="synapse-nav-btn" data-view="settings">
                <i class="fa-solid fa-gear"></i>
                <span>设置</span>
            </button>
        </div>
    </div>

    <!-- ====== Vectors View (placeholder) ====== -->
    <div class="synapse-view" data-view="vectors" style="display:none">
        <div class="synapse-sub-header">
            <button class="synapse-back-btn"><i class="fa-solid fa-arrow-left"></i></button>
            <span>向量化管理</span>
        </div>
        <div class="synapse-placeholder">
            <i class="fa-solid fa-database"></i>
            <p>即将推出</p>
        </div>
    </div>

    <!-- ====== Topology View (placeholder) ====== -->
    <div class="synapse-view" data-view="topology" style="display:none">
        <div class="synapse-sub-header">
            <button class="synapse-back-btn"><i class="fa-solid fa-arrow-left"></i></button>
            <span>记忆拓扑</span>
        </div>
        <div class="synapse-placeholder">
            <i class="fa-solid fa-diagram-project"></i>
            <p>即将推出</p>
        </div>
    </div>

    <!-- ====== Settings View ====== -->
    <div class="synapse-view" data-view="settings" style="display:none">
        <div class="synapse-sub-header">
            <button class="synapse-back-btn"><i class="fa-solid fa-arrow-left"></i></button>
            <span>设置</span>
        </div>
        <div class="synapse-body">
            ${buildSectionHTML('Embedding 提供商', 'fa-microchip', [
                { key: 'provider.type',    label: '类型',       type: 'select', options: [['api', 'API (远程)'], ['local', 'Local (本地 ONNX)']] },
                { key: 'provider.baseUrl', label: 'API 地址',   type: 'text',   placeholder: 'http://localhost:11434/v1' },
                { key: 'provider.model',   label: '模型',       type: 'model',  placeholder: 'qwen3-embedding-4b', baseUrlKey: 'provider.baseUrl', apiKeyKey: 'provider.apiKey' },
                { key: 'provider.apiKey',  label: 'API Key',    type: 'password', placeholder: '可选' },
            ])}
            ${buildSectionHTML('Rerank 重排序', 'fa-sort', [
                { key: 'rerank.enabled',  label: '启用重排序', type: 'toggle' },
                { key: 'rerank.baseUrl',  label: 'API 地址',  type: 'text',     placeholder: 'https://api.siliconflow.cn/v1' },
                { key: 'rerank.model',    label: '模型',      type: 'model',    placeholder: 'Qwen/Qwen3-Reranker-8B', baseUrlKey: 'rerank.baseUrl', apiKeyKey: 'rerank.apiKey' },
                { key: 'rerank.apiKey',   label: 'API Key',   type: 'password', placeholder: '可选' },
            ])}
            ${buildSectionHTML('分块设置', 'fa-scissors', [
                { key: 'chunk.enabled',   label: '启用分块',  type: 'toggle' },
                { key: 'chunk.maxLength', label: '分块阈值',  type: 'number', placeholder: '512' },
            ])}
            ${buildSectionHTML('滑动窗口', 'fa-up-down-left-right', [
                { key: 'slidingWindow.size',      label: '窗口大小', type: 'number', placeholder: '2' },
                { key: 'slidingWindow.separator', label: '分隔符',   type: 'text',   placeholder: '---' },
            ])}
            ${buildSectionHTML('存储设置', 'fa-hard-drive', [
                { key: 'storage.basePath',         label: '存储路径', type: 'text', placeholder: './data/embedding-service' },
                { key: 'storage.vectorFileSuffix', label: '文件后缀', type: 'text', placeholder: '.vec' },
            ])}
            ${buildSectionHTML('记忆关联图', 'fa-diagram-project', [
                { key: 'graph.enabled',         label: '启用关联图',   type: 'toggle' },
                { key: 'graph.decayFactor',     label: '衰减因子',     type: 'number', step: '0.01', placeholder: '0.95' },
                { key: 'graph.pruneThreshold',  label: '剪枝阈值',     type: 'number', step: '0.01', placeholder: '0.01' },
                { key: 'graph.queryThreshold',  label: '查询阈值',     type: 'number', step: '0.1',  placeholder: '0.5' },
                { key: 'graph.maxGraphResults', label: '最大返回数',   type: 'number', placeholder: '5' },
            ])}
        </div>
        <div class="synapse-footer">
            <button class="synapse-btn synapse-btn-primary" id="synapse-save-btn">保存配置</button>
        </div>
    </div>

    <!-- Toast -->
    <div class="synapse-toast" id="synapse-toast"></div>
    `;
}

function buildSectionHTML(title, icon, fields) {
    const fieldsHTML = fields.map(f => {
        let controlHTML = '';
        const dataAttr = `data-key="${f.key}"`;

        if (f.type === 'toggle') {
            controlHTML = `
            <label class="synapse-toggle">
                <input type="checkbox" ${dataAttr}>
                <span class="synapse-toggle-slider"></span>
            </label>`;
        } else if (f.type === 'select') {
            const opts = f.options.map(([v, l]) => `<option value="${v}">${l}</option>`).join('');
            controlHTML = `<select ${dataAttr}>${opts}</select>`;
        } else if (f.type === 'model') {
            controlHTML = `
            <div class="synapse-model-wrap">
                <input type="text" ${dataAttr} placeholder="${f.placeholder || ''}" data-base-url-key="${f.baseUrlKey}" data-api-key-key="${f.apiKeyKey}">
                <button type="button" class="synapse-fetch-models-btn" data-target-key="${f.key}" data-base-url-key="${f.baseUrlKey}" data-api-key-key="${f.apiKeyKey}" title="获取模型列表">
                    <i class="fa-solid fa-list"></i>
                </button>
                <div class="synapse-model-dropdown" data-for="${f.key}"></div>
            </div>`;
        } else {
            const step = f.step ? `step="${f.step}"` : '';
            controlHTML = `<input type="${f.type}" ${dataAttr} placeholder="${f.placeholder || ''}" ${step}>`;
        }

        return `
        <div class="synapse-setting">
            <span class="synapse-setting-label">
                ${f.label}
                <span class="synapse-key-hint">${f.key}</span>
            </span>
            ${controlHTML}
        </div>`;
    }).join('');

    return `
    <div class="synapse-section">
        <div class="synapse-section-header">
            <i class="fa-solid fa-chevron-down"></i>
            <i class="fa-solid ${icon}"></i>
            ${title}
        </div>
        <div class="synapse-section-content">
            ${fieldsHTML}
        </div>
    </div>`;
}

/* ═══════════════════════════════════════════
   FAB Drag
   ═══════════════════════════════════════════ */

function initFabDrag(fab) {
    let dragging = false;
    let hasMoved = false;
    let startX, startY, origRight, origBottom;
    const DRAG_THRESHOLD = 5; // px dead-zone to distinguish click vs drag

    function onPointerDown(e) {
        dragging = true;
        hasMoved = false;
        startX = e.clientX;
        startY = e.clientY;
        const rect = fab.getBoundingClientRect();
        origRight  = window.innerWidth  - rect.right;
        origBottom = window.innerHeight - rect.bottom;
        fab.setPointerCapture(e.pointerId);
        fab.style.transition = 'none';
        e.preventDefault();
    }

    function onPointerMove(e) {
        if (!dragging) return;
        const dx = e.clientX - startX;
        const dy = e.clientY - startY;
        if (!hasMoved && Math.abs(dx) < DRAG_THRESHOLD && Math.abs(dy) < DRAG_THRESHOLD) return;
        hasMoved = true;

        let newRight  = origRight  - dx;
        let newBottom = origBottom - dy; // bottom increases = element moves up

        // Clamp to viewport
        const fabSize = fab.offsetWidth;
        newRight  = Math.max(0, Math.min(window.innerWidth  - fabSize, newRight));
        newBottom = Math.max(0, Math.min(window.innerHeight - fabSize, newBottom));

        fab.style.right  = newRight  + 'px';
        fab.style.bottom = newBottom + 'px';
    }

    function onPointerUp(e) {
        if (!dragging) return;
        dragging = false;
        fab.style.transition = '';
        fab.releasePointerCapture(e.pointerId);

        if (hasMoved) {
            // Persist position
            const s = getSettings();
            s.fabRight  = parseInt(fab.style.right);
            s.fabBottom = parseInt(fab.style.bottom);
            saveSTSettings();
        } else {
            // It was a click, not a drag
            openPanel();
        }
    }

    fab.addEventListener('pointerdown', onPointerDown);
    fab.addEventListener('pointermove', onPointerMove);
    fab.addEventListener('pointerup',   onPointerUp);
    // Prevent default click so it doesn't fire after drag
    fab.addEventListener('click', e => e.preventDefault());
}

/* ═══════════════════════════════════════════
   Panel Open / Close
   ═══════════════════════════════════════════ */

function positionPanel() {
    const panel = document.getElementById('synapse-panel');
    if (!panel) return;

    const s = getSettings();
    const mode = s.uiMode || 'fab';

    if (mode === 'top_bar') {
        const topSettingsHolder = document.getElementById('top-settings-holder');
        const topBarBtn = document.getElementById('synapse-topbar-btn');
        
        if (topSettingsHolder) {
            const rect = topSettingsHolder.getBoundingClientRect();
            // Just below the top bar container
            let top = rect.bottom + 5;
            
            // Because the parent `.drawer` is relative and centered within top-settings-holder,
            // standard positioning logic gets distorted.
            // We can break out of it by using fixed positioning or simply relying on absolute 50% translation.
            panel.style.setProperty('position', 'fixed', 'important');
            panel.style.setProperty('width', rect.width + 'px', 'important');
            panel.style.setProperty('left', rect.left + 'px', 'important');
            panel.style.setProperty('top', top + 'px', 'important');
            panel.style.setProperty('right', 'auto', 'important');
            panel.style.setProperty('bottom', 'auto', 'important');
            panel.style.setProperty('margin', '0', 'important'); // Overpower any ST auto margin
            panel.style.setProperty('height', 'auto', 'important');
            panel.style.setProperty('max-height', 'calc(100vh - ' + top + 'px - 20px)', 'important');
        } else if (topBarBtn) {
            // Fallback if top-settings-holder is not found
            const rect = topBarBtn.getBoundingClientRect();
            let top = rect.bottom + 10;
            
            panel.style.setProperty('position', 'fixed', 'important');
            panel.style.setProperty('width', '600px', 'important'); // Fallback fixed width
            panel.style.setProperty('left', 'auto', 'important');
            panel.style.setProperty('top', top + 'px', 'important');
            panel.style.setProperty('right', '10px', 'important');
            panel.style.setProperty('bottom', 'auto', 'important');
            panel.style.setProperty('margin', '0', 'important');
            panel.style.setProperty('height', 'auto', 'important');
            panel.style.setProperty('max-height', 'calc(100vh - ' + top + 'px - 20px)', 'important');
        }
        return;
    }

    const pw = 400; // panel width (from CSS)
    const ph = Math.min(panel.scrollHeight, window.innerHeight * 0.8);
    const GAP = 12;

    // Default: FAB Mode
    const fab = document.getElementById('synapse-fab');
    if (!fab) return;

    const fabRect = fab.getBoundingClientRect();

    // Decide horizontal: try to align panel's right edge with fab's right edge
    // If that would go off-screen left, align left edge with fab instead
    let left = fabRect.right - pw;
    if (left < GAP) left = fabRect.left;
    if (left + pw > window.innerWidth - GAP) left = window.innerWidth - GAP - pw;
    left = Math.max(GAP, left);

    // Decide vertical: place above the fab if there's room, otherwise below
    let top;
    if (fabRect.top - GAP - ph > 0) {
        top = fabRect.top - GAP - ph;
    } else {
        top = fabRect.bottom + GAP;
    }
    // Clamp
    top = Math.max(GAP, Math.min(top, window.innerHeight - ph - GAP));

    panel.style.left   = left + 'px';
    panel.style.top    = top  + 'px';
    panel.style.right  = 'auto';
    panel.style.bottom = 'auto';
}

function openPanel() {
    const panel = document.getElementById('synapse-panel');
    
    // Hide FAB if in FAB mode
    const mode = getSettings().uiMode || 'fab';
    if (mode === 'fab') {
        const fab = document.getElementById('synapse-fab');
        if (fab) fab.style.display = 'none';
        positionPanel();
    } else {
        // Force display instead of relying on openDrawer class which brings unwanted ST margins
        panel.style.setProperty('display', 'flex', 'important');
        positionPanel();
    }

    panel.classList.add('open');
    switchView('main');
    requestConfig();
}

function closePanel() {
    const panel = document.getElementById('synapse-panel');
    if (!panel) return;
    
    panel.classList.remove('open');
    panel.style.removeProperty('display'); // Remove explicit flex
    panel.style.removeProperty('height');
    panel.style.removeProperty('max-height');
    
    // Restore FAB if in FAB mode
    const mode = getSettings().uiMode || 'fab';
    if (mode === 'fab') {
        const fab = document.getElementById('synapse-fab');
        if (fab) fab.style.display = 'flex';
    }
}

/* ═══════════════════════════════════════════
   WebSocket
   ═══════════════════════════════════════════ */

function getWsUrl() {
    const s = getSettings();
    return `ws://${s.host}:${s.port}/ws/embedding`;
}

function connect() {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;

    setConnectionState('connecting');

    try {
        ws = new WebSocket(getWsUrl());
    } catch (e) {
        console.error('[Synapse] WebSocket creation failed', e);
        setConnectionState('disconnected');
        scheduleReconnect();
        return;
    }

    ws.onopen = () => {
        console.log('[Synapse] WebSocket connected');
        setConnectionState('connected');
        reconnectDelay = RECONNECT_BASE;
        startPing();
        requestConfig();
    };

    ws.onmessage = (event) => {
        try {
            const msg = JSON.parse(event.data);
            handleMessage(msg);
        } catch (e) {
            console.warn('[Synapse] Failed to parse message', e);
        }
    };

    ws.onclose = () => {
        console.log('[Synapse] WebSocket closed');
        cleanup();
        setConnectionState('disconnected');
        scheduleReconnect();
    };

    ws.onerror = (err) => {
        console.error('[Synapse] WebSocket error', err);
    };
}

function disconnect() {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    if (ws) {
        ws.onclose = null; // prevent auto-reconnect
        ws.close();
        ws = null;
    }
    cleanup();
    setConnectionState('disconnected');
}

function cleanup() {
    clearInterval(pingTimer);
    pingTimer = null;
}

function scheduleReconnect() {
    if (reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connect();
    }, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 1.5, RECONNECT_MAX);
}

function startPing() {
    clearInterval(pingTimer);
    pingTimer = setInterval(() => {
        wsSend({ action: 'ping' });
    }, PING_INTERVAL);
}

function wsSend(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(obj));
    }
}

/* ═══════════════════════════════════════════
   Message Handling
   ═══════════════════════════════════════════ */

function handleMessage(msg) {
    // config get response
    if (msg.action === 'config' && msg.data) {
        synapseConfig = msg.data;
        populateForm(synapseConfig);
        return;
    }

    // config update response
    if (msg.action === 'config_updated' || (msg.action === 'config' && msg.status === 'ok')) {
        showToast('配置已保存', 'success');
        requestConfig(); // refresh
        return;
    }

    // broadcast config_changed
    if (msg.action === 'config_changed' || msg.type === 'config_changed') {
        requestConfig();
        return;
    }

    // pong
    if (msg.action === 'pong' || msg.type === 'pong') {
        return;
    }

    // error
    if (msg.error || msg.status === 'error') {
        showToast(msg.error || msg.message || '操作失败', 'error');
        return;
    }
}

/* ═══════════════════════════════════════════
   Config Operations (via REST API)
   ═══════════════════════════════════════════ */

function getBaseUrl() {
    const s = getSettings();
    return `http://${s.host}:${s.port}`;
}

async function requestConfig() {
    try {
        const resp = await fetch(`${getBaseUrl()}/api/v1/config`);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        synapseConfig = await resp.json();
        populateForm(synapseConfig);
    } catch (e) {
        console.warn('[Synapse] Failed to fetch config via REST', e);
    }
}

async function saveConfig() {
    const panel = document.getElementById('synapse-panel');
    const updates = {};

    let stSettingsChanged = false;

    panel.querySelectorAll('[data-key]').forEach(el => {
        const key = el.dataset.key;

        if (el.type === 'checkbox') {
            updates[key] = String(el.checked);
            // Cache rerank.enabled locally
            if (key === 'rerank.enabled') {
                const s = getSettings();
                if (s.rerankEnabled !== el.checked) {
                    s.rerankEnabled = el.checked;
                    stSettingsChanged = true;
                }
            }
        } else {
            const val = el.value.trim();
            if (val !== '') {
                updates[key] = val;
                // Cache API keys before saving
                if (el.type === 'password') {
                    cacheApiKey(key, val);
                }
            }
        }
    });

    if (stSettingsChanged) saveSTSettings();

    if (Object.keys(updates).length === 0) {
        showToast('无变更', 'error');
        return;
    }

    try {
        const resp = await fetch(`${getBaseUrl()}/api/v1/config`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(updates),
        });
        if (!resp.ok) {
            const text = await resp.text();
            throw new Error(text || `HTTP ${resp.status}`);
        }
        showToast('配置已保存', 'success');
        await requestConfig(); // refresh form
    } catch (e) {
        console.error('[Synapse] Failed to save config', e);
        showToast('保存失败: ' + e.message, 'error');
    }
}

function populateForm(config) {
    const panel = document.getElementById('synapse-panel');
    if (!panel) return;

    let stSettingsChanged = false;

    panel.querySelectorAll('[data-key]').forEach(el => {
        const key = el.dataset.key;
        const value = config[key];
        if (value === undefined || value === null) return;

        if (el.type === 'checkbox') {
            const isChecked = value === true || value === 'true';
            el.checked = isChecked;
            // Cache rerank.enabled locally
            if (key === 'rerank.enabled') {
                const s = getSettings();
                if (s.rerankEnabled !== isChecked) {
                    s.rerankEnabled = isChecked;
                    stSettingsChanged = true;
                }
            }
        } else if (el.type === 'password') {
            // If Synapse returns a masked key (contains *), use cached plaintext
            if (typeof value === 'string' && value.includes('*')) {
                const cached = getCachedApiKey(key);
                el.value = cached || value;
            } else {
                el.value = value;
                // Cache if it's a real key
                if (value) cacheApiKey(key, value);
            }
        } else {
            el.value = value;
        }
    });

    if (stSettingsChanged) saveSTSettings();

    updateProviderTypeUI(panel);
}

/**
 * Show/hide Embedding fields based on provider.type.
 * When 'local': hide baseUrl & apiKey, lock model to bge-small-zh-v15.
 */
function updateProviderTypeUI(panel) {
    if (!panel) panel = document.getElementById('synapse-panel');
    const typeEl    = panel.querySelector('[data-key="provider.type"]');
    const baseUrlEl = panel.querySelector('[data-key="provider.baseUrl"]');
    const apiKeyEl  = panel.querySelector('[data-key="provider.apiKey"]');
    const modelEl   = panel.querySelector('[data-key="provider.model"]');
    if (!typeEl) return;

    const isLocal = typeEl.value === 'local';

    // Hide/show the entire .synapse-setting row
    if (baseUrlEl) baseUrlEl.closest('.synapse-setting').style.display = isLocal ? 'none' : '';
    if (apiKeyEl)  apiKeyEl.closest('.synapse-setting').style.display  = isLocal ? 'none' : '';

    if (modelEl) {
        modelEl.readOnly = isLocal;
        if (isLocal) {
            modelEl.value = 'bge-small-zh-v15';
            modelEl.style.opacity = '0.6';
        } else {
            modelEl.style.opacity = '';
        }
    }

    // Hide/show fetch button for embedding model
    const fetchBtn = panel.querySelector('.synapse-fetch-models-btn[data-target-key="provider.model"]');
    if (fetchBtn) fetchBtn.style.display = isLocal ? 'none' : '';
}

/* ═══════════════════════════════════════════
   Fetch Models from API
   ═══════════════════════════════════════════ */

function initFetchModelButtons() {
    document.getElementById('synapse-panel').querySelectorAll('.synapse-fetch-models-btn').forEach(btn => {
        btn.addEventListener('click', () => fetchModels(btn));
    });
}

async function fetchModels(btn) {
    const panel      = document.getElementById('synapse-panel');
    const baseUrlKey = btn.dataset.baseUrlKey;
    const apiKeyKey  = btn.dataset.apiKeyKey;
    const targetKey  = btn.dataset.targetKey;

    const baseUrlEl = panel.querySelector(`[data-key="${baseUrlKey}"]`);
    const apiKeyEl  = panel.querySelector(`[data-key="${apiKeyKey}"]`);
    const baseUrl   = baseUrlEl?.value?.trim();
    // Try form value first, then cached key
    let apiKey = apiKeyEl?.value?.trim();
    if (!apiKey || apiKey.includes('*')) {
        apiKey = getCachedApiKey(apiKeyKey) || '';
    }

    if (!baseUrl) {
        showToast('请先填写 API 地址', 'error');
        return;
    }

    // Show loading state
    const icon = btn.querySelector('i');
    icon.className = 'fa-solid fa-spinner fa-spin';
    btn.disabled = true;

    try {
        const headers = {};
        if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;

        const url = baseUrl.replace(/\/+$/, '') + '/models';
        const resp = await fetch(url, { headers });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const data = await resp.json();

        const models = (data.data || data.models || [])
            .map(m => m.id || m.name || m)
            .filter(Boolean)
            .sort();

        if (models.length === 0) {
            showToast('未找到可用模型', 'error');
            return;
        }

        showModelDropdown(targetKey, models);
    } catch (e) {
        console.error('[Synapse] Failed to fetch models', e);
        showToast('获取模型失败: ' + e.message, 'error');
    } finally {
        icon.className = 'fa-solid fa-list';
        btn.disabled = false;
    }
}

function showModelDropdown(targetKey, models) {
    const panel = document.getElementById('synapse-panel');
    const input = panel.querySelector(`[data-key="${targetKey}"]`);
    if (!input) return;

    // Remove any existing dropdown
    const oldDrop = document.getElementById('synapse-model-dropdown-fixed');
    if (oldDrop) oldDrop.remove();

    // Create a fixed-position dropdown on <body> to escape overflow:hidden
    const dropdown = document.createElement('div');
    dropdown.id = 'synapse-model-dropdown-fixed';
    dropdown.className = 'synapse-model-dropdown open';
    dropdown.innerHTML = models.map(m =>
        `<div class="synapse-model-option" data-model="${m}">${m}</div>`
    ).join('');
    document.body.appendChild(dropdown);

    // Position relative to the input
    const rect = input.getBoundingClientRect();
    dropdown.style.position = 'fixed';
    dropdown.style.left   = rect.left + 'px';
    dropdown.style.width  = rect.width + 'px';
    dropdown.style.zIndex = '10010';

    // Show above or below depending on space
    const spaceBelow = window.innerHeight - rect.bottom;
    const spaceAbove = rect.top;
    if (spaceBelow >= 250 || spaceBelow >= spaceAbove) {
        dropdown.style.top = (rect.bottom + 4) + 'px';
        dropdown.style.maxHeight = Math.min(400, spaceBelow - 16) + 'px';
    } else {
        dropdown.style.bottom = (window.innerHeight - rect.top + 4) + 'px';
        dropdown.style.top = 'auto';
        dropdown.style.maxHeight = Math.min(400, spaceAbove - 16) + 'px';
    }

    // Click handler for options
    const closeDrop = () => {
        dropdown.remove();
        document.removeEventListener('pointerdown', onOutside);
    };

    dropdown.addEventListener('click', (e) => {
        const opt = e.target.closest('.synapse-model-option');
        if (!opt) return;
        input.value = opt.dataset.model;
        closeDrop();
    });

    // Close on outside click
    const onOutside = (e) => {
        if (!dropdown.contains(e.target)) {
            closeDrop();
        }
    };
    setTimeout(() => document.addEventListener('pointerdown', onOutside), 0);
}

/* ═══════════════════════════════════════════
   UI State Helpers
   ═══════════════════════════════════════════ */

function setConnectionState(state) {
    connectionState = state;

    // FAB
    const fab = document.getElementById('synapse-fab');
    if (fab) {
        fab.className = state;
    }

    // Update Top Bar Icon Color
    const synapseTopBarIcon = document.querySelector('#synapse-topbar-wrapper .drawer-icon');
    if (synapseTopBarIcon) {
        if (state === 'connected') {
            synapseTopBarIcon.style.color = '#00e676';
        } else if (state === 'disconnected') {
            synapseTopBarIcon.style.color = '#ff5252';
        } else if (state === 'connecting') {
            synapseTopBarIcon.style.color = '#ffc107';
        } else {
            synapseTopBarIcon.style.color = ''; // reset to default text color if unknown
        }
    }

    // Status dot
    const dot = document.getElementById('synapse-status-dot');
    if (dot) {
        dot.className = 'synapse-status-dot ' + state;
    }

    // Status text
    const txt = document.getElementById('synapse-status-text');
    if (txt) {
        const map = { connected: '已连接', disconnected: '未连接', connecting: '连接中...' };
        txt.textContent = map[state] || state;
    }
}

function showToast(message, type = 'success') {
    const toast = document.getElementById('synapse-toast');
    if (!toast) return;
    toast.textContent = message;
    toast.className = `synapse-toast ${type} show`;
    setTimeout(() => toast.classList.remove('show'), 2500);
}

/* ═══════════════════════════════════════════
   Extension Entry Point
   ═══════════════════════════════════════════ */

jQuery(async () => {
    // Initialize settings
    getSettings();
    // Build the UI
    buildUI();
    // Start connection
    connect();

    console.log('[Synapse] Connector extension loaded');
});
