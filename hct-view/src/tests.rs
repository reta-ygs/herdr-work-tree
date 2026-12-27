use std::time::{Duration, Instant};

use crossterm::event::{Event, KeyCode, KeyEvent, KeyEventKind, KeyEventState, KeyModifiers};
use ratatui::Terminal;
use ratatui::backend::TestBackend;

use crate::app::{App, CURSOR_JUMP_GUARD, FilterMode, Modal, PaneFocus};
use crate::prompt::CONFIRM_WAIT;
use crate::protocol::{
    ActionItem, BackendMessage, CountItem, DetailData, DetailLine, FrontendMessage, LinkSpan,
    ListItem, PromptData, ResultData, SectionData, Snapshot, TabData,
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
        links_enabled: true,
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
        alerts: vec![],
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
                                            links: vec![],
                                        },
                                        DetailLine {
                                            kind: "kv".into(),
                                            label: Some("PR".into()),
                                            value: "acme/shop#41".into(),
                                            color: None,
                                            bold: false,
                                            dim: false,
                                            links: vec![LinkSpan {
                                                text: "acme/shop#41".into(),
                                                url: "https://github.com/acme/shop/pull/41".into(),
                                            }],
                                        },
                                        DetailLine {
                                            kind: "kv".into(),
                                            label: Some("止めている作業".into()),
                                            value: "web-checkout、stock-sync".into(),
                                            color: None,
                                            bold: false,
                                            dim: false,
                                            links: vec![],
                                        },
                                        DetailLine {
                                            kind: "kv".into(),
                                            label: Some("開く".into()),
                                            value: "hc attach t2".into(),
                                            color: None,
                                            bold: false,
                                            dim: false,
                                            links: vec![],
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
                                            id: "x:approve:r2".into(),
                                            label: "承認する 2/2: 仕様確認".into(),
                                            kind: "approve".into(),
                                            shortcut: None,
                                            wait_id: Some("me/pay/r2".into()),
                                            requires_text: false,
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

fn render_with_links(app: &mut App, cols: u16, rows: u16) -> (String, Vec<ui::RenderedLink>) {
    let backend = TestBackend::new(cols, rows);
    let mut terminal = Terminal::new(backend).unwrap();
    let mut links = Vec::new();
    terminal
        .draw(|f| {
            links = ui::render(f, app);
        })
        .unwrap();
    (
        crate::buffer_to_string(terminal.backend().buffer(), cols, rows),
        links,
    )
}

fn render_to_string(app: &mut App, cols: u16, rows: u16) -> String {
    render_with_links(app, cols, rows).0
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
fn wide_narrow_and_tiny_layouts_keep_actions_accessible_and_emit_links() {
    let mut app = App::new(true);
    let now = Instant::now();
    app.apply_backend(
        BackendMessage::Snapshot {
            snapshot: sample_snapshot(),
        },
        now,
    );

    let (wide, links) = render_with_links(&mut app, 130, 30);
    assert!(wide.contains("あなたの番 2"));
    assert!(wide.contains("❯ ! 決済サービスの二重請求を直す"));
    assert!(wide.contains("[1] 自動再試行する"));
    assert!(wide.contains("止めている作業: web-checkout、stock-sync"));
    assert!(links.iter().any(|l| l.url == "https://github.com/acme/shop/pull/41"));

    let narrow = render_to_string(&mut app, 70, 24);
    assert!(narrow.contains("一覧 (3)"));
    assert!(narrow.contains("詳細・次の操作"));
    assert!(narrow.contains("[1] 自動再試行する"));
    assert!(narrow.contains("利用上限: codex あと 1時間"));

    let tiny_list = render_to_string(&mut app, 60, 15);
    assert!(tiny_list.contains("一覧 (3)"));
    assert!(tiny_list.contains("o: Rex で表示"));
    assert!(tiny_list.contains("Enter/Tab: 操作"));
    assert!(!app.actions_visible);
    app.handle_event(key(KeyCode::Enter), now);
    assert_eq!(app.focus, PaneFocus::Detail);
    let tiny_detail = render_to_string(&mut app, 60, 15);
    assert!(app.actions_visible);
    assert!(tiny_detail.contains("[1] 自動再試行する"));
    assert!(tiny_detail.contains("決済 API がタイムアウト"));
    assert!(tiny_detail.contains("o: Rex で表示"));
}

#[test]
fn detail_scroll_reaches_final_line_without_overwriting_it() {
    let mut app = App::new(true);
    let now = Instant::now();
    let mut snap = sample_snapshot();
    snap.tabs[0].sections[0].items[0].detail.as_mut().unwrap().lines.push(DetailLine {
        kind: "kv".into(),
        label: Some("最終確認".into()),
        value: "FINAL_MARKER_LINE".into(),
        color: None,
        bold: false,
        dim: false,
        links: vec![],
    });
    app.apply_backend(BackendMessage::Snapshot { snapshot: snap }, now);
    app.detail_scroll = 999;
    let out = render_to_string(&mut app, 110, 16);
    assert!(out.contains("FINAL_MARKER_LINE"));
    assert!(out.contains("スクロール"));
}

#[test]
fn immediate_typing_after_prompt_open_never_inserts_spurious_newlines() {
    let mut app = App::new(false);
    let t0 = Instant::now();
    app.apply_backend(
        BackendMessage::Prompt {
            prompt: PromptData {
                request_id: "req-fast".into(),
                mode: "input".into(),
                title: "文章で答える".into(),
                confirm_title: "送る前の確認".into(),
                submit_label: "送る".into(),
                sending_label: "送信中…".into(),
                waiting_hint: String::new(),
                empty_label: "（文章なし）".into(),
                locked_hint: String::new(),
                armed_hint: String::new(),
                about: vec![("宛先".into(), "pay-api（t2）".into())],
                about_confirm: None,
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

    app.handle_event(key(KeyCode::Char('a')), t0 + Duration::from_millis(20));
    app.handle_event(key(KeyCode::Char('b')), t0 + Duration::from_millis(50));
    app.handle_event(key(KeyCode::Char('c')), t0 + Duration::from_millis(80));
    let Modal::Prompt(state) = app.modal.as_ref().unwrap() else {
        panic!("expected prompt");
    };
    assert_eq!(state.text, "abc");
}

#[test]
fn cursor_jump_guard_blocks_rapid_fire_mashing_and_clears_on_explicit_move() {
    let mut app = App::new(false);
    let t0 = Instant::now();
    app.apply_backend(
        BackendMessage::Snapshot {
            snapshot: sample_snapshot(),
        },
        t0,
    );
    assert_eq!(app.selected_key(), Some("e:session:pay-api"));

    let mut updated = sample_snapshot();
    updated.revision = 2;
    updated.tabs[0].sections[0].items.remove(0);
    app.apply_backend(
        BackendMessage::Snapshot { snapshot: updated },
        t0 + Duration::from_millis(100),
    );
    assert_eq!(app.selected_key(), Some("e:session:return-rules"));

    assert!(app.handle_event(key(KeyCode::Char('a')), t0 + Duration::from_millis(120)).is_empty());
    assert!(app.handle_event(key(KeyCode::Char('a')), t0 + Duration::from_millis(140)).is_empty());
    assert!(app.handle_event(key(KeyCode::Char('o')), t0 + Duration::from_millis(160)).is_empty());
    assert!(app.handle_event(key(KeyCode::Enter), t0 + Duration::from_millis(180)).is_empty());
    assert!(app.notice.as_ref().unwrap().text.contains("一覧が更新されたため操作を中止"));

    app.handle_event(key(KeyCode::Down), t0 + Duration::from_millis(200));
    app.handle_event(key(KeyCode::Up), t0 + Duration::from_millis(220));
    let allowed_after_move = app.handle_event(key(KeyCode::Char('a')), t0 + Duration::from_millis(240));
    assert_eq!(allowed_after_move.len(), 1);
    assert!(matches!(allowed_after_move[0], FrontendMessage::Action { ref key, .. } if key == "e:session:return-rules"));
    assert!(app.pending_request);

    app.apply_backend(
        BackendMessage::Notice {
            text: "対象の待ちが変わったため中止した".into(),
            is_error: true,
        },
        t0 + Duration::from_millis(260),
    );
    assert!(!app.pending_request);

    let mut updated3 = sample_snapshot();
    updated3.revision = 3;
    updated3.tabs[0].sections[0].items.remove(0);
    app.apply_backend(
        BackendMessage::Snapshot { snapshot: updated3 },
        t0 + Duration::from_millis(300),
    );
    let allowed_after_wait = app.handle_event(
        key(KeyCode::Char('o')),
        t0 + Duration::from_millis(300) + CURSOR_JUMP_GUARD,
    );
    assert_eq!(allowed_after_wait.len(), 1);
    assert!(matches!(allowed_after_wait[0], FrontendMessage::Open { ref key, .. } if key == "e:session:return-rules"));
}

#[test]
fn wrapped_url_emits_osc8_links_on_every_wrapped_segment() {
    let mut app = App::new(true);
    let now = Instant::now();
    let mut snap = sample_snapshot();
    let long_url = "https://github.com/acme/shop/pull/41";
    snap.tabs[0].sections[0].items[0].detail.as_mut().unwrap().lines = vec![DetailLine {
        kind: "kv".into(),
        label: Some("URL".into()),
        value: format!("https://linear.app/acme/issue/OPS-7、{long_url}"),
        color: None,
        bold: false,
        dim: false,
        links: vec![
            LinkSpan {
                text: "https://linear.app/acme/issue/OPS-7".into(),
                url: "https://linear.app/acme/issue/OPS-7".into(),
            },
            LinkSpan {
                text: long_url.into(),
                url: long_url.into(),
            },
        ],
    }];
    app.apply_backend(BackendMessage::Snapshot { snapshot: snap }, now);
    let (_, links) = render_with_links(&mut app, 110, 24);
    let pr_segments: Vec<&str> = links
        .iter()
        .filter(|l| l.url == long_url)
        .map(|l| l.text.as_str())
        .collect();
    assert!(pr_segments.len() >= 2);
    assert_eq!(pr_segments.concat(), long_url);
}

#[test]
fn multi_wait_second_action_can_be_invoked_via_detail_focus_and_pending_locks_input() {
    let mut app = App::new(false);
    let t0 = Instant::now();
    app.apply_backend(
        BackendMessage::Snapshot {
            snapshot: sample_snapshot(),
        },
        t0,
    );
    render_to_string(&mut app, 130, 30);

    app.handle_event(key(KeyCode::Tab), t0);
    assert_eq!(app.focus, PaneFocus::Detail);
    app.handle_event(key(KeyCode::Down), t0);
    app.handle_event(key(KeyCode::Down), t0);
    app.handle_event(key(KeyCode::Down), t0);
    let out = app.handle_event(key(KeyCode::Enter), t0);
    assert_eq!(
        out,
        vec![FrontendMessage::Action {
            tab: "work".into(),
            key: "e:session:pay-api".into(),
            action_id: "x:approve:r2".into(),
            address: Some("t2".into()),
            created_ms: Some(1000),
            wait_id: Some("me/pay/r2".into()),
            revision: 1,
        }]
    );
    assert!(app.pending_request);
    assert!(app.handle_event(key(KeyCode::Char('x')), t0).is_empty());
}

#[test]
fn search_and_actionable_filter_show_hidden_unmanaged_hint() {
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
    let screen = render_to_string(&mut app, 110, 24);
    assert!(screen.contains("未管理 1件隠蔽中 (u)"));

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
                about_confirm: None,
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

    let t1 = t0 + Duration::from_millis(1050);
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
fn close_confirm_disarms_when_warning_changes_and_requires_single_y() {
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
                about_confirm: None,
                warning: "初期警告".into(),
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
    app.apply_backend(
        BackendMessage::PromptWarning {
            request_id: "close-1".into(),
            warning: "エージェントが作業中になったため、閉じられない".into(),
            about: None,
            about_confirm: None,
        },
        t4 + Duration::from_millis(200),
    );
    assert!(app.tick(t4 + Duration::from_secs(2)).is_empty());

    let t5 = t4 + Duration::from_secs(3);
    assert!(app.handle_event(key(KeyCode::Char('y')), t5).is_empty());
    let out = app.tick(t5 + CONFIRM_WAIT);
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

#[test]
fn narrow_notice_wraps_full_attach_command() {
    let mut app = App::new(true);
    let now = Instant::now();
    app.apply_backend(
        BackendMessage::Snapshot {
            snapshot: sample_snapshot(),
        },
        now,
    );
    app.apply_backend(
        BackendMessage::Notice {
            text: "hc attach t2 を別のペインで実行する（既定ではない hc に接続している）".into(),
            is_error: false,
        },
        now,
    );
    let out = render_to_string(&mut app, 60, 15);
    let compact: String = out.chars().filter(|c| !c.is_whitespace()).collect();
    assert!(compact.contains("hcattacht2を別のペインで実行する（既定ではないhcに接続している）"));
}

#[test]
fn list_shows_scroll_indicators_when_items_overflow() {
    let mut app = App::new(true);
    let now = Instant::now();
    let mut snap = sample_snapshot();
    for i in 0..4 {
        snap.tabs[0].sections[0].items.push(ListItem {
            key: format!("e:session:extra-{i}"),
            group: "user".into(),
            icon: "!".into(),
            color: Some("magenta".into()),
            lead: String::new(),
            title: format!("追加作業 {i}"),
            subtitle: format!("extra-{i} · codex"),
            reason: "確認待ち".into(),
            problem: String::new(),
            more: String::new(),
            right_tags: vec![],
            search_text: String::new(),
            is_actionable: true,
            can_open: false,
            address: None,
            created_ms: None,
            detail: None,
        });
    }
    app.apply_backend(BackendMessage::Snapshot { snapshot: snap }, now);
    let top_screen = render_to_string(&mut app, 110, 16);
    assert!(top_screen.contains("↓ "));
}

#[test]
fn list_and_detail_cursor_wrap_and_state_dump_tracks_actions_and_right_tags() {
    let mut app = App::new(true);
    let now = Instant::now();
    let mut snap = sample_snapshot();
    snap.tabs[0].sections[0].items[0].right_tags = vec!["2件が待つ".into()];
    app.apply_backend(BackendMessage::Snapshot { snapshot: snap }, now);

    let d0 = app.state_dump();
    assert!(d0.text.contains("2件が待つ"));
    assert_eq!(d0.key, "e:session:pay-api");

    app.handle_event(key(KeyCode::Char('h')), now);
    assert_eq!(app.current_tab_id(), "work");

    app.handle_event(key(KeyCode::Up), now);
    assert_eq!(app.selected_key(), Some("e:session:mobile"));
    app.handle_event(key(KeyCode::Down), now);
    assert_eq!(app.selected_key(), Some("e:session:pay-api"));

    app.handle_event(key(KeyCode::Enter), now);
    assert_eq!(app.focus, PaneFocus::Detail);
    let a0 = app.state_dump();
    app.handle_event(key(KeyCode::Down), now);
    let a1 = app.state_dump();
    assert_ne!(a0.key, a1.key);
    assert!(a1.text.contains("❯ "));
    let action_count = app.selected_actions().len();
    assert!(action_count >= 2);
    for _ in 1..action_count {
        app.handle_event(key(KeyCode::Down), now);
    }
    let a_wrap = app.state_dump();
    assert_eq!(a_wrap.key, a0.key);
}

#[test]
fn subtitle_uses_unused_width_and_stacked_detail_expands_on_focus() {
    let mut app = App::new(true);
    let now = Instant::now();
    let mut snap = sample_snapshot();
    snap.tabs[0].sections[0].items[0].subtitle = "受付の作業 · gate · 作業中".into();
    snap.tabs[0].sections[0].items[0].reason = "自由回答".into();
    for i in 0..4 {
        snap.tabs[0].sections[0].items[0].detail.as_mut().unwrap().lines.push(DetailLine {
            kind: "kv".into(),
            label: Some(format!("項目{i}")),
            value: format!("値{i}"),
            color: None,
            bold: false,
            dim: false,
            links: vec![],
        });
    }
    snap.tabs[0].sections[0].items[0].detail.as_mut().unwrap().lines.push(DetailLine {
        kind: "kv".into(),
        label: Some("開く".into()),
        value: "hc attach t10".into(),
        color: None,
        bold: false,
        dim: false,
        links: vec![],
    });
    app.apply_backend(BackendMessage::Snapshot { snapshot: snap }, now);

    let wide100 = render_to_string(&mut app, 100, 36);
    assert!(wide100.contains("作業中"));
    assert!(wide100.contains("自由回答"));

    app.handle_event(key(KeyCode::Enter), now);
    assert_eq!(app.focus, PaneFocus::Detail);
    let stacked80 = render_to_string(&mut app, 80, 24);
    assert!(stacked80.contains("操作選択中"));
    assert!(stacked80.contains("hc attach t10"));
}

#[test]
fn cursor_survives_empty_outage_snapshot_and_restores_selected_question() {
    let mut app = App::new(true);
    let now = Instant::now();
    let full = sample_snapshot();
    app.apply_backend(BackendMessage::Snapshot { snapshot: full.clone() }, now);
    app.handle_event(key(KeyCode::Down), now);
    assert_eq!(app.selected_key(), Some("e:session:return-rules"));

    let mut outage = full.clone();
    outage.tabs[0].sections.clear();
    app.apply_backend(BackendMessage::Snapshot { snapshot: outage }, now);
    assert_eq!(app.selected_key(), None);

    app.apply_backend(BackendMessage::Snapshot { snapshot: full }, now);
    assert_eq!(app.selected_key(), Some("e:session:return-rules"));
}

#[test]
fn reason_unsent_not_truncated_and_attach_wraps_at_word_boundary_and_scroll_in_border() {
    let mut app = App::new(true);
    let now = Instant::now();
    let mut snap = sample_snapshot();
    snap.tabs[0].sections[0].items[0].subtitle = "gate · claude · hct.B1Fl7e".into();
    snap.tabs[0].sections[0].items[0].reason = "あなたの回答は未送信".into();
    snap.tabs[0].sections[0].items[0].detail.as_mut().unwrap().lines = vec![
        DetailLine {
            kind: "kv".into(),
            label: Some("開く".into()),
            value: "HC_SOCKET='/tmp/hct.WkqZZ0/core.sock' hc attach t3".into(),
            color: None,
            bold: false,
            dim: false,
            links: vec![],
        },
        DetailLine {
            kind: "note".into(),
            label: None,
            value: "ここからは送れない。開いて答える".into(),
            color: Some("yellow".into()),
            bold: false,
            dim: false,
            links: vec![],
        },
    ];
    app.apply_backend(BackendMessage::Snapshot { snapshot: snap }, now);

    let out100 = render_to_string(&mut app, 100, 36);
    assert!(out100.contains("あなたの回答は未送信"));
    assert!(out100.contains("hc attach t3"));
    assert!(out100.contains("ここからは送れない。開いて答える"));

    let mut gone_snap = sample_snapshot();
    gone_snap.tabs[0].sections[0].items[0].subtitle = "セッションなし · spare".into();
    gone_snap.tabs[0].sections[0].items[0].reason = "この確認への回答を待っている".into();
    app.apply_backend(BackendMessage::Snapshot { snapshot: gone_snap }, now);
    let gone100 = render_to_string(&mut app, 100, 36);
    assert!(gone100.contains("セッションなし · spare"));

    let mut unsent_long = sample_snapshot();
    unsent_long.tabs[0].sections[0].items[0].subtitle = "gate · claude · hct.9mrSnY".into();
    unsent_long.tabs[0].sections[0].items[0].reason = "あなたの回答は未送信（宛先のエージェントが待機中ではない）".into();
    app.apply_backend(BackendMessage::Snapshot { snapshot: unsent_long }, now);
    let unsent100 = render_to_string(&mut app, 100, 36);
    assert!(unsent100.contains("あなたの回答は未送信"));

    app.apply_backend(
        BackendMessage::Prompt {
            prompt: PromptData {
                request_id: "req-small-opt".into(),
                mode: "input".into(),
                title: "選択肢で答える（補足は任意）".into(),
                confirm_title: "送る前の確認".into(),
                submit_label: "送る".into(),
                sending_label: "送信中…".into(),
                waiting_hint: String::new(),
                empty_label: "（補足なし）".into(),
                locked_hint: String::new(),
                armed_hint: String::new(),
                about: vec![
                    ("宛先".into(), "gate（t4）  待機中".into()),
                    ("質問".into(), "1 番の檻と2 番の檻と3 番の檻と4 番の檻と5 番の檻と6 番の檻と7 番の檻のうち、先に直すのはどれですか？".into()),
                    ("答え".into(), "8 番から直す".into()),
                ],
                about_confirm: None,
                warning: String::new(),
                initial_text: String::new(),
                whole_preview_prefix: Some("8 番から直す".into()),
                fixed_body: None,
                required: false,
                max_chars: 3988,
                count_chars: true,
            },
        },
        now,
    );
    let modal60 = render_to_string(&mut app, 60, 15);
    assert!(modal60.contains("答え: 8 番から直す"));
    app.modal = None;

    let mut small_snap = sample_snapshot();
    small_snap.tabs[0].sections[0].items[0].detail.as_mut().unwrap().actions = vec![
        ActionItem {
            id: "x:message".into(),
            label: "メッセージを送る".into(),
            kind: "message".into(),
            shortcut: Some("m".into()),
            wait_id: None,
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
    ];
    small_snap.tabs[0].sections[0].items[0].detail.as_mut().unwrap().lines = vec![
        DetailLine { kind: "kv".into(), label: Some("待っているもの 1/2".into()), value: "lead の完了: leadの作業".into(), color: None, bold: false, dim: false, links: vec![] },
        DetailLine { kind: "kv".into(), label: Some("終わったら".into()), value: "leadの後の手順".into(), color: None, bold: false, dim: false, links: vec![] },
        DetailLine { kind: "kv".into(), label: Some("相手".into()), value: "lead".into(), color: None, bold: false, dim: false, links: vec![] },
        DetailLine { kind: "kv".into(), label: Some("対象".into()), value: "work:lead".into(), color: None, bold: false, dim: false, links: vec![] },
        DetailLine { kind: "kv".into(), label: Some("解消する".into()), value: "hct ok work-11111111".into(), color: None, bold: false, dim: true, links: vec![] },
        DetailLine { kind: "kv".into(), label: Some("取り消す".into()), value: "hct cancel work-11111111".into(), color: None, bold: false, dim: true, links: vec![] },
    ];
    app.apply_backend(BackendMessage::Snapshot { snapshot: small_snap }, now);
    app.handle_event(key(KeyCode::Enter), now);
    let out60 = render_to_string(&mut app, 60, 15);
    assert!(out60.contains("leadの後の手順"));
    assert!(out60.contains("hct ok work-11111111"));
    assert!(out60.contains("スクロール"));
    assert!(app.detail_page_height <= 7);
    app.handle_event(key(KeyCode::PageDown), now);
    assert_eq!(app.detail_scroll, app.detail_page_height.min(app.detail_max_scroll));
}

#[test]
fn detail_scroll_clamps_at_bottom_and_after_resize_so_single_pageup_scrolls_back() {
    let mut app = App::new(true);
    let now = Instant::now();
    let mut snap = sample_snapshot();
    for i in 0..16 {
        snap.tabs[0].sections[0].items[0].detail.as_mut().unwrap().lines.push(DetailLine {
            kind: "kv".into(),
            label: Some(format!("行{i}")),
            value: format!("詳細テキスト {i}"),
            color: None,
            bold: false,
            dim: false,
            links: vec![],
        });
    }
    app.apply_backend(BackendMessage::Snapshot { snapshot: snap }, now);
    app.handle_event(key(KeyCode::Enter), now);
    let _ = render_to_string(&mut app, 60, 15);
    for _ in 0..15 {
        app.handle_event(key(KeyCode::PageDown), now);
        let _ = render_to_string(&mut app, 60, 15);
    }
    let at_bottom = app.detail_scroll;
    app.handle_event(key(KeyCode::PageDown), now);
    app.handle_event(key(KeyCode::PageDown), now);
    app.handle_event(key(KeyCode::PageDown), now);
    assert_eq!(app.detail_scroll, at_bottom);

    app.handle_event(key(KeyCode::PageUp), now);
    assert!(app.detail_scroll < at_bottom);

    for _ in 0..5 {
        app.handle_event(key(KeyCode::PageDown), now);
        let _ = render_to_string(&mut app, 60, 15);
    }
    let _ = render_to_string(&mut app, 110, 26);
    let after_resize_bottom = app.detail_scroll;
    assert!(after_resize_bottom < at_bottom);
    app.handle_event(key(KeyCode::PageUp), now);
    assert!(app.detail_scroll < after_resize_bottom || after_resize_bottom == 0);
}
