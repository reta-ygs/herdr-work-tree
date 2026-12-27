use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WrappedRow {
    pub text: String,
    pub start: usize,
}

pub fn display_width(text: &str) -> usize {
    UnicodeWidthStr::width(text)
}

pub fn sanitize_text(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\r' {
            if chars.peek() == Some(&'\n') {
                chars.next();
            }
            out.push('\n');
        } else if ch == '\t' {
            out.push_str("  ");
        } else if ch == '\n' || (!ch.is_control() && ch != '\u{7f}') {
            out.push(ch);
        }
    }
    out
}

pub fn fit_text(text: &str, max_width: usize) -> String {
    if max_width == 0 {
        return String::new();
    }
    if display_width(text) <= max_width {
        return text.to_string();
    }
    if max_width == 1 {
        return "…".to_string();
    }
    let mut out = String::new();
    let mut used = 0;
    let limit = max_width - 1;
    for grapheme in text.graphemes(true) {
        let w = display_width(grapheme);
        if used + w > limit {
            break;
        }
        out.push_str(grapheme);
        used += w;
    }
    out.push('…');
    out
}

pub fn wrap_text(text: &str, max_width: usize) -> Vec<WrappedRow> {
    let limit = max_width.max(1);
    let mut rows = Vec::new();
    let mut current = String::new();
    let mut used = 0;
    let mut start = 0;
    let mut offset = 0;
    for grapheme in text.graphemes(true) {
        if grapheme == "\n" {
            rows.push(WrappedRow {
                text: std::mem::take(&mut current),
                start,
            });
            offset += grapheme.len();
            start = offset;
            used = 0;
            continue;
        }
        let w = display_width(grapheme);
        if used > 0 && used + w > limit {
            rows.push(WrappedRow {
                text: std::mem::take(&mut current),
                start,
            });
            start = offset;
            used = 0;
        }
        current.push_str(grapheme);
        used += w;
        offset += grapheme.len();
    }
    rows.push(WrappedRow {
        text: current,
        start,
    });
    rows
}

pub fn wrap_kv(label: &str, value: &str, max_width: usize) -> Vec<(Option<String>, String)> {
    let limit = max_width.max(4);
    let prefix = format!("{label}: ");
    let prefix_w = display_width(&prefix);
    let first_limit = limit.saturating_sub(prefix_w).max(2);
    let mut result = Vec::new();
    let mut first_line = true;
    for raw_line in value.split('\n') {
        if first_line {
            let mut first_part = String::new();
            let mut rest = String::new();
            let mut used = 0;
            let mut split_done = false;
            for grapheme in raw_line.graphemes(true) {
                if !split_done {
                    let w = display_width(grapheme);
                    if used > 0 && used + w > first_limit {
                        split_done = true;
                        rest.push_str(grapheme);
                    } else {
                        first_part.push_str(grapheme);
                        used += w;
                    }
                } else {
                    rest.push_str(grapheme);
                }
            }
            result.push((Some(label.to_string()), first_part));
            first_line = false;
            if !rest.is_empty() {
                for row in wrap_text(&rest, limit.saturating_sub(2).max(2)) {
                    result.push((None, format!("  {}", row.text)));
                }
            }
        } else {
            for row in wrap_text(raw_line, limit.saturating_sub(2).max(2)) {
                result.push((None, format!("  {}", row.text)));
            }
        }
    }
    if result.is_empty() {
        result.push((Some(label.to_string()), String::new()));
    }
    result
}

pub fn prev_grapheme_boundary(text: &str, offset: usize) -> usize {
    let slice = &text[..offset.min(text.len())];
    match slice.grapheme_indices(true).next_back() {
        Some((idx, _)) => idx,
        None => 0,
    }
}

pub fn next_grapheme_boundary(text: &str, offset: usize) -> usize {
    let clamped = offset.min(text.len());
    let slice = &text[clamped..];
    match slice.graphemes(true).next() {
        Some(g) => clamped + g.len(),
        None => text.len(),
    }
}

pub fn row_at_offset(rows: &[WrappedRow], offset: usize) -> usize {
    rows.iter()
        .rposition(|row| row.start <= offset)
        .unwrap_or(0)
}
