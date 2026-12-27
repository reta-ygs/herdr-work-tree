use std::collections::HashMap;
use std::time::{Duration, Instant};

use crossterm::event::{Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers};

use crate::protocol::{
    ActionItem, BackendMessage, FrontendMessage, ListItem, PromptData, ResultData, Snapshot,
    TabData,
};
use crate::text::{
    display_width, next_grapheme_boundary, prev_grapheme_boundary, row_at_offset, sanitize_text,
    wrap_text,
};

pub const CONFIRM_WAIT: Duration = Duration::from_millis(700);
pub const PASTE_GAP: Duration = Duration::from_millis(300);
const MAX_TYPED_CHARS: usize = 100_000;
const RETURNED_NOTICE: &str = "書き足したため、入力に戻した。もう一度 Enter で確かめる";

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
pub struct PromptState {
    pub data: PromptData,
    pub text: String,
    pub cursor: usize,
    pub confirming: bool,
    pub entered_at: Instant,
    pub returned_at: Option<Instant>,
    pub armed_at: Option<Instant>,
    pub scroll: usize,
    pub notice: String,
    pub submitting: bool,
    pub editor_width: usize,
}

impl PromptState {
    pub fn new(data: PromptData, now: Instant) -> Self {
        let text = sanitize_text(&data.initial_text);
        let cursor = text.len();
        let confirming = data.mode != "input";
        Self {
            data,
            text,
            cursor,
            confirming,
            entered_at: now,
            returned_at: None,
            armed_at: None,
            scroll: 0,
            notice: String::new(),
            submitting: false,
            editor_width: 72,
        }
    }

    pub fn is_close_confirm(&self) -> bool {
        self.data.mode == "close_confirm"
    }

    pub fn is_fixed(&self) -> bool {
        self.data.mode != "input"
    }

    pub fn trimmed(&self) -> &str {
        self.text.trim()
    }

    pub fn preview_text(&self) -> String {
        if let Some(fixed) = &self.data.fixed_body {
            return fixed.clone();
        }
        let body = self.trimmed();
        if let Some(prefix) = &self.data.whole_preview_prefix {
            if body.is_empty() {
                prefix.clone()
            } else {
                format!("{prefix}\n補足: {body}")
            }
        } else {
            body.to_string()
        }
    }

    fn insert(&mut self, added: &str) {
        let clean = sanitize_text(added);
        if clean.is_empty() {
            return;
        }
        if self.text.chars().count() + clean.chars().count() > MAX_TYPED_CHARS {
            self.notice = format!(
                "長すぎるため、いまの {} 文字は入れていない",
                clean.chars().count()
            );
            return;
        }
        self.text.insert_str(self.cursor, &clean);
        self.cursor += clean.len();
    }

    fn remove_range(&mut self, from: usize, to: usize) {
        if from < to && to <= self.text.len() {
            self.text.replace_range(from..to, "");
            self.cursor = from;
        }
    }

    fn line_start(&self) -> usize {
        self.text[..self.cursor]
            .rfind('\n')
            .map(|idx| idx + 1)
            .unwrap_or(0)
    }

    fn line_end(&self) -> usize {
        self.text[self.cursor..]
            .find('\n')
            .map(|rel| self.cursor + rel)
            .unwrap_or(self.text.len())
    }

    fn move_vertical(&mut self, delta: isize) {
        let rows = wrap_text(&self.text, self.editor_width.max(4));
        let idx = row_at_offset(&rows, self.cursor);
        let next = idx as isize + delta;
        if next < 0 || next as usize >= rows.len() {
            return;
        }
        let target = &rows[next as usize];
        let wanted_col = display_width(&self.text[rows[idx].start..self.cursor]);
        let mut used = 0;
        let mut new_offset = target.start;
        for ch in target.text.chars() {
            let mut buf = [0u8; 4];
            let w = display_width(ch.encode_utf8(&mut buf));
            if used + w > wanted_col {
                break;
            }
            used += w;
            new_offset += ch.len_utf8();
        }
        self.cursor = new_offset.min(self.text.len());
    }

    pub fn handle_paste(&mut self, pasted: &str, now: Instant) {
        if self.submitting {
            return;
        }
        if self.is_close_confirm() {
            self.armed_at = None;
            self.entered_at = now;
            self.notice = self.data.locked_hint.clone();
            return;
        }
        if self.is_fixed() {
            self.entered_at = now;
            self.notice = self.data.locked_hint.clone();
            return;
        }
        if self.confirming {
            self.confirming = false;
            self.returned_at = Some(now);
            self.notice = RETURNED_NOTICE.to_string();
        }
        self.insert(pasted);
    }

    pub fn handle_key(&mut self, key: KeyEvent, now: Instant) -> Option<PromptOutcome> {
        if self.submitting {
            return None;
        }
        if key.kind == KeyEventKind::Release {
            return None;
        }
        if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('c') {
            return Some(PromptOutcome::Cancel);
        }
        if key.code == KeyCode::Esc {
            if self.is_close_confirm() {
                self.armed_at = None;
                return Some(PromptOutcome::Cancel);
            }
            if self.confirming && !self.is_fixed() {
                self.confirming = false;
                self.notice.clear();
                return None;
            }
            return Some(PromptOutcome::Cancel);
        }

        if self.is_close_confirm() {
            return self.handle_close_confirm_key(key, now);
        }

        let since = now.saturating_duration_since(self.entered_at);
        let is_newline_key = (key.code == KeyCode::Char('j')
            && key.modifiers.contains(KeyModifiers::CONTROL))
            || (key.code == KeyCode::Enter
                && (key.modifiers.contains(KeyModifiers::SHIFT)
                    || key.modifiers.contains(KeyModifiers::ALT)));

        if self.is_fixed() {
            match key.code {
                KeyCode::Up | KeyCode::Char('k') => {
                    self.scroll = self.scroll.saturating_sub(1);
                }
                KeyCode::Down | KeyCode::Char('j') => {
                    self.scroll = self.scroll.saturating_add(1);
                }
                KeyCode::PageUp => {
                    self.scroll = self.scroll.saturating_sub(8);
                }
                KeyCode::PageDown => {
                    self.scroll = self.scroll.saturating_add(8);
                }
                KeyCode::Enter => {
                    self.entered_at = now;
                    if since >= CONFIRM_WAIT {
                        self.submitting = true;
                        return Some(PromptOutcome::Submit);
                    }
                }
                KeyCode::Char(_) => {
                    self.entered_at = now;
                    self.notice = self.data.locked_hint.clone();
                }
                _ => {}
            }
            return None;
        }

        let is_plain_char = matches!(key.code, KeyCode::Char(_))
            && !key.modifiers.contains(KeyModifiers::CONTROL)
            && !key.modifiers.contains(KeyModifiers::ALT);
        let is_split_paste = since < PASTE_GAP;

        if (is_plain_char || is_newline_key) && (self.confirming || is_split_paste) {
            if self.confirming {
                self.confirming = false;
                self.returned_at = Some(now);
                self.notice = RETURNED_NOTICE.to_string();
            }
            if is_split_paste && !self.text.is_empty() && !self.text.ends_with('\n') {
                self.insert("\n");
            }
            if let KeyCode::Char(ch) = key.code {
                if is_plain_char {
                    let mut buf = [0u8; 4];
                    self.insert(ch.encode_utf8(&mut buf));
                } else {
                    self.insert("\n");
                }
            } else {
                self.insert("\n");
            }
            return None;
        }

        if self.confirming {
            match key.code {
                KeyCode::Up => self.scroll = self.scroll.saturating_sub(1),
                KeyCode::Down => self.scroll = self.scroll.saturating_add(1),
                KeyCode::PageUp => self.scroll = self.scroll.saturating_sub(8),
                KeyCode::PageDown => self.scroll = self.scroll.saturating_add(8),
                KeyCode::Enter => {
                    self.entered_at = now;
                    if since >= CONFIRM_WAIT {
                        self.submitting = true;
                        return Some(PromptOutcome::Submit);
                    }
                }
                _ => {}
            }
            return None;
        }

        let just_returned = self
            .returned_at
            .map(|t| now.saturating_duration_since(t) < CONFIRM_WAIT)
            .unwrap_or(false);
        if key.code == KeyCode::Enter && !is_newline_key && just_returned {
            self.entered_at = now;
            return None;
        }
        if !just_returned {
            self.notice.clear();
        }

        if is_newline_key {
            self.insert("\n");
            return None;
        }

        match key.code {
            KeyCode::Enter => {
                self.entered_at = now;
                let char_len = self.trimmed().chars().count();
                if self.data.max_chars > 0 && char_len > self.data.max_chars {
                    self.notice = format!(
                        "長すぎる。あと {} 文字減らす",
                        char_len - self.data.max_chars
                    );
                } else if self.data.required && self.trimmed().is_empty() {
                    self.notice = "文章を入力する".to_string();
                } else {
                    self.confirming = true;
                    self.scroll = 0;
                }
            }
            KeyCode::Backspace => {
                let prev = prev_grapheme_boundary(&self.text, self.cursor);
                self.remove_range(prev, self.cursor);
            }
            KeyCode::Delete => {
                let next = next_grapheme_boundary(&self.text, self.cursor);
                self.remove_range(self.cursor, next);
            }
            KeyCode::Left => {
                self.cursor = prev_grapheme_boundary(&self.text, self.cursor);
            }
            KeyCode::Right => {
                self.cursor = next_grapheme_boundary(&self.text, self.cursor);
            }
            KeyCode::Up => self.move_vertical(-1),
            KeyCode::Down => self.move_vertical(1),
            KeyCode::Home => self.cursor = self.line_start(),
            KeyCode::End => self.cursor = self.line_end(),
            KeyCode::Char('a') if key.modifiers.contains(KeyModifiers::CONTROL) => {
                self.cursor = self.line_start();
            }
            KeyCode::Char('e') if key.modifiers.contains(KeyModifiers::CONTROL) => {
                self.cursor = self.line_end();
            }
            KeyCode::Char('u') if key.modifiers.contains(KeyModifiers::CONTROL) => {
                let start = self.line_start();
                self.remove_range(start, self.cursor);
            }
            KeyCode::Char(ch) if is_plain_char => {
                let mut buf = [0u8; 4];
                self.insert(ch.encode_utf8(&mut buf));
            }
            _ => {}
        }
        None
    }

    fn handle_close_confirm_key(&mut self, key: KeyEvent, now: Instant) -> Option<PromptOutcome> {
        let since = now.saturating_duration_since(self.entered_at);
        match key.code {
            KeyCode::Up => {
                self.armed_at = None;
                self.entered_at = now;
                self.scroll = self.scroll.saturating_sub(1);
                self.notice.clear();
            }
            KeyCode::Down => {
                self.armed_at = None;
                self.entered_at = now;
                self.scroll = self.scroll.saturating_add(1);
                self.notice.clear();
            }
            KeyCode::PageUp => {
                self.armed_at = None;
                self.entered_at = now;
                self.scroll = self.scroll.saturating_sub(8);
                self.notice.clear();
            }
            KeyCode::PageDown => {
                self.armed_at = None;
                self.entered_at = now;
                self.scroll = self.scroll.saturating_add(8);
                self.notice.clear();
            }
            KeyCode::Char('y')
                if key.modifiers.is_empty()
                    && key.kind == KeyEventKind::Press
                    && self.armed_at.is_none()
                    && since >= CONFIRM_WAIT =>
            {
                self.armed_at = Some(now);
                self.entered_at = now;
                self.notice = self.data.armed_hint.clone();
            }
            _ => {
                self.armed_at = None;
                self.entered_at = now;
                self.notice = self.data.locked_hint.clone();
            }
        }
        None
    }

    pub fn tick(&mut self, now: Instant) -> Option<PromptOutcome> {
        if self.submitting {
            return None;
        }
        if let Some(armed_at) = self.armed_at
            && now.saturating_duration_since(armed_at) >= CONFIRM_WAIT
        {
            self.armed_at = None;
            self.submitting = true;
            return Some(PromptOutcome::Submit);
        }
        None
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PromptOutcome {
    Submit,
    Cancel,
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
    last_reported_selection: Option<(String, String)>,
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
            last_reported_selection: None,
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
        let tab_id = self.current_tab_id();
        self.cursors.get(tab_id).map(String::as_str)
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

    fn reconcile_cursors(&mut self) {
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

    pub fn apply_backend(&mut self, msg: BackendMessage, now: Instant) -> Vec<FrontendMessage> {
        let mut out = Vec::new();
        match msg {
            BackendMessage::Snapshot { snapshot } => {
                self.snapshot = snapshot;
                if self.tab_index >= self.snapshot.tabs.len() {
                    self.tab_index = 0;
                }
                self.reconcile_cursors();
                self.emit_selection_if_changed(&mut out);
            }
            BackendMessage::Notice { text, is_error } => {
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
                self.modal = Some(Modal::Prompt(PromptState::new(prompt, now)));
            }
            BackendMessage::PromptWarning {
                request_id,
                warning,
            } => {
                if let Some(Modal::Prompt(state)) = &mut self.modal
                    && state.data.request_id == request_id
                {
                    state.data.warning = warning;
                }
            }
            BackendMessage::Result { result } => {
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
                    self.reconcile_cursors();
                    self.emit_selection_if_changed(&mut out);
                }
            }
            Event::Key(key) => {
                if key.kind == KeyEventKind::Release {
                    return out;
                }
                self.handle_key(key, now, &mut out);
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

        if self.search_editing {
            self.handle_search_key(key, out);
            return;
        }

        if key.modifiers.contains(KeyModifiers::CONTROL) {
            match key.code {
                KeyCode::Char('r') => {
                    out.push(FrontendMessage::Refresh);
                    return;
                }
                KeyCode::Char('d') => {
                    self.detail_scroll = self.detail_scroll.saturating_add(6);
                    return;
                }
                KeyCode::Char('u') => {
                    self.detail_scroll = self.detail_scroll.saturating_sub(6);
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
                self.notice = None;
            }
            KeyCode::Char('f') => {
                self.filter_mode = self.filter_mode.next();
                self.reconcile_cursors();
                self.emit_selection_if_changed(out);
            }
            KeyCode::Char('u') => {
                self.notice = None;
                out.push(FrontendMessage::ToggleUnmanaged);
            }
            KeyCode::Char('o') => {
                self.trigger_open(out);
            }
            KeyCode::Tab => {
                self.focus = match self.focus {
                    PaneFocus::List => PaneFocus::Detail,
                    PaneFocus::Detail => PaneFocus::List,
                };
            }
            KeyCode::BackTab => {
                self.focus = PaneFocus::List;
            }
            KeyCode::Esc => {
                if self.focus == PaneFocus::Detail {
                    self.focus = PaneFocus::List;
                } else if !self.search_query.is_empty() {
                    self.search_query.clear();
                    self.reconcile_cursors();
                    self.emit_selection_if_changed(out);
                } else if self.filter_mode != FilterMode::All {
                    self.filter_mode = FilterMode::All;
                    self.reconcile_cursors();
                    self.emit_selection_if_changed(out);
                } else {
                    self.notice = None;
                }
            }
            KeyCode::Left | KeyCode::Char('h') if self.focus == PaneFocus::List => {
                self.switch_tab(-1, out);
            }
            KeyCode::Right | KeyCode::Char('l') if self.focus == PaneFocus::List => {
                self.switch_tab(1, out);
            }
            KeyCode::Up | KeyCode::Char('k') => {
                if self.focus == PaneFocus::List {
                    self.move_list(-1, out);
                } else if !self.selected_actions().is_empty() {
                    self.action_index = self.action_index.saturating_sub(1);
                } else {
                    self.detail_scroll = self.detail_scroll.saturating_sub(1);
                }
            }
            KeyCode::Down | KeyCode::Char('j') => {
                if self.focus == PaneFocus::List {
                    self.move_list(1, out);
                } else {
                    let len = self.selected_actions().len();
                    if len > 0 {
                        self.action_index = (self.action_index + 1).min(len - 1);
                    } else {
                        self.detail_scroll = self.detail_scroll.saturating_add(1);
                    }
                }
            }
            KeyCode::PageUp => {
                if self.focus == PaneFocus::List {
                    self.move_list(-10, out);
                } else {
                    self.detail_scroll = self.detail_scroll.saturating_sub(8);
                }
            }
            KeyCode::PageDown => {
                if self.focus == PaneFocus::List {
                    self.move_list(10, out);
                } else {
                    self.detail_scroll = self.detail_scroll.saturating_add(8);
                }
            }
            KeyCode::Home | KeyCode::Char('g') if self.focus == PaneFocus::List => {
                self.jump_list(true, out);
            }
            KeyCode::End | KeyCode::Char('G') if self.focus == PaneFocus::List => {
                self.jump_list(false, out);
            }
            KeyCode::Enter => {
                self.handle_enter(out);
            }
            KeyCode::Char(ch) if key.modifiers.is_empty() => {
                let mut buf = [0u8; 4];
                let s = ch.encode_utf8(&mut buf);
                self.trigger_shortcut(s, out);
            }
            _ => {}
        }
    }

    fn handle_search_key(&mut self, key: KeyEvent, out: &mut Vec<FrontendMessage>) {
        match key.code {
            KeyCode::Enter => {
                self.search_editing = false;
            }
            KeyCode::Esc => {
                self.search_editing = false;
                self.search_query.clear();
                self.reconcile_cursors();
                self.emit_selection_if_changed(out);
            }
            KeyCode::Backspace => {
                let prev = prev_grapheme_boundary(&self.search_query, self.search_query.len());
                self.search_query.truncate(prev);
                self.reconcile_cursors();
                self.emit_selection_if_changed(out);
            }
            KeyCode::Char('u') if key.modifiers.contains(KeyModifiers::CONTROL) => {
                self.search_query.clear();
                self.reconcile_cursors();
                self.emit_selection_if_changed(out);
            }
            KeyCode::Char(ch)
                if !key.modifiers.contains(KeyModifiers::CONTROL)
                    && !key.modifiers.contains(KeyModifiers::ALT) =>
            {
                self.search_query.push(ch);
                self.reconcile_cursors();
                self.emit_selection_if_changed(out);
            }
            _ => {}
        }
    }

    fn switch_tab(&mut self, delta: isize, out: &mut Vec<FrontendMessage>) {
        let len = self.snapshot.tabs.len();
        if len == 0 {
            return;
        }
        let next = (self.tab_index as isize + delta).rem_euclid(len as isize) as usize;
        self.tab_index = next;
        self.notice = None;
        self.reconcile_cursors();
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
        let next_idx = (current_idx as isize + delta).clamp(0, keys.len() as isize - 1) as usize;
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

    fn handle_enter(&mut self, out: &mut Vec<FrontendMessage>) {
        let Some(item) = self.selected_item().cloned() else {
            return;
        };
        if item.group == "toggle" {
            self.notice = None;
            out.push(FrontendMessage::ToggleUnmanaged);
            return;
        }
        if self.focus == PaneFocus::List {
            if item
                .detail
                .as_ref()
                .map(|d| !d.actions.is_empty())
                .unwrap_or(false)
            {
                self.focus = PaneFocus::Detail;
                self.action_index = 0;
            }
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

    fn trigger_shortcut(&mut self, shortcut: &str, out: &mut Vec<FrontendMessage>) {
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

    fn trigger_open(&mut self, out: &mut Vec<FrontendMessage>) {
        let Some(item) = self.selected_item().cloned() else {
            return;
        };
        if item.group == "toggle" {
            return;
        }
        self.notice = None;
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
