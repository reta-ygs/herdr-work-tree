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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WrappedKvRow {
    pub label: Option<String>,
    pub text: String,
    pub value_start: usize,
    pub value_end: usize,
    pub x_offset: usize,
}

pub fn wrap_kv_spanned(label: &str, value: &str, max_width: usize) -> Vec<WrappedKvRow> {
    let limit = max_width.max(4);
    let prefix = format!("{label}: ");
    let prefix_w = display_width(&prefix);
    let first_limit = limit.saturating_sub(prefix_w).max(2);
    let cont_limit = limit.saturating_sub(2).max(2);
    let mut result = Vec::new();
    let mut offset = 0usize;
    let mut first_line = true;

    for raw_line in value.split('\n') {
        let line_start = offset;
        if first_line {
            let mut split_rel = raw_line.len();
            let mut used = 0usize;
            for (rel, grapheme) in raw_line.grapheme_indices(true) {
                let w = display_width(grapheme);
                if used > 0 && used + w > first_limit {
                    split_rel = rel;
                    break;
                }
                used += w;
            }
            let mut next_rel = split_rel;
            if split_rel < raw_line.len()
                && let Some(cmd_rel) = raw_line[..split_rel].rfind(" hc ")
                && cmd_rel > 0
            {
                split_rel = cmd_rel;
                next_rel = cmd_rel + 1;
            }
            result.push(WrappedKvRow {
                label: Some(label.to_string()),
                text: raw_line[..split_rel].to_string(),
                value_start: line_start,
                value_end: line_start + split_rel,
                x_offset: prefix_w,
            });
            first_line = false;
            if next_rel < raw_line.len() {
                let rest = &raw_line[next_rel..];
                for row in wrap_text(rest, cont_limit) {
                    let s = line_start + next_rel + row.start;
                    let e = s + row.text.len();
                    result.push(WrappedKvRow {
                        label: None,
                        text: format!("  {}", row.text),
                        value_start: s,
                        value_end: e,
                        x_offset: 2,
                    });
                }
            }
        } else {
            for row in wrap_text(raw_line, cont_limit) {
                let s = line_start + row.start;
                let e = s + row.text.len();
                result.push(WrappedKvRow {
                    label: None,
                    text: format!("  {}", row.text),
                    value_start: s,
                    value_end: e,
                    x_offset: 2,
                });
            }
        }
        offset += raw_line.len() + 1;
    }

    if result.is_empty() {
        result.push(WrappedKvRow {
            label: Some(label.to_string()),
            text: String::new(),
            value_start: 0,
            value_end: 0,
            x_offset: prefix_w,
        });
    }
    result
}

pub fn wrap_kv(label: &str, value: &str, max_width: usize) -> Vec<(Option<String>, String)> {
    wrap_kv_spanned(label, value, max_width)
        .into_iter()
        .map(|row| (row.label, row.text))
        .collect()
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
