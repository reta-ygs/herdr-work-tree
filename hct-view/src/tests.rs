use std::time::{Duration, Instant};

use crossterm::event::{Event, KeyCode, KeyEvent, KeyEventKind, KeyEventState, KeyModifiers};
use ratatui::Terminal;
use ratatui::backend::TestBackend;

use crate::app::{App, CONFIRM_WAIT, FilterMode, Modal, PaneFocus};
use crate::protocol::{
    ActionItem, BackendMessage, CountItem, DetailData, DetailLine, FrontendMessage, ListItem,
    PromptData, ResultData, SectionData, Snapshot, StyledText, TabData,
};
use crate::text::{display_width, fit_text, wrap_kv, wrap_text};
use crate::ui;

fn key(code: KeyCode) -> Event {
    Event::Key(KeyEvent::new(code, KeyModifiers::NONE))
}

fn key_mod(code: KeyCode, modifiers: KeyModifiers) -> Event {
    Event::Key(KeyEvent::new(code, modifiers))
}

fn key_repeat(code: KeyCode) -> Event {
    Event::Key(KeyEvent {
        code,
        modifiers: KeyModifiers::NONE,
        kind: KeyEventKind::Repeat,
        state: KeyEventState::NONE,
    })
}

fn sample_snapshot() -> Snapshot {
    Snapshot {
        revision: 1,
        counts: vec![
            CountItem {
                key: "user".into(),
                icon: "!".into(),
                name: "あなたの番".into(),
                short: "要対応".into(),
                value: "2".into(),
                color: Some("magenta".into()),
                dim: false,
            },
            CountItem {
                key: "resumable".into(),
                icon: "▸".into(),
                name: "再開できる".into(),
                short: "再開".into(),
                value: "1".into(),
                color: Some("green".into()),
                dim: false,
            },
            CountItem {
                key: "running".into(),
                icon: "⟳".into(),
                name: "動いている".into(),
                short: "稼働".into(),
                value: "1".into(),
                color: None,
                dim: false,
            },
        ],
        alerts: vec![StyledText {
            text: "利用上限: codex あと 1時間".into(),
            color: Some("red".into()),
            bold: false,
            dim: false,
        }],
        limits_text: "利用上限: codex あと 1時間".into(),
        show_unmanaged: false,
        unmanaged_count: 1,
        unmanaged_label: "未管理 1件を表示".into(),
        tabs: vec![
            TabData {
                id: "work".into(),
                label: "作業 3".into(),
                empty_message: "止まっているものはない".into(),
                empty_is_error: false,
                sections: vec![
                    SectionData {
                        title: Some("あなたの番 2".into()),
                        color: Some("magenta".into()),
                        dim: false,
                        items: vec![
                            ListItem {
                                key: "e:session:pay-api".into(),
                                group: "user".into(),
                                icon: "!".into(),
                                color: Some("magenta".into()),
                                lead: String::new(),
                                title: "決済サービスの二重請求を直す".into(),
                                subtitle: "pay-api · codex · shop".into(),
                                reason: "質問: タイムアウト時に自動再試行しますか？".into(),
                                problem: String::new(),
                                more: String::new(),
                                right_tags: vec!["ほか2件を止めている".into(), "2時間前".into()],
                                search_text: "pay-api 決済サービス 二重請求 タイムアウト".into(),
                                is_actionable: true,
                                can_open: true,
                                address: Some("t2".into()),
                                created_ms: Some(1000),
                                detail: Some(DetailData {
                                    heading: "決済サービスの二重請求を直す".into(),
                                    status_text: "! あなたの番  2時間前".into(),
                                    status_color: Some("magenta".into()),
                                    lines: vec![
                                        DetailLine {
                                            kind: "kv".into(),
                                            label: Some("質問".into()),
                                            value: "決済 API がタイムアウトしたときに自動で再試行するか、エラーとして返して手動再送にするか決めてください。".into(),
                                            color: None,
                                            bold: false,
                                            dim: false,
                                        },
                                        DetailLine {
                                            kind: "kv".into(),
                                            label: Some("止めている作業".into()),
                                            value: "web-checkout、stock-sync".into(),
                                            color: None,
                                            bold: false,
                                            dim: false,
                                        },
                                        DetailLine {
                                            kind: "kv".into(),
                                            label: Some("開く".into()),
                                            value: "hc attach t2".into(),
                                            color: None,
                                            bold: false,
                                            dim: false,
                                        },
                                    ],
                                    actions: vec![
                                        ActionItem {
                                            id: "x:option:1:q1".into(),
                                            label: "自動再試行する".into(),
                                            kind: "option".into(),
                                            shortcut: Some("1".into()),
                                            wait_id: Some("me/pay/q1".into()),
                                            requires_text: false,
                                            is_dangerous: false,
                                        },
                                        ActionItem {
                                            id: "x:option:2:q1".into(),
                                            label: "手動再送にする".into(),
                                            kind: "option".into(),
                                            shortcut: Some("2".into()),
                                            wait_id: Some("me/pay/q1".into()),
                                            requires_text: false,
                                            is_dangerous: false,
                                        },
                                        ActionItem {
                                            id: "x:answer:q1".into(),
                                            label: "文章で答える".into(),
                                            kind: "answer".into(),
                                            shortcut: Some("r".into()),
                                            wait_id: Some("me/pay/q1".into()),
                                            requires_text: true,
                                            is_dangerous: false,
                                        },
                                        ActionItem {
                                            id: "x:close".into(),
                                            label: "閉じる（残っているものを確かめる）".into(),
                                            kind: "close".into(),
                                            shortcut: Some("x".into()),
                                            wait_id: None,
                                            requires_text: false,
                                            is_dangerous: true,
                                        },
                                    ],
                                }),
                            },
                            ListItem {
                                key: "e:session:return-rules".into(),
                                group: "user".into(),
                                icon: "!".into(),
                                color: Some("magenta".into()),
                                lead: String::new(),
                                title: "返品ルールの仕様確認".into(),
                                subtitle: "return-rules · claude · shop".into(),
                                reason: "確認: 日をまたいだ返品の扱い".into(),
                                problem: String::new(),
                                more: String::new(),
                                right_tags: vec!["30分前".into()],
                                search_text: "return-rules 返品ルール 仕様確認".into(),
                                is_actionable: true,
                                can_open: true,
                                address: Some("t4".into()),
                                created_ms: Some(2000),
                                detail: Some(DetailData {
                                    heading: "返品ルールの仕様確認".into(),
                                    status_text: "! あなたの番  30分前".into(),
                                    status_color: Some("magenta".into()),
                                    lines: vec![],
                                    actions: vec![
                                        ActionItem {
                                            id: "x:approve:r1".into(),
                                            label: "承認する（文章は任意）".into(),
                                            kind: "approve".into(),
                                            shortcut: Some("a".into()),
                                            wait_id: Some("me/ret/r1".into()),
                                            requires_text: false,
                                            is_dangerous: false,
                                        },
                                        ActionItem {
                                            id: "x:changes:r1".into(),
                                            label: "変更を依頼する（文章が必要）".into(),
                                            kind: "changes".into(),
                                            shortcut: Some("c".into()),
                                            wait_id: Some("me/ret/r1".into()),
                                            requires_text: true,
                                            is_dangerous: false,
                                        },
                                    ],
                                }),
                            },
                        ],
                    },
                    SectionData {
                        title: Some("動いている 1".into()),
                        color: None,
                        dim: false,
                        items: vec![ListItem {
                            key: "e:session:mobile".into(),
                            group: "running".into(),
                            icon: "⟳".into(),
                            color: None,
                            lead: String::new(),
                            title: "モバイル通知の修正".into(),
                            subtitle: "mobile · codex".into(),
                            reason: "作業中: テストを実行中".into(),
                            problem: String::new(),
                            more: String::new(),
                            right_tags: vec!["5分前".into()],
                            search_text: "mobile モバイル通知".into(),
                            is_actionable: false,
                            can_open: true,
                            address: Some("t9".into()),
                            created_ms: Some(3000),
                            detail: None,
                        }],
                    },
                ],
            },
            TabData {
                id: "questions".into(),
                label: "質問 2".into(),
                empty_message: "答えを待っている質問はない".into(),
                empty_is_error: false,
                sections: vec![],
            },
        ],
    }
}

fn render_to_string(app: &mut App, cols: u16, rows: u16) -> String {
    let backend = TestBackend::new(cols, rows);
    let mut terminal = Terminal::new(backend).unwrap();
    terminal.draw(|f| ui::render(f, app)).unwrap();
    crate::buffer_to_string(terminal.backend().buffer(), cols, rows)
}

#[test]
fn japanese_wrapping_and_fitting_respect_display_width() {
    assert_eq!(display_width("あいう"), 6);
    assert_eq!(fit_text("決済サービスの二重請求", 10), "決済サー…");
    let wrapped = wrap_text("日本語の長い文章を折り返すテスト", 10);
    assert!(wrapped.len() >= 3);
    for row in &wrapped {
        assert!(display_width(&row.text) <= 10);
    }
    let kv = wrap_kv("質問", "タイムアウト時に自動再試行しますか？", 18);
    assert!(kv.len() >= 2);
    assert_eq!(kv[0].0.as_deref(), Some("質問"));
}

#[test]
fn wide_and_narrow_layouts_render_list_and_detail_together() {
    let mut app = App::new(true);
    let now = Instant::now();
    app.apply_backend(
        BackendMessage::Snapshot {
            snapshot: sample_snapshot(),
        },
        now,
    );

    let wide = render_to_string(&mut app, 130, 30);
    assert!(wide.contains("あなたの番 2"));
    assert!(wide.contains("❯ ! 決済サービスの二重請求を直す"));
    assert!(wide.contains("[1] 自動再試行する"));
    assert!(wide.contains("止めている作業: web-checkout、stock-sync"));

    let narrow = render_to_string(&mut app, 70, 24);
    assert!(narrow.contains("一覧 (3)"));
    assert!(narrow.contains("詳細・次の操作"));
    assert!(narrow.contains("[1] 自動再試行する"));
}

#[test]
fn search_and_actionable_filter_preserve_list_navigation() {
    let mut app = App::new(false);
    let now = Instant::now();
    app.apply_backend(
        BackendMessage::Snapshot {
            snapshot: sample_snapshot(),
        },
        now,
    );

    app.handle_event(key(KeyCode::Char('f')), now);
    assert_eq!(app.filter_mode, FilterMode::Actionable);
    assert_eq!(app.visible_items().len(), 2);

    app.handle_event(key(KeyCode::Char('/')), now);
    app.handle_event(key(KeyCode::Char('返')), now);
    app.handle_event(key(KeyCode::Char('品')), now);
    app.handle_event(key(KeyCode::Enter), now);
    assert!(!app.search_editing);
    assert_eq!(app.visible_items().len(), 1);
    assert_eq!(app.selected_key(), Some("e:session:return-rules"));

    let out = app.handle_event(key(KeyCode::Char('a')), now);
    assert_eq!(
        out,
        vec![FrontendMessage::Action {
            tab: "work".into(),
            key: "e:session:return-rules".into(),
            action_id: "x:approve:r1".into(),
            address: Some("t4".into()),
            created_ms: Some(2000),
            wait_id: Some("me/ret/r1".into()),
            revision: 1,
        }]
    );

    app.handle_event(key(KeyCode::Esc), now);
    assert!(app.search_query.is_empty());
    assert_eq!(app.visible_items().len(), 2);
}

#[test]
fn selection_stays_on_item_or_moves_to_neighbour_on_refresh() {
    let mut app = App::new(false);
    let now = Instant::now();
    app.apply_backend(
        BackendMessage::Snapshot {
            snapshot: sample_snapshot(),
        },
        now,
    );
    app.handle_event(key(KeyCode::Down), now);
    assert_eq!(app.selected_key(), Some("e:session:return-rules"));

    let mut updated = sample_snapshot();
    updated.revision = 2;
    updated.tabs[0].sections[0].items.remove(1);
    app.apply_backend(BackendMessage::Snapshot { snapshot: updated }, now);
    assert_eq!(app.selected_key(), Some("e:session:mobile"));
}

#[test]
fn prompt_input_enforces_required_cooldown_and_paste_return() {
    let mut app = App::new(false);
    let t0 = Instant::now();
    app.apply_backend(
        BackendMessage::Prompt {
            prompt: PromptData {
                request_id: "req-1".into(),
                mode: "input".into(),
                title: "回答: 変更を依頼".into(),
                confirm_title: "送る前の確認".into(),
                submit_label: "送る".into(),
                sending_label: "送信中…".into(),
                waiting_hint: String::new(),
                empty_label: "（文章なし）".into(),
                locked_hint: String::new(),
                armed_hint: String::new(),
                about: vec![("宛先".into(), "return-rules（t4）".into())],
                warning: String::new(),
                initial_text: String::new(),
                whole_preview_prefix: None,
                fixed_body: None,
                required: true,
                max_chars: 100,
                count_chars: true,
            },
        },
        t0,
    );

    let out = app.handle_event(key(KeyCode::Enter), t0 + Duration::from_secs(1));
    assert!(out.is_empty());
    let Modal::Prompt(state) = app.modal.as_ref().unwrap() else {
        panic!("expected prompt");
    };
    assert!(!state.confirming);
    assert_eq!(state.notice, "文章を入力する");

    let t1 = t0 + Duration::from_secs(2);
    app.handle_event(key(KeyCode::Char('直')), t1);
    app.handle_event(key(KeyCode::Char('す')), t1 + Duration::from_millis(10));
    app.handle_event(
        key_mod(KeyCode::Char('j'), KeyModifiers::CONTROL),
        t1 + Duration::from_millis(20),
    );
    app.handle_event(key(KeyCode::Char('急')), t1 + Duration::from_millis(30));
    let t2 = t1 + Duration::from_secs(1);
    app.handle_event(key(KeyCode::Enter), t2);
    assert!(matches!(app.modal, Some(Modal::Prompt(ref s)) if s.confirming));

    let too_soon = app.handle_event(key(KeyCode::Enter), t2 + Duration::from_millis(200));
    assert!(too_soon.is_empty());

    app.handle_event(Event::Paste("追記".into()), t2 + Duration::from_millis(400));
    let Modal::Prompt(state) = app.modal.as_ref().unwrap() else {
        panic!("expected prompt");
    };
    assert!(!state.confirming);
    assert_eq!(state.text, "直す\n急追記");

    let t3 = t2 + Duration::from_secs(2);
    app.handle_event(key(KeyCode::Enter), t3);
    let submitted = app.handle_event(key(KeyCode::Enter), t3 + CONFIRM_WAIT);
    assert_eq!(
        submitted,
        vec![FrontendMessage::PromptSubmit {
            request_id: "req-1".into(),
            text: "直す\n急追記".into(),
        }]
    );
}

#[test]
fn close_confirm_only_accepts_single_unpasted_y_after_cooldown_and_settle() {
    let mut app = App::new(false);
    let t0 = Instant::now();
    app.apply_backend(
        BackendMessage::Prompt {
            prompt: PromptData {
                request_id: "close-1".into(),
                mode: "close_confirm".into(),
                title: "セッションを閉じる".into(),
                confirm_title: "閉じる前の確認".into(),
                submit_label: "閉じる".into(),
                sending_label: "もう一度確かめてから閉じている…".into(),
                waiting_hint: String::new(),
                empty_label: String::new(),
                locked_hint: "閉じるなら、少し待ってから y を 1回だけ押す".into(),
                armed_hint: "y を受け付けた。まもなく閉じる。Esc でやめられる".into(),
                about: vec![("対象".into(), "pay-api（t2）".into())],
                warning: String::new(),
                initial_text: String::new(),
                whole_preview_prefix: None,
                fixed_body: Some("残っているものはない".into()),
                required: false,
                max_chars: 0,
                count_chars: false,
            },
        },
        t0,
    );

    assert!(app.handle_event(key(KeyCode::Enter), t0 + Duration::from_secs(1)).is_empty());
    assert!(app.handle_event(Event::Paste("y".into()), t0 + Duration::from_secs(2)).is_empty());
    assert!(app.handle_event(key_repeat(KeyCode::Char('y')), t0 + Duration::from_secs(3)).is_empty());

    let t4 = t0 + Duration::from_secs(4);
    assert!(app.handle_event(key(KeyCode::Char('y')), t4).is_empty());
    assert!(app.tick(t4 + Duration::from_millis(300)).is_empty());
    let out = app.tick(t4 + CONFIRM_WAIT);
    assert_eq!(
        out,
        vec![FrontendMessage::PromptSubmit {
            request_id: "close-1".into(),
            text: String::new(),
        }]
    );
}

#[test]
fn quick_ok_result_shows_banner_without_modal_while_error_shows_modal() {
    let mut app = App::new(false);
    let now = Instant::now();
    app.apply_backend(
        BackendMessage::Result {
            result: ResultData {
                ok: true,
                title: "回答を記録し、pay-api（t2）に送った".into(),
                lines: vec![],
                attach: None,
            },
        },
        now,
    );
    assert!(app.modal.is_none());
    assert_eq!(
        app.notice.as_ref().map(|n| n.text.as_str()),
        Some("回答を記録し、pay-api（t2）に送った")
    );

    app.apply_backend(
        BackendMessage::Result {
            result: ResultData {
                ok: false,
                title: "回答は記録したが、セッションには届いていない".into(),
                lines: vec![("理由".into(), "作業中".into())],
                attach: Some("hc attach t2".into()),
            },
        },
        now,
    );
    assert!(matches!(app.modal, Some(Modal::Result { .. })));
    app.handle_event(key(KeyCode::Enter), now);
    assert!(app.modal.is_none());
    assert_eq!(app.focus, PaneFocus::List);
}
