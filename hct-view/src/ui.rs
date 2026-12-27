use ratatui::Frame;
use ratatui::layout::{Constraint, Direction, Layout, Position, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, Clear, Paragraph};

use crate::app::{App, FilterMode, Modal, PaneFocus, PromptState};
use crate::protocol::{DetailData, ListItem, ResultData};
use crate::text::{display_width, fit_text, row_at_offset, wrap_kv, wrap_text};

const SIDE_BY_SIDE_MIN_COLS: u16 = 100;

fn map_color(name: Option<&str>, no_color: bool) -> Option<Color> {
    if no_color {
        return None;
    }
    match name? {
        "red" => Some(Color::Red),
        "green" => Some(Color::Green),
        "yellow" => Some(Color::Yellow),
        "blue" => Some(Color::Blue),
        "magenta" => Some(Color::Magenta),
        "cyan" => Some(Color::Cyan),
        _ => None,
    }
}

fn styled(color: Option<&str>, bold: bool, dim: bool, no_color: bool) -> Style {
    let mut style = Style::default();
    if let Some(c) = map_color(color, no_color) {
        style = style.fg(c);
    }
    if bold {
        style = style.add_modifier(Modifier::BOLD);
    }
    if dim {
        style = style.add_modifier(Modifier::DIM);
    }
    style
}

pub fn render(frame: &mut Frame, app: &mut App) {
    let area = frame.area();
    if area.width < 10 || area.height < 6 {
        let msg = Paragraph::new(fit_text("画面が小さすぎる", area.width as usize));
        frame.render_widget(msg, area);
        return;
    }

    let has_search_bar =
        app.search_editing || !app.search_query.is_empty() || app.filter_mode != FilterMode::All;
    let alert_count = app.snapshot.alerts.len().min(2);
    let has_notice = app.notice.is_some();

    let mut constraints = vec![Constraint::Length(1), Constraint::Length(1)];
    if alert_count > 0 {
        constraints.push(Constraint::Length(alert_count as u16));
    }
    if has_search_bar {
        constraints.push(Constraint::Length(1));
    }
    if has_notice {
        constraints.push(Constraint::Length(1));
    }
    constraints.push(Constraint::Min(4));
    constraints.push(Constraint::Length(1));

    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints(constraints)
        .split(area);

    let mut idx = 0;
    render_counts(frame, chunks[idx], app);
    idx += 1;

    render_tabs(frame, chunks[idx], app);
    idx += 1;

    if alert_count > 0 {
        render_alerts(frame, chunks[idx], app, alert_count);
        idx += 1;
    }

    if has_search_bar {
        render_search_bar(frame, chunks[idx], app);
        idx += 1;
    }

    if has_notice {
        render_notice(frame, chunks[idx], app);
        idx += 1;
    }

    let body_area = chunks[idx];
    idx += 1;
    let footer_area = chunks[idx];

    if body_area.width >= SIDE_BY_SIDE_MIN_COLS {
        let left_width = ((body_area.width as f32) * 0.46)
            .round()
            .clamp(44.0, 74.0) as u16;
        let panes = Layout::default()
            .direction(Direction::Horizontal)
            .constraints([Constraint::Length(left_width), Constraint::Min(30)])
            .split(body_area);
        render_list_pane(frame, panes[0], app);
        render_detail_pane(frame, panes[1], app);
    } else {
        let list_height = ((body_area.height as f32) * 0.48).round().max(4.0) as u16;
        let panes = Layout::default()
            .direction(Direction::Vertical)
            .constraints([Constraint::Length(list_height), Constraint::Min(4)])
            .split(body_area);
        render_list_pane(frame, panes[0], app);
        render_detail_pane(frame, panes[1], app);
    }

    render_footer(frame, footer_area, app);

    if let Some(modal) = app.modal.clone() {
        match modal {
            Modal::Busy(text) => render_busy_modal(frame, area, &text, app.no_color),
            Modal::Result { data, scroll } => {
                render_result_modal(frame, area, &data, scroll, app.no_color);
            }
            Modal::Prompt(_) => {
                if let Some(Modal::Prompt(state)) = &mut app.modal {
                    render_prompt_modal(frame, area, state, app.no_color);
                }
            }
        }
    }
}

fn render_counts(frame: &mut Frame, area: Rect, app: &App) {
    let limit = area.width as usize;
    let counts = &app.snapshot.counts;
    if counts.is_empty() {
        return;
    }
    let full_width: usize = counts
        .iter()
        .map(|c| display_width(&format!("{} {} {}", c.icon, c.name, c.value)) + 3)
        .sum::<usize>()
        .saturating_sub(3);
    let short_width: usize = counts
        .iter()
        .map(|c| display_width(&format!("{} {} {}", c.icon, c.short, c.value)) + 2)
        .sum::<usize>()
        .saturating_sub(2);

    let mut spans = Vec::new();
    for (i, c) in counts.iter().enumerate() {
        let (sep, text) = if full_width <= limit {
            ("   ", format!("{} {} {}", c.icon, c.name, c.value))
        } else if short_width <= limit {
            ("  ", format!("{} {} {}", c.icon, c.short, c.value))
        } else {
            (" ", format!("{} {}", c.icon, c.value))
        };
        if i > 0 {
            spans.push(Span::raw(sep));
        }
        let style = if c.dim {
            styled(None, false, true, app.no_color)
        } else {
            styled(c.color.as_deref(), true, false, app.no_color)
        };
        spans.push(Span::styled(text, style));
    }
    frame.render_widget(Paragraph::new(Line::from(spans)), area);
}

fn render_tabs(frame: &mut Frame, area: Rect, app: &App) {
    let mut spans = Vec::new();
    let mut used = 0usize;
    for (i, tab) in app.snapshot.tabs.iter().enumerate() {
        if i > 0 {
            spans.push(Span::raw(" "));
            used += 1;
        }
        let is_active = i == app.tab_index;
        let label = if is_active {
            format!("[{}]", tab.label)
        } else {
            format!(" {} ", tab.label)
        };
        used += display_width(&label);
        let style = if is_active {
            Style::default().add_modifier(Modifier::BOLD | Modifier::REVERSED)
        } else {
            styled(None, false, true, app.no_color)
        };
        spans.push(Span::styled(label, style));
    }

    if !app.snapshot.limits_text.is_empty() {
        let rem = (area.width as usize).saturating_sub(used + 2);
        if rem >= 12 {
            spans.push(Span::raw("  "));
            spans.push(Span::styled(
                fit_text(&app.snapshot.limits_text, rem),
                styled(Some("red"), true, false, app.no_color),
            ));
        }
    }

    frame.render_widget(Paragraph::new(Line::from(spans)), area);
}

fn render_alerts(frame: &mut Frame, area: Rect, app: &App, count: usize) {
    let limit = area.width as usize;
    let lines: Vec<Line> = app
        .snapshot
        .alerts
        .iter()
        .take(count)
        .map(|a| {
            Line::from(Span::styled(
                fit_text(&a.text, limit),
                styled(a.color.as_deref(), a.bold, a.dim, app.no_color),
            ))
        })
        .collect();
    frame.render_widget(Paragraph::new(lines), area);
}

fn render_search_bar(frame: &mut Frame, area: Rect, app: &App) {
    let mut spans = Vec::new();
    let filter_tag = format!("[絞込: {}] ", app.filter_mode.label());
    spans.push(Span::styled(
        filter_tag,
        styled(
            if app.filter_mode == FilterMode::Actionable {
                Some("yellow")
            } else {
                None
            },
            app.filter_mode == FilterMode::Actionable,
            app.filter_mode == FilterMode::All,
            app.no_color,
        ),
    ));
    if app.search_editing || !app.search_query.is_empty() {
        let prefix = if app.search_editing {
            "検索: /"
        } else {
            "検索中: /"
        };
        spans.push(Span::styled(
            prefix,
            styled(Some("cyan"), true, false, app.no_color),
        ));
        spans.push(Span::raw(app.search_query.clone()));
        if app.search_editing {
            spans.push(Span::styled("▏", styled(Some("cyan"), true, false, app.no_color)));
        }
    }
    frame.render_widget(Paragraph::new(Line::from(spans)), area);
}

fn render_notice(frame: &mut Frame, area: Rect, app: &App) {
    if let Some(notice) = &app.notice {
        let color = if notice.is_error {
            Some("red")
        } else if notice.is_ok {
            Some("green")
        } else {
            Some("yellow")
        };
        let line = Line::from(Span::styled(
            fit_text(&notice.text, area.width as usize),
            styled(color, true, false, app.no_color),
        ));
        frame.render_widget(Paragraph::new(line), area);
    }
}

fn render_list_pane(frame: &mut Frame, area: Rect, app: &App) {
    let is_focused = app.focus == PaneFocus::List && app.modal.is_none();
    let border_style = if is_focused {
        styled(Some("cyan"), true, false, app.no_color)
    } else {
        styled(None, false, true, app.no_color)
    };
    let title = format!(
        " 一覧 ({}) ",
        app.visible_items()
            .iter()
            .filter(|i| i.group != "toggle")
            .count()
    );
    let block = Block::default()
        .borders(Borders::ALL)
        .border_style(border_style)
        .title(title);
    let inner = block.inner(area);
    frame.render_widget(block, area);

    if inner.width < 4 || inner.height < 1 {
        return;
    }

    let Some(tab) = app.current_tab() else {
        return;
    };

    let query = app.search_query.trim().to_lowercase();
    let selected_key = app.selected_item().map(|item| item.key.as_str());
    let limit = inner.width as usize;

    let mut rows: Vec<(Line, bool)> = Vec::new();
    let mut selected_row_start: Option<usize> = None;
    let mut selected_row_end: usize = 0;

    for section in &tab.sections {
        let matched: Vec<&ListItem> = section
            .items
            .iter()
            .filter(|item| app.matches_filter(item, &query))
            .collect();
        if matched.is_empty() {
            continue;
        }
        if let Some(title) = &section.title {
            if !rows.is_empty() {
                rows.push((Line::raw(""), false));
            }
            rows.push((
                Line::from(Span::styled(
                    fit_text(title, limit),
                    styled(section.color.as_deref(), !section.dim, section.dim, app.no_color),
                )),
                false,
            ));
        }
        for item in matched {
            let is_selected = selected_key == Some(item.key.as_str());
            let start_idx = rows.len();
            let item_lines = format_list_item(item, is_selected, limit, app.no_color);
            for line in item_lines {
                rows.push((line, is_selected));
            }
            if is_selected {
                selected_row_start = Some(start_idx);
                selected_row_end = rows.len();
            }
        }
    }

    if rows.is_empty() {
        let msg = if !query.is_empty() || app.filter_mode != FilterMode::All {
            "絞り込みに一致する項目はない"
        } else if !tab.empty_message.is_empty() {
            tab.empty_message.as_str()
        } else {
            "項目はない"
        };
        let style = if tab.empty_is_error && query.is_empty() && app.filter_mode == FilterMode::All
        {
            styled(Some("red"), true, false, app.no_color)
        } else {
            styled(None, false, true, app.no_color)
        };
        frame.render_widget(
            Paragraph::new(Line::from(Span::styled(fit_text(msg, limit), style))),
            inner,
        );
        return;
    }

    let height = inner.height as usize;
    let scroll = if let Some(sel_start) = selected_row_start {
        if selected_row_end <= height {
            0
        } else {
            let ideal = sel_start.saturating_sub(height / 3);
            let max_scroll = rows.len().saturating_sub(height);
            ideal.min(max_scroll)
        }
    } else {
        0
    };

    let visible: Vec<Line> = rows
        .into_iter()
        .skip(scroll)
        .take(height)
        .map(|(line, _)| line)
        .collect();
    frame.render_widget(Paragraph::new(visible), inner);
}

fn format_list_item(
    item: &ListItem,
    is_selected: bool,
    limit: usize,
    no_color: bool,
) -> Vec<Line<'static>> {
    let cursor = if is_selected { "❯ " } else { "  " };
    let cursor_style = if is_selected {
        styled(Some("cyan"), true, false, no_color)
    } else {
        Style::default()
    };
    let row_bg = if is_selected {
        Style::default().add_modifier(Modifier::REVERSED)
    } else {
        Style::default()
    };

    if item.group == "toggle" {
        let line_text = fit_text(&item.title, limit.saturating_sub(2));
        return vec![Line::from(vec![
            Span::styled(cursor.to_string(), cursor_style),
            Span::styled(
                line_text,
                styled(None, is_selected, !is_selected, no_color).patch(row_bg),
            ),
        ])];
    }

    let mut tags = item.right_tags.clone();
    let icon_prefix = if item.icon.is_empty() {
        String::new()
    } else {
        format!("{} ", item.icon)
    };
    let prefix_w = 2 + display_width(&item.lead) + display_width(&icon_prefix);
    let title_full_w = display_width(&item.title);
    while tags.len() > 1
        && limit.saturating_sub(prefix_w + display_width(&tags.join("  ")) + 2)
            < title_full_w.min(36)
    {
        tags.remove(0);
    }
    let right_text = tags.join("  ");
    let right_w = display_width(&right_text);
    let title_budget = if right_w > 0 && limit > prefix_w + right_w + 8 {
        limit - prefix_w - right_w - 2
    } else {
        limit.saturating_sub(prefix_w)
    };
    let title_shown = fit_text(&item.title, title_budget);
    let title_w = display_width(&title_shown);

    let mut line1 = vec![Span::styled(cursor.to_string(), cursor_style)];
    if !item.lead.is_empty() {
        line1.push(Span::styled(
            item.lead.clone(),
            styled(None, false, true, no_color),
        ));
    }
    if !icon_prefix.is_empty() {
        line1.push(Span::styled(
            icon_prefix,
            styled(item.color.as_deref(), true, false, no_color),
        ));
    }
    line1.push(Span::styled(
        title_shown,
        Style::default()
            .add_modifier(Modifier::BOLD)
            .patch(row_bg),
    ));
    if right_w > 0 && limit > prefix_w + title_w + right_w + 1 {
        let pad = limit - prefix_w - title_w - right_w;
        line1.push(Span::raw(" ".repeat(pad)));
        line1.push(Span::styled(
            right_text,
            styled(None, false, true, no_color),
        ));
    }

    let has_second_line = !item.subtitle.is_empty()
        || !item.problem.is_empty()
        || !item.reason.is_empty()
        || !item.more.is_empty();
    if !has_second_line {
        return vec![Line::from(line1)];
    }

    let second_budget = limit.saturating_sub(4);
    let mut line2 = vec![Span::raw("    ".to_string())];
    let mut used = 0usize;
    if !item.subtitle.is_empty() {
        let sub_max = (second_budget / 2).max(12).min(second_budget);
        let sub = fit_text(&item.subtitle, sub_max);
        used += display_width(&sub);
        line2.push(Span::styled(sub, styled(None, false, true, no_color)));
    }
    if !item.problem.is_empty() && used + 4 < second_budget {
        if used > 0 {
            line2.push(Span::raw("  "));
            used += 2;
        }
        let prob = fit_text(&item.problem, second_budget.saturating_sub(used));
        used += display_width(&prob);
        line2.push(Span::styled(
            prob,
            styled(Some("red"), true, false, no_color),
        ));
    }
    let reason_full = format!("{}{}", item.reason, item.more);
    if !reason_full.is_empty() && used + 4 < second_budget {
        if used > 0 {
            line2.push(Span::raw("  "));
            used += 2;
        }
        let rem = second_budget.saturating_sub(used);
        let reason_shown = fit_text(&reason_full, rem);
        line2.push(Span::styled(
            reason_shown,
            styled(None, false, true, no_color),
        ));
    }

    vec![Line::from(line1), Line::from(line2)]
}

fn render_detail_pane(frame: &mut Frame, area: Rect, app: &App) {
    let is_focused = app.focus == PaneFocus::Detail && app.modal.is_none();
    let border_style = if is_focused {
        styled(Some("cyan"), true, false, app.no_color)
    } else {
        styled(None, false, true, app.no_color)
    };
    let title = if is_focused {
        " 詳細・操作 [操作選択中] "
    } else {
        " 詳細・次の操作 "
    };
    let block = Block::default()
        .borders(Borders::ALL)
        .border_style(border_style)
        .title(title);
    let inner = block.inner(area);
    frame.render_widget(block, area);

    if inner.width < 6 || inner.height < 2 {
        return;
    }

    let Some(item) = app.selected_item() else {
        let empty = Paragraph::new(Line::from(Span::styled(
            "項目を選ぶと詳細と操作を表示する",
            styled(None, false, true, app.no_color),
        )));
        frame.render_widget(empty, inner);
        return;
    };

    let Some(detail) = &item.detail else {
        let msg = if item.group == "toggle" {
            "Enter または u で未管理セッションの表示を切り替える"
        } else {
            "詳細情報なし"
        };
        frame.render_widget(
            Paragraph::new(Line::from(Span::styled(
                fit_text(msg, inner.width as usize),
                styled(None, false, true, app.no_color),
            ))),
            inner,
        );
        return;
    };

    let actions_len = detail.actions.len();
    let actions_height = if actions_len == 0 {
        0
    } else {
        (actions_len as u16 + 1).min((inner.height / 2).max(3))
    };

    let (info_area, actions_area) = if actions_height > 0 && inner.height > actions_height + 2 {
        let split = Layout::default()
            .direction(Direction::Vertical)
            .constraints([Constraint::Min(2), Constraint::Length(actions_height)])
            .split(inner);
        (split[0], Some(split[1]))
    } else {
        (inner, None)
    };

    render_detail_lines(frame, info_area, detail, app.detail_scroll, app.no_color);

    if let Some(act_area) = actions_area {
        render_actions(frame, act_area, detail, app.action_index, is_focused, app.no_color);
    }
}

fn render_detail_lines(
    frame: &mut Frame,
    area: Rect,
    detail: &DetailData,
    scroll: usize,
    no_color: bool,
) {
    let limit = area.width as usize;
    let mut lines: Vec<Line> = Vec::new();

    for row in wrap_text(&detail.heading, limit) {
        lines.push(Line::from(Span::styled(
            row.text,
            Style::default().add_modifier(Modifier::BOLD),
        )));
    }
    if !detail.status_text.is_empty() {
        for row in wrap_text(&detail.status_text, limit) {
            lines.push(Line::from(Span::styled(
                row.text,
                styled(detail.status_color.as_deref(), false, false, no_color),
            )));
        }
    }

    for entry in &detail.lines {
        match entry.kind.as_str() {
            "blank" => lines.push(Line::raw("")),
            "kv" => {
                let label = entry.label.as_deref().unwrap_or("");
                for (lbl, val) in wrap_kv(label, &entry.value, limit) {
                    if let Some(l) = lbl {
                        lines.push(Line::from(vec![
                            Span::styled(format!("{l}: "), styled(None, false, true, no_color)),
                            Span::styled(
                                val,
                                styled(entry.color.as_deref(), entry.bold, entry.dim, no_color),
                            ),
                        ]));
                    } else {
                        lines.push(Line::from(Span::styled(
                            val,
                            styled(entry.color.as_deref(), entry.bold, entry.dim, no_color),
                        )));
                    }
                }
            }
            _ => {
                for row in wrap_text(&entry.value, limit) {
                    lines.push(Line::from(Span::styled(
                        row.text,
                        styled(entry.color.as_deref(), entry.bold, entry.dim, no_color),
                    )));
                }
            }
        }
    }

    let height = area.height as usize;
    let max_scroll = lines.len().saturating_sub(height);
    let clamped = scroll.min(max_scroll);

    let mut visible: Vec<Line> = lines.into_iter().skip(clamped).take(height).collect();
    if max_scroll > 0 && height >= 2 {
        let indicator = format!(
            "── スクロール {}-{}/{} 行（Ctrl+D/U）──",
            clamped + 1,
            (clamped + visible.len()).min(clamped + height),
            max_scroll + height
        );
        if let Some(last) = visible.last_mut() {
            *last = Line::from(Span::styled(
                fit_text(&indicator, limit),
                styled(None, false, true, no_color),
            ));
        }
    }
    frame.render_widget(Paragraph::new(visible), area);
}

fn render_actions(
    frame: &mut Frame,
    area: Rect,
    detail: &DetailData,
    action_index: usize,
    is_focused: bool,
    no_color: bool,
) {
    let limit = area.width as usize;
    let mut lines = Vec::new();
    let header = fit_text("── 操作（キーで即実行 / Enter で選択）──", limit);
    lines.push(Line::from(Span::styled(
        header,
        styled(if is_focused { Some("cyan") } else { None }, is_focused, !is_focused, no_color),
    )));

    let body_rows = area.height.saturating_sub(1) as usize;
    let start = if action_index >= body_rows && body_rows > 0 {
        action_index + 1 - body_rows
    } else {
        0
    };

    for (idx, action) in detail
        .actions
        .iter()
        .enumerate()
        .skip(start)
        .take(body_rows)
    {
        let selected = is_focused && idx == action_index;
        let marker = if selected { "❯ " } else { "  " };
        let key_badge = match &action.shortcut {
            Some(s) => format!("[{s}] "),
            None => "    ".to_string(),
        };
        let label = fit_text(
            &action.label,
            limit.saturating_sub(2 + display_width(&key_badge)),
        );
        let color = if action.is_dangerous {
            Some("red")
        } else if action.kind == "approve" || action.kind == "option" {
            Some("green")
        } else {
            None
        };
        let mut label_style = styled(color, selected, false, no_color);
        if selected {
            label_style = label_style.add_modifier(Modifier::REVERSED);
        }
        lines.push(Line::from(vec![
            Span::styled(
                marker,
                styled(if selected { Some("cyan") } else { None }, selected, false, no_color),
            ),
            Span::styled(key_badge, styled(Some("yellow"), true, false, no_color)),
            Span::styled(label, label_style),
        ]));
    }
    frame.render_widget(Paragraph::new(lines), area);
}

fn render_footer(frame: &mut Frame, area: Rect, app: &App) {
    let limit = area.width as usize;
    let text = if app.search_editing {
        "入力: 絞り込み  Enter: 確定  Esc: 解除  Ctrl+C: 終了"
    } else if app.focus == PaneFocus::Detail {
        "↑↓: 操作を選ぶ  Enter: 実行  PgUp/PgDn: 詳細スクロール  o: 開く  Esc/Tab: 一覧へ  q: 終了"
    } else {
        "↑↓/jk: 移動  ←→: タブ  Enter/Tab: 操作  /: 検索  f: 要対応絞込  u: 未管理  o: 開く  q: 終了"
    };
    frame.render_widget(
        Paragraph::new(Line::from(Span::styled(
            fit_text(text, limit),
            styled(None, false, true, app.no_color),
        ))),
        area,
    );
}

fn centered_rect(area: Rect, width_pct: u16, height_pct: u16) -> Rect {
    let w = ((area.width as u32 * width_pct as u32) / 100)
        .clamp(36.min(area.width as u32), area.width as u32) as u16;
    let h = ((area.height as u32 * height_pct as u32) / 100)
        .clamp(10.min(area.height as u32), area.height as u32) as u16;
    let x = area.x + (area.width.saturating_sub(w)) / 2;
    let y = area.y + (area.height.saturating_sub(h)) / 2;
    Rect::new(x, y, w, h)
}

fn render_busy_modal(frame: &mut Frame, area: Rect, text: &str, no_color: bool) {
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

fn render_result_modal(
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

fn render_prompt_modal(frame: &mut Frame, area: Rect, state: &mut PromptState, no_color: bool) {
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
    let max_about_rows = (inner.height as usize / 3).max(2);
    for (label, value) in &state.data.about {
        for (lbl, val) in wrap_kv(label, value, limit) {
            if head_lines.len() >= max_about_rows {
                break;
            }
            if let Some(l) = lbl {
                head_lines.push(Line::from(vec![
                    Span::styled(format!("{l}: "), styled(None, false, true, no_color)),
                    Span::raw(val),
                ]));
            } else {
                head_lines.push(Line::raw(val));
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
        format!("y を 1回だけ押す: {}  ↑↓: 読む  Esc: やめる", state.data.submit_label)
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
        format!("  {}-{} / {} 行", top + 1, top + visible_rows.len(), wrapped.len())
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
