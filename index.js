/**
 * Synapse Connector — SillyTavern Extension
 *
 * 提供悬浮球 UI、WebSocket 连接状态监控和 Synapse 服务运行时配置管理。
 */

import { extension_settings } from '../../../extensions.js';
import { saveSettings } from '../../../../script.js';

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
let adminState = { required: false, authenticated: true };
let dashboardStats = null;
let embedMessageCounter = 0;
let embedViewInitialized = false;
let currentGraphChatId = '';
let currentMemoryChatId = '';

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

    if ('rerankEnabled' in extension_settings[EXT_NAME]) {
        delete extension_settings[EXT_NAME].rerankEnabled;
        saveSettings();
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
    panel.querySelector('#synapse-detect-dimension-btn').addEventListener('click', detectDimension);
    panel.querySelector('#synapse-dashboard-refresh-btn').addEventListener('click', () => refreshDashboard());
    panel.querySelector('#synapse-dashboard-open-settings-btn').addEventListener('click', () => switchView('settings'));
    panel.querySelector('#synapse-admin-login-btn').addEventListener('click', adminLogin);
    panel.querySelector('#synapse-admin-logout-btn').addEventListener('click', adminLogout);
    panel.querySelector('#synapse-admin-save-password-btn').addEventListener('click', saveAdminPassword);
    panel.querySelector('#synapse-admin-clear-password-btn').addEventListener('click', clearAdminPassword);
    panel.querySelector('#synapse-search-refresh-btn').addEventListener('click', () => refreshChatOptions({ silent: false }));
    panel.querySelector('#synapse-search-use-chat-btn').addEventListener('click', () => applySelectedChat('synapse-search-chat-select', 'synapse-search-chat-id'));
    panel.querySelector('#synapse-search-run-btn').addEventListener('click', runSearchTest);
    panel.querySelector('#synapse-embed-use-chat-btn').addEventListener('click', () => applySelectedChat('synapse-embed-chat-select', 'synapse-embed-chat-id'));
    panel.querySelector('#synapse-embed-text-run-btn').addEventListener('click', runEmbedTextTest);
    panel.querySelector('#synapse-embed-add-message-btn').addEventListener('click', () => addEmbedMessageRow());
    panel.querySelector('#synapse-embed-run-btn').addEventListener('click', runEmbedMessagesTest);
    panel.querySelector('#synapse-graph-refresh-btn').addEventListener('click', () => refreshChatOptions({ silent: false }));
    panel.querySelector('#synapse-graph-use-chat-btn').addEventListener('click', () => applySelectedChat('synapse-graph-chat-select', 'synapse-graph-chat-id'));
    panel.querySelector('#synapse-graph-load-btn').addEventListener('click', loadGraphData);
    panel.querySelector('#synapse-graph-decay-btn').addEventListener('click', decayGraphData);
    panel.querySelector('#synapse-memory-refresh-btn').addEventListener('click', () => refreshChatOptions({ silent: false }));
    panel.querySelector('#synapse-memory-use-chat-btn').addEventListener('click', () => applySelectedChat('synapse-memory-chat-select', 'synapse-memory-chat-id'));
    panel.querySelector('#synapse-memory-load-btn').addEventListener('click', loadMemoryData);
    panel.querySelector('#synapse-memory-delete-chat-btn').addEventListener('click', deleteMemoryChat);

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
            if (view === 'dashboard') {
                refreshDashboard();
            }
            if (view === 'search') {
                refreshChatOptions({ silent: true });
            }
            if (view === 'embed') {
                initEmbedView();
                refreshChatOptions({ silent: true });
            }
            if (view === 'graph' || view === 'memory') {
                refreshChatOptions({ silent: true });
            }
            if (view === 'settings') {
                requestConfig();
                refreshAdminState({ silent: true });
            }
        });
    });

    // Back buttons
    panel.querySelectorAll('.synapse-back-btn').forEach(btn => {
        btn.addEventListener('click', () => switchView('main'));
    });

    panel.querySelectorAll('textarea').forEach(initAutoGrowTextarea);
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
            <button class="synapse-nav-btn" data-view="dashboard">
                <i class="fa-solid fa-chart-column"></i>
                <span>仪表盘</span>
            </button>
            <button class="synapse-nav-btn" data-view="search">
                <i class="fa-solid fa-magnifying-glass"></i>
                <span>搜索测试</span>
            </button>
            <button class="synapse-nav-btn" data-view="embed">
                <i class="fa-solid fa-database"></i>
                <span>向量化测试</span>
            </button>
            <button class="synapse-nav-btn" data-view="graph">
                <i class="fa-solid fa-diagram-project"></i>
                <span>图谱管理</span>
            </button>
            <button class="synapse-nav-btn" data-view="memory">
                <i class="fa-solid fa-brain"></i>
                <span>记忆管理</span>
            </button>
            <button class="synapse-nav-btn" data-view="settings">
                <i class="fa-solid fa-gear"></i>
                <span>设置</span>
            </button>
        </div>
    </div>

    <!-- ====== Dashboard View ====== -->
    <div class="synapse-view" data-view="dashboard" style="display:none">
        <div class="synapse-sub-header">
            <button class="synapse-back-btn"><i class="fa-solid fa-arrow-left"></i></button>
            <span>仪表盘</span>
            <button class="synapse-btn synapse-btn-secondary synapse-sub-action" id="synapse-dashboard-refresh-btn">刷新</button>
        </div>
        <div class="synapse-body">
            <div class="synapse-dashboard-lock synapse-hidden" id="synapse-dashboard-lock">
                <i class="fa-solid fa-lock"></i>
                <p id="synapse-dashboard-lock-text">管理接口需要登录后才能读取统计信息。</p>
                <button class="synapse-btn synapse-btn-secondary" id="synapse-dashboard-open-settings-btn">前往设置登录</button>
            </div>

            <div id="synapse-dashboard-content">
                <div class="synapse-dashboard-grid">
                    <div class="synapse-dashboard-card">
                        <span class="synapse-dashboard-card-label">服务状态</span>
                        <strong class="synapse-dashboard-card-value" id="synapse-dashboard-status">--</strong>
                    </div>
                    <div class="synapse-dashboard-card">
                        <span class="synapse-dashboard-card-label">向量维度</span>
                        <strong class="synapse-dashboard-card-value" id="synapse-dashboard-dimension">--</strong>
                    </div>
                    <div class="synapse-dashboard-card">
                        <span class="synapse-dashboard-card-label">会话数量</span>
                        <strong class="synapse-dashboard-card-value" id="synapse-dashboard-total-chats">--</strong>
                    </div>
                    <div class="synapse-dashboard-card">
                        <span class="synapse-dashboard-card-label">向量总数</span>
                        <strong class="synapse-dashboard-card-value" id="synapse-dashboard-total-embeddings">--</strong>
                    </div>
                </div>

                <div class="synapse-provider-grid">
                    <div class="synapse-provider-card">
                        <div class="synapse-provider-card-title">Embedding Provider</div>
                        <div id="synapse-provider-info" class="synapse-provider-info"></div>
                    </div>
                    <div class="synapse-provider-card">
                        <div class="synapse-provider-card-title">Rerank Provider</div>
                        <div id="synapse-rerank-info" class="synapse-provider-info"></div>
                    </div>
                </div>

                <div class="synapse-chat-list-card">
                    <div class="synapse-provider-card-title">会话列表</div>
                    <div class="synapse-chat-table-wrap">
                        <table class="synapse-chat-table">
                            <thead>
                                <tr>
                                    <th>Chat ID</th>
                                    <th>向量数</th>
                                    <th>图边数</th>
                                </tr>
                            </thead>
                            <tbody id="synapse-dashboard-chat-table">
                                <tr><td colspan="3" class="synapse-chat-empty">暂无数据</td></tr>
                            </tbody>
                        </table>
                    </div>
                </div>
            </div>
        </div>
    </div>

    <!-- ====== Search View ====== -->
    <div class="synapse-view" data-view="search" style="display:none">
        <div class="synapse-sub-header">
            <button class="synapse-back-btn"><i class="fa-solid fa-arrow-left"></i></button>
            <span>搜索测试</span>
            <button class="synapse-btn synapse-btn-secondary synapse-sub-action" id="synapse-search-refresh-btn">刷新会话</button>
        </div>
        <div class="synapse-body">
            <div class="synapse-tool-panel">
                <div class="synapse-tool-grid">
                    <div class="synapse-field-stack">
                        <label class="synapse-field-label" for="synapse-search-chat-id">Chat ID</label>
                        <input type="text" id="synapse-search-chat-id" placeholder="例如 test-chat">
                    </div>
                    <div class="synapse-field-stack">
                        <label class="synapse-field-label" for="synapse-search-chat-select">快速选择</label>
                        <div class="synapse-inline-row">
                            <select id="synapse-search-chat-select">
                                <option value="">手动输入</option>
                            </select>
                            <button class="synapse-btn synapse-btn-secondary synapse-inline-btn" id="synapse-search-use-chat-btn">填入</button>
                        </div>
                    </div>
                </div>

                <div class="synapse-field-stack">
                    <label class="synapse-field-label" for="synapse-search-query">查询文本</label>
                    <textarea id="synapse-search-query" rows="3" placeholder="输入要检索的内容"></textarea>
                </div>

                <div class="synapse-tool-grid synapse-tool-grid-compact">
                    <div class="synapse-field-stack">
                        <label class="synapse-field-label" for="synapse-search-topk">Top K</label>
                        <input type="number" id="synapse-search-topk" min="1" value="5">
                    </div>
                    <div class="synapse-field-stack">
                        <label class="synapse-field-label" for="synapse-search-nearby">Nearby Count</label>
                        <input type="number" id="synapse-search-nearby" min="0" value="0">
                    </div>
                    <label class="synapse-check-card">
                        <input type="checkbox" id="synapse-search-use-graph">
                        <span>启用图关联</span>
                    </label>
                    <label class="synapse-check-card">
                        <input type="checkbox" id="synapse-search-use-rerank">
                        <span>启用 Rerank</span>
                    </label>
                </div>

                <div class="synapse-tool-actions">
                    <button class="synapse-btn synapse-btn-primary" id="synapse-search-run-btn">开始搜索</button>
                </div>
            </div>

            <div class="synapse-result-section" id="synapse-search-results">
                <div class="synapse-empty-state">输入查询文本后开始搜索。</div>
            </div>
        </div>
    </div>

    <!-- ====== Embed View ====== -->
    <div class="synapse-view" data-view="embed" style="display:none">
        <div class="synapse-sub-header">
            <button class="synapse-back-btn"><i class="fa-solid fa-arrow-left"></i></button>
            <span>向量化测试</span>
        </div>
        <div class="synapse-body">
            <div class="synapse-tool-panel">
                <div class="synapse-provider-card-title">快速文本向量化</div>
                <div class="synapse-field-stack">
                    <label class="synapse-field-label" for="synapse-embed-text-input">测试文本</label>
                    <textarea id="synapse-embed-text-input" rows="3" placeholder="输入一段文本来测试向量化"></textarea>
                </div>
                <div class="synapse-tool-actions">
                    <button class="synapse-btn synapse-btn-primary" id="synapse-embed-text-run-btn">向量化文本</button>
                </div>
                <div class="synapse-result-section" id="synapse-embed-text-result">
                    <div class="synapse-empty-state">这里会显示单文本向量化结果。</div>
                </div>
            </div>

            <div class="synapse-tool-panel">
                <div class="synapse-provider-card-title">消息向量化</div>
                <div class="synapse-tool-grid">
                    <div class="synapse-field-stack">
                        <label class="synapse-field-label" for="synapse-embed-chat-id">Chat ID</label>
                        <input type="text" id="synapse-embed-chat-id" placeholder="例如 test-chat">
                    </div>
                    <div class="synapse-field-stack">
                        <label class="synapse-field-label" for="synapse-embed-chat-select">快速选择</label>
                        <div class="synapse-inline-row">
                            <select id="synapse-embed-chat-select">
                                <option value="">手动输入</option>
                            </select>
                            <button class="synapse-btn synapse-btn-secondary synapse-inline-btn" id="synapse-embed-use-chat-btn">填入</button>
                        </div>
                    </div>
                </div>

                <div class="synapse-tool-grid synapse-tool-grid-compact">
                    <label class="synapse-check-card">
                        <input type="checkbox" id="synapse-embed-use-sliding-window">
                        <span>启用滑动窗口</span>
                    </label>
                    <div class="synapse-field-stack">
                        <label class="synapse-field-label" for="synapse-embed-window-size">窗口大小</label>
                        <input type="number" id="synapse-embed-window-size" min="1" value="2">
                    </div>
                </div>

                <div class="synapse-message-list" id="synapse-embed-message-list"></div>

                <div class="synapse-tool-actions">
                    <button class="synapse-btn synapse-btn-secondary" id="synapse-embed-add-message-btn">添加消息</button>
                    <button class="synapse-btn synapse-btn-primary" id="synapse-embed-run-btn">向量化消息</button>
                </div>

                <div class="synapse-result-section" id="synapse-embed-results">
                    <div class="synapse-empty-state">这里会显示消息向量化结果。</div>
                </div>
            </div>
        </div>
    </div>

    <!-- ====== Graph View ====== -->
    <div class="synapse-view" data-view="graph" style="display:none">
        <div class="synapse-sub-header">
            <button class="synapse-back-btn"><i class="fa-solid fa-arrow-left"></i></button>
            <span>图谱管理</span>
            <button class="synapse-btn synapse-btn-secondary synapse-sub-action" id="synapse-graph-refresh-btn">刷新会话</button>
        </div>
        <div class="synapse-body">
            <div class="synapse-tool-panel">
                <div class="synapse-tool-grid">
                    <div class="synapse-field-stack">
                        <label class="synapse-field-label" for="synapse-graph-chat-id">Chat ID</label>
                        <input type="text" id="synapse-graph-chat-id" placeholder="例如 test-chat">
                    </div>
                    <div class="synapse-field-stack">
                        <label class="synapse-field-label" for="synapse-graph-chat-select">快速选择</label>
                        <div class="synapse-inline-row">
                            <select id="synapse-graph-chat-select">
                                <option value="">手动输入</option>
                            </select>
                            <button class="synapse-btn synapse-btn-secondary synapse-inline-btn" id="synapse-graph-use-chat-btn">填入</button>
                        </div>
                    </div>
                </div>

                <div class="synapse-tool-grid synapse-tool-grid-compact">
                    <div class="synapse-field-stack">
                        <label class="synapse-field-label" for="synapse-graph-weaken-amount">削弱值</label>
                        <input type="number" id="synapse-graph-weaken-amount" min="0.1" step="0.1" value="1.0">
                    </div>
                </div>

                <div class="synapse-tool-actions">
                    <button class="synapse-btn synapse-btn-primary" id="synapse-graph-load-btn">加载图谱</button>
                    <button class="synapse-btn synapse-btn-secondary" id="synapse-graph-decay-btn">执行衰减</button>
                </div>

                <div class="synapse-graph-summary" id="synapse-graph-summary">
                    <div class="synapse-empty-state">选择会话后可查看边列表。</div>
                </div>
            </div>

            <div class="synapse-result-section" id="synapse-graph-results">
                <div class="synapse-empty-state">图谱边会显示在这里。</div>
            </div>
        </div>
    </div>

    <!-- ====== Memory View ====== -->
    <div class="synapse-view" data-view="memory" style="display:none">
        <div class="synapse-sub-header">
            <button class="synapse-back-btn"><i class="fa-solid fa-arrow-left"></i></button>
            <span>记忆管理</span>
            <button class="synapse-btn synapse-btn-secondary synapse-sub-action" id="synapse-memory-refresh-btn">刷新会话</button>
        </div>
        <div class="synapse-body">
            <div class="synapse-tool-panel">
                <div class="synapse-tool-grid">
                    <div class="synapse-field-stack">
                        <label class="synapse-field-label" for="synapse-memory-chat-id">Chat ID</label>
                        <input type="text" id="synapse-memory-chat-id" placeholder="例如 test-chat">
                    </div>
                    <div class="synapse-field-stack">
                        <label class="synapse-field-label" for="synapse-memory-chat-select">快速选择</label>
                        <div class="synapse-inline-row">
                            <select id="synapse-memory-chat-select">
                                <option value="">手动输入</option>
                            </select>
                            <button class="synapse-btn synapse-btn-secondary synapse-inline-btn" id="synapse-memory-use-chat-btn">填入</button>
                        </div>
                    </div>
                </div>

                <div class="synapse-tool-actions">
                    <button class="synapse-btn synapse-btn-primary" id="synapse-memory-load-btn">加载记忆</button>
                    <button class="synapse-btn synapse-btn-secondary" id="synapse-memory-delete-chat-btn">删除整个会话</button>
                </div>

                <div class="synapse-memory-summary" id="synapse-memory-summary">
                    <div class="synapse-empty-state">选择会话后可查看嵌入记录。</div>
                </div>
            </div>

            <div class="synapse-result-section" id="synapse-memory-results">
                <div class="synapse-empty-state">嵌入记录会显示在这里。</div>
            </div>
        </div>
    </div>

    <!-- ====== Settings View ====== -->
    <div class="synapse-view" data-view="settings" style="display:none">
        <div class="synapse-sub-header">
            <button class="synapse-back-btn"><i class="fa-solid fa-arrow-left"></i></button>
            <span>设置</span>
        </div>
        <div class="synapse-body">
            <div class="synapse-runtime-overview">
                <div class="synapse-runtime-item">
                    <span class="synapse-runtime-label">已检测维度</span>
                    <strong class="synapse-runtime-value" id="synapse-detected-dimension">--</strong>
                </div>
            </div>
            ${buildSectionHTML('Embedding 提供商', 'fa-microchip', [
                { key: 'provider.type',    label: '类型',       type: 'select', options: [['api', 'API (远程)'], ['local', 'Local (本地 ONNX)']] },
                { key: 'provider.baseUrl', label: 'API 地址',   type: 'text',   placeholder: 'http://localhost:11434/v1' },
                { key: 'provider.model',   label: '模型',       type: 'model',  placeholder: 'qwen3-embedding-4b', baseUrlKey: 'provider.baseUrl', apiKeyKey: 'provider.apiKey' },
                { key: 'provider.apiKey',  label: 'API Key',    type: 'password', placeholder: '可选' },
            ])}
            ${buildSectionHTML('Rerank 重排序', 'fa-sort', [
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
                { key: 'graph.decayCron',       label: '衰减计划',     type: 'text',   placeholder: '0 0 3 * * *' },
            ])}
            <div class="synapse-section">
                <div class="synapse-section-header">
                    <i class="fa-solid fa-chevron-down"></i>
                    <i class="fa-solid fa-user-shield"></i>
                    管理认证
                </div>
                <div class="synapse-section-content">
                    <div class="synapse-admin-status-row">
                        <span class="synapse-admin-status-label">当前状态</span>
                        <span class="synapse-admin-status-badge" id="synapse-admin-status-badge">未检测</span>
                    </div>
                    <p class="synapse-admin-help" id="synapse-admin-help">用于仪表盘统计、模型代理和密码管理。</p>
                    <div class="synapse-admin-login-row" id="synapse-admin-login-row">
                        <input type="password" id="synapse-admin-login-password" placeholder="输入管理密码">
                        <button class="synapse-btn synapse-btn-secondary" id="synapse-admin-login-btn">登录</button>
                    </div>
                    <div class="synapse-admin-password-grid" id="synapse-admin-password-grid">
                        <input type="password" id="synapse-admin-current-password" placeholder="当前密码">
                        <input type="password" id="synapse-admin-new-password" placeholder="新密码">
                        <input type="password" id="synapse-admin-confirm-password" placeholder="确认新密码">
                    </div>
                    <div class="synapse-admin-actions">
                        <button class="synapse-btn synapse-btn-secondary" id="synapse-admin-logout-btn">退出登录</button>
                        <button class="synapse-btn synapse-btn-secondary" id="synapse-admin-clear-password-btn">移除密码</button>
                        <button class="synapse-btn synapse-btn-primary" id="synapse-admin-save-password-btn">更新密码</button>
                    </div>
                </div>
            </div>
        </div>
        <div class="synapse-footer">
            <button class="synapse-btn synapse-btn-secondary" id="synapse-detect-dimension-btn">检测维度</button>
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
    refreshAdminState({ silent: true });
    refreshDashboard({ silent: true });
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
    if (msg.type === 'connected') {
        return;
    }

    if (msg.type === 'result' && msg.action === 'config' && msg.data) {
        synapseConfig = msg.data;
        populateForm(synapseConfig);
        refreshDashboard({ silent: true });
        if (typeof msg.detectedDimension !== 'undefined') {
            showToast(`维度已更新: ${msg.detectedDimension}`, 'success');
        } else if (Array.isArray(msg.changedFields) && msg.changedFields.length > 0) {
            showToast('配置已同步', 'success');
        }
        return;
    }

    if (msg.action === 'config_changed' || msg.type === 'config_changed') {
        if (msg.config) {
            synapseConfig = msg.config;
            populateForm(synapseConfig);
        } else {
            requestConfig();
        }
        refreshDashboard({ silent: true });
        if (Array.isArray(msg.changedFields) && msg.changedFields.length > 0) {
            showToast(`配置已更新: ${msg.changedFields.join(', ')}`, 'success');
        }
        return;
    }

    if (msg.action === 'pong' || msg.type === 'pong') {
        return;
    }

    if (msg.type === 'error' || msg.error || msg.status === 'error') {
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

async function requestJson(path, options = {}) {
    const { method = 'GET', body, headers = {}, credentials = 'include' } = options;
    const requestHeaders = { ...headers };
    const requestInit = {
        method,
        headers: requestHeaders,
        credentials,
    };

    if (body !== undefined) {
        requestHeaders['Content-Type'] = 'application/json';
        requestInit.body = JSON.stringify(body);
    }

    const response = await fetch(`${getBaseUrl()}${path}`, requestInit);
    const rawText = await response.text();
    const data = rawText ? safeJsonParse(rawText) : {};

    if (!response.ok) {
        const message = extractErrorMessage(data, rawText, response.status);
        const error = new Error(message);
        error.status = response.status;
        error.data = data;
        if (path.startsWith('/api/admin/') && response.status === 401) {
            adminState = { required: true, authenticated: false };
            renderAdminState();
        }
        throw error;
    }

    return data;
}

function safeJsonParse(rawText) {
    try {
        return JSON.parse(rawText);
    } catch (_) {
        return { rawText };
    }
}

function extractErrorMessage(data, rawText, status) {
    if (typeof data === 'object' && data !== null) {
        return data.error || data.message || data.rawText || `HTTP ${status}`;
    }
    return rawText || `HTTP ${status}`;
}

const synapseClient = {
    health: () => requestJson('/api/v1/health'),
    getConfig: () => requestJson('/api/v1/config'),
    updateConfig: (updates) => requestJson('/api/v1/config', { method: 'PATCH', body: updates }),
    detectDimension: () => requestJson('/api/v1/config/detect-dimension', { method: 'POST' }),
    search: (payload) => requestJson('/api/v1/search', { method: 'POST', body: payload }),
    embedText: (text) => requestJson('/api/v1/embed/text', { method: 'POST', body: { text } }),
    embedMessages: (payload) => requestJson('/api/v1/embed', { method: 'POST', body: payload }),
    getGraph: (chatId) => requestJson(`/api/v1/chat/${encodeURIComponent(chatId)}/graph`),
    decayGraph: (chatId) => requestJson(`/api/v1/chat/${encodeURIComponent(chatId)}/graph/decay`, { method: 'POST' }),
    weakenGraphEdge: (chatId, nodeA, nodeB, amount) => requestJson(`/api/v1/chat/${encodeURIComponent(chatId)}/graph/weaken`, {
        method: 'POST',
        body: { nodeA, nodeB, amount },
    }),
    listEmbeddings: (chatId) => requestJson(`/api/v1/chat/${encodeURIComponent(chatId)}/embeddings`),
    deleteEmbedding: (chatId, windowId) => requestJson(`/api/v1/chat/${encodeURIComponent(chatId)}/embedding/${encodeURIComponent(windowId)}`, {
        method: 'DELETE',
    }),
    deleteChat: (chatId) => requestJson(`/api/v1/chat/${encodeURIComponent(chatId)}`, { method: 'DELETE' }),
    checkAdminAuth: () => requestJson('/api/admin/check'),
    loginAdmin: (password) => requestJson('/api/admin/login', { method: 'POST', body: { password } }),
    logoutAdmin: () => requestJson('/api/admin/logout', { method: 'POST', body: {} }),
    updateAdminPassword: (currentPassword, newPassword) => requestJson('/api/admin/password', {
        method: 'POST',
        body: { currentPassword, newPassword },
    }),
    getStats: () => requestJson('/api/admin/stats'),
    fetchModels: (role, baseUrl, apiKey) => requestJson('/api/admin/models', {
        method: 'POST',
        body: { role, baseUrl, apiKey },
    }),
};

async function requestConfig() {
    try {
        synapseConfig = await synapseClient.getConfig();
        populateForm(synapseConfig);
    } catch (e) {
        console.warn('[Synapse] Failed to fetch config via REST', e);
    }
}

async function saveConfig() {
    const panel = document.getElementById('synapse-panel');
    const updates = {};

    panel.querySelectorAll('[data-key]').forEach(el => {
        const key = el.dataset.key;

        if (el.type === 'checkbox') {
            updates[key] = el.checked;
        } else {
            const val = el.value.trim();
            if (val === '') return;

            if (el.type === 'password') {
                if (val.includes('*')) return;
                cacheApiKey(key, val);
            }

            updates[key] = val;
        }
    });

    if (Object.keys(updates).length === 0) {
        showToast('无变更', 'error');
        return;
    }

    try {
        const data = await synapseClient.updateConfig(updates);
        synapseConfig = data.config || synapseConfig;
        populateForm(synapseConfig);
        showToast('配置已保存', 'success');
        refreshDashboard({ silent: true });
    } catch (e) {
        console.error('[Synapse] Failed to save config', e);
        showToast('保存失败: ' + e.message, 'error');
    }
}

function populateForm(config) {
    const panel = document.getElementById('synapse-panel');
    if (!panel) return;

    panel.querySelectorAll('[data-key]').forEach(el => {
        const key = el.dataset.key;
        const value = config[key];
        if (value === undefined || value === null) return;

        if (el.type === 'checkbox') {
            el.checked = value === true || value === 'true';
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

    updateRuntimeOverview(config);
    updateProviderTypeUI(panel);
}

function updateRuntimeOverview(config) {
    const dimensionEl = document.getElementById('synapse-detected-dimension');
    if (dimensionEl) {
        const dimension = config.detectedDimension;
        dimensionEl.textContent = dimension === undefined || dimension === null || dimension === ''
            ? '--'
            : String(dimension);
    }
}

async function refreshAdminState({ silent = false } = {}) {
    try {
        const state = await synapseClient.checkAdminAuth();
        adminState = {
            required: Boolean(state.required),
            authenticated: Boolean(state.authenticated),
        };
    } catch (e) {
        if (!silent) {
            showToast('读取管理认证状态失败: ' + e.message, 'error');
        }
    }

    renderAdminState();
    return adminState;
}

function renderAdminState() {
    const badge = document.getElementById('synapse-admin-status-badge');
    const help = document.getElementById('synapse-admin-help');
    const loginRow = document.getElementById('synapse-admin-login-row');
    const passwordGrid = document.getElementById('synapse-admin-password-grid');
    const logoutBtn = document.getElementById('synapse-admin-logout-btn');
    const clearBtn = document.getElementById('synapse-admin-clear-password-btn');
    const saveBtn = document.getElementById('synapse-admin-save-password-btn');
    const currentPassword = document.getElementById('synapse-admin-current-password');

    if (!badge || !help || !loginRow || !passwordGrid || !logoutBtn || !clearBtn || !saveBtn || !currentPassword) {
        return;
    }

    let label = '未启用';
    let className = 'synapse-admin-status-badge ok';
    if (adminState.required && adminState.authenticated) {
        label = '已登录';
    } else if (adminState.required) {
        label = '需要登录';
        className = 'synapse-admin-status-badge warn';
    }

    badge.className = className;
    badge.textContent = label;

    if (!adminState.required) {
        help.textContent = '当前未启用管理密码，你可以直接设置或清除密码。';
        loginRow.classList.add('synapse-hidden');
        passwordGrid.classList.remove('synapse-hidden');
        logoutBtn.classList.add('synapse-hidden');
        clearBtn.classList.remove('synapse-hidden');
        saveBtn.classList.remove('synapse-hidden');
        currentPassword.placeholder = '当前密码（可留空）';
        return;
    }

    if (adminState.authenticated) {
        help.textContent = '管理接口已解锁，可以读取统计信息并修改管理密码。';
        loginRow.classList.add('synapse-hidden');
        passwordGrid.classList.remove('synapse-hidden');
        logoutBtn.classList.remove('synapse-hidden');
        clearBtn.classList.remove('synapse-hidden');
        saveBtn.classList.remove('synapse-hidden');
        currentPassword.placeholder = '当前密码';
        return;
    }

    help.textContent = '管理接口受密码保护，请先登录后再使用统计和密码管理功能。';
    loginRow.classList.remove('synapse-hidden');
    passwordGrid.classList.add('synapse-hidden');
    logoutBtn.classList.add('synapse-hidden');
    clearBtn.classList.add('synapse-hidden');
    saveBtn.classList.add('synapse-hidden');
}

async function adminLogin() {
    const input = document.getElementById('synapse-admin-login-password');
    const password = input?.value?.trim();
    if (!password) {
        showToast('请输入管理密码', 'error');
        return;
    }

    try {
        await synapseClient.loginAdmin(password);
        if (input) input.value = '';
        await refreshAdminState({ silent: true });
        showToast('管理接口已登录', 'success');
        refreshDashboard({ silent: true });
    } catch (e) {
        showToast('登录失败: ' + e.message, 'error');
    }
}

async function adminLogout() {
    try {
        await synapseClient.logoutAdmin();
    } catch (e) {
        console.warn('[Synapse] Admin logout failed', e);
    }

    adminState = { required: true, authenticated: false };
    dashboardStats = null;
    renderAdminState();
    renderDashboard(null, { locked: true, reason: '已退出管理登录' });
    showToast('已退出管理登录', 'success');
}

async function saveAdminPassword() {
    const currentPassword = document.getElementById('synapse-admin-current-password')?.value || '';
    const newPassword = document.getElementById('synapse-admin-new-password')?.value || '';
    const confirmPassword = document.getElementById('synapse-admin-confirm-password')?.value || '';

    if (newPassword !== confirmPassword) {
        showToast('两次新密码不一致', 'error');
        return;
    }

    try {
        await synapseClient.updateAdminPassword(currentPassword, newPassword);
        clearAdminPasswordInputs();
        await refreshAdminState({ silent: true });
        showToast('管理密码已更新', 'success');
    } catch (e) {
        showToast('更新密码失败: ' + e.message, 'error');
    }
}

async function clearAdminPassword() {
    const currentPassword = document.getElementById('synapse-admin-current-password')?.value || '';

    try {
        await synapseClient.updateAdminPassword(currentPassword, '');
        clearAdminPasswordInputs();
        await refreshAdminState({ silent: true });
        showToast('管理密码已移除', 'success');
    } catch (e) {
        showToast('移除密码失败: ' + e.message, 'error');
    }
}

function clearAdminPasswordInputs() {
    ['synapse-admin-current-password', 'synapse-admin-new-password', 'synapse-admin-confirm-password'].forEach(id => {
        const input = document.getElementById(id);
        if (input) input.value = '';
    });
}

async function refreshDashboard({ silent = false } = {}) {
    const view = document.querySelector('.synapse-view[data-view="dashboard"]');
    if (!view) return;

    try {
        const [health] = await Promise.all([
            synapseClient.health(),
            refreshAdminState({ silent: true }),
        ]);

        if (adminState.required && !adminState.authenticated) {
            renderDashboard(null, { locked: true });
            return;
        }

        dashboardStats = await synapseClient.getStats();
        renderDashboard({
            status: health.status,
            stats: dashboardStats,
        });
    } catch (e) {
        if (e.status === 401) {
            adminState = { required: true, authenticated: false };
            renderAdminState();
            renderDashboard(null, { locked: true });
            return;
        }

        if (!silent) {
            showToast('读取仪表盘失败: ' + e.message, 'error');
        }
    }
}

function renderDashboard(data, options = {}) {
    const lockCard = document.getElementById('synapse-dashboard-lock');
    const content = document.getElementById('synapse-dashboard-content');
    const lockText = document.getElementById('synapse-dashboard-lock-text');

    if (!lockCard || !content || !lockText) return;

    if (options.locked) {
        dashboardStats = null;
        lockCard.classList.remove('synapse-hidden');
        content.classList.add('synapse-hidden');
        lockText.textContent = options.reason || '管理接口需要登录后才能读取统计信息。';
        return;
    }

    lockCard.classList.add('synapse-hidden');
    content.classList.remove('synapse-hidden');

    const stats = data?.stats || {};
    dashboardStats = stats;
    document.getElementById('synapse-dashboard-status').textContent = data?.status || connectionState;
    document.getElementById('synapse-dashboard-dimension').textContent = stats.dimension ?? synapseConfig.detectedDimension ?? '--';
    document.getElementById('synapse-dashboard-total-chats').textContent = stats.totalChats ?? 0;
    document.getElementById('synapse-dashboard-total-embeddings').textContent = stats.totalEmbeddings ?? 0;

    renderProviderInfo('synapse-provider-info', stats.provider);
    renderProviderInfo('synapse-rerank-info', stats.rerank);
    renderChatTable(stats.chats || []);
}

function renderProviderInfo(containerId, info) {
    const container = document.getElementById(containerId);
    if (!container) return;

    if (!info) {
        container.innerHTML = '<div class="synapse-provider-empty">暂无数据</div>';
        return;
    }

    const statusText = info.configured ? '已配置' : '未配置';
    const statusClass = info.configured ? 'connected' : 'disconnected';
    container.innerHTML = `
        <div class="synapse-provider-row">
            <span class="synapse-provider-label">状态</span>
            <span class="synapse-provider-badge ${statusClass}">${statusText}</span>
        </div>
        <div class="synapse-provider-row">
            <span class="synapse-provider-label">类型</span>
            <span class="synapse-provider-value">${escapeHtml(info.type || '--')}</span>
        </div>
        <div class="synapse-provider-row">
            <span class="synapse-provider-label">模型</span>
            <span class="synapse-provider-value">${escapeHtml(info.model || '--')}</span>
        </div>
        <div class="synapse-provider-row">
            <span class="synapse-provider-label">地址</span>
            <span class="synapse-provider-value">${escapeHtml(info.baseUrl || '--')}</span>
        </div>
    `;
}

function renderChatTable(chats) {
    const tableBody = document.getElementById('synapse-dashboard-chat-table');
    if (!tableBody) return;

    if (!Array.isArray(chats) || chats.length === 0) {
        tableBody.innerHTML = '<tr><td colspan="3" class="synapse-chat-empty">暂无数据</td></tr>';
        return;
    }

    tableBody.innerHTML = chats.map(chat => `
        <tr>
            <td><code>${escapeHtml(chat.chatId || '--')}</code></td>
            <td>${chat.embeddingCount ?? 0}</td>
            <td>${chat.graphEdgeCount ?? 0}</td>
        </tr>
    `).join('');
}

function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text ?? '';
    return div.innerHTML;
}

function escapeAttr(text) {
    return String(text ?? '')
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

async function refreshChatOptions({ silent = true } = {}) {
    const searchSelect = document.getElementById('synapse-search-chat-select');
    const embedSelect = document.getElementById('synapse-embed-chat-select');
    const graphSelect = document.getElementById('synapse-graph-chat-select');
    const memorySelect = document.getElementById('synapse-memory-chat-select');

    if (!searchSelect && !embedSelect && !graphSelect && !memorySelect) return;

    try {
        let chats = [];
        if (dashboardStats && Array.isArray(dashboardStats.chats)) {
            chats = dashboardStats.chats;
        } else {
            const stats = await synapseClient.getStats();
            chats = stats.chats || [];
        }

        fillChatSelect(searchSelect, chats);
        fillChatSelect(embedSelect, chats);
        fillChatSelect(graphSelect, chats);
        fillChatSelect(memorySelect, chats);
    } catch (e) {
        fillChatSelect(searchSelect, []);
        fillChatSelect(embedSelect, []);
        fillChatSelect(graphSelect, []);
        fillChatSelect(memorySelect, []);
        if (!silent && !(e.status === 401)) {
            showToast('读取会话列表失败: ' + e.message, 'error');
        }
    }
}

function fillChatSelect(select, chats) {
    if (!select) return;

    const currentValue = select.value;
    const options = ['<option value="">手动输入</option>'];
    chats.forEach(chat => {
        const label = chat.embeddingCount !== undefined
            ? `${chat.chatId} (${chat.embeddingCount})`
            : chat.chatId;
        options.push(`<option value="${escapeAttr(chat.chatId)}">${escapeHtml(label)}</option>`);
    });

    select.innerHTML = options.join('');
    if (currentValue) {
        select.value = currentValue;
    }
}

function applySelectedChat(selectId, inputId) {
    const select = document.getElementById(selectId);
    const input = document.getElementById(inputId);
    if (!select || !input) return;
    if (select.value) {
        input.value = select.value;
    }
}

function initEmbedView() {
    if (embedViewInitialized) return;

    addEmbedMessageRow('user', '');
    addEmbedMessageRow('assistant', '');
    embedViewInitialized = true;
}

function addEmbedMessageRow(role = 'user', content = '') {
    const container = document.getElementById('synapse-embed-message-list');
    if (!container) return;

    const row = document.createElement('div');
    row.className = 'synapse-message-row';
    row.dataset.messageId = `msg-${++embedMessageCounter}`;
    row.innerHTML = `
        <select class="synapse-message-role">
            <option value="user"${role === 'user' ? ' selected' : ''}>user</option>
            <option value="assistant"${role === 'assistant' ? ' selected' : ''}>assistant</option>
            <option value="system"${role === 'system' ? ' selected' : ''}>system</option>
        </select>
        <textarea class="synapse-message-content" rows="1" placeholder="输入消息内容">${escapeHtml(content)}</textarea>
        <button type="button" class="synapse-message-remove" title="删除消息">
            <i class="fa-solid fa-trash"></i>
        </button>
    `;

    row.querySelector('.synapse-message-remove').addEventListener('click', () => row.remove());
    initAutoGrowTextarea(row.querySelector('.synapse-message-content'));
    container.appendChild(row);
}

async function runSearchTest() {
    const button = document.getElementById('synapse-search-run-btn');
    const chatId = document.getElementById('synapse-search-chat-id')?.value.trim();
    const query = document.getElementById('synapse-search-query')?.value.trim();
    const topK = Number.parseInt(document.getElementById('synapse-search-topk')?.value || '5', 10);
    const nearbyCount = Number.parseInt(document.getElementById('synapse-search-nearby')?.value || '0', 10);
    const useGraph = Boolean(document.getElementById('synapse-search-use-graph')?.checked);
    const useRerank = Boolean(document.getElementById('synapse-search-use-rerank')?.checked);

    if (!chatId) {
        showToast('请先填写 Chat ID', 'error');
        return;
    }
    if (!query) {
        showToast('请输入查询文本', 'error');
        return;
    }

    setButtonLoading(button, true, '搜索中');
    try {
        const results = await synapseClient.search({
            chatId,
            query,
            topK: Number.isFinite(topK) && topK > 0 ? topK : 5,
            nearbyCount: Number.isFinite(nearbyCount) && nearbyCount >= 0 ? nearbyCount : 0,
            useGraph,
            useRerank,
        });
        renderSearchResults(results);
    } catch (e) {
        console.error('[Synapse] Search failed', e);
        showToast('搜索失败: ' + e.message, 'error');
    } finally {
        setButtonLoading(button, false, '开始搜索');
    }
}

function renderSearchResults(results) {
    const container = document.getElementById('synapse-search-results');
    if (!container) return;

    if (!Array.isArray(results) || results.length === 0) {
        container.innerHTML = '<div class="synapse-empty-state">没有找到匹配结果。</div>';
        return;
    }

    container.innerHTML = results.map(result => `
        <article class="synapse-result-card">
            <div class="synapse-result-header">
                <span class="synapse-result-score">${typeof result.score === 'number' ? result.score.toFixed(4) : '--'}</span>
                <span class="synapse-result-badge ${escapeHtml(result.matchType || 'vector')}">${escapeHtml(result.matchType || 'vector')}</span>
                <span class="synapse-result-meta">${escapeHtml(result.windowId || '--')}</span>
            </div>
            <div class="synapse-result-content">${escapeHtml(result.content || '')}</div>
            <div class="synapse-result-meta-line">
                Message IDs: ${escapeHtml((result.messageIds || []).join(', ') || '--')}
                <span>Index: ${result.messageIndex ?? '--'}</span>
            </div>
        </article>
    `).join('');
}

async function runEmbedTextTest() {
    const button = document.getElementById('synapse-embed-text-run-btn');
    const text = document.getElementById('synapse-embed-text-input')?.value.trim();
    const resultBox = document.getElementById('synapse-embed-text-result');

    if (!text) {
        showToast('请输入测试文本', 'error');
        return;
    }

    setButtonLoading(button, true, '处理中');
    try {
        const result = await synapseClient.embedText(text);
        renderEmbedTextResult(result);
    } catch (e) {
        console.error('[Synapse] Embed text failed', e);
        if (resultBox) {
            resultBox.innerHTML = `<div class="synapse-empty-state synapse-error-state">${escapeHtml(e.message)}</div>`;
        }
        showToast('文本向量化失败: ' + e.message, 'error');
    } finally {
        setButtonLoading(button, false, '向量化文本');
    }
}

function renderEmbedTextResult(result) {
    const container = document.getElementById('synapse-embed-text-result');
    if (!container) return;

    const vector = Array.isArray(result.vector) ? result.vector : [];
    const preview = vector.slice(0, 20).map(value => Number(value).toFixed(6)).join(', ');

    container.innerHTML = `
        <article class="synapse-result-card">
            <div class="synapse-result-header">
                <span class="synapse-result-badge vector">vector</span>
                <span class="synapse-result-meta">${vector.length || result.dimensions || 0} 维</span>
            </div>
            <div class="synapse-result-content">${escapeHtml(result.text || '')}</div>
            <pre class="synapse-vector-preview">[${escapeHtml(preview)}${vector.length > 20 ? ', ...' : ''}]</pre>
        </article>
    `;
}

async function runEmbedMessagesTest() {
    const button = document.getElementById('synapse-embed-run-btn');
    const chatId = document.getElementById('synapse-embed-chat-id')?.value.trim();
    const useSlidingWindow = Boolean(document.getElementById('synapse-embed-use-sliding-window')?.checked);
    const windowSize = Number.parseInt(document.getElementById('synapse-embed-window-size')?.value || '2', 10);
    const rows = Array.from(document.querySelectorAll('.synapse-message-row'));

    if (!chatId) {
        showToast('请先填写 Chat ID', 'error');
        return;
    }

    const messages = rows
        .map((row, index) => {
            const role = row.querySelector('.synapse-message-role')?.value || 'user';
            const content = row.querySelector('.synapse-message-content')?.value.trim() || '';
            if (!content) return null;
            return {
                id: `msg-${index + 1}`,
                role,
                content,
                timestamp: Date.now() + index,
            };
        })
        .filter(Boolean);

    if (messages.length === 0) {
        showToast('请至少填写一条消息', 'error');
        return;
    }

    setButtonLoading(button, true, '处理中');
    try {
        const results = await synapseClient.embedMessages({
            chatId,
            messages,
            useSlidingWindow,
            windowSize: Number.isFinite(windowSize) && windowSize > 0 ? windowSize : 2,
        });
        renderEmbedMessageResults(results);
        refreshDashboard({ silent: true });
        refreshChatOptions({ silent: true });
    } catch (e) {
        console.error('[Synapse] Embed messages failed', e);
        showToast('消息向量化失败: ' + e.message, 'error');
    } finally {
        setButtonLoading(button, false, '向量化消息');
    }
}

function renderEmbedMessageResults(results) {
    const container = document.getElementById('synapse-embed-results');
    if (!container) return;

    if (!Array.isArray(results) || results.length === 0) {
        container.innerHTML = '<div class="synapse-empty-state">没有返回向量结果。</div>';
        return;
    }

    container.innerHTML = results.map(result => {
        const vector = Array.isArray(result.vector) ? result.vector : [];
        const preview = vector.slice(0, 12).map(value => Number(value).toFixed(4)).join(', ');
        return `
            <article class="synapse-result-card">
                <div class="synapse-result-header">
                    <span class="synapse-result-badge vector">${escapeHtml(result.windowId || '--')}</span>
                    <span class="synapse-result-meta">${vector.length} 维</span>
                </div>
                <div class="synapse-result-content">${escapeHtml(result.content || '')}</div>
                <div class="synapse-result-meta-line">
                    Message IDs: ${escapeHtml((result.messageIds || []).join(', ') || '--')}
                    <span>Index: ${result.messageIndex ?? '--'}</span>
                </div>
                <pre class="synapse-vector-preview">[${escapeHtml(preview)}${vector.length > 12 ? ', ...' : ''}]</pre>
            </article>
        `;
    }).join('');
}

function setButtonLoading(button, loading, loadingText) {
    if (!button) return;

    if (!button.dataset.defaultText) {
        button.dataset.defaultText = button.textContent;
    }

    button.disabled = loading;
    button.textContent = loading ? loadingText : button.dataset.defaultText;
}

async function loadGraphData() {
    const button = document.getElementById('synapse-graph-load-btn');
    const chatId = document.getElementById('synapse-graph-chat-id')?.value.trim() || currentGraphChatId;

    if (!chatId) {
        showToast('请先填写 Chat ID', 'error');
        return;
    }

    setButtonLoading(button, true, '加载中');
    try {
        const data = await synapseClient.getGraph(chatId);
        currentGraphChatId = chatId;
        renderGraphData(chatId, data.edges || []);
    } catch (e) {
        console.error('[Synapse] Load graph failed', e);
        showToast('加载图谱失败: ' + e.message, 'error');
    } finally {
        setButtonLoading(button, false, '加载图谱');
    }
}

function renderGraphData(chatId, edges) {
    const summary = document.getElementById('synapse-graph-summary');
    const results = document.getElementById('synapse-graph-results');
    if (!summary || !results) return;

    summary.innerHTML = `
        <div class="synapse-summary-badge">
            <span>当前会话</span>
            <strong>${escapeHtml(chatId)}</strong>
        </div>
        <div class="synapse-summary-badge">
            <span>边数量</span>
            <strong>${edges.length}</strong>
        </div>
    `;

    if (!edges.length) {
        results.innerHTML = '<div class="synapse-empty-state">当前会话还没有图谱边。</div>';
        return;
    }

    results.innerHTML = edges
        .slice()
        .sort((a, b) => (b.weight ?? 0) - (a.weight ?? 0))
        .map(edge => `
            <article class="synapse-result-card">
                <div class="synapse-result-header">
                    <span class="synapse-result-badge graph">graph</span>
                    <span class="synapse-result-score">${typeof edge.weight === 'number' ? edge.weight.toFixed(4) : '--'}</span>
                </div>
                <div class="synapse-graph-edge-line"><strong>A:</strong> <code>${escapeHtml(edge.nodeA || '--')}</code></div>
                <div class="synapse-graph-edge-line"><strong>B:</strong> <code>${escapeHtml(edge.nodeB || '--')}</code></div>
                <div class="synapse-tool-actions">
                    <button
                        class="synapse-btn synapse-btn-secondary"
                        data-graph-node-a="${escapeAttr(edge.nodeA || '')}"
                        data-graph-node-b="${escapeAttr(edge.nodeB || '')}"
                    >削弱这条边</button>
                </div>
            </article>
        `).join('');

    results.querySelectorAll('[data-graph-node-a]').forEach(button => {
        button.addEventListener('click', () => weakenGraphEdge(
            button.dataset.graphNodeA,
            button.dataset.graphNodeB,
            Number.parseFloat(document.getElementById('synapse-graph-weaken-amount')?.value || '1') || 1,
            button,
        ));
    });
}

async function decayGraphData() {
    const button = document.getElementById('synapse-graph-decay-btn');
    const chatId = document.getElementById('synapse-graph-chat-id')?.value.trim() || currentGraphChatId;

    if (!chatId) {
        showToast('请先填写 Chat ID', 'error');
        return;
    }

    setButtonLoading(button, true, '处理中');
    try {
        await synapseClient.decayGraph(chatId);
        showToast('图谱衰减已执行', 'success');
        currentGraphChatId = chatId;
        await loadGraphData();
    } catch (e) {
        console.error('[Synapse] Decay graph failed', e);
        showToast('图谱衰减失败: ' + e.message, 'error');
    } finally {
        setButtonLoading(button, false, '执行衰减');
    }
}

async function weakenGraphEdge(nodeA, nodeB, amount, triggerButton) {
    const chatId = document.getElementById('synapse-graph-chat-id')?.value.trim() || currentGraphChatId;
    if (!chatId) {
        showToast('请先填写 Chat ID', 'error');
        return;
    }

    setButtonLoading(triggerButton, true, '处理中');
    try {
        await synapseClient.weakenGraphEdge(chatId, nodeA, nodeB, amount);
        showToast('图谱边已削弱', 'success');
        await loadGraphData();
    } catch (e) {
        console.error('[Synapse] Weaken graph edge failed', e);
        showToast('削弱图谱边失败: ' + e.message, 'error');
    } finally {
        setButtonLoading(triggerButton, false, '削弱这条边');
    }
}

async function loadMemoryData() {
    const button = document.getElementById('synapse-memory-load-btn');
    const chatId = document.getElementById('synapse-memory-chat-id')?.value.trim() || currentMemoryChatId;

    if (!chatId) {
        showToast('请先填写 Chat ID', 'error');
        return;
    }

    setButtonLoading(button, true, '加载中');
    try {
        const data = await synapseClient.listEmbeddings(chatId);
        currentMemoryChatId = chatId;
        renderMemoryData(chatId, data.embeddings || []);
    } catch (e) {
        console.error('[Synapse] Load embeddings failed', e);
        showToast('加载记忆失败: ' + e.message, 'error');
    } finally {
        setButtonLoading(button, false, '加载记忆');
    }
}

function renderMemoryData(chatId, embeddings) {
    const summary = document.getElementById('synapse-memory-summary');
    const results = document.getElementById('synapse-memory-results');
    if (!summary || !results) return;

    summary.innerHTML = `
        <div class="synapse-summary-badge">
            <span>当前会话</span>
            <strong>${escapeHtml(chatId)}</strong>
        </div>
        <div class="synapse-summary-badge">
            <span>嵌入数量</span>
            <strong>${embeddings.length}</strong>
        </div>
    `;

    if (!embeddings.length) {
        results.innerHTML = '<div class="synapse-empty-state">当前会话没有嵌入记录。</div>';
        return;
    }

    results.innerHTML = embeddings.map(item => `
        <article class="synapse-result-card">
            <div class="synapse-result-header">
                <span class="synapse-result-badge vector">${escapeHtml(item.windowId || '--')}</span>
                <span class="synapse-result-meta">Index: ${item.messageIndex ?? '--'}</span>
            </div>
            <div class="synapse-result-content">${escapeHtml(item.content || '')}</div>
            <div class="synapse-result-meta-line">
                <span>Message IDs: ${escapeHtml(item.messageIds || '--')}</span>
                <span>Created: ${escapeHtml(item.createdAt || '--')}</span>
            </div>
            <div class="synapse-tool-actions">
                <button
                    class="synapse-btn synapse-btn-secondary"
                    data-window-id="${escapeAttr(item.windowId || '')}"
                >删除这条记忆</button>
            </div>
        </article>
    `).join('');

    results.querySelectorAll('[data-window-id]').forEach(button => {
        button.addEventListener('click', () => deleteEmbedding(button.dataset.windowId, button));
    });
}

async function deleteEmbedding(windowId, triggerButton) {
    const chatId = document.getElementById('synapse-memory-chat-id')?.value.trim() || currentMemoryChatId;
    if (!chatId || !windowId) {
        showToast('缺少 chatId 或 windowId', 'error');
        return;
    }

    if (!window.confirm(`确认删除记忆 ${windowId} 吗？`)) {
        return;
    }

    setButtonLoading(triggerButton, true, '删除中');
    try {
        await synapseClient.deleteEmbedding(chatId, windowId);
        showToast('记忆已删除', 'success');
        refreshDashboard({ silent: true });
        refreshChatOptions({ silent: true });
        await loadMemoryData();
    } catch (e) {
        console.error('[Synapse] Delete embedding failed', e);
        showToast('删除记忆失败: ' + e.message, 'error');
    } finally {
        setButtonLoading(triggerButton, false, '删除这条记忆');
    }
}

async function deleteMemoryChat() {
    const button = document.getElementById('synapse-memory-delete-chat-btn');
    const chatId = document.getElementById('synapse-memory-chat-id')?.value.trim() || currentMemoryChatId;

    if (!chatId) {
        showToast('请先填写 Chat ID', 'error');
        return;
    }

    if (!window.confirm(`确认删除整个会话 ${chatId} 的所有记忆吗？`)) {
        return;
    }

    setButtonLoading(button, true, '删除中');
    try {
        await synapseClient.deleteChat(chatId);
        currentMemoryChatId = '';
        showToast('整个会话已删除', 'success');
        refreshDashboard({ silent: true });
        refreshChatOptions({ silent: true });
        renderMemoryData(chatId, []);
    } catch (e) {
        console.error('[Synapse] Delete chat failed', e);
        showToast('删除会话失败: ' + e.message, 'error');
    } finally {
        setButtonLoading(button, false, '删除整个会话');
    }
}

function initAutoGrowTextarea(textarea) {
    if (!textarea || textarea.dataset.autogrow === 'true') return;

    const resize = () => {
        textarea.style.height = 'auto';
        textarea.style.height = `${textarea.scrollHeight}px`;
    };

    textarea.dataset.autogrow = 'true';
    textarea.addEventListener('input', resize);
    resize();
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
    const role       = targetKey.startsWith('rerank.') ? 'rerank' : 'provider';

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
        const models = await fetchModelsViaSynapse(role, baseUrl, apiKey)
            .catch(async (error) => {
                console.warn('[Synapse] Falling back to direct /models request', error);
                return fetchModelsDirect(baseUrl, apiKey);
            });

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

async function fetchModelsViaSynapse(role, baseUrl, apiKey) {
    const data = await synapseClient.fetchModels(role, baseUrl, apiKey);
    if (data.error) {
        throw new Error(data.error);
    }

    return normalizeModelList(data.models || []);
}

async function fetchModelsDirect(baseUrl, apiKey) {
    const headers = {};
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const resp = await fetch(baseUrl.replace(/\/+$/, '') + '/models', { headers });
    if (!resp.ok) {
        const text = await resp.text();
        throw new Error(text || `HTTP ${resp.status}`);
    }

    const data = await resp.json();
    return normalizeModelList(data.data || data.models || []);
}

function normalizeModelList(models) {
    return models
        .map(model => model?.id || model?.name || model)
        .filter(Boolean)
        .sort();
}

async function detectDimension() {
    const detectBtn = document.getElementById('synapse-detect-dimension-btn');
    if (detectBtn) detectBtn.disabled = true;

    try {
        const data = await synapseClient.detectDimension();
        synapseConfig = data.config || synapseConfig;
        populateForm(synapseConfig);
        refreshDashboard({ silent: true });
        showToast(`维度已检测: ${data.detectedDimension ?? '--'}`, 'success');
    } catch (e) {
        console.error('[Synapse] Failed to detect dimension', e);
        showToast('检测维度失败: ' + e.message, 'error');
    } finally {
        if (detectBtn) detectBtn.disabled = false;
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

    const dashboardStatus = document.getElementById('synapse-dashboard-status');
    if (dashboardStatus && !dashboardStats) {
        const map = { connected: 'ok', disconnected: 'offline', connecting: 'connecting' };
        dashboardStatus.textContent = map[state] || state;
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
