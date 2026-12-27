use ratatui::Frame;
use ratatui::layout::{Position, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, Clear, Paragraph};

use crate::prompt::PromptState;
use crate::protocol::ResultData;
use crate::text::{display_width, fit_text, row_at_offset, wrap_kv, wrap_text};
use crate::ui::styled;

fn centered_rect(area: Rect, width_pct: u16, height_pct: u16) -> Rect {
    let w = ((area.width as u32 * width_pct as u32) / 100)
        .clamp(36.min(area.width as u32), area.width as u32) as u16;
    let h = ((area.height as u32 * height_pct as u32) / 100)
        .clamp(10.min(area.height as u32), area.height as u32) as u16;
    let x = area.x + (area.width.saturating_sub(w)) / 2;
    let y = area.y + (area.height.saturating_sub(h)) / 2;
    Rect::new(x, y, w, h)
}

pub fn render_busy_modal(frame: &mut Frame, area: Rect, text: &str, no_color: bool) {
    let rect = centered_rect(area, 50, 20);
    frame.render_widget(Clear, rect);
    let block = Block::default()
        .borders(Borders::ALL)
        .border_style(styled(Some("cyan"), true, false, no_color))
        .title(" 処理中 ");
    let inner = block.inner(rect);
    frame.render_widget(block, rect);
    frame.render_widget(
        Paragraph::new(Line::from(Span::styled(
            fit_text(text, inner.width as usize),
            Style::default().add_modifier(Modifier::BOLD),
        ))),
        inner,
    );
}

pub fn render_result_modal(
    frame: &mut Frame,
    area: Rect,
    result: &ResultData,
    scroll: usize,
    no_color: bool,
) {
    let rect = centered_rect(area, 80, 65);
    frame.render_widget(Clear, rect);
    let border_color = if result.ok { Some("green") } else { Some("red") };
    let block = Block::default()
        .borders(Borders::ALL)
        .border_style(styled(border_color, true, false, no_color))
        .title(if result.ok { " 結果 " } else { " 確認が必要 " });
    let inner = block.inner(rect);
    frame.render_widget(block, rect);

    if inner.width < 4 || inner.height < 2 {
        return;
    }

    let limit = inner.width as usize;
    let mut lines = Vec::new();
    for row in wrap_text(&result.title, limit) {
        lines.push(Line::from(Span::styled(
            row.text,
            styled(border_color, true, false, no_color),
        )));
    }
    lines.push(Line::raw(""));
    for (label, value) in &result.lines {
        for (lbl, val) in wrap_kv(label, value, limit) {
            if let Some(l) = lbl {
                lines.push(Line::from(vec![
                    Span::styled(format!("{l}: "), styled(None, false, true, no_color)),
                    Span::raw(val),
                ]));
            } else {
                lines.push(Line::raw(val));
            }
        }
    }
    if let Some(attach) = &result.attach {
        for (lbl, val) in wrap_kv("開く", attach, limit) {
            if let Some(l) = lbl {
                lines.push(Line::from(vec![
                    Span::styled(format!("{l}: "), styled(None, false, true, no_color)),
                    Span::styled(val, styled(Some("cyan"), true, false, no_color)),
                ]));
            } else {
                lines.push(Line::styled(val, styled(Some("cyan"), true, false, no_color)));
            }
        }
    }

    let body_height = inner.height.saturating_sub(2) as usize;
    let max_scroll = lines.len().saturating_sub(body_height);
    let clamped = scroll.min(max_scroll);
    let mut shown: Vec<Line> = lines.into_iter().skip(clamped).take(body_height).collect();
    shown.push(Line::raw(""));
    shown.push(Line::from(Span::styled(
        fit_text("Enter / Esc: 一覧へ戻る  ↑↓: スクロール", limit),
        styled(None, false, true, no_color),
    )));
    frame.render_widget(Paragraph::new(shown), inner);
}

pub fn render_prompt_modal(
    frame: &mut Frame,
    area: Rect,
    state: &mut PromptState,
    no_color: bool,
) {
    let rect = centered_rect(area, 86, 82);
    frame.render_widget(Clear, rect);
    let is_danger = state.is_close_confirm();
    let border_color = if is_danger {
        Some("red")
    } else if state.confirming {
        Some("yellow")
    } else {
        Some("cyan")
    };
    let modal_title = if state.confirming {
        format!(" {}（{}） ", state.data.title, state.data.confirm_title)
    } else {
        format!(" {} ", state.data.title)
    };
    let block = Block::default()
        .borders(Borders::ALL)
        .border_style(styled(border_color, true, false, no_color))
        .title(fit_text(&modal_title, rect.width.saturating_sub(2) as usize));
    let inner = block.inner(rect);
    frame.render_widget(block, rect);

    if inner.width < 6 || inner.height < 4 {
        return;
    }

    let limit = inner.width as usize;
    state.editor_width = limit.max(4);

    if state.submitting {
        let mut lines = vec![Line::from(Span::styled(
            fit_text(&state.data.sending_label, limit),
            Style::default().add_modifier(Modifier::BOLD),
        ))];
        if !state.data.waiting_hint.is_empty() {
            for row in wrap_text(&state.data.waiting_hint, limit) {
                lines.push(Line::from(Span::styled(
                    row.text,
                    styled(None, false, true, no_color),
                )));
            }
        }
        frame.render_widget(Paragraph::new(lines), inner);
        return;
    }

    let mut head_lines: Vec<Line> = Vec::new();
    let about_items = state.active_about();
    let max_about_rows = (inner.height as usize / 2)
        .max(about_items.len().min(inner.height.saturating_sub(3) as usize))
        .max(2);
    for (idx, (label, value)) in about_items.iter().enumerate() {
        let remaining_after = about_items.len().saturating_sub(idx + 1);
        let available = max_about_rows.saturating_sub(head_lines.len());
        if available == 0 {
            break;
        }
        let budget = available.saturating_sub(remaining_after).max(1);
        let wrapped = wrap_kv(label, value, limit);
        if wrapped.len() <= budget {
            for (lbl, val) in wrapped {
                if let Some(l) = lbl {
                    head_lines.push(Line::from(vec![
                        Span::styled(format!("{l}: "), styled(None, false, true, no_color)),
                        Span::raw(val),
                    ]));
                } else {
                    head_lines.push(Line::raw(val));
                }
            }
        } else {
            for (row_idx, (lbl, val)) in wrapped.into_iter().take(budget).enumerate() {
                let is_last = row_idx + 1 == budget;
                if let Some(l) = lbl {
                    let prefix = format!("{l}: ");
                    let shown = if is_last {
                        let rem = limit.saturating_sub(display_width(&prefix));
                        fit_text(&format!("{val}…"), rem)
                    } else {
                        val
                    };
                    head_lines.push(Line::from(vec![
                        Span::styled(prefix, styled(None, false, true, no_color)),
                        Span::raw(shown),
                    ]));
                } else {
                    let shown = if is_last {
                        fit_text(&format!("{val}…"), limit)
                    } else {
                        val
                    };
                    head_lines.push(Line::raw(shown));
                }
            }
        }
    }

    let mut foot_lines: Vec<Line> = Vec::new();
    if !state.notice.is_empty() {
        for row in wrap_text(&state.notice, limit) {
            foot_lines.push(Line::from(Span::styled(
                row.text,
                styled(Some("yellow"), true, false, no_color),
            )));
        }
    }
    if !state.data.warning.is_empty() {
        for row in wrap_text(&state.data.warning, limit) {
            foot_lines.push(Line::from(Span::styled(
                row.text,
                styled(Some("yellow"), false, false, no_color),
            )));
        }
    }
    let key_help = if state.is_close_confirm() {
        format!(
            "y を 1回だけ押す: {}  ↑↓: 読む  Esc: やめる",
            state.data.submit_label
        )
    } else if state.confirming {
        if state.is_fixed() {
            format!("Enter: {}  ↑↓: 読む  Esc: やめる", state.data.submit_label)
        } else {
            format!(
                "Enter: {}  ↑↓: 読む  Esc: 書き直す  Ctrl+C: やめる",
                state.data.submit_label
            )
        }
    } else {
        "Enter: 内容を確かめる  Ctrl+J / Shift+Enter: 改行  Esc: やめる".to_string()
    };
    foot_lines.push(Line::from(Span::styled(
        fit_text(&key_help, limit),
        styled(None, false, true, no_color),
    )));

    let body_room = (inner.height as usize)
        .saturating_sub(head_lines.len() + foot_lines.len() + 1)
        .max(1);

    let shown_text = if state.confirming {
        state.preview_text()
    } else {
        state.text.clone()
    };
    let wrapped = wrap_text(&shown_text, limit);
    let current_row = if state.confirming {
        0
    } else {
        row_at_offset(&wrapped, state.cursor)
    };
    let max_scroll = wrapped.len().saturating_sub(body_room);
    let top = if state.confirming {
        state.scroll = state.scroll.min(max_scroll);
        state.scroll
    } else {
        current_row
            .saturating_sub(body_room / 2)
            .min(max_scroll)
    };

    let visible_rows = &wrapped[top..(top + body_room).min(wrapped.len())];
    let range_text = if wrapped.len() > body_room {
        format!(
            "  {}-{} / {} 行",
            top + 1,
            top + visible_rows.len(),
            wrapped.len()
        )
    } else {
        String::new()
    };
    let divider = if state.data.count_chars && state.data.max_chars > 0 {
        format!(
            "── {} / {} 文字{} ──",
            state.trimmed().chars().count(),
            state.data.max_chars,
            range_text
        )
    } else if range_text.is_empty() {
        "────────────────".to_string()
    } else {
        format!("──{} ──", range_text)
    };

    let mut all_lines = head_lines;
    let body_start_y = all_lines.len() + 1;
    all_lines.push(Line::from(Span::styled(
        fit_text(&divider, limit),
        styled(None, false, true, no_color),
    )));

    for row in visible_rows {
        if shown_text.is_empty() && state.confirming {
            all_lines.push(Line::from(Span::styled(
                fit_text(&state.data.empty_label, limit),
                styled(None, false, true, no_color),
            )));
        } else {
            all_lines.push(Line::raw(row.text.clone()));
        }
    }
    while all_lines.len() + foot_lines.len() < inner.height as usize {
        all_lines.push(Line::raw(""));
    }
    all_lines.extend(foot_lines);

    frame.render_widget(Paragraph::new(all_lines), inner);

    if !state.confirming {
        let cursor_y = inner.y + (body_start_y + current_row.saturating_sub(top)) as u16;
        let col = display_width(&state.text[wrapped[current_row].start..state.cursor]);
        let cursor_x = inner.x + (col as u16).min(inner.width.saturating_sub(1));
        if cursor_y < inner.y + inner.height {
            frame.set_cursor_position(Position::new(cursor_x, cursor_y));
        }
    }
}
