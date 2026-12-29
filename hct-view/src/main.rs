mod app;
mod modal_ui;
mod prompt;
mod protocol;
mod text;
mod ui;

use std::env;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Write};
use std::os::fd::FromRawFd;
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use crossterm::cursor::{Hide, MoveTo};
use crossterm::event::{self, DisableBracketedPaste, EnableBracketedPaste, Event};
use crossterm::execute;
use crossterm::terminal::{
    EnterAlternateScreen, LeaveAlternateScreen, disable_raw_mode, enable_raw_mode,
};
use ratatui::Terminal;
use ratatui::backend::{Backend, ClearType, CrosstermBackend, TestBackend, WindowSize};
use ratatui::buffer::Cell;
use ratatui::layout::{Position, Size};

struct FullscreenBackend(CrosstermBackend<io::Stdout>);

impl Backend for FullscreenBackend {
    type Error = io::Error;

    fn draw<'a, I>(&mut self, content: I) -> io::Result<()>
    where
        I: Iterator<Item = (u16, u16, &'a Cell)>,
    {
        self.0.draw(content)
    }

    fn hide_cursor(&mut self) -> io::Result<()> {
        self.0.hide_cursor()
    }

    fn show_cursor(&mut self) -> io::Result<()> {
        self.0.show_cursor()
    }

    fn get_cursor_position(&mut self) -> io::Result<Position> {
        Ok(Position::ORIGIN)
    }

    fn set_cursor_position<P: Into<Position>>(&mut self, position: P) -> io::Result<()> {
        self.0.set_cursor_position(position)
    }

    fn clear(&mut self) -> io::Result<()> {
        self.0.clear()
    }

    fn clear_region(&mut self, clear_type: ClearType) -> io::Result<()> {
        self.0.clear_region(clear_type)
    }

    fn size(&self) -> io::Result<Size> {
        self.0.size()
    }

    fn window_size(&mut self) -> io::Result<WindowSize> {
        self.0.window_size()
    }

    fn flush(&mut self) -> io::Result<()> {
        Backend::flush(&mut self.0)
    }
}

use crate::app::App;
use crate::protocol::{BackendMessage, FrontendMessage, Snapshot};
use crate::ui::RenderedLink;

enum LoopEvent {
    Backend(BackendMessage),
    BackendClosed,
    Term(Event),
}

struct TerminalGuard;

impl TerminalGuard {
    fn enter() -> io::Result<Self> {
        enable_raw_mode()?;
        let mut stdout = io::stdout();
        execute!(stdout, EnterAlternateScreen, EnableBracketedPaste)?;
        Ok(Self)
    }
}

impl Drop for TerminalGuard {
    fn drop(&mut self) {
        let mut stdout = io::stdout();
        let _ = execute!(stdout, DisableBracketedPaste, LeaveAlternateScreen);
        let _ = disable_raw_mode();
        let _ = stdout.write_all(b"\x1b[?25h\x1b[0m\x1b]7501;state=clear\x1b\\");
        let _ = stdout.flush();
    }
}

struct Args {
    ipc_in_fd: Option<i32>,
    ipc_out_fd: Option<i32>,
    snapshot_path: Option<String>,
    state_out: Option<String>,
    dump_size: Option<(u16, u16)>,
}

fn parse_args() -> Result<Args, String> {
    let mut args = Args {
        ipc_in_fd: None,
        ipc_out_fd: None,
        snapshot_path: None,
        state_out: env::var("HCT_VIEW_STATE_FILE").ok().filter(|s| !s.is_empty()),
        dump_size: None,
    };
    let mut it = env::args().skip(1);
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--ipc-in-fd" => {
                let v = it.next().ok_or("--ipc-in-fd requires a value")?;
                args.ipc_in_fd = Some(v.parse().map_err(|_| "invalid --ipc-in-fd")?);
            }
            "--ipc-out-fd" => {
                let v = it.next().ok_or("--ipc-out-fd requires a value")?;
                args.ipc_out_fd = Some(v.parse().map_err(|_| "invalid --ipc-out-fd")?);
            }
            "--snapshot" => {
                args.snapshot_path = Some(it.next().ok_or("--snapshot requires a path")?);
            }
            "--state-out" => {
                args.state_out = Some(it.next().ok_or("--state-out requires a path")?);
            }
            "--dump" => {
                let v = it.next().ok_or("--dump requires COLSxROWS")?;
                let (c, r) = v.split_once('x').ok_or("invalid --dump size")?;
                let cols: u16 = c.parse().map_err(|_| "invalid cols")?;
                let rows: u16 = r.parse().map_err(|_| "invalid rows")?;
                args.dump_size = Some((cols, rows));
            }
            other => return Err(format!("unknown option: {other}")),
        }
    }
    Ok(args)
}

fn buffer_to_string(buffer: &ratatui::buffer::Buffer, cols: u16, rows: u16) -> String {
    let mut out = String::new();
    for y in 0..rows {
        let mut line = String::new();
        let mut x = 0u16;
        while x < cols {
            let sym = buffer[(x, y)].symbol();
            line.push_str(sym);
            let w = text::display_width(sym).max(1) as u16;
            x = x.saturating_add(w);
        }
        out.push_str(line.trim_end());
        out.push('\n');
    }
    out
}

fn render_dump(snapshot: Snapshot, cols: u16, rows: u16, no_color: bool) -> String {
    let backend = TestBackend::new(cols, rows);
    let mut terminal = Terminal::new(backend).unwrap();
    let mut app = App::new(no_color);
    app.apply_backend(BackendMessage::Snapshot { snapshot }, Instant::now());
    terminal.draw(|frame| {
        ui::render(frame, &mut app);
    }).unwrap();
    buffer_to_string(terminal.backend().buffer(), cols, rows)
}

fn write_osc8_links(links: &[RenderedLink]) {
    if links.is_empty() {
        return;
    }
    let mut stdout = io::stdout();
    let _ = execute!(stdout, Hide);
    for link in links {
        let _ = execute!(stdout, MoveTo(link.x, link.y));
        let _ = write!(stdout, "\x1b]8;;{}\x07{}\x1b]8;;\x07", link.url, link.text);
    }
    let _ = stdout.flush();
}

fn write_state(path: Option<&str>, app: &App, last: &mut String) {
    let Some(target) = path else {
        return;
    };
    let Ok(serialized) = serde_json::to_string(&app.state_dump()) else {
        return;
    };
    if serialized == *last {
        return;
    }
    let tmp = format!("{target}.tmp");
    if fs::write(&tmp, &serialized).is_ok() && fs::rename(&tmp, target).is_ok() {
        *last = serialized;
    }
}

fn send_messages(writer: &mut Option<File>, messages: &[FrontendMessage]) {
    let Some(file) = writer.as_mut() else {
        return;
    };
    for msg in messages {
        if let Ok(line) = serde_json::to_string(msg) {
            let _ = writeln!(file, "{line}");
        }
    }
    let _ = file.flush();
}

fn main() {
    let args = match parse_args() {
        Ok(a) => a,
        Err(e) => {
            eprintln!("hct-view: {e}");
            std::process::exit(2);
        }
    };
    let no_color = env::var_os("NO_COLOR").is_some();

    if let Some((cols, rows)) = args.dump_size {
        let Some(path) = args.snapshot_path else {
            eprintln!("hct-view: --dump requires --snapshot");
            std::process::exit(2);
        };
        let raw = fs::read_to_string(&path).unwrap_or_else(|e| {
            eprintln!("hct-view: {e}");
            std::process::exit(1);
        });
        let snapshot: Snapshot = serde_json::from_str(&raw).unwrap_or_else(|e| {
            eprintln!("hct-view: {e}");
            std::process::exit(1);
        });
        print!("{}", render_dump(snapshot, cols, rows, no_color));
        return;
    }

    let orig_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let mut stdout = io::stdout();
        let _ = execute!(stdout, DisableBracketedPaste, LeaveAlternateScreen);
        let _ = disable_raw_mode();
        let _ = stdout.write_all(b"\x1b[?25h\x1b[0m\x1b]7501;state=clear\x1b\\");
        let _ = stdout.flush();
        orig_hook(info);
    }));

    let _guard = match TerminalGuard::enter() {
        Ok(g) => g,
        Err(e) => {
            eprintln!("hct-view: terminal init failed: {e}");
            std::process::exit(1);
        }
    };

    let backend = FullscreenBackend(CrosstermBackend::new(io::stdout()));
    let mut terminal = match Terminal::new(backend) {
        Ok(t) => t,
        Err(e) => {
            eprintln!("hct-view: {e}");
            std::process::exit(1);
        }
    };

    let (tx, rx) = mpsc::channel::<LoopEvent>();

    let mut ipc_writer = args
        .ipc_out_fd
        .map(|fd| unsafe { File::from_raw_fd(fd) });

    if let Some(in_fd) = args.ipc_in_fd {
        let tx_ipc = tx.clone();
        thread::spawn(move || {
            let file = unsafe { File::from_raw_fd(in_fd) };
            let reader = BufReader::new(file);
            for line in reader.lines() {
                match line {
                    Ok(text) => {
                        if text.trim().is_empty() {
                            continue;
                        }
                        if let Ok(msg) = serde_json::from_str::<BackendMessage>(&text)
                            && tx_ipc.send(LoopEvent::Backend(msg)).is_err()
                        {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
            let _ = tx_ipc.send(LoopEvent::BackendClosed);
        });
    }

    let tx_term = tx.clone();
    thread::spawn(move || {
        loop {
            match event::read() {
                Ok(ev) => {
                    if tx_term.send(LoopEvent::Term(ev)).is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    });

    let mut app = App::new(no_color);
    if let Some(path) = args.snapshot_path
        && let Ok(raw) = fs::read_to_string(&path)
        && let Ok(snapshot) = serde_json::from_str::<Snapshot>(&raw)
    {
        let msgs = app.apply_backend(BackendMessage::Snapshot { snapshot }, Instant::now());
        send_messages(&mut ipc_writer, &msgs);
    }

    let _ = terminal.clear();
    let mut last_state = String::new();
    let mut dirty = true;

    while !app.should_quit {
        if dirty {
            let mut links = Vec::new();
            if terminal
                .draw(|frame| {
                    links = ui::render(frame, &mut app);
                })
                .is_err()
            {
                break;
            }
            write_osc8_links(&links);
            write_state(args.state_out.as_deref(), &app, &mut last_state);
            dirty = false;
        }

        match rx.recv_timeout(Duration::from_millis(80)) {
            Ok(LoopEvent::Backend(msg)) => {
                let out = app.apply_backend(msg, Instant::now());
                send_messages(&mut ipc_writer, &out);
                dirty = true;
            }
            Ok(LoopEvent::BackendClosed) => {
                app.should_quit = true;
            }
            Ok(LoopEvent::Term(ev)) => {
                let out = app.handle_event(ev, Instant::now());
                send_messages(&mut ipc_writer, &out);
                dirty = true;
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
        let tick_out = app.tick(Instant::now());
        if !tick_out.is_empty() {
            send_messages(&mut ipc_writer, &tick_out);
            dirty = true;
        }
    }
}

#[cfg(test)]
mod tests;
