import {
  advanceAuthGen,
  applyFetchedBoard,
  applyReplyBoard,
  beginBoardFetch,
  createBoardSyncState,
  flushPendingBoard,
  formatReplyFeedback,
  isCurrentAuthGen,
  shouldKeepDraft,
} from './board-state.js';

const AUTO_REFRESH_MS = 15_000;
const AUTH_STORAGE_KEY = 'hct_web_auth';

const TABS = [
  { id: 'priority', label: '優先一覧' },
  { id: 'human', label: '質問・確認' },
  { id: 'dependencies', label: '依存' },
  { id: 'tree', label: 'ツリー' },
];

const SOURCE_STATUS_TEXT = {
  ok: '正常',
  stale: '古い状態',
  error: '取得失敗',
};

const state = {
  authenticated: false,
  apiToken: null,
  csrfToken: null,
  sync: createBoardSyncState(),
  sourceFilter: 'all',
  tab: 'priority',
  selectedKey: null,
  drafts: new Map(),
  pendingConfirm: null,
  feedback: null,
  submitting: false,
  isComposing: false,
  timer: null,
};

const $ = id => document.getElementById(id);

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'className') node.className = value;
    else if (key === 'text') node.textContent = String(value);
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
    else node.setAttribute(key, String(value));
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child === null || child === undefined || child === false) continue;
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function formatTime(iso) {
  if (!iso) return '不明';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '不明';
  return date.toLocaleString('ja-JP', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatAge(iso) {
  if (!iso) return '';
  const diffMs = Date.now() - Date.parse(iso);
  if (!Number.isFinite(diffMs) || diffMs < 0) return '';
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) return 'たった今';
  if (minutes < 60) return `${minutes}分前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}時間前`;
  return `${Math.floor(hours / 24)}日前`;
}

function categoryBadgeClass(item) {
  if (item.tier === 0) return 'badge badge-urgent';
  if (item.tier === 1) return 'badge badge-resumable';
  if (item.tier === 5) return 'badge badge-ok';
  if (item.tier === 2) return 'badge badge-warn';
  return 'badge badge-neutral';
}

function randomKey() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function isEditingDetailForm() {
  if (state.isComposing || state.pendingConfirm || state.submitting) return true;
  const active = document.activeElement;
  if (!active) return false;
  const detail = $('detail-body');
  if (!detail || !detail.contains(active)) return false;
  return active.tagName === 'TEXTAREA' || active.tagName === 'INPUT';
}

function saveAuth(apiToken, csrfToken) {
  state.apiToken = apiToken;
  state.csrfToken = csrfToken;
  try {
    sessionStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify({ apiToken, csrfToken }));
  } catch {}
}

function loadStoredAuth() {
  try {
    const raw = sessionStorage.getItem(AUTH_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (typeof parsed?.apiToken === 'string' && typeof parsed?.csrfToken === 'string') {
      return parsed;
    }
  } catch {}
  return null;
}

function clearStoredAuth() {
  state.apiToken = null;
  state.csrfToken = null;
  try {
    sessionStorage.removeItem(AUTH_STORAGE_KEY);
  } catch {}
}

async function apiGet(path) {
  const headers = {};
  if (state.apiToken) headers['X-HCT-Session'] = state.apiToken;
  const response = await fetch(path, { credentials: 'same-origin', headers });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, ok: response.ok, data };
}

async function apiPost(path, payload, requireSession = true) {
  const headers = { 'Content-Type': 'application/json' };
  if (requireSession && state.apiToken) headers['X-HCT-Session'] = state.apiToken;
  if (requireSession && state.csrfToken) headers['X-HCT-CSRF'] = state.csrfToken;
  const response = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers,
    body: JSON.stringify(payload),
  });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, ok: response.ok, data };
}

function showLogin(demo, errorMessage = '') {
  state.authenticated = false;
  clearStoredAuth();
  advanceAuthGen(state.sync);
  if (state.timer) {
    clearInterval(state.timer);
    state.timer = null;
  }
  $('app-view').hidden = true;
  $('login-view').hidden = false;
  const badge = $('login-mode-badge');
  badge.textContent = demo ? 'デモ環境（架空）' : 'ローカル限定';
  badge.className = demo ? 'badge badge-demo' : 'badge badge-neutral';
  const errorEl = $('login-error');
  if (errorMessage) {
    errorEl.textContent = errorMessage;
    errorEl.hidden = false;
  } else {
    errorEl.hidden = true;
  }
  $('token-input').focus();
}

function filteredItems() {
  if (!state.sync.board) return [];
  return state.sync.board.items.filter(item => {
    if (state.sourceFilter !== 'all' && item.sourceId !== state.sourceFilter) return false;
    if (state.tab === 'human') return item.tier === 0 || item.wait?.category === 'human';
    return true;
  });
}

function filteredDependencies() {
  if (!state.sync.board) return [];
  return state.sync.board.dependencies
    .filter(edge => state.sourceFilter === 'all' || edge.sourceId === state.sourceFilter)
    .map((edge, index) => ({
      key: `dep:${edge.sourceId}:${edge.wait ?? index}:${edge.from.address ?? edge.from.name}:${edge.to.address ?? edge.to.name}`,
      edge,
    }));
}

function flattenTreeEntries() {
  if (!state.sync.board) return [];
  const entries = [];
  for (const group of state.sync.board.nodes) {
    if (state.sourceFilter !== 'all' && group.sourceId !== state.sourceFilter) continue;
    const walk = (nodes, depth) => {
      for (const node of nodes) {
        entries.push({
          key: `node:${group.sourceId}:${node.address}`,
          sourceId: group.sourceId,
          sourceLabel: group.sourceLabel,
          sourceStatus: group.status,
          depth,
          node,
        });
        if (Array.isArray(node.children) && node.children.length > 0) {
          walk(node.children, depth + 1);
        }
      }
    };
    walk(group.roots, 0);
  }
  return entries;
}

function currentEntries() {
  if (state.tab === 'dependencies') return filteredDependencies();
  if (state.tab === 'tree') return flattenTreeEntries();
  return filteredItems();
}

function ensureSelection(entries) {
  if (entries.length === 0) {
    state.selectedKey = null;
    return null;
  }
  const existing = entries.find(entry => entry.key === state.selectedKey);
  if (existing) return existing;
  state.selectedKey = entries[0].key;
  return entries[0];
}

function getDraft(key, item) {
  if (!state.drafts.has(key)) {
    const defaultAction = item.wait?.kind === 'review' ? 'approved' : 'answered';
    state.drafts.set(key, {
      action: defaultAction,
      optionIndex: item.wait?.options?.length > 0 ? 0 : null,
      note: '',
    });
  }
  return state.drafts.get(key);
}

function renderTopbar() {
  const { board } = state.sync;
  const modeBadge = $('mode-badge');
  modeBadge.textContent = board.demo ? 'デモ（架空 2 環境）' : '実環境';
  modeBadge.className = board.demo ? 'badge badge-demo' : 'badge badge-neutral';

  const replyBadge = $('reply-mode-badge');
  replyBadge.textContent = board.demo ? '模擬回答のみ' : board.allowReplies ? 'ローカル回答有効' : '読み取り専用';
  replyBadge.className = board.demo ? 'badge badge-demo' : board.allowReplies ? 'badge badge-warn' : 'badge badge-neutral';

  const strip = $('summary-strip');
  strip.replaceChildren(
    el('span', { className: `summary-metric${board.summary.user > 0 ? ' is-urgent' : ''}` }, [
      'あなたの番 ',
      el('strong', { text: board.summary.user }),
    ]),
    el('span', { className: 'summary-metric' }, [
      '質問・確認 ',
      el('strong', { text: board.summary.questions }),
    ]),
    el('span', { className: 'summary-metric' }, [
      '再開できる ',
      el('strong', { text: board.summary.resumable }),
    ]),
    el('span', { className: 'summary-metric' }, [
      '稼働中 ',
      el('strong', { text: board.summary.working }),
    ]),
  );

  $('updated-at').textContent = `最終更新: ${formatTime(board.generatedAt)}`;
}

function renderToolbar() {
  const { board } = state.sync;
  const filterWrap = $('source-filters');
  const buttons = [
    el('button', {
      type: 'button',
      className: `chip${state.sourceFilter === 'all' ? ' is-active' : ''}`,
      onClick: () => {
        state.sourceFilter = 'all';
        state.pendingConfirm = null;
        render();
      },
    }, [`全環境 (${board.sources.length})`]),
  ];

  for (const source of board.sources) {
    const userCount = source.summary ? source.summary.user : 0;
    const dotClass = source.status === 'ok' ? 'dot dot-ok' : source.status === 'stale' ? 'dot dot-stale' : 'dot dot-error';
    buttons.push(el('button', {
      type: 'button',
      className: `chip${state.sourceFilter === source.id ? ' is-active' : ''}`,
      title: `${source.label}（${SOURCE_STATUS_TEXT[source.status] ?? source.status}）`,
      onClick: () => {
        state.sourceFilter = source.id;
        state.pendingConfirm = null;
        render();
      },
    }, [
      el('span', { className: dotClass }),
      source.label,
      source.status === 'ok' ? ` (${userCount})` : ` [${SOURCE_STATUS_TEXT[source.status]}]`,
    ]));
  }
  filterWrap.replaceChildren(...buttons);

  const tabWrap = $('view-tabs');
  tabWrap.replaceChildren(...TABS.map(tab => el('button', {
    type: 'button',
    role: 'tab',
    'aria-selected': state.tab === tab.id ? 'true' : 'false',
    className: `tab-btn${state.tab === tab.id ? ' is-active' : ''}`,
    onClick: () => {
      state.tab = tab.id;
      state.pendingConfirm = null;
      render();
    },
  }, [tab.label])));
}

function renderBanner() {
  const banner = $('status-banner');
  const notices = [];
  let hasHardError = false;

  for (const source of state.sync.board.sources) {
    if (source.status === 'error') {
      hasHardError = true;
      notices.push(`${source.label}: 取得失敗（${source.error || '詳細不明'}）。\nまだ状態を取得できていません。`);
    } else if (source.status === 'stale') {
      notices.push(`${source.label}: 最新の取得に失敗したため、${formatTime(source.lastOkAt)} の古い状態を表示しています（${source.error || '詳細不明'}）。\n回答操作は無効です。`);
    }
    if (source.boardErrors) {
      for (const [key, message] of Object.entries(source.boardErrors)) {
        if (message) notices.push(`${source.label}: 一部情報を取得できません（${key}: ${message}）。`);
      }
    }
    if (source.status === 'ok' && !source.dependenciesKnown) {
      notices.push(`${source.label}: 依存関係を確認できません。`);
    }
  }

  if (notices.length === 0) {
    banner.hidden = true;
    banner.replaceChildren();
    return;
  }

  banner.hidden = false;
  banner.className = `status-banner${hasHardError ? ' is-error' : ''}`;
  banner.replaceChildren(...notices.map(text => el('div', { text })));
}

function renderFeedbackBanner() {
  const banner = $('feedback-banner');
  if (!state.feedback) {
    banner.hidden = true;
    banner.replaceChildren();
    return;
  }
  const tone = state.feedback.tone || (state.feedback.ok ? 'ok' : 'error');
  banner.hidden = false;
  banner.className = `feedback-banner is-${tone}`;
  banner.replaceChildren(
    el('div', { text: state.feedback.message }),
    el('button', {
      type: 'button',
      className: 'btn btn-ghost',
      onClick: () => {
        state.feedback = null;
        renderFeedbackBanner();
      },
    }, ['閉じる']),
  );
}

function renderPendingUpdateBanner() {
  const banner = $('pending-update-banner');
  if (!state.sync.pendingBoard) {
    banner.hidden = true;
    banner.replaceChildren();
    return;
  }
  banner.hidden = false;
  banner.replaceChildren(
    el('span', { text: '新しい状態が届いています。\n入力を保護するため反映を保留しています。' }),
    el('button', {
      type: 'button',
      className: 'btn btn-secondary',
      onClick: () => {
        if (flushPendingBoard(state.sync)) render();
      },
    }, ['今すぐ反映']),
  );
}

function renderList(entries, selected) {
  const header = $('list-header');
  const body = $('list-body');
  const label = TABS.find(t => t.id === state.tab)?.label ?? '';
  header.replaceChildren(
    el('span', { text: `${label}（${entries.length} 件）` }),
    el('span', { className: 'meta-text', text: state.tab === 'priority' ? '優先度・解消件数順' : '' }),
  );

  if (entries.length === 0) {
    body.replaceChildren(el('div', { className: 'detail-empty', text: '表示する項目はありません。' }));
    return;
  }

  const rows = entries.map(entry => {
    const isSelected = selected?.key === entry.key;

    if (state.tab === 'dependencies') {
      const { edge } = entry;
      const fromName = edge.from.slug || edge.from.name;
      const toName = edge.to.slug || edge.to.name;
      return el('button', {
        type: 'button',
        role: 'option',
        'aria-selected': isSelected ? 'true' : 'false',
        className: `list-row${isSelected ? ' is-selected' : ''}`,
        onClick: () => {
          state.selectedKey = entry.key;
          render();
        },
      }, [
        el('div', { className: 'row-top' }, [
          el('div', { className: 'row-tags' }, [
            el('span', { className: 'badge badge-neutral', text: edge.sourceLabel }),
            el('span', { className: edge.cycle ? 'badge badge-urgent' : 'badge badge-warn', text: edge.cycle ? '相互待ち' : edge.via || '依存' }),
          ]),
        ]),
        el('div', { className: 'row-title', text: `${fromName} → ${toName}` }),
        el('div', { className: 'row-sub' }, [
          el('span', { className: 'mono', text: edge.resource || edge.wait || '' }),
        ]),
      ]);
    }

    if (state.tab === 'tree') {
      const { node } = entry;
      const indent = entry.depth > 0 ? `${'  '.repeat(entry.depth - 1)}└ ` : '';
      return el('button', {
        type: 'button',
        role: 'option',
        'aria-selected': isSelected ? 'true' : 'false',
        className: `list-row${isSelected ? ' is-selected' : ''}`,
        onClick: () => {
          state.selectedKey = entry.key;
          render();
        },
      }, [
        el('div', { className: 'row-top' }, [
          el('div', { className: 'row-tags' }, [
            el('span', { className: 'badge badge-neutral', text: entry.sourceLabel }),
            el('span', { className: node.status === 'working' ? 'badge badge-resumable' : 'badge badge-neutral', text: node.reason || node.status || '待機' }),
          ]),
          el('span', { className: 'mono meta-text', text: node.address }),
        ]),
        el('div', { className: 'row-title' }, [
          indent ? el('span', { className: 'tree-indent', text: indent }) : null,
          node.slug || node.address,
        ]),
        el('div', { className: 'row-sub' }, [
          node.title ? el('span', { text: node.title }) : null,
          node.agent ? el('span', { className: 'mono', text: node.agent }) : null,
        ]),
      ]);
    }

    const item = entry;
    const staleTag = item.sourceStatus === 'stale' ? el('span', { className: 'badge badge-warn', text: '古い状態' }) : null;
    const impactTag = item.unblockCount > 0 ? el('span', { className: 'badge badge-impact', text: `先へ進む: ${item.unblockCount}件` }) : null;
    const cycleTag = item.inCycle ? el('span', { className: 'badge badge-urgent', text: '相互待ち' }) : null;
    return el('button', {
      type: 'button',
      role: 'option',
      'aria-selected': isSelected ? 'true' : 'false',
      className: `list-row${isSelected ? ' is-selected' : ''}`,
      onClick: () => {
        state.selectedKey = item.key;
        state.pendingConfirm = null;
        render();
      },
    }, [
      el('div', { className: 'row-top' }, [
        el('div', { className: 'row-tags' }, [
          el('span', { className: 'badge badge-neutral', text: item.sourceLabel }),
          el('span', { className: categoryBadgeClass(item), text: item.label || item.category }),
          impactTag,
          cycleTag,
          staleTag,
        ]),
        el('span', { className: 'meta-text', text: formatAge(item.since) }),
      ]),
      el('div', { className: 'row-title', text: item.wait?.title || item.text || item.title || item.name }),
      el('div', { className: 'row-sub' }, [
        el('span', { className: 'mono', text: item.name }),
        item.address ? el('span', { className: 'mono', text: item.address }) : null,
        item.title && item.title !== item.wait?.title ? el('span', { text: item.title }) : null,
      ]),
    ]);
  });

  body.replaceChildren(...rows);
}

function renderLinksSection(links, wait) {
  const entries = [];
  const pushGroup = (label, list) => {
    for (const item of list ?? []) {
      entries.push({ label, ref: item.ref, href: item.href });
    }
  };
  pushGroup('PR', links?.pr);
  pushGroup('Issue', links?.issue);
  pushGroup('Project', links?.project);
  pushGroup('URL', links?.url);
  if (wait?.href && !entries.some(entry => entry.href === wait.href)) {
    entries.push({ label: '待ち URL', ref: wait.urlText || wait.href, href: wait.href });
  } else if (!wait?.href && wait?.urlText) {
    entries.push({ label: '待ち URL（非許可ドメイン）', ref: wait.urlText, href: null });
  }

  if (entries.length === 0) return null;

  return el('section', { className: 'detail-section' }, [
    el('h3', { className: 'section-title', text: '関連リンク' }),
    el('ul', { className: 'link-list' }, entries.map(entry => el('li', { className: 'link-item' }, [
      el('span', { className: 'badge badge-neutral', text: entry.label }),
      entry.href
        ? el('a', { href: entry.href, target: '_blank', rel: 'noopener noreferrer', text: entry.ref })
        : el('span', { text: entry.ref }),
    ]))),
  ]);
}

function renderReplySection(item) {
  const { wait } = item;
  if (!wait && item.tier !== 0) return null;

  if (!item.canReply) {
    return el('section', { className: 'detail-section' }, [
      el('h3', { className: 'section-title', text: '回答・操作' }),
      el('div', { className: 'notice-box', text: item.replyBlockedReason || 'この項目は Web から操作できません。' }),
    ]);
  }

  const draft = getDraft(item.key, item);
  const isConfirming = state.pendingConfirm?.key === item.key;

  const boxChildren = [];

  if (wait.kind === 'question') {
    if (wait.options.length > 0) {
      boxChildren.push(el('div', { className: 'option-list' }, [
        ...wait.options.map((option, index) => el('label', { className: 'option-label' }, [
          el('input', {
            type: 'radio',
            name: `opt-${item.key}`,
            checked: draft.optionIndex === index ? 'checked' : null,
            disabled: isConfirming || state.submitting ? 'disabled' : null,
            onChange: () => {
              draft.optionIndex = index;
              render();
            },
          }),
          el('span', { text: option }),
        ])),
        el('label', { className: 'option-label' }, [
          el('input', {
            type: 'radio',
            name: `opt-${item.key}`,
            checked: draft.optionIndex === null ? 'checked' : null,
            disabled: isConfirming || state.submitting ? 'disabled' : null,
            onChange: () => {
              draft.optionIndex = null;
              render();
            },
          }),
          el('span', { text: '自由記述で答える' }),
        ]),
      ]));
    }

    const noteLabel = draft.optionIndex !== null ? '補足（任意）' : '回答内容（必須）';
    const textarea = el('textarea', {
      className: 'text-area',
      placeholder: draft.optionIndex !== null ? '必要があれば補足を記入' : '回答を記入してください',
      disabled: isConfirming || state.submitting ? 'disabled' : null,
      onInput: event => {
        draft.note = event.target.value;
      },
    });
    textarea.value = draft.note;
    boxChildren.push(el('label', { className: 'field-label', text: noteLabel }), textarea);
  } else {
    boxChildren.push(el('div', { className: 'review-actions' }, [
      el('label', { className: 'option-label' }, [
        el('input', {
          type: 'radio',
          name: `rev-${item.key}`,
          checked: draft.action === 'approved' ? 'checked' : null,
          disabled: isConfirming || state.submitting ? 'disabled' : null,
          onChange: () => {
            draft.action = 'approved';
            render();
          },
        }),
        el('span', { text: '承認する（メモ任意）' }),
      ]),
      el('label', { className: 'option-label' }, [
        el('input', {
          type: 'radio',
          name: `rev-${item.key}`,
          checked: draft.action === 'changes' ? 'checked' : null,
          disabled: isConfirming || state.submitting ? 'disabled' : null,
          onChange: () => {
            draft.action = 'changes';
            render();
          },
        }),
        el('span', { text: '変更を依頼する（理由必須）' }),
      ]),
    ]));

    const textarea = el('textarea', {
      className: 'text-area',
      placeholder: draft.action === 'changes' ? '変更してほしい点を記入してください（必須）' : '補足メモ（任意）',
      disabled: isConfirming || state.submitting ? 'disabled' : null,
      onInput: event => {
        draft.note = event.target.value;
      },
    });
    textarea.value = draft.note;
    boxChildren.push(el('label', { className: 'field-label', text: draft.action === 'changes' ? '変更依頼の内容（必須）' : 'メモ（任意）' }), textarea);
  }

  if (!isConfirming) {
    boxChildren.push(el('div', { className: 'btn-row' }, [
      el('button', {
        type: 'button',
        className: 'btn btn-primary',
        disabled: state.submitting ? 'disabled' : null,
        onClick: () => {
          const trimmed = draft.note.trim();
          if (wait.kind === 'question' && draft.optionIndex === null && !trimmed) {
            state.feedback = { ok: false, tone: 'error', message: '回答内容を入力してください。' };
            renderFeedbackBanner();
            return;
          }
          if (wait.kind === 'review' && draft.action === 'changes' && !trimmed) {
            state.feedback = { ok: false, tone: 'error', message: '変更依頼では理由の入力が必要です。' };
            renderFeedbackBanner();
            return;
          }
          state.feedback = null;
          state.pendingConfirm = {
            key: item.key,
            idempotencyKey: randomKey(),
            snapshotVersion: item.snapshotVersion,
            action: wait.kind === 'question' ? 'answered' : draft.action,
            optionIndex: wait.kind === 'question' ? draft.optionIndex : null,
            note: trimmed,
          };
          render();
          document.querySelector('.confirm-box')?.scrollIntoView({ block: 'nearest' });
        },
      }, ['送信内容を確認する']),
    ]));
  } else {
    const chosenOption = state.pendingConfirm.optionIndex !== null ? wait.options[state.pendingConfirm.optionIndex] : null;
    const summaryText = chosenOption
      ? state.pendingConfirm.note ? `${chosenOption}（補足: ${state.pendingConfirm.note}）` : chosenOption
      : state.pendingConfirm.note || '（メモなし）';
    const actionLabel = state.sync.board.demo
      ? 'デモ環境へ模擬送信（実端末・実 DB には影響なし）'
      : wait.kind === 'question'
        ? 'hct view と同じ経路で回答を記録し、待機中なら対象席へ送信'
        : state.pendingConfirm.action === 'changes'
          ? 'hct view と同じ経路で変更依頼を記録し、待機中なら対象席へ送信'
          : 'hct view と同じ経路で承認を記録し、待機中なら対象席へ送信';

    boxChildren.push(el('div', { className: 'confirm-box' }, [
      el('p', { className: 'confirm-title', text: state.sync.board.demo ? '模擬回答の最終確認（デモ環境のみ更新）' : '送信前の最終確認' }),
      el('dl', { className: 'kv-list' }, [
        el('dt', { text: '対象環境' }),
        el('dd', { text: `${item.sourceLabel}（${item.sourceId}）` }),
        el('dt', { text: '対象席' }),
        el('dd', { className: 'mono', text: `${item.name}${item.address ? ` / ${item.address}` : ''}` }),
        el('dt', { text: '待ち ID' }),
        el('dd', { className: 'mono', text: wait.short }),
        el('dt', { text: '操作' }),
        el('dd', { text: actionLabel }),
        el('dt', { text: '送信する内容' }),
        el('dd', { text: summaryText }),
      ]),
      el('div', { className: 'btn-row' }, [
        el('button', {
          type: 'button',
          className: 'btn btn-primary',
          disabled: state.submitting ? 'disabled' : null,
          onClick: () => submitReply(item),
        }, [state.submitting ? '送信中…' : '内容を確認して送信']),
        el('button', {
          type: 'button',
          className: 'btn btn-secondary',
          disabled: state.submitting ? 'disabled' : null,
          onClick: () => {
            state.pendingConfirm = null;
            render();
          },
        }, ['戻って修正']),
      ]),
    ]));
  }

  return el('section', { className: 'detail-section' }, [
    el('h3', { className: 'section-title', text: state.sync.board.demo ? '模擬回答（デモ）' : '回答・確認を記録して送る' }),
    el('div', { className: 'reply-box' }, boxChildren),
  ]);
}

async function submitReply(item) {
  if (!state.pendingConfirm || state.submitting) return;
  const authGen = state.sync.authGen;
  state.submitting = true;
  render();
  const pending = state.pendingConfirm;
  try {
    const { ok, status, data } = await apiPost('/api/reply', {
      sourceId: item.sourceId,
      waitId: item.wait.id,
      waitKind: item.wait.kind,
      address: item.address ?? null,
      createdMs: item.createdMs ?? null,
      snapshotVersion: pending.snapshotVersion,
      action: pending.action,
      optionIndex: pending.optionIndex,
      note: pending.note,
      idempotencyKey: pending.idempotencyKey,
    });
    if (!isCurrentAuthGen(state.sync, authGen)) return;
    if (status === 401) {
      showLogin(state.sync.board?.demo ?? false);
      return;
    }
    state.pendingConfirm = null;
    if (!shouldKeepDraft(ok, data.result?.state)) {
      state.drafts.delete(item.key);
    }
    state.feedback = data.result
      ? formatReplyFeedback(data.result)
      : ok
        ? { ok: true, tone: 'ok', message: '回答を処理しました。' }
        : { ok: false, tone: 'error', message: data.error || '送信に失敗しました。' };
    if (data.board) {
      applyReplyBoard(state.sync, data.board);
      render();
      return;
    }
    const refreshed = await refreshBoard(false, true);
    if (!refreshed) render();
  } catch {
    if (!isCurrentAuthGen(state.sync, authGen)) return;
    state.pendingConfirm = null;
    state.feedback = {
      ok: false,
      tone: 'error',
      message: '通信に失敗したため、回答の結果を確認できません。\n一覧を更新して状態を確認してください。\n二重送信を防ぐため自動では再送しません。',
    };
    render();
  } finally {
    state.submitting = false;
    if (isCurrentAuthGen(state.sync, authGen) && state.authenticated) render();
  }
}

function renderItemDetail(item) {
  const { wait, node } = item;
  const body = $('detail-body');

  const questionOrContent = wait?.question || (wait?.kind === 'review' && wait.ref.startsWith('review:') ? wait.ref.slice('review:'.length) : '') || item.text || node?.reason || '';

  const depLines = [];
  if (!item.dependenciesKnown) {
    depLines.push(el('p', { className: 'body-text', text: 'この環境の依存関係は確認できません。' }));
  } else {
    const unblockSummary = item.unblockCount > 0
      ? `${item.unblockCount} 件（${item.downstreamNames.join('、')}）`
      : '0 件';
    depLines.push(el('dl', { className: 'kv-list' }, [
      el('dt', { text: '解消できる件数' }),
      el('dd', { text: unblockSummary }),
      el('dt', { text: 'この席を待つ作業' }),
      el('dd', { text: item.blocks.length > 0 ? item.blocks.map(b => `${b.name}（${b.via}）`).join('、') : 'なし' }),
      el('dt', { text: 'この席の依存先' }),
      el('dd', { text: item.blockedBy.length > 0 ? item.blockedBy.map(b => `${b.name}（${b.via}）`).join('、') : 'なし' }),
    ]));
    if (item.inCycle) {
      depLines.push(el('div', { className: 'notice-box is-error', text: '互いに待ち合っている依存（循環）が含まれています。\nどちらかの待ちを見直してください。' }));
    }
  }

  const sections = [
    el('header', { className: 'detail-header' }, [
      el('div', { className: 'detail-meta-row' }, [
        el('span', { className: 'badge badge-neutral', text: item.sourceLabel }),
        el('span', { className: categoryBadgeClass(item), text: item.label || item.category }),
        item.sourceStatus === 'stale' ? el('span', { className: 'badge badge-warn', text: '古い状態' }) : null,
        item.unblockCount > 0 ? el('span', { className: 'badge badge-impact', text: `先へ進む: ${item.unblockCount}件` }) : null,
      ]),
      el('h2', { className: 'detail-heading', text: wait?.title || item.title || item.name }),
      el('p', { className: 'detail-sub', text: `${item.name}${item.address ? `（${item.address}）` : ''} ・ ${formatTime(item.since)}` }),
    ]),
    el('section', { className: 'detail-section' }, [
      el('h3', { className: 'section-title', text: wait ? '待ちの内容と再開後の予定' : '現在の状況' }),
      questionOrContent ? el('p', { className: 'body-text', text: questionOrContent }) : null,
      wait?.refTruncated || wait?.questionTruncated
        ? el('div', { className: 'notice-box is-error', text: '本文が表示上限を超えたため末尾を省略しています。\n全文を確認できないため Web からは回答できません（hct view で全文を確認してください）。' })
        : null,
      wait?.targetRedacted
        ? el('div', { className: 'notice-box is-error', text: '確認対象に秘密情報を含み得る URL が含まれるため、Web 画面では対象 URL を非表示にしています。\n対象不明な承認を防ぐため Web からは回答できません（hct view で確認してください）。' })
        : null,
      wait ? el('dl', { className: 'kv-list', style: 'margin-top: 10px;' }, [
        el('dt', { text: '待ち ID' }),
        el('dd', { className: 'mono', text: wait.short }),
        wait.instruction ? el('dt', { text: '次にすること' }) : null,
        wait.instruction ? el('dd', { text: wait.instruction }) : null,
        wait.when ? el('dt', { text: '予定時刻' }) : null,
        wait.when ? el('dd', { text: wait.when }) : null,
        wait.outcome ? el('dt', { text: '結果' }) : null,
        wait.outcome ? el('dd', { text: `${wait.outcome}${wait.note ? `（${wait.note}）` : ''}` }) : null,
        wait.notice ? el('dt', { text: '確認メモ' }) : null,
        wait.notice ? el('dd', { text: wait.notice }) : null,
      ]) : null,
    ]),
    el('section', { className: 'detail-section' }, [
      el('h3', { className: 'section-title', text: '依存と優先度' }),
      ...depLines,
    ]),
    renderReplySection(item),
    renderLinksSection(item.links, wait),
    node ? el('section', { className: 'detail-section' }, [
      el('h3', { className: 'section-title', text: '席の情報' }),
      el('dl', { className: 'kv-list' }, [
        el('dt', { text: '環境 ID' }),
        el('dd', { className: 'mono', text: item.sourceId }),
        el('dt', { text: '席 / 役割' }),
        el('dd', { text: `${node.slug || node.address}${node.role ? `（${node.role}）` : ''}` }),
        el('dt', { text: 'エージェント' }),
        el('dd', { text: `${node.agent || '不明'}（${node.status || '不明'} / ${node.reason || '-'}）` }),
        node.seat?.result ? el('dt', { text: '未読の結果' }) : null,
        node.seat?.result ? el('dd', { text: node.seat.result_problem ? `読めない（${node.seat.result_problem}）` : '結果あり（hct result で確認）' }) : null,
        node.closing?.candidate ? el('dt', { text: '閉じる候補' }) : null,
        node.closing?.candidate ? el('dd', { text: node.closing.basis || '残作業なし' }) : null,
      ]),
    ]) : null,
  ];

  body.replaceChildren(...sections.filter(Boolean));
}

function renderDependencyDetail(entry) {
  const { edge } = entry;
  const fromName = edge.from.slug || edge.from.name;
  const toName = edge.to.slug || edge.to.name;
  $('detail-body').replaceChildren(
    el('header', { className: 'detail-header' }, [
      el('div', { className: 'detail-meta-row' }, [
        el('span', { className: 'badge badge-neutral', text: edge.sourceLabel }),
        el('span', { className: edge.cycle ? 'badge badge-urgent' : 'badge badge-warn', text: edge.cycle ? '相互待ち' : edge.via || '依存' }),
      ]),
      el('h2', { className: 'detail-heading', text: `${fromName} が ${toName} を止めている` }),
      el('p', { className: 'detail-sub', text: `環境 ID: ${edge.sourceId}` }),
    ]),
    el('section', { className: 'detail-section' }, [
      el('h3', { className: 'section-title', text: '依存の詳細' }),
      el('dl', { className: 'kv-list' }, [
        el('dt', { text: '依存先（上流）' }),
        el('dd', { text: `${fromName}${edge.from.address ? `（${edge.from.address}）` : ''}` }),
        el('dt', { text: '待機側（下流）' }),
        el('dd', { text: `${toName}${edge.to.address ? `（${edge.to.address}）` : ''}` }),
        el('dt', { text: '経路' }),
        el('dd', { text: edge.via || '不明' }),
        edge.resource ? el('dt', { text: '対象参照' }) : null,
        edge.resource ? el('dd', { className: 'mono', text: edge.resource }) : null,
        edge.wait ? el('dt', { text: '待ち ID' }) : null,
        edge.wait ? el('dd', { className: 'mono', text: edge.wait }) : null,
      ]),
    ]),
  );
}

function renderTreeDetail(entry) {
  const { node } = entry;
  $('detail-body').replaceChildren(
    el('header', { className: 'detail-header' }, [
      el('div', { className: 'detail-meta-row' }, [
        el('span', { className: 'badge badge-neutral', text: entry.sourceLabel }),
        el('span', { className: 'badge badge-neutral', text: node.reason || node.status || '待機' }),
      ]),
      el('h2', { className: 'detail-heading', text: node.title || node.slug || node.address }),
      el('p', { className: 'detail-sub', text: `${node.slug || node.address}（${node.address}） ・ 環境 ID: ${entry.sourceId}` }),
    ]),
    el('section', { className: 'detail-section' }, [
      el('h3', { className: 'section-title', text: '席の状態' }),
      el('dl', { className: 'kv-list' }, [
        el('dt', { text: '役割' }),
        el('dd', { text: node.role || '未設定' }),
        el('dt', { text: 'エージェント' }),
        el('dd', { text: `${node.agent || '不明'}（${node.status || '不明'}）` }),
        el('dt', { text: '待ち件数' }),
        el('dd', { text: `${node.waits.length} 件` }),
        el('dt', { text: '子セッション' }),
        el('dd', { text: `${node.children.length} 件` }),
        node.seat?.result ? el('dt', { text: '結果' }) : null,
        node.seat?.result ? el('dd', { text: '未読の結果あり' }) : null,
        node.closing?.candidate ? el('dt', { text: '閉じる候補' }) : null,
        node.closing?.candidate ? el('dd', { text: node.closing.basis || '残作業なし' }) : null,
      ]),
    ]),
    renderLinksSection(node.links, null),
  );
}

function render() {
  if (!state.authenticated || !state.sync.board) return;
  renderTopbar();
  renderToolbar();
  renderBanner();
  renderFeedbackBanner();
  renderPendingUpdateBanner();
  const entries = currentEntries();
  const selected = ensureSelection(entries);
  renderList(entries, selected);

  if (!selected) {
    $('detail-body').replaceChildren(el('div', { className: 'detail-empty', text: '左の一覧から項目を選んでください。' }));
    return;
  }
  if (state.tab === 'dependencies') renderDependencyDetail(selected);
  else if (state.tab === 'tree') renderTreeDetail(selected);
  else renderItemDetail(selected);
}

async function refreshBoard(force = false, bypassEditGuard = false) {
  const authGen = state.sync.authGen;
  const seq = beginBoardFetch(state.sync);
  let res;
  try {
    res = await apiGet(force ? '/api/board?refresh=1' : '/api/board');
  } catch {
    return false;
  }
  if (!isCurrentAuthGen(state.sync, authGen)) return false;
  const { ok, status, data } = res;
  if (status === 401) {
    showLogin(state.sync.board?.demo ?? false);
    return false;
  }
  if (!ok) return false;
  const outcome = applyFetchedBoard(state.sync, seq, data, { defer: !bypassEditGuard && isEditingDetailForm() });
  if (outcome.stale) return false;
  if (outcome.deferred) {
    renderPendingUpdateBanner();
    return true;
  }
  render();
  return true;
}

async function enterApp(apiToken, csrfToken) {
  advanceAuthGen(state.sync);
  state.authenticated = true;
  saveAuth(apiToken, csrfToken);
  $('login-view').hidden = true;
  $('app-view').hidden = false;
  await refreshBoard(false, true);
  if (state.timer) clearInterval(state.timer);
  state.timer = setInterval(() => {
    refreshBoard(false, false);
  }, AUTO_REFRESH_MS);
}

document.addEventListener('compositionstart', () => {
  state.isComposing = true;
});

document.addEventListener('compositionend', () => {
  state.isComposing = false;
});

$('login-form').addEventListener('submit', async event => {
  event.preventDefault();
  const input = $('token-input');
  const errorEl = $('login-error');
  errorEl.hidden = true;
  const { ok, data } = await apiPost('/api/login', { token: input.value.trim() }, false);
  if (!ok) {
    errorEl.textContent = data.error || '認証に失敗しました。';
    errorEl.hidden = false;
    return;
  }
  input.value = '';
  await enterApp(data.apiToken, data.csrfToken);
});

$('refresh-btn').addEventListener('click', () => {
  state.pendingConfirm = null;
  refreshBoard(true, true);
});

$('logout-btn').addEventListener('click', async () => {
  await apiPost('/api/logout', {});
  showLogin(state.sync.board?.demo ?? false);
});

document.addEventListener('keydown', event => {
  if (!state.authenticated || state.pendingConfirm || state.isComposing) return;
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  const entries = currentEntries();
  if (entries.length === 0) return;
  const currentIndex = entries.findIndex(entry => entry.key === state.selectedKey);
  if (event.key === 'ArrowDown' || event.key === 'j') {
    event.preventDefault();
    state.selectedKey = entries[Math.min(entries.length - 1, currentIndex + 1)].key;
    render();
  } else if (event.key === 'ArrowUp' || event.key === 'k') {
    event.preventDefault();
    state.selectedKey = entries[Math.max(0, currentIndex - 1)].key;
    render();
  }
});

async function bootstrap() {
  const params = new URLSearchParams(location.search);
  const code = params.get('code');
  if (code) {
    history.replaceState(null, '', '/');
    const exchanged = await apiPost('/api/exchange', { code }, false);
    if (exchanged.ok && exchanged.data.apiToken && exchanged.data.csrfToken) {
      await enterApp(exchanged.data.apiToken, exchanged.data.csrfToken);
      return;
    }
    const probe = await apiGet('/api/session');
    showLogin(Boolean(probe.data?.demo), exchanged.data?.error || 'ワンタイムログインコードが無効または使用済みです。');
    return;
  }
  const stored = loadStoredAuth();
  if (stored) {
    state.apiToken = stored.apiToken;
    state.csrfToken = stored.csrfToken;
  }
  const { ok, data } = await apiGet('/api/session');
  if (ok && data.authenticated && state.apiToken) {
    await enterApp(state.apiToken, data.csrfToken);
  } else {
    showLogin(Boolean(data?.demo));
  }
}

bootstrap();
