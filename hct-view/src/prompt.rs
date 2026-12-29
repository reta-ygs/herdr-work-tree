use std::time::{Duration, Instant};

use crossterm::event::{KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use unicode_segmentation::UnicodeSegmentation;

use crate::protocol::PromptData;
use crate::text::{
    display_width, next_grapheme_boundary, prev_grapheme_boundary, row_at_offset, sanitize_text,
    wrap_text,
};

pub const CONFIRM_WAIT: Duration = Duration::from_millis(700);
pub const PASTE_GAP: Duration = Duration::from_millis(300);
const MAX_TYPED_CHARS: usize = 100_000;
const RETURNED_NOTICE: &str = "書き足したため、入力に戻した。もう一度 Enter で確かめる";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PromptOutcome {
    Submit,
    Cancel,
}

#[derive(Debug, Clone)]
pub struct PromptState {
    pub data: PromptData,
    pub text: String,
    pub cursor: usize,
    pub confirming: bool,
    pub entered_at: Option<Instant>,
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
        let entered_at = if confirming { Some(now) } else { None };
        Self {
            data,
            text,
            cursor,
            confirming,
            entered_at,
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

    pub fn active_about(&self) -> &[(String, String)] {
        if self.confirming
            && let Some(confirm_about) = &self.data.about_confirm
        {
            return confirm_about.as_slice();
        }
        self.data.about.as_slice()
    }

    pub fn apply_update(
        &mut self,
        warning: String,
        about: Option<Vec<(String, String)>>,
        about_confirm: Option<Vec<(String, String)>>,
        now: Instant,
    ) {
        let changed = self.data.warning != warning;
        self.data.warning = warning;
        if let Some(a) = about {
            self.data.about = a;
        }
        if let Some(ac) = about_confirm {
            self.data.about_confirm = Some(ac);
        }
        if changed && self.armed_at.is_some() {
            self.armed_at = None;
            self.entered_at = Some(now);
            self.notice = self.data.locked_hint.clone();
        }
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
        for grapheme in target.text.graphemes(true) {
            let w = display_width(grapheme);
            if used + w > wanted_col {
                break;
            }
            used += w;
            new_offset += grapheme.len();
        }
        self.cursor = new_offset.min(self.text.len());
    }

    pub fn handle_paste(&mut self, pasted: &str, now: Instant) {
        if self.submitting {
            return;
        }
        if self.is_close_confirm() {
            self.armed_at = None;
            self.entered_at = Some(now);
            self.notice = self.data.locked_hint.clone();
            return;
        }
        if self.is_fixed() {
            self.entered_at = Some(now);
            self.notice = self.data.locked_hint.clone();
            return;
        }
        if self.confirming {
            self.confirming = false;
            self.entered_at = None;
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
                self.entered_at = None;
                self.notice.clear();
                return None;
            }
            return Some(PromptOutcome::Cancel);
        }

        if self.is_close_confirm() {
            return self.handle_close_confirm_key(key, now);
        }

        let since = self
            .entered_at
            .map(|t| now.saturating_duration_since(t))
            .unwrap_or(Duration::MAX);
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
                    self.entered_at = Some(now);
                    if since >= CONFIRM_WAIT {
                        self.submitting = true;
                        return Some(PromptOutcome::Submit);
                    }
                }
                KeyCode::Char(_) => {
                    self.entered_at = Some(now);
                    self.notice = self.data.locked_hint.clone();
                }
                _ => {}
            }
            return None;
        }

        let is_plain_char = matches!(key.code, KeyCode::Char(_))
            && !key.modifiers.contains(KeyModifiers::CONTROL)
            && !key.modifiers.contains(KeyModifiers::ALT);
        let is_split_paste = self.entered_at.is_some() && since < PASTE_GAP;

        if (is_plain_char || is_newline_key) && (self.confirming || is_split_paste) {
            if self.confirming {
                self.confirming = false;
                self.returned_at = Some(now);
                self.notice = RETURNED_NOTICE.to_string();
            }
            self.entered_at = None;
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
                    self.entered_at = Some(now);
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
                    self.entered_at = Some(now);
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
        let since = self
            .entered_at
            .map(|t| now.saturating_duration_since(t))
            .unwrap_or(Duration::ZERO);
        match key.code {
            KeyCode::Up => {
                self.armed_at = None;
                self.entered_at = Some(now);
                self.scroll = self.scroll.saturating_sub(1);
                self.notice.clear();
            }
            KeyCode::Down => {
                self.armed_at = None;
                self.entered_at = Some(now);
                self.scroll = self.scroll.saturating_add(1);
                self.notice.clear();
            }
            KeyCode::PageUp => {
                self.armed_at = None;
                self.entered_at = Some(now);
                self.scroll = self.scroll.saturating_sub(8);
                self.notice.clear();
            }
            KeyCode::PageDown => {
                self.armed_at = None;
                self.entered_at = Some(now);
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
                self.entered_at = Some(now);
                self.notice = self.data.armed_hint.clone();
            }
            _ => {
                self.armed_at = None;
                self.entered_at = Some(now);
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
