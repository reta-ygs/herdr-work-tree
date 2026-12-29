use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum BackendMessage {
    Snapshot {
        snapshot: Snapshot,
    },
    Notice {
        text: String,
        #[serde(default)]
        is_error: bool,
    },
    Prompt {
        prompt: PromptData,
    },
    PromptWarning {
        request_id: String,
        warning: String,
        #[serde(default)]
        about: Option<Vec<(String, String)>>,
        #[serde(default)]
        about_confirm: Option<Vec<(String, String)>>,
    },
    Result {
        result: ResultData,
    },
    Busy {
        text: String,
    },
    Shutdown,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum FrontendMessage {
    Select {
        tab: String,
        key: String,
        address: Option<String>,
    },
    Focus {
        focus: String,
        key: String,
    },
    Open {
        tab: String,
        key: String,
        address: Option<String>,
        created_ms: Option<u64>,
        revision: u64,
    },
    ToggleUnmanaged,
    Action {
        tab: String,
        key: String,
        action_id: String,
        address: Option<String>,
        created_ms: Option<u64>,
        wait_id: Option<String>,
        revision: u64,
    },
    PromptSubmit {
        request_id: String,
        text: String,
    },
    PromptCancel {
        request_id: String,
        text: String,
    },
    Refresh,
    Quit,
}

#[derive(Debug, Clone, Serialize)]
pub struct StateDump {
    pub tab: String,
    pub key: String,
    pub focus: String,
    pub modal: String,
    pub revision: u64,
    pub text: String,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Default, Deserialize)]
pub struct Snapshot {
    pub revision: u64,
    #[serde(default)]
    pub links_enabled: bool,
    #[serde(default)]
    pub counts: Vec<CountItem>,
    #[serde(default)]
    pub alerts: Vec<StyledText>,
    #[serde(default)]
    pub limits_text: String,
    #[serde(default)]
    pub show_unmanaged: bool,
    #[serde(default)]
    pub unmanaged_count: usize,
    #[serde(default)]
    pub unmanaged_label: String,
    #[serde(default)]
    pub tabs: Vec<TabData>,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
pub struct CountItem {
    pub key: String,
    pub icon: String,
    pub name: String,
    pub short: String,
    pub value: String,
    pub color: Option<String>,
    #[serde(default)]
    pub dim: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct StyledText {
    pub text: String,
    pub color: Option<String>,
    #[serde(default)]
    pub bold: bool,
    #[serde(default)]
    pub dim: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TabData {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub empty_message: String,
    #[serde(default)]
    pub empty_is_error: bool,
    #[serde(default)]
    pub sections: Vec<SectionData>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SectionData {
    pub title: Option<String>,
    pub color: Option<String>,
    #[serde(default)]
    pub dim: bool,
    #[serde(default)]
    pub items: Vec<ListItem>,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
pub struct ListItem {
    pub key: String,
    pub group: String,
    #[serde(default)]
    pub icon: String,
    pub color: Option<String>,
    #[serde(default)]
    pub lead: String,
    pub title: String,
    #[serde(default)]
    pub subtitle: String,
    #[serde(default)]
    pub reason: String,
    #[serde(default)]
    pub problem: String,
    #[serde(default)]
    pub more: String,
    #[serde(default)]
    pub right_tags: Vec<String>,
    #[serde(default)]
    pub search_text: String,
    #[serde(default)]
    pub is_actionable: bool,
    #[serde(default)]
    pub can_open: bool,
    pub address: Option<String>,
    pub created_ms: Option<u64>,
    pub detail: Option<DetailData>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DetailData {
    pub heading: String,
    #[serde(default)]
    pub status_text: String,
    pub status_color: Option<String>,
    #[serde(default)]
    pub lines: Vec<DetailLine>,
    #[serde(default)]
    pub actions: Vec<ActionItem>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct LinkSpan {
    pub text: String,
    pub url: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DetailLine {
    pub kind: String,
    pub label: Option<String>,
    #[serde(default)]
    pub value: String,
    pub color: Option<String>,
    #[serde(default)]
    pub bold: bool,
    #[serde(default)]
    pub dim: bool,
    #[serde(default)]
    pub links: Vec<LinkSpan>,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
pub struct ActionItem {
    pub id: String,
    pub label: String,
    pub kind: String,
    pub shortcut: Option<String>,
    pub wait_id: Option<String>,
    #[serde(default)]
    pub requires_text: bool,
    #[serde(default)]
    pub is_dangerous: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct PromptData {
    pub request_id: String,
    pub mode: String,
    pub title: String,
    pub confirm_title: String,
    pub submit_label: String,
    pub sending_label: String,
    #[serde(default)]
    pub waiting_hint: String,
    #[serde(default)]
    pub empty_label: String,
    #[serde(default)]
    pub locked_hint: String,
    #[serde(default)]
    pub armed_hint: String,
    #[serde(default)]
    pub about: Vec<(String, String)>,
    #[serde(default)]
    pub about_confirm: Option<Vec<(String, String)>>,
    #[serde(default)]
    pub warning: String,
    #[serde(default)]
    pub initial_text: String,
    pub whole_preview_prefix: Option<String>,
    pub fixed_body: Option<String>,
    #[serde(default)]
    pub required: bool,
    #[serde(default)]
    pub max_chars: usize,
    #[serde(default)]
    pub count_chars: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ResultData {
    #[serde(default)]
    pub ok: bool,
    pub title: String,
    #[serde(default)]
    pub lines: Vec<(String, String)>,
    pub attach: Option<String>,
}
