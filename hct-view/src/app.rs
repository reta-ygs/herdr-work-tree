use std::collections::HashMap;
use std::time::{Duration, Instant};

use crossterm::event::{Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers};

use crate::prompt::{PromptOutcome, PromptState};
use crate::protocol::{
    ActionItem, BackendMessage, FrontendMessage, ListItem, ResultData, Snapshot, StateDump, TabData,
};
use crate::text::{prev_grapheme_boundary, sanitize_text};

pub const CURSOR_JUMP_GUARD: Duration = Duration::from_millis(700);
const JUMP_GUARD_NOTICE: &str = "一覧が更新されたため操作を中止した。対象を確認してもう一度押す";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PaneFocus {
    List,
    Detail,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FilterMode {
    All,
    Actionable,
}

impl FilterMode {
    pub fn label(self) -> &'static str {
        match self {
            Self::All => "すべて",
            Self::Actionable => "要対応のみ",
        }
    }

    pub fn next(self) -> Self {
        match self {
            Self::All => Self::Actionable,
            Self::Actionable => Self::All,
        }
    }
}

#[derive(Debug, Clone)]
pub struct Notice {
    pub text: String,
    pub is_error: bool,
    pub is_ok: bool,
}

#[derive(Debug, Clone)]
pub enum Modal {
    Prompt(PromptState),
    Result { data: ResultData, scroll: usize },
    Busy(String),
}

pub struct App {
    pub snapshot: Snapshot,
    pub tab_index: usize,
    pub focus: PaneFocus,
    pub filter_mode: FilterMode,
    pub search_query: String,
    pub search_editing: bool,
    pub cursors: HashMap<String, String>,
    pub last_visible_keys: HashMap<String, Vec<String>>,
    pub action_index: usize,
    pub detail_scroll: usize,
    pub notice: Option<Notice>,
    pub modal: Option<Modal>,
    pub should_quit: bool,
    pub no_color: bool,
    pub pending_request: bool,
    pub cursor_jumped_at: Option<Instant>,
    pub actions_visible: bool,
    pub detail_page_height: usize,
    pub detail_max_scroll: usize,
    last_reported_selection: Option<(String, String)>,
    last_reported_focus: PaneFocus,
}

impl App {
    pub fn new(no_color: bool) -> Self {
        Self {
            snapshot: Snapshot::default(),
            tab_index: 0,
            focus: PaneFocus::List,
            filter_mode: FilterMode::All,
            search_query: String::new(),
            search_editing: false,
            cursors: HashMap::new(),
            last_visible_keys: HashMap::new(),
            action_index: 0,
            detail_scroll: 0,
            notice: None,
            modal: None,
            should_quit: false,
            no_color,
            pending_request: false,
            cursor_jumped_at: None,
            actions_visible: true,
            detail_page_height: 8,
            detail_max_scroll: 0,
            last_reported_selection: None,
            last_reported_focus: PaneFocus::List,
        }
    }

    pub fn current_tab(&self) -> Option<&TabData> {
        self.snapshot.tabs.get(self.tab_index)
    }

    pub fn current_tab_id(&self) -> &str {
        self.current_tab()
            .map(|tab| tab.id.as_str())
            .unwrap_or("work")
    }

    pub fn visible_items_for_tab<'a>(&'a self, tab: &'a TabData) -> Vec<&'a ListItem> {
        let query = self.search_query.trim().to_lowercase();
        let mut out = Vec::new();
        for section in &tab.sections {
            for item in &section.items {
                if self.matches_filter(item, &query) {
                    out.push(item);
                }
            }
        }
        out
    }

    pub fn matches_filter(&self, item: &ListItem, query_lower: &str) -> bool {
        if item.group == "toggle" {
            return query_lower.is_empty() && self.filter_mode == FilterMode::All;
        }
        if self.filter_mode == FilterMode::Actionable && !item.is_actionable {
            return false;
        }
        if query_lower.is_empty() {
            return true;
        }
        item.search_text.contains(query_lower)
            || item.title.to_lowercase().contains(query_lower)
            || item.subtitle.to_lowercase().contains(query_lower)
            || item.reason.to_lowercase().contains(query_lower)
    }

    pub fn visible_items(&self) -> Vec<&ListItem> {
        self.current_tab()
            .map(|tab| self.visible_items_for_tab(tab))
            .unwrap_or_default()
    }

    pub fn selected_key(&self) -> Option<&str> {
        let items = self.visible_items();
        if items.is_empty() {
            return None;
        }
        let tab_id = self.current_tab_id();
        if let Some(key) = self.cursors.get(tab_id).map(String::as_str)
            && items.iter().any(|item| item.key == key)
        {
            return Some(key);
        }
        items.first().map(|item| item.key.as_str())
    }

    pub fn selected_item(&self) -> Option<&ListItem> {
        let items = self.visible_items();
        if let Some(key) = self.selected_key()
            && let Some(found) = items.iter().find(|item| item.key == key)
        {
            return Some(*found);
        }
        items.first().copied()
    }

    pub fn selected_actions(&self) -> &[ActionItem] {
        self.selected_item()
            .and_then(|item| item.detail.as_ref())
            .map(|detail| detail.actions.as_slice())
            .unwrap_or(&[])
    }

    pub fn state_dump(&self) -> StateDump {
        let tab = self.current_tab_id().to_string();
        let selected_key = self.selected_key().unwrap_or("").to_string();
        let in_detail = self.focus == PaneFocus::Detail && self.modal.is_none();
        let key = if in_detail {
            self.selected_actions()
                .get(self.action_index)
                .map(|a| format!("action:{}:{}", self.action_index, a.id))
                .unwrap_or_else(|| selected_key.clone())
        } else {
            selected_key.clone()
        };
        let focus = match self.focus {
            PaneFocus::List => "list",
            PaneFocus::Detail => "detail",
        }
        .to_string();
        let modal = match &self.modal {
            None => "none",
            Some(Modal::Busy(_)) => "busy",
            Some(Modal::Result { .. }) => "result",
            Some(Modal::Prompt(s)) if s.is_close_confirm() => "close_confirm",
            Some(Modal::Prompt(s)) if s.confirming => "confirm",
            Some(Modal::Prompt(_)) => "input",
        }
        .to_string();
        let text = if in_detail {
            self.selected_actions()
                .iter()
                .enumerate()
                .map(|(idx, a)| {
                    let prefix = if idx == self.action_index { "❯ " } else { "  " };
                    format!("{prefix}{}", a.label)
                })
                .collect::<Vec<_>>()
                .join("\n")
        } else {
            self.visible_items()
                .into_iter()
                .map(|item| {
                    let prefix = if item.key == selected_key { "❯ " } else { "  " };
                    let icon = if item.icon.is_empty() {
                        String::new()
                    } else {
                        format!("{} ", item.icon)
                    };
                    let mut parts = vec![format!("{prefix}{}{icon}{}", item.lead, item.title)];
                    if !item.right_tags.is_empty() {
                        parts.push(item.right_tags.join("  "));
                    }
                    if !item.subtitle.is_empty() {
                        parts.push(item.subtitle.clone());
                    }
                    if !item.problem.is_empty() {
                        parts.push(item.problem.clone());
                    }
                    if !item.reason.is_empty() || !item.more.is_empty() {
                        parts.push(format!("{}{}", item.reason, item.more));
                    }
                    parts.join(" ")
                })
                .collect::<Vec<_>>()
                .join("\n")
        };
        StateDump {
            tab,
            key,
            focus,
            modal,
            revision: self.snapshot.revision,
            text,
        }
    }

    fn reconcile_cursors(&mut self, now: Instant, from_snapshot: bool) {
        let active_tab = self.current_tab_id().to_string();
        let tabs: Vec<(String, Vec<String>)> = self
            .snapshot
            .tabs
            .iter()
            .map(|tab| {
                let keys = self
                    .visible_items_for_tab(tab)
                    .into_iter()
                    .map(|item| item.key.clone())
                    .collect();
                (tab.id.clone(), keys)
            })
            .collect();

        for (tab_id, current_keys) in tabs {
            let chosen = self.cursors.get(&tab_id).cloned();
            let next_key = match chosen {
                Some(ref key) if current_keys.contains(key) => Some(key.clone()),
                Some(ref key) => {
                    if from_snapshot && tab_id == active_tab {
                        self.cursor_jumped_at = Some(now);
                    }
                    let prev_keys = self
                        .last_visible_keys
                        .get(&tab_id)
                        .map(Vec::as_slice)
                        .unwrap_or(&[]);
                    neighbour_key(prev_keys, key, &current_keys)
                        .or_else(|| current_keys.first().cloned())
                }
                None => current_keys.first().cloned(),
            };
            if current_keys.is_empty() {
                self.last_visible_keys.insert(tab_id, current_keys);
                continue;
            }
            if let Some(key) = next_key {
                self.cursors.insert(tab_id.clone(), key);
            } else {
                self.cursors.remove(&tab_id);
            }
            self.last_visible_keys.insert(tab_id, current_keys);
        }

        let action_count = self.selected_actions().len();
        if action_count == 0 {
            self.action_index = 0;
        } else if self.action_index >= action_count {
            self.action_index = action_count - 1;
        }
    }

    fn emit_selection_if_changed(&mut self, out: &mut Vec<FrontendMessage>) {
        let tab = self.current_tab_id().to_string();
        let (key, address) = match self.selected_item() {
            Some(item) => (item.key.clone(), item.address.clone()),
            None => (String::new(), None),
        };
        let pair = (tab.clone(), key.clone());
        if self.last_reported_selection.as_ref() != Some(&pair) {
            self.last_reported_selection = Some(pair);
            self.detail_scroll = 0;
            self.action_index = 0;
            if !key.is_empty() {
                out.push(FrontendMessage::Select { tab, key, address });
            }
        }
    }

    fn emit_focus_if_changed(&mut self, out: &mut Vec<FrontendMessage>) {
        if self.last_reported_focus != self.focus {
            self.last_reported_focus = self.focus;
            let focus = match self.focus {
                PaneFocus::List => "list",
                PaneFocus::Detail => "detail",
            }
            .to_string();
            let key = self.selected_key().unwrap_or("").to_string();
            out.push(FrontendMessage::Focus { focus, key });
        }
    }

    fn is_jump_guarded(&self, now: Instant) -> bool {
        self.cursor_jumped_at
            .map(|t| now.saturating_duration_since(t) < CURSOR_JUMP_GUARD)
            .unwrap_or(false)
    }

    pub fn apply_backend(&mut self, msg: BackendMessage, now: Instant) -> Vec<FrontendMessage> {
        let mut out = Vec::new();
        match msg {
            BackendMessage::Snapshot { snapshot } => {
                self.snapshot = snapshot;
                if self.tab_index >= self.snapshot.tabs.len() {
                    self.tab_index = 0;
                }
                self.reconcile_cursors(now, true);
                self.emit_selection_if_changed(&mut out);
            }
            BackendMessage::Notice { text, is_error } => {
                self.pending_request = false;
                if matches!(self.modal, Some(Modal::Busy(_))) {
                    self.modal = None;
                }
                self.notice = Some(Notice {
                    text,
                    is_error,
                    is_ok: !is_error,
                });
            }
            BackendMessage::Prompt { prompt } => {
                self.pending_request = false;
                self.modal = Some(Modal::Prompt(PromptState::new(prompt, now)));
            }
            BackendMessage::PromptWarning {
                request_id,
                warning,
                about,
                about_confirm,
            } => {
                if let Some(Modal::Prompt(state)) = &mut self.modal
                    && state.data.request_id == request_id
                {
                    state.apply_update(warning, about, about_confirm, now);
                }
            }
            BackendMessage::Result { result } => {
                self.pending_request = false;
                if result.ok && result.lines.is_empty() && result.attach.is_none() {
                    self.modal = None;
                    self.focus = PaneFocus::List;
                    self.notice = Some(Notice {
                        text: result.title,
                        is_error: false,
                        is_ok: true,
                    });
                } else {
                    self.modal = Some(Modal::Result {
                        data: result,
                        scroll: 0,
                    });
                }
            }
            BackendMessage::Busy { text } => {
                self.modal = Some(Modal::Busy(text));
            }
            BackendMessage::Shutdown => {
                self.should_quit = true;
            }
        }
        self.emit_focus_if_changed(&mut out);
        out
    }

    pub fn tick(&mut self, now: Instant) -> Vec<FrontendMessage> {
        let mut out = Vec::new();
        if let Some(Modal::Prompt(state)) = &mut self.modal
            && let Some(PromptOutcome::Submit) = state.tick(now)
        {
            out.push(FrontendMessage::PromptSubmit {
                request_id: state.data.request_id.clone(),
                text: state.trimmed().to_string(),
            });
        }
        out
    }

    pub fn handle_event(&mut self, event: Event, now: Instant) -> Vec<FrontendMessage> {
        let mut out = Vec::new();
        match event {
            Event::Paste(pasted) => {
                if let Some(Modal::Prompt(state)) = &mut self.modal {
                    state.handle_paste(&pasted, now);
                } else if self.search_editing {
                    let clean = sanitize_text(&pasted).replace('\n', " ");
                    self.search_query.push_str(&clean);
                    self.cursor_jumped_at = None;
                    self.reconcile_cursors(now, false);
                    self.emit_selection_if_changed(&mut out);
                }
            }
            Event::Key(key) => {
                if key.kind == KeyEventKind::Release {
                    return out;
                }
                self.handle_key(key, now, &mut out);
                self.emit_focus_if_changed(&mut out);
            }
            _ => {}
        }
        out
    }

    fn handle_key(&mut self, key: KeyEvent, now: Instant, out: &mut Vec<FrontendMessage>) {
        if let Some(modal) = &mut self.modal {
            match modal {
                Modal::Busy(_) => {
                    if key.modifiers.contains(KeyModifiers::CONTROL)
                        && key.code == KeyCode::Char('c')
                    {
                        self.should_quit = true;
                        out.push(FrontendMessage::Quit);
                    }
                }
                Modal::Result { scroll, .. } => match key.code {
                    KeyCode::Char('c') if key.modifiers.contains(KeyModifiers::CONTROL) => {
                        self.should_quit = true;
                        out.push(FrontendMessage::Quit);
                    }
                    KeyCode::Enter | KeyCode::Esc | KeyCode::Char(' ') => {
                        self.modal = None;
                        self.focus = PaneFocus::List;
                    }
                    KeyCode::Up | KeyCode::Char('k') => {
                        *scroll = scroll.saturating_sub(1);
                    }
                    KeyCode::Down | KeyCode::Char('j') => {
                        *scroll = scroll.saturating_add(1);
                    }
                    KeyCode::PageUp => {
                        *scroll = scroll.saturating_sub(8);
                    }
                    KeyCode::PageDown => {
                        *scroll = scroll.saturating_add(8);
                    }
                    _ => {}
                },
                Modal::Prompt(state) => {
                    if let Some(outcome) = state.handle_key(key, now) {
                        match outcome {
                            PromptOutcome::Submit => {
                                out.push(FrontendMessage::PromptSubmit {
                                    request_id: state.data.request_id.clone(),
                                    text: state.trimmed().to_string(),
                                });
                            }
                            PromptOutcome::Cancel => {
                                let request_id = state.data.request_id.clone();
                                let text = state.text.clone();
                                self.modal = None;
                                out.push(FrontendMessage::PromptCancel { request_id, text });
                            }
                        }
                    }
                }
            }
            return;
        }

        if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('c') {
            self.should_quit = true;
            out.push(FrontendMessage::Quit);
            return;
        }

        if self.pending_request {
            return;
        }

        if self.search_editing {
            self.handle_search_key(key, now, out);
            return;
        }

        if key.modifiers.contains(KeyModifiers::CONTROL) {
            match key.code {
                KeyCode::Char('r') => {
                    out.push(FrontendMessage::Refresh);
                    return;
                }
                KeyCode::Char('d') => {
                    let step = self.detail_page_height.min(6).max(1);
                    self.detail_scroll = self.detail_scroll.saturating_add(step).min(self.detail_max_scroll);
                    return;
                }
                KeyCode::Char('u') => {
                    let step = self.detail_page_height.min(6).max(1);
                    self.detail_scroll = self.detail_scroll.saturating_sub(step);
                    return;
                }
                _ => {}
            }
        }

        match key.code {
            KeyCode::Char('q') => {
                self.should_quit = true;
                out.push(FrontendMessage::Quit);
            }
            KeyCode::Char('/') => {
                self.search_editing = true;
                self.focus = PaneFocus::List;
                self.cursor_jumped_at = None;
                self.notice = None;
            }
            KeyCode::Char('f') => {
                self.filter_mode = self.filter_mode.next();
                self.cursor_jumped_at = None;
                self.reconcile_cursors(now, false);
                self.emit_selection_if_changed(out);
            }
            KeyCode::Char('u') => {
                self.notice = None;
                out.push(FrontendMessage::ToggleUnmanaged);
            }
            KeyCode::Char('o') => {
                self.trigger_open(now, out);
            }
            KeyCode::Tab => {
                self.cursor_jumped_at = None;
                self.focus = match self.focus {
                    PaneFocus::List => PaneFocus::Detail,
                    PaneFocus::Detail => PaneFocus::List,
                };
            }
            KeyCode::BackTab => {
                self.cursor_jumped_at = None;
                self.focus = PaneFocus::List;
            }
            KeyCode::Esc => {
                self.cursor_jumped_at = None;
                if self.focus == PaneFocus::Detail {
                    self.focus = PaneFocus::List;
                } else if !self.search_query.is_empty() {
                    self.search_query.clear();
                    self.reconcile_cursors(now, false);
                    self.emit_selection_if_changed(out);
                } else if self.filter_mode != FilterMode::All {
                    self.filter_mode = FilterMode::All;
                    self.reconcile_cursors(now, false);
                    self.emit_selection_if_changed(out);
                } else {
                    self.notice = None;
                }
            }
            KeyCode::Left if self.focus == PaneFocus::List => {
                self.switch_tab(-1, now, out);
            }
            KeyCode::Right if self.focus == PaneFocus::List => {
                self.switch_tab(1, now, out);
            }
            KeyCode::Up | KeyCode::Char('k') => {
                self.cursor_jumped_at = None;
                if self.focus == PaneFocus::List {
                    self.move_list(-1, out);
                } else {
                    let len = self.selected_actions().len();
                    if len > 0 {
                        self.action_index = if self.action_index == 0 {
                            len - 1
                        } else {
                            self.action_index - 1
                        };
                    } else {
                        self.detail_scroll = self.detail_scroll.saturating_sub(1);
                    }
                }
            }
            KeyCode::Down | KeyCode::Char('j') => {
                self.cursor_jumped_at = None;
                if self.focus == PaneFocus::List {
                    self.move_list(1, out);
                } else {
                    let len = self.selected_actions().len();
                    if len > 0 {
                        self.action_index = (self.action_index + 1) % len;
                    } else {
                        self.detail_scroll = self.detail_scroll.saturating_add(1).min(self.detail_max_scroll);
                    }
                }
            }
            KeyCode::PageUp => {
                self.cursor_jumped_at = None;
                if self.focus == PaneFocus::List {
                    self.move_list(-10, out);
                } else {
                    let step = self.detail_page_height.max(1);
                    self.detail_scroll = self.detail_scroll.saturating_sub(step);
                }
            }
            KeyCode::PageDown => {
                self.cursor_jumped_at = None;
                if self.focus == PaneFocus::List {
                    self.move_list(10, out);
                } else {
                    let step = self.detail_page_height.max(1);
                    self.detail_scroll = self.detail_scroll.saturating_add(step).min(self.detail_max_scroll);
                }
            }
            KeyCode::Home | KeyCode::Char('g') if self.focus == PaneFocus::List => {
                self.cursor_jumped_at = None;
                self.jump_list(true, out);
            }
            KeyCode::End | KeyCode::Char('G') if self.focus == PaneFocus::List => {
                self.cursor_jumped_at = None;
                self.jump_list(false, out);
            }
            KeyCode::Enter => {
                self.handle_enter(now, out);
            }
            KeyCode::Char(ch) if key.modifiers.is_empty() => {
                let mut buf = [0u8; 4];
                let s = ch.encode_utf8(&mut buf);
                self.trigger_shortcut(s, now, out);
            }
            _ => {}
        }
    }

    fn handle_search_key(&mut self, key: KeyEvent, now: Instant, out: &mut Vec<FrontendMessage>) {
        match key.code {
            KeyCode::Enter => {
                self.search_editing = false;
            }
            KeyCode::Esc => {
                self.search_editing = false;
                self.search_query.clear();
                self.reconcile_cursors(now, false);
                self.emit_selection_if_changed(out);
            }
            KeyCode::Backspace => {
                let prev = prev_grapheme_boundary(&self.search_query, self.search_query.len());
                self.search_query.truncate(prev);
                self.reconcile_cursors(now, false);
                self.emit_selection_if_changed(out);
            }
            KeyCode::Char('u') if key.modifiers.contains(KeyModifiers::CONTROL) => {
                self.search_query.clear();
                self.reconcile_cursors(now, false);
                self.emit_selection_if_changed(out);
            }
            KeyCode::Char(ch)
                if !key.modifiers.contains(KeyModifiers::CONTROL)
                    && !key.modifiers.contains(KeyModifiers::ALT) =>
            {
                self.search_query.push(ch);
                self.reconcile_cursors(now, false);
                self.emit_selection_if_changed(out);
            }
            _ => {}
        }
    }

    fn switch_tab(&mut self, delta: isize, now: Instant, out: &mut Vec<FrontendMessage>) {
        let len = self.snapshot.tabs.len();
        if len == 0 {
            return;
        }
        let next = (self.tab_index as isize + delta).rem_euclid(len as isize) as usize;
        self.tab_index = next;
        self.cursor_jumped_at = None;
        self.notice = None;
        self.reconcile_cursors(now, false);
        self.emit_selection_if_changed(out);
    }

    fn move_list(&mut self, delta: isize, out: &mut Vec<FrontendMessage>) {
        let keys: Vec<String> = self
            .visible_items()
            .into_iter()
            .map(|item| item.key.clone())
            .collect();
        if keys.is_empty() {
            return;
        }
        let current_idx = self
            .selected_key()
            .and_then(|key| keys.iter().position(|k| k == key))
            .unwrap_or(0);
        let next_idx = if delta.abs() == 1 {
            (current_idx as isize + delta).rem_euclid(keys.len() as isize) as usize
        } else {
            (current_idx as isize + delta).clamp(0, keys.len() as isize - 1) as usize
        };
        let tab_id = self.current_tab_id().to_string();
        self.cursors.insert(tab_id, keys[next_idx].clone());
        self.notice = None;
        self.emit_selection_if_changed(out);
    }

    fn jump_list(&mut self, to_start: bool, out: &mut Vec<FrontendMessage>) {
        let keys: Vec<String> = self
            .visible_items()
            .into_iter()
            .map(|item| item.key.clone())
            .collect();
        if keys.is_empty() {
            return;
        }
        let target = if to_start {
            keys.first().cloned()
        } else {
            keys.last().cloned()
        };
        if let Some(key) = target {
            let tab_id = self.current_tab_id().to_string();
            self.cursors.insert(tab_id, key);
            self.notice = None;
            self.emit_selection_if_changed(out);
        }
    }

    fn block_if_jumped(&mut self, now: Instant) -> bool {
        if self.is_jump_guarded(now) {
            self.cursor_jumped_at = Some(now);
            self.notice = Some(Notice {
                text: JUMP_GUARD_NOTICE.to_string(),
                is_error: false,
                is_ok: false,
            });
            return true;
        }
        false
    }

    fn handle_enter(&mut self, now: Instant, out: &mut Vec<FrontendMessage>) {
        if self.block_if_jumped(now) {
            return;
        }
        let Some(item) = self.selected_item().cloned() else {
            return;
        };
        if item.group == "toggle" {
            self.notice = None;
            out.push(FrontendMessage::ToggleUnmanaged);
            return;
        }
        if self.focus == PaneFocus::List {
            if item.detail.is_some() {
                self.focus = PaneFocus::Detail;
                self.action_index = 0;
            }
            return;
        }
        if !self.actions_visible {
            return;
        }
        if let Some(action) = item
            .detail
            .as_ref()
            .and_then(|d| d.actions.get(self.action_index))
        {
            self.send_action(&item, action, out);
        }
    }

    fn trigger_shortcut(&mut self, shortcut: &str, now: Instant, out: &mut Vec<FrontendMessage>) {
        if self.block_if_jumped(now) {
            return;
        }
        let Some(item) = self.selected_item().cloned() else {
            return;
        };
        let Some(action) = item
            .detail
            .as_ref()
            .and_then(|d| {
                d.actions
                    .iter()
                    .find(|a| a.shortcut.as_deref() == Some(shortcut))
            })
            .cloned()
        else {
            return;
        };
        self.send_action(&item, &action, out);
    }

    fn send_action(&mut self, item: &ListItem, action: &ActionItem, out: &mut Vec<FrontendMessage>) {
        self.notice = None;
        self.pending_request = true;
        out.push(FrontendMessage::Action {
            tab: self.current_tab_id().to_string(),
            key: item.key.clone(),
            action_id: action.id.clone(),
            address: item.address.clone(),
            created_ms: item.created_ms,
            wait_id: action.wait_id.clone(),
            revision: self.snapshot.revision,
        });
    }

    fn trigger_open(&mut self, now: Instant, out: &mut Vec<FrontendMessage>) {
        if self.block_if_jumped(now) {
            return;
        }
        let Some(item) = self.selected_item().cloned() else {
            return;
        };
        if item.group == "toggle" {
            return;
        }
        self.notice = None;
        self.pending_request = true;
        out.push(FrontendMessage::Open {
            tab: self.current_tab_id().to_string(),
            key: item.key.clone(),
            address: item.address.clone(),
            created_ms: item.created_ms,
            revision: self.snapshot.revision,
        });
    }
}

fn neighbour_key(before: &[String], key: &str, now: &[String]) -> Option<String> {
    let at = before.iter().position(|k| k == key)?;
    before[at + 1..]
        .iter()
        .find(|other| now.contains(other))
        .or_else(|| before[..at].iter().rev().find(|other| now.contains(other)))
        .cloned()
}
