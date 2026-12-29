use ratatui::Frame;
use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, Paragraph};

use crate::app::{App, FilterMode, Modal, PaneFocus};
use crate::modal_ui::{render_busy_modal, render_prompt_modal, render_result_modal};
use crate::protocol::{DetailData, LinkSpan, ListItem, StyledText};
use crate::text::{display_width, fit_text, wrap_kv_spanned, wrap_text};

const SIDE_BY_SIDE_MIN_COLS: u16 = 100;
const STACKED_MIN_BODY_HEIGHT: u16 = 14;

#[derive(Debug, Clone)]
pub struct RenderedLink {
    pub x: u16,
    pub y: u16,
    pub text: String,
    pub url: String,
}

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

pub fn styled(color: Option<&str>, bold: bool, dim: bool, no_color: bool) -> Style {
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

fn tabs_width(app: &App) -> usize {
    let mut used = 0usize;
    for (i, tab) in app.snapshot.tabs.iter().enumerate() {
        if i > 0 {
            used += 1;
        }
        let label = if i == app.tab_index {
            format!("[{}]", tab.label)
        } else {
            format!(" {} ", tab.label)
        };
        used += display_width(&label);
    }
    used
}

pub fn render(frame: &mut Frame, app: &mut App) -> Vec<RenderedLink> {
    let area = frame.area();
    let mut rendered_links = Vec::new();
    if area.width < 10 || area.height < 6 {
        let msg = Paragraph::new(fit_text("画面が小さすぎる", area.width as usize));
        frame.render_widget(msg, area);
        app.actions_visible = false;
        return rendered_links;
    }

    let limit_in_tabs = !app.snapshot.limits_text.is_empty()
        && (area.width as usize).saturating_sub(tabs_width(app) + 2) >= 12;

    let mut effective_alerts: Vec<StyledText> = app.snapshot.alerts.clone();
    if !app.snapshot.limits_text.is_empty()
        && !limit_in_tabs
        && !effective_alerts
            .iter()
            .any(|a| a.text == app.snapshot.limits_text)
    {
        effective_alerts.push(StyledText {
            text: app.snapshot.limits_text.clone(),
            color: Some("red".into()),
            bold: false,
            dim: false,
        });
    }

    let has_search_bar =
        app.search_editing || !app.search_query.is_empty() || app.filter_mode != FilterMode::All;
    let alert_count = effective_alerts.len().min(2);
    let notice_rows = app
        .notice
        .as_ref()
        .map(|n| wrap_text(&n.text, area.width as usize).len().clamp(1, 3))
        .unwrap_or(0);

    let mut constraints = vec![Constraint::Length(1), Constraint::Length(1)];
    if alert_count > 0 {
        constraints.push(Constraint::Length(alert_count as u16));
    }
    if has_search_bar {
        constraints.push(Constraint::Length(1));
    }
    if notice_rows > 0 {
        constraints.push(Constraint::Length(notice_rows as u16));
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

    render_tabs(frame, chunks[idx], app, limit_in_tabs);
    idx += 1;

    if alert_count > 0 {
        render_alerts(frame, chunks[idx], &effective_alerts, alert_count, app.no_color);
        idx += 1;
    }

    if has_search_bar {
        render_search_bar(frame, chunks[idx], app);
        idx += 1;
    }

    if notice_rows > 0 {
        render_notice(frame, chunks[idx], app, notice_rows);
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
        render_detail_pane(frame, panes[1], app, &mut rendered_links);
    } else if app.focus == PaneFocus::Detail {
        render_detail_pane(frame, body_area, app, &mut rendered_links);
    } else if body_area.height < STACKED_MIN_BODY_HEIGHT {
        app.actions_visible = false;
        render_list_pane(frame, body_area, app);
    } else {
        let list_height = ((body_area.height as f32) * 0.45)
            .round()
            .clamp(5.0, body_area.height.saturating_sub(6) as f32) as u16;
        let panes = Layout::default()
            .direction(Direction::Vertical)
            .constraints([Constraint::Length(list_height), Constraint::Min(6)])
            .split(body_area);
        render_list_pane(frame, panes[0], app);
        render_detail_pane(frame, panes[1], app, &mut rendered_links);
    }

    render_footer(frame, footer_area, app);

    if let Some(modal) = app.modal.clone() {
        rendered_links.clear();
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

    rendered_links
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

fn render_tabs(frame: &mut Frame, area: Rect, app: &App, show_limits: bool) {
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

    if show_limits {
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

fn render_alerts(
    frame: &mut Frame,
    area: Rect,
    alerts: &[StyledText],
    count: usize,
    no_color: bool,
) {
    let limit = area.width as usize;
    let lines: Vec<Line> = alerts
        .iter()
        .take(count)
        .map(|a| {
            Line::from(Span::styled(
                fit_text(&a.text, limit),
                styled(a.color.as_deref(), a.bold, a.dim, no_color),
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
            spans.push(Span::styled(
                "▏",
                styled(Some("cyan"), true, false, app.no_color),
            ));
        }
    }
    if app.snapshot.unmanaged_count > 0 && !app.snapshot.show_unmanaged {
        spans.push(Span::styled(
            format!("  未管理 {}件隠蔽中 (u)", app.snapshot.unmanaged_count),
            styled(None, false, true, app.no_color),
        ));
    }
    frame.render_widget(Paragraph::new(Line::from(spans)), area);
}

fn render_notice(frame: &mut Frame, area: Rect, app: &App, max_rows: usize) {
    if let Some(notice) = &app.notice {
        let color = if notice.is_error {
            Some("red")
        } else if notice.is_ok {
            Some("green")
        } else {
            Some("yellow")
        };
        let style = styled(color, true, false, app.no_color);
        let lines: Vec<Line> = wrap_text(&notice.text, area.width as usize)
            .into_iter()
            .take(max_rows)
            .map(|row| Line::from(Span::styled(row.text, style)))
            .collect();
        frame.render_widget(Paragraph::new(lines), area);
    }
}

struct ListRow {
    line: Line<'static>,
    item_index: Option<usize>,
}

fn render_list_pane(frame: &mut Frame, area: Rect, app: &App) {
    let is_focused = app.focus == PaneFocus::List && app.modal.is_none();
    let border_style = if is_focused {
        styled(Some("cyan"), true, false, app.no_color)
    } else {
        styled(None, false, true, app.no_color)
    };
    let item_count = app
        .visible_items()
        .iter()
        .filter(|i| i.group != "toggle")
        .count();
    let title = format!(" 一覧 ({item_count}) ");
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

    let mut rows: Vec<ListRow> = Vec::new();
    let mut selected_row_start: Option<usize> = None;
    let mut selected_row_end: usize = 0;
    let mut total_items = 0usize;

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
                rows.push(ListRow {
                    line: Line::raw(""),
                    item_index: None,
                });
            }
            rows.push(ListRow {
                line: Line::from(Span::styled(
                    fit_text(title, limit),
                    styled(section.color.as_deref(), !section.dim, section.dim, app.no_color),
                )),
                item_index: None,
            });
        }
        for item in matched {
            let item_idx = total_items;
            total_items += 1;
            let is_selected = selected_key == Some(item.key.as_str());
            let start_idx = rows.len();
            let item_lines = format_list_item(item, is_selected, limit, app.no_color);
            for line in item_lines {
                rows.push(ListRow {
                    line,
                    item_index: Some(item_idx),
                });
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
    let mut scroll = if let Some(sel_start) = selected_row_start {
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

    let has_above = scroll > 0;
    let has_below = scroll + height < rows.len();
    let reserve_top = usize::from(has_above && height >= 3);
    let reserve_bottom = usize::from(has_below && height >= 3);
    let body_height = height.saturating_sub(reserve_top + reserve_bottom).max(1);

    if let Some(sel_start) = selected_row_start {
        if sel_start < scroll {
            scroll = sel_start;
        } else if selected_row_end > scroll + body_height {
            scroll = selected_row_end
                .saturating_sub(body_height)
                .min(rows.len().saturating_sub(body_height));
        }
    }

    let slice_end = (scroll + body_height).min(rows.len());
    let first_visible_item = rows[scroll..slice_end]
        .iter()
        .filter_map(|r| r.item_index)
        .min();
    let last_visible_item = rows[scroll..slice_end]
        .iter()
        .filter_map(|r| r.item_index)
        .max();

    let hidden_above = first_visible_item.unwrap_or(0);
    let hidden_below = last_visible_item
        .map(|last| total_items.saturating_sub(last + 1))
        .unwrap_or(0);

    let mut out_lines = Vec::with_capacity(height);
    if reserve_top > 0 {
        let label = format!("↑ {}", hidden_above.max(1));
        out_lines.push(Line::from(Span::styled(
            label,
            styled(None, false, true, app.no_color),
        )));
    }
    for row in rows.into_iter().skip(scroll).take(body_height) {
        out_lines.push(row.line);
    }
    if reserve_bottom > 0 && hidden_below > 0 {
        let label = format!("↓ {hidden_below}");
        out_lines.push(Line::from(Span::styled(
            label,
            styled(None, false, true, app.no_color),
        )));
    }
    frame.render_widget(Paragraph::new(out_lines), inner);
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
    let reason_full = format!("{}{}", item.reason, item.more);
    if !item.subtitle.is_empty() {
        let mut tail_needed = 0usize;
        if !item.problem.is_empty() {
            tail_needed += 2 + display_width(&item.problem);
        }
        if !reason_full.is_empty() {
            tail_needed += 2 + display_width(&reason_full);
        }
        let max_tail = second_budget.saturating_sub(14);
        let sub_w = display_width(&item.subtitle);
        let tail_reserved = if tail_needed <= max_tail {
            tail_needed
        } else if sub_w <= 22 {
            second_budget.saturating_sub(sub_w).min(max_tail)
        } else {
            23.min(max_tail)
        };
        let sub_max = second_budget
            .saturating_sub(tail_reserved)
            .max(12)
            .min(second_budget);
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

fn render_detail_pane(
    frame: &mut Frame,
    area: Rect,
    app: &mut App,
    rendered_links: &mut Vec<RenderedLink>,
) {
    let is_focused = app.focus == PaneFocus::Detail && app.modal.is_none();
    let border_style = if is_focused {
        styled(Some("cyan"), true, false, app.no_color)
    } else {
        styled(None, false, true, app.no_color)
    };
    let title = if is_focused {
        " 詳細・操作 [操作選択中 / Esc で一覧へ] "
    } else {
        " 詳細・次の操作 "
    };
    let block = Block::default()
        .borders(Borders::ALL)
        .border_style(border_style)
        .title(fit_text(title, area.width.saturating_sub(2) as usize));
    let inner = block.inner(area);
    frame.render_widget(block, area);

    if inner.width < 6 || inner.height < 2 {
        app.actions_visible = false;
        return;
    }

    let Some(item) = app.selected_item().cloned() else {
        app.actions_visible = false;
        let empty = Paragraph::new(Line::from(Span::styled(
            "項目を選ぶと詳細と操作を表示する",
            styled(None, false, true, app.no_color),
        )));
        frame.render_widget(empty, inner);
        return;
    };

    let Some(detail) = &item.detail else {
        app.actions_visible = false;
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
    let max_actions_h = if is_focused {
        (inner.height / 2).max(3)
    } else {
        (inner.height * 2 / 5).max(3)
    };
    let actions_height = if actions_len == 0 {
        0
    } else {
        (actions_len as u16 + 1).min(max_actions_h).min(inner.height.saturating_sub(2))
    };

    let (info_area, actions_area) = if actions_height >= 2 && inner.height >= actions_height + 2 {
        let split = Layout::default()
            .direction(Direction::Vertical)
            .constraints([Constraint::Min(2), Constraint::Length(actions_height)])
            .split(inner);
        (split[0], Some(split[1]))
    } else {
        (inner, None)
    };

    app.actions_visible = actions_area.is_some();
    app.detail_page_height = (info_area.height as usize).max(1);

    let (scroll_title, max_scroll) = render_detail_lines(
        frame,
        info_area,
        detail,
        app.detail_scroll,
        app.no_color,
        app.snapshot.links_enabled,
        rendered_links,
    );
    app.detail_max_scroll = max_scroll;
    app.detail_scroll = app.detail_scroll.min(max_scroll);

    if let Some(scroll_label) = scroll_title {
        let bottom_block = Block::default()
            .borders(Borders::BOTTOM)
            .border_style(border_style)
            .title_bottom(Line::from(Span::styled(
                fit_text(&scroll_label, area.width.saturating_sub(2) as usize),
                styled(None, false, true, app.no_color),
            )));
        frame.render_widget(bottom_block, area);
    }

    if let Some(act_area) = actions_area {
        render_actions(
            frame,
            act_area,
            detail,
            app.action_index,
            is_focused,
            app.no_color,
        );
    }
}

struct RowLinkPlacement {
    col_offset: u16,
    text: String,
    url: String,
}

struct RenderedDetailRow {
    line: Line<'static>,
    links: Vec<RowLinkPlacement>,
}

fn link_ranges(value: &str, links: &[LinkSpan]) -> Vec<(usize, usize, String)> {
    let mut ranges = Vec::new();
    let mut search_from = 0usize;
    for link in links {
        if link.text.is_empty() {
            continue;
        }
        let pos = value[search_from..]
            .find(&link.text)
            .map(|rel| search_from + rel)
            .or_else(|| value.find(&link.text));
        if let Some(start) = pos {
            let end = start + link.text.len();
            ranges.push((start, end, link.url.clone()));
            search_from = end;
        }
    }
    ranges
}

fn slice_row_links(
    value: &str,
    row_start: usize,
    row_end: usize,
    x_offset: usize,
    ranges: &[(usize, usize, String)],
) -> Vec<RowLinkPlacement> {
    let mut out = Vec::new();
    for (link_start, link_end, url) in ranges {
        let ov_start = row_start.max(*link_start);
        let ov_end = row_end.min(*link_end);
        if ov_start < ov_end && value.is_char_boundary(ov_start) && value.is_char_boundary(ov_end) {
            let col_offset = (x_offset + display_width(&value[row_start..ov_start])) as u16;
            out.push(RowLinkPlacement {
                col_offset,
                text: value[ov_start..ov_end].to_string(),
                url: url.clone(),
            });
        }
    }
    out
}

fn render_detail_lines(
    frame: &mut Frame,
    area: Rect,
    detail: &DetailData,
    scroll: usize,
    no_color: bool,
    links_enabled: bool,
    rendered_links: &mut Vec<RenderedLink>,
) -> (Option<String>, usize) {
    let limit = area.width as usize;
    let mut rows: Vec<RenderedDetailRow> = Vec::new();

    for row in wrap_text(&detail.heading, limit) {
        rows.push(RenderedDetailRow {
            line: Line::from(Span::styled(
                row.text,
                Style::default().add_modifier(Modifier::BOLD),
            )),
            links: Vec::new(),
        });
    }
    if !detail.status_text.is_empty() {
        for row in wrap_text(&detail.status_text, limit) {
            rows.push(RenderedDetailRow {
                line: Line::from(Span::styled(
                    row.text,
                    styled(detail.status_color.as_deref(), false, false, no_color),
                )),
                links: Vec::new(),
            });
        }
    }

    for entry in &detail.lines {
        let ranges = if links_enabled && !entry.links.is_empty() {
            link_ranges(&entry.value, &entry.links)
        } else {
            Vec::new()
        };
        match entry.kind.as_str() {
            "blank" => rows.push(RenderedDetailRow {
                line: Line::raw(""),
                links: Vec::new(),
            }),
            "kv" => {
                let label = entry.label.as_deref().unwrap_or("");
                for row in wrap_kv_spanned(label, &entry.value, limit) {
                    let line = if let Some(l) = row.label {
                        Line::from(vec![
                            Span::styled(format!("{l}: "), styled(None, false, true, no_color)),
                            Span::styled(
                                row.text,
                                styled(entry.color.as_deref(), entry.bold, entry.dim, no_color),
                            ),
                        ])
                    } else {
                        Line::from(Span::styled(
                            row.text,
                            styled(entry.color.as_deref(), entry.bold, entry.dim, no_color),
                        ))
                    };
                    let row_links = slice_row_links(
                        &entry.value,
                        row.value_start,
                        row.value_end,
                        row.x_offset,
                        &ranges,
                    );
                    rows.push(RenderedDetailRow {
                        line,
                        links: row_links,
                    });
                }
            }
            _ => {
                for row in wrap_text(&entry.value, limit) {
                    let row_end = row.start + row.text.len();
                    let row_links = slice_row_links(&entry.value, row.start, row_end, 0, &ranges);
                    rows.push(RenderedDetailRow {
                        line: Line::from(Span::styled(
                            row.text,
                            styled(entry.color.as_deref(), entry.bold, entry.dim, no_color),
                        )),
                        links: row_links,
                    });
                }
            }
        }
    }

    let height = area.height as usize;
    let total = rows.len();
    let needs_scroll = total > height && height >= 1;
    let body_height = height;
    let max_scroll = total.saturating_sub(body_height);
    let clamped = scroll.min(max_scroll);

    let mut visible: Vec<Line> = Vec::with_capacity(height);
    for (offset, row) in rows.into_iter().skip(clamped).take(body_height).enumerate() {
        if links_enabled && !row.links.is_empty() {
            for link in row.links {
                let link_w = display_width(&link.text) as u16;
                if link.col_offset + link_w <= area.width {
                    rendered_links.push(RenderedLink {
                        x: area.x + link.col_offset,
                        y: area.y + offset as u16,
                        text: link.text,
                        url: link.url,
                    });
                }
            }
        }
        visible.push(row.line);
    }

    frame.render_widget(Paragraph::new(visible), area);
    if needs_scroll {
        let shown_end = (clamped + body_height).min(total);
        (
            Some(format!(
                " スクロール {}-{}/{} 行（Ctrl+D/U） ",
                clamped + 1,
                shown_end,
                total
            )),
            max_scroll,
        )
    } else {
        (None, max_scroll)
    }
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
    let total = detail.actions.len();
    let body_rows = area.height.saturating_sub(1) as usize;
    let start = if action_index >= body_rows && body_rows > 0 {
        action_index + 1 - body_rows
    } else {
        0
    };
    let hidden_above = start;
    let hidden_below = total.saturating_sub(start + body_rows);

    let mut scroll_hint = String::new();
    if hidden_above > 0 {
        scroll_hint.push_str(&format!(" ↑{hidden_above}"));
    }
    if hidden_below > 0 {
        scroll_hint.push_str(&format!(" ↓{hidden_below}"));
    }
    let header_text = if scroll_hint.is_empty() {
        "── 操作（キーで即実行 / Enter で選択）──".to_string()
    } else {
        format!("── 操作{scroll_hint} ──")
    };
    let mut lines = vec![Line::from(Span::styled(
        fit_text(&header_text, limit),
        styled(
            if is_focused { Some("cyan") } else { None },
            is_focused,
            !is_focused,
            no_color,
        ),
    ))];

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
                styled(
                    if selected { Some("cyan") } else { None },
                    selected,
                    false,
                    no_color,
                ),
            ),
            Span::styled(key_badge, styled(Some("yellow"), true, false, no_color)),
            Span::styled(label, label_style),
        ]));
    }
    frame.render_widget(Paragraph::new(lines), area);
}

fn render_footer(frame: &mut Frame, area: Rect, app: &App) {
    let limit = area.width as usize;
    let candidates: &[&str] = if app.search_editing {
        &[
            "入力: 絞り込み  Enter: 確定  Esc: 解除  Ctrl+C: 終了",
            "Enter: 確定  Esc: 解除  Ctrl+C: 終了",
        ]
    } else if app.focus == PaneFocus::Detail {
        &[
            "↑↓: 操作を選ぶ  Enter: 実行  PgUp/PgDn: 詳細スクロール  o: Rex で表示  Esc/Tab: 一覧へ  q: 終了",
            "↑↓: 操作  Enter: 実行  o: Rex で表示  Esc: 一覧へ  q: 終了",
            "Enter: 実行  o: Rex で表示  Esc: 一覧へ  q",
            "o: Rex で表示  Esc: 戻る  q",
        ]
    } else {
        &[
            "↑↓/jk: 移動  ←→: タブ  Enter/Tab: 操作  /: 検索  f: 要対応絞込  u: 未管理  o: Rex で表示  q: 終了",
            "↑↓: 移動  ←→: タブ  Enter/Tab: 操作  /: 検索  f: 絞込  o: Rex で表示  q: 終了",
            "Enter/Tab: 操作  o: Rex で表示  ←→: タブ  /: 検索  q: 終了",
            "Enter: 操作  o: Rex で表示  ←→: タブ  q: 終了",
            "o: Rex で表示  ←→  q: 終了",
        ]
    };
    let chosen = candidates
        .iter()
        .copied()
        .find(|line| display_width(line) <= limit)
        .unwrap_or_else(|| *candidates.last().unwrap());
    frame.render_widget(
        Paragraph::new(Line::from(Span::styled(
            fit_text(chosen, limit),
            styled(None, false, true, app.no_color),
        ))),
        area,
    );
}
