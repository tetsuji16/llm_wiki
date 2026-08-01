use std::{
    collections::HashMap,
    convert::Infallible,
    env, fs,
    io::SeekFrom,
    net::{IpAddr, SocketAddr},
    path::{Component, Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use argon2::{
    password_hash::{rand_core::OsRng, PasswordHash, PasswordHasher, PasswordVerifier, SaltString},
    Argon2,
};
use axum::{
    body::Body,
    extract::{ConnectInfo, DefaultBodyLimit, Multipart, Path as AxumPath, Query, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse, Response,
    },
    routing::{get, post},
    Json, Router,
};
use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio_util::io::ReaderStream;
use tower_http::{
    services::{ServeDir, ServeFile},
    trace::TraceLayer,
};
use uuid::Uuid;

use crate::commands;

const SESSION_COOKIE: &str = "llm_wiki_session";
const SESSION_TTL: Duration = Duration::from_secs(12 * 60 * 60);

#[derive(Clone)]
struct WebState {
    projects_root: PathBuf,
    config_root: PathBuf,
    users: Arc<Mutex<Vec<UserAccount>>>,
    sessions: Arc<Mutex<HashMap<String, Session>>>,
    login_attempts: Arc<Mutex<HashMap<IpAddr, Vec<Instant>>>>,
    client: reqwest::Client,
    events: tokio::sync::broadcast::Sender<String>,
    watcher: Arc<Mutex<Option<RecommendedWatcher>>>,
}

#[derive(Clone)]
struct Session {
    user: String,
    display_name: String,
    role: UserRole,
    csrf: String,
    expires_at: Instant,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionResponse {
    authenticated: bool,
    user: Option<String>,
    display_name: Option<String>,
    role: Option<UserRole>,
    csrf_token: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum UserRole {
    Admin,
    Editor,
    Reviewer,
    Viewer,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UserAccount {
    username: String,
    display_name: String,
    role: UserRole,
    password_hash: String,
    active: bool,
    created_at: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct UserResponse {
    username: String,
    display_name: String,
    role: UserRole,
    active: bool,
    created_at: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateUserRequest {
    username: String,
    display_name: String,
    role: UserRole,
    password: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateUserRequest {
    display_name: String,
    role: UserRole,
    active: bool,
    #[serde(default)]
    password: String,
}

#[derive(Debug, Deserialize)]
struct LoginRequest {
    username: String,
    password: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectResponse {
    id: String,
    name: String,
    path: String,
}

#[derive(Debug, Deserialize)]
struct CreateProjectRequest {
    name: String,
}

#[derive(Debug, Deserialize)]
struct FileQuery {
    path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WriteFileRequest {
    path: String,
    contents: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RestoreHistoryRequest {
    path: String,
    entry_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SubmitChatFeedbackRequest {
    verdict: String,
    #[serde(default)]
    path: String,
    base_hash: String,
    #[serde(default)]
    question: String,
    #[serde(default)]
    answer_excerpt: String,
    #[serde(default)]
    correction_type: String,
    #[serde(default)]
    correction_summary: String,
    #[serde(default)]
    corrected_contents: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChatFeedbackRecord {
    id: String,
    page_path: String,
    verdict: String,
    status: String,
    reviewer: String,
    reviewer_display_name: String,
    question: String,
    answer_excerpt: String,
    correction_type: String,
    correction_summary: String,
    original_hash: String,
    resulting_hash: String,
    created_at: i64,
}

#[derive(Debug, Deserialize)]
struct SearchRequest {
    query: String,
    #[serde(default)]
    top_k: Option<usize>,
    #[serde(default)]
    include_content: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ServerSettings {
    llm_provider: String,
    llm_base_url: String,
    llm_model: String,
    #[serde(default)]
    llm_api_key: String,
    embedding_base_url: String,
    embedding_model: String,
}

impl Default for ServerSettings {
    fn default() -> Self {
        Self {
            llm_provider: env::var("LLM_WIKI_LLM_PROVIDER").unwrap_or_else(|_| "ollama".into()),
            llm_base_url: env::var("LLM_WIKI_LLM_BASE_URL")
                .unwrap_or_else(|_| "http://host.docker.internal:11434".into()),
            llm_model: env::var("LLM_WIKI_LLM_MODEL").unwrap_or_default(),
            llm_api_key: env::var("LLM_WIKI_LLM_API_KEY").unwrap_or_default(),
            embedding_base_url: env::var("LLM_WIKI_EMBEDDING_BASE_URL")
                .unwrap_or_else(|_| "http://host.docker.internal:11434/v1/embeddings".into()),
            embedding_model: env::var("LLM_WIKI_EMBEDDING_MODEL").unwrap_or_default(),
        }
    }
}

#[derive(Debug, Deserialize)]
struct ChatRequest {
    messages: Vec<Value>,
    #[serde(default)]
    model: Option<String>,
}

#[derive(Debug, Deserialize)]
struct IngestRequest {
    path: String,
}

pub async fn run() -> Result<(), String> {
    commands::fs::set_resource_dir_hint(PathBuf::from(
        env::var("LLM_WIKI_RESOURCE_DIR").unwrap_or_else(|_| "/app".into()),
    ));
    let projects_root = PathBuf::from(
        env::var("LLM_WIKI_PROJECTS_ROOT").unwrap_or_else(|_| "/data/projects".into()),
    );
    let config_root =
        PathBuf::from(env::var("LLM_WIKI_CONFIG_ROOT").unwrap_or_else(|_| "/data/config".into()));
    fs::create_dir_all(&projects_root)
        .map_err(|e| format!("create {}: {e}", projects_root.display()))?;
    fs::create_dir_all(&config_root)
        .map_err(|e| format!("create {}: {e}", config_root.display()))?;
    let projects_root = projects_root
        .canonicalize()
        .map_err(|e| format!("resolve projects root: {e}"))?;
    let config_root = config_root
        .canonicalize()
        .map_err(|e| format!("resolve config root: {e}"))?;

    let users = load_or_bootstrap_users(&config_root)?;

    let timeout = env::var("LLM_WIKI_LLM_TIMEOUT_SECS")
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(120);
    let state = WebState {
        projects_root,
        config_root,
        users: Arc::new(Mutex::new(users)),
        sessions: Arc::new(Mutex::new(HashMap::new())),
        login_attempts: Arc::new(Mutex::new(HashMap::new())),
        client: reqwest::Client::builder()
            .timeout(Duration::from_secs(timeout))
            // This client carries complete chat prompts. Do not route those
            // through HTTP(S) proxy environment variables, and do not follow
            // redirects from a local IP to an unexpected destination.
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| format!("build HTTP client: {e}"))?,
        events: tokio::sync::broadcast::channel(256).0,
        watcher: Arc::new(Mutex::new(None)),
    };
    let watcher = start_project_watcher(&state)?;
    *state.watcher.lock().unwrap() = Some(watcher);

    let dist = PathBuf::from(env::var("LLM_WIKI_WEB_DIST").unwrap_or_else(|_| "/app/dist".into()));
    let api = Router::new()
        .route("/auth/login", post(login))
        .route("/auth/logout", post(logout))
        .route("/auth/session", get(session))
        .route("/users", get(list_users).post(create_user))
        .route("/users/{username}", axum::routing::put(update_user))
        .route("/settings", get(get_settings).put(put_settings))
        .route("/llm/models", get(llm_models))
        .route("/llm/test", post(llm_test))
        .route("/llm/chat", post(llm_chat))
        .route("/projects", get(projects).post(create_project))
        .route(
            "/projects/import",
            post(import_project).layer(DefaultBodyLimit::max(1024 * 1024 * 1024)),
        )
        .route("/projects/{id}/files", get(list_files))
        .route("/projects/{id}/file", get(read_file).put(write_file))
        .route("/projects/{id}/links", get(page_links))
        .route("/projects/{id}/history", get(file_history))
        .route("/projects/{id}/history/restore", post(restore_history))
        .route(
            "/projects/{id}/feedback",
            get(chat_feedback).post(submit_chat_feedback),
        )
        .route("/projects/{id}/search", post(search))
        .route("/projects/{id}/ingest", post(ingest))
        .route(
            "/projects/{id}/upload",
            post(upload).layer(DefaultBodyLimit::max(105 * 1024 * 1024)),
        )
        .route("/projects/{id}/events", get(events))
        .route("/projects/{id}/export", get(export_project))
        .route("/projects/{id}/assets/{*path}", get(asset))
        .with_state(state.clone());

    let app = Router::new()
        .route("/health", get(health))
        .nest("/api/v1", api)
        .fallback_service(
            ServeDir::new(&dist).not_found_service(ServeFile::new(dist.join("index.html"))),
        )
        .layer(TraceLayer::new_for_http())
        .with_state(state);

    let address: SocketAddr = env::var("LLM_WIKI_BIND")
        .unwrap_or_else(|_| "0.0.0.0:8080".into())
        .parse()
        .map_err(|e| format!("invalid LLM_WIKI_BIND: {e}"))?;
    let listener = tokio::net::TcpListener::bind(address)
        .await
        .map_err(|e| format!("bind {address}: {e}"))?;
    eprintln!("[web] listening on http://{address}");
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal())
    .await
    .map_err(|e| format!("serve: {e}"))
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut signal) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            signal.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! { _ = ctrl_c => {}, _ = terminate => {} }
}

fn start_project_watcher(state: &WebState) -> Result<RecommendedWatcher, String> {
    let root = state.projects_root.clone();
    let watched_root = root.clone();
    let events = state.events.clone();
    let mut watcher = notify::recommended_watcher(move |result: notify::Result<notify::Event>| {
        let Ok(event) = result else {
            return;
        };
        let event_type = match event.kind {
            EventKind::Create(_) => "file.created",
            EventKind::Modify(_) => "file.changed",
            EventKind::Remove(_) => "file.removed",
            _ => return,
        };
        for path in event.paths {
            let Ok(relative) = path.strip_prefix(&watched_root) else {
                continue;
            };
            let Some(Component::Normal(project_name)) = relative.components().next() else {
                continue;
            };
            let identity = watched_root
                .join(project_name)
                .join(".llm-wiki")
                .join("project.json");
            let Some(project_id) = fs::read_to_string(identity)
                .ok()
                .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
                .and_then(|value| {
                    value
                        .get("id")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned)
                })
            else {
                continue;
            };
            let _ = events.send(
                json!({
                    "id": Uuid::new_v4().to_string(),
                    "projectId": project_id,
                    "type": event_type,
                    "payload": {
                        "path": path.to_string_lossy().replace('\\', "/"),
                    },
                })
                .to_string(),
            );
        }
    })
    .map_err(|e| format!("create project watcher: {e}"))?;
    watcher
        .watch(&root, RecursiveMode::Recursive)
        .map_err(|e| format!("watch {}: {e}", root.display()))?;
    Ok(watcher)
}

async fn health() -> impl IntoResponse {
    Json(json!({"status":"ok","service":"llm-wiki"}))
}

async fn login(
    State(state): State<WebState>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    Json(request): Json<LoginRequest>,
) -> Response {
    if !allow_login_attempt(&state, remote.ip()) {
        return api_error(StatusCode::TOO_MANY_REQUESTS, "Too many login attempts");
    }
    let account = state.users.lock().ok().and_then(|users| {
        users
            .iter()
            .find(|user| user.username == request.username && user.active)
            .cloned()
    });
    let Some(account) = account else {
        return api_error(StatusCode::UNAUTHORIZED, "Invalid username or password");
    };
    let parsed = match PasswordHash::new(&account.password_hash) {
        Ok(value) => value,
        Err(_) => return api_error(StatusCode::INTERNAL_SERVER_ERROR, "Invalid password state"),
    };
    let password_ok = Argon2::default()
        .verify_password(request.password.as_bytes(), &parsed)
        .is_ok();
    if !password_ok {
        return api_error(StatusCode::UNAUTHORIZED, "Invalid username or password");
    }
    let session_id = Uuid::new_v4().to_string();
    let csrf = Uuid::new_v4().to_string();
    state.sessions.lock().unwrap().insert(
        session_id.clone(),
        Session {
            user: account.username.clone(),
            display_name: account.display_name.clone(),
            role: account.role,
            csrf: csrf.clone(),
            expires_at: Instant::now() + SESSION_TTL,
        },
    );
    let cookie = format!(
        "{SESSION_COOKIE}={session_id}; Path=/; HttpOnly; SameSite=Strict; Max-Age={}",
        SESSION_TTL.as_secs()
    );
    let mut response = Json(SessionResponse {
        authenticated: true,
        user: Some(account.username),
        display_name: Some(account.display_name),
        role: Some(account.role),
        csrf_token: Some(csrf),
    })
    .into_response();
    response
        .headers_mut()
        .insert(header::SET_COOKIE, HeaderValue::from_str(&cookie).unwrap());
    response
}

async fn logout(State(state): State<WebState>, headers: HeaderMap) -> Response {
    if let Err(response) = require_mutation(&state, &headers) {
        return response;
    }
    let Some((id, _)) = authenticated(&state, &headers) else {
        return api_error(StatusCode::UNAUTHORIZED, "Authentication required");
    };
    state.sessions.lock().unwrap().remove(&id);
    let mut response = StatusCode::NO_CONTENT.into_response();
    response.headers_mut().insert(
        header::SET_COOKIE,
        HeaderValue::from_static("llm_wiki_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0"),
    );
    response
}

async fn session(State(state): State<WebState>, headers: HeaderMap) -> Response {
    match authenticated(&state, &headers) {
        Some((_, session)) => Json(SessionResponse {
            authenticated: true,
            user: Some(session.user),
            display_name: Some(session.display_name),
            role: Some(session.role),
            csrf_token: Some(session.csrf),
        })
        .into_response(),
        None => Json(SessionResponse {
            authenticated: false,
            user: None,
            display_name: None,
            role: None,
            csrf_token: None,
        })
        .into_response(),
    }
}

async fn list_users(State(state): State<WebState>, headers: HeaderMap) -> Response {
    if let Err(response) = require_roles(&state, &headers, &[UserRole::Admin]) {
        return response;
    }
    let users = state.users.lock().unwrap();
    Json(json!({
        "users": users.iter().map(user_response).collect::<Vec<_>>()
    }))
    .into_response()
}

async fn create_user(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(request): Json<CreateUserRequest>,
) -> Response {
    if let Err(response) =
        require_mutation_roles(&state, &headers, &[UserRole::Admin, UserRole::Editor])
    {
        return response;
    }
    let username = request.username.trim().to_lowercase();
    let display_name = request.display_name.trim().to_string();
    if !valid_username(&username) {
        return api_error(
            StatusCode::BAD_REQUEST,
            "Username must be 3-40 lowercase letters, numbers, dot, dash, or underscore",
        );
    }
    if display_name.is_empty() || display_name.chars().count() > 80 {
        return api_error(
            StatusCode::BAD_REQUEST,
            "Display name must be 1-80 characters",
        );
    }
    let password_hash = match hash_password(&request.password) {
        Ok(value) => value,
        Err(error) => return api_error(StatusCode::BAD_REQUEST, error),
    };
    let mut users = state.users.lock().unwrap();
    if users.iter().any(|user| user.username == username) {
        return api_error(StatusCode::CONFLICT, "Username already exists");
    }
    let account = UserAccount {
        username,
        display_name,
        role: request.role,
        password_hash,
        active: true,
        created_at: chrono::Utc::now().timestamp_millis(),
    };
    users.push(account.clone());
    if let Err(error) = save_users(&state.config_root, &users) {
        users.pop();
        return api_error(StatusCode::INTERNAL_SERVER_ERROR, error);
    }
    Json(user_response(&account)).into_response()
}

async fn update_user(
    State(state): State<WebState>,
    headers: HeaderMap,
    AxumPath(username): AxumPath<String>,
    Json(request): Json<UpdateUserRequest>,
) -> Response {
    if let Err(response) = require_mutation_roles(&state, &headers, &[UserRole::Admin]) {
        return response;
    }
    let display_name = request.display_name.trim().to_string();
    if display_name.is_empty() || display_name.chars().count() > 80 {
        return api_error(
            StatusCode::BAD_REQUEST,
            "Display name must be 1-80 characters",
        );
    }
    let new_password_hash = if request.password.is_empty() {
        None
    } else {
        match hash_password(&request.password) {
            Ok(value) => Some(value),
            Err(error) => return api_error(StatusCode::BAD_REQUEST, error),
        }
    };
    let mut users = state.users.lock().unwrap();
    let Some(index) = users.iter().position(|user| user.username == username) else {
        return api_error(StatusCode::NOT_FOUND, "User not found");
    };
    let would_remove_admin = users[index].role == UserRole::Admin
        && users[index].active
        && (request.role != UserRole::Admin || !request.active);
    if would_remove_admin
        && users
            .iter()
            .filter(|user| user.username != username && user.active && user.role == UserRole::Admin)
            .count()
            == 0
    {
        return api_error(
            StatusCode::CONFLICT,
            "At least one active administrator is required",
        );
    }
    let previous = users[index].clone();
    users[index].display_name = display_name;
    users[index].role = request.role;
    users[index].active = request.active;
    if let Some(password_hash) = new_password_hash {
        users[index].password_hash = password_hash;
    }
    if let Err(error) = save_users(&state.config_root, &users) {
        users[index] = previous;
        return api_error(StatusCode::INTERNAL_SERVER_ERROR, error);
    }
    let updated = users[index].clone();
    drop(users);
    if let Ok(mut sessions) = state.sessions.lock() {
        sessions.retain(|_, session| session.user != updated.username);
    }
    Json(user_response(&updated)).into_response()
}

async fn projects(State(state): State<WebState>, headers: HeaderMap) -> Response {
    if require_auth(&state, &headers).is_err() {
        return api_error(StatusCode::UNAUTHORIZED, "Authentication required");
    }
    match scan_projects(&state) {
        Ok(items) => Json(json!({"projects": items})).into_response(),
        Err(e) => api_error(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

async fn create_project(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(request): Json<CreateProjectRequest>,
) -> Response {
    if let Err(response) =
        require_mutation_roles(&state, &headers, &[UserRole::Admin, UserRole::Editor])
    {
        return response;
    }
    let name = request.name.trim();
    if !valid_project_name(name) {
        return api_error(
            StatusCode::BAD_REQUEST,
            "Project name must be 1-80 safe filename characters",
        );
    }
    match commands::project::create_project(
        name.to_string(),
        state.projects_root.to_string_lossy().into_owned(),
    ) {
        Ok(project) => match ensure_project_identity(Path::new(&project.path)) {
            Ok(id) => Json(ProjectResponse {
                id,
                name: project.name,
                path: project.path,
            })
            .into_response(),
            Err(e) => api_error(StatusCode::INTERNAL_SERVER_ERROR, e),
        },
        Err(e) => api_error(StatusCode::BAD_REQUEST, e),
    }
}

async fn export_project(
    State(state): State<WebState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Response {
    if require_auth(&state, &headers).is_err() {
        return api_error(StatusCode::UNAUTHORIZED, "Authentication required");
    }
    let project = match resolve_project(&state, &id) {
        Ok(value) => value,
        Err(response) => return response,
    };
    let temporary = state
        .config_root
        .join(format!("export-{}.zip", Uuid::new_v4()));
    let project_arg = project.to_string_lossy().into_owned();
    let temporary_arg = temporary.to_string_lossy().into_owned();
    let result = tokio::task::spawn_blocking(move || {
        commands::project_maintenance::export_project_archive_inner(project_arg, temporary_arg)
    })
    .await;
    match result {
        Ok(Ok(())) => {}
        Ok(Err(error)) => {
            let _ = tokio::fs::remove_file(&temporary).await;
            return api_error(StatusCode::INTERNAL_SERVER_ERROR, error);
        }
        Err(error) => {
            let _ = tokio::fs::remove_file(&temporary).await;
            return api_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Project export task failed: {error}"),
            );
        }
    }
    let bytes = match tokio::fs::read(&temporary).await {
        Ok(value) => value,
        Err(error) => {
            return api_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Read project archive: {error}"),
            )
        }
    };
    let _ = tokio::fs::remove_file(&temporary).await;
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/zip")
        .header(header::CONTENT_LENGTH, bytes.len().to_string())
        .header(
            header::CONTENT_DISPOSITION,
            format!("attachment; filename=\"llm-wiki-{id}.zip\""),
        )
        .body(Body::from(bytes))
        .unwrap()
}

async fn import_project(
    State(state): State<WebState>,
    headers: HeaderMap,
    mut multipart: Multipart,
) -> Response {
    if let Err(response) =
        require_mutation_roles(&state, &headers, &[UserRole::Admin, UserRole::Editor])
    {
        return response;
    }
    let mut name = String::new();
    let mut archive = None;
    loop {
        let field = match multipart.next_field().await {
            Ok(Some(value)) => value,
            Ok(None) => break,
            Err(error) => return api_error(StatusCode::BAD_REQUEST, error.to_string()),
        };
        match field.name() {
            Some("name") => match field.text().await {
                Ok(value) => name = value.trim().to_string(),
                Err(error) => return api_error(StatusCode::BAD_REQUEST, error.to_string()),
            },
            Some("file") => match field.bytes().await {
                Ok(value) => archive = Some(value),
                Err(error) => return api_error(StatusCode::BAD_REQUEST, error.to_string()),
            },
            _ => {}
        }
    }
    if !valid_project_name(&name) {
        return api_error(StatusCode::BAD_REQUEST, "A safe project name is required");
    }
    let Some(archive) = archive else {
        return api_error(StatusCode::BAD_REQUEST, "A ZIP archive is required");
    };
    let destination = state.projects_root.join(&name);
    if destination.exists() {
        return api_error(
            StatusCode::CONFLICT,
            "A project with that name already exists",
        );
    }
    let temporary = state
        .config_root
        .join(format!("import-{}.zip", Uuid::new_v4()));
    if let Err(error) = tokio::fs::write(&temporary, archive).await {
        return api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("Store project archive: {error}"),
        );
    }
    let archive_arg = temporary.to_string_lossy().into_owned();
    let destination_arg = destination.to_string_lossy().into_owned();
    let result = tokio::task::spawn_blocking(move || {
        commands::project_maintenance::import_project_archive_inner(archive_arg, destination_arg)
    })
    .await;
    let _ = tokio::fs::remove_file(&temporary).await;
    match result {
        Ok(Ok(_)) => {
            let id = match ensure_project_identity(&destination) {
                Ok(value) => value,
                Err(error) => {
                    let _ = fs::remove_dir_all(&destination);
                    return api_error(StatusCode::INTERNAL_SERVER_ERROR, error);
                }
            };
            emit_event(&state, &id, "project.imported", json!({"name": name}));
            Json(ProjectResponse {
                id,
                name,
                path: destination.to_string_lossy().replace('\\', "/"),
            })
            .into_response()
        }
        Ok(Err(error)) => {
            if destination.starts_with(&state.projects_root) {
                let _ = fs::remove_dir_all(&destination);
            }
            api_error(StatusCode::BAD_REQUEST, error)
        }
        Err(error) => {
            if destination.starts_with(&state.projects_root) {
                let _ = fs::remove_dir_all(&destination);
            }
            api_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Project import task failed: {error}"),
            )
        }
    }
}

async fn list_files(
    State(state): State<WebState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Response {
    if require_auth(&state, &headers).is_err() {
        return api_error(StatusCode::UNAUTHORIZED, "Authentication required");
    }
    let project = match resolve_project(&state, &id) {
        Ok(value) => value,
        Err(response) => return response,
    };
    let wiki = project.join("wiki");
    match commands::fs::list_directory(wiki.to_string_lossy().into_owned(), Some(false), None).await
    {
        Ok(files) => Json(json!({"files":files})).into_response(),
        Err(e) => api_error(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

async fn read_file(
    State(state): State<WebState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<FileQuery>,
) -> Response {
    if require_auth(&state, &headers).is_err() {
        return api_error(StatusCode::UNAUTHORIZED, "Authentication required");
    }
    let project = match resolve_project(&state, &id) {
        Ok(value) => value,
        Err(response) => return response,
    };
    let path = match safe_existing_join(&project, &query.path) {
        Ok(value) => value,
        Err(e) => return api_error(StatusCode::BAD_REQUEST, e),
    };
    match commands::fs::read_file(path.to_string_lossy().into_owned(), Some(true)).await {
        Ok(contents) => Json(json!({"path":query.path,"contents":contents})).into_response(),
        Err(e) => api_error(StatusCode::NOT_FOUND, e),
    }
}

async fn write_file(
    State(state): State<WebState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(request): Json<WriteFileRequest>,
) -> Response {
    if let Err(response) =
        require_mutation_roles(&state, &headers, &[UserRole::Admin, UserRole::Editor])
    {
        return response;
    }
    let project = match resolve_project(&state, &id) {
        Ok(value) => value,
        Err(response) => return response,
    };
    let path = match safe_write_join(&project, &request.path) {
        Ok(value) => value,
        Err(e) => return api_error(StatusCode::BAD_REQUEST, e),
    };
    let event_path = request.path.clone();
    match commands::fs::write_file_atomic(path.to_string_lossy().into_owned(), request.contents)
        .await
    {
        Ok(()) => {
            emit_event(&state, &id, "file.changed", json!({"path":event_path}));
            StatusCode::NO_CONTENT.into_response()
        }
        Err(e) => api_error(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

async fn page_links(
    State(state): State<WebState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<FileQuery>,
) -> Response {
    if require_auth(&state, &headers).is_err() {
        return api_error(StatusCode::UNAUTHORIZED, "Authentication required");
    }
    let project = match resolve_project(&state, &id) {
        Ok(value) => value,
        Err(response) => return response,
    };
    let file = match safe_existing_join(&project, &query.path) {
        Ok(value) => value,
        Err(error) => return api_error(StatusCode::BAD_REQUEST, error),
    };
    match commands::search::get_page_links(
        project.to_string_lossy().into_owned(),
        file.to_string_lossy().into_owned(),
    )
    .await
    {
        Ok(links) => Json(links).into_response(),
        Err(error) => api_error(StatusCode::BAD_REQUEST, error),
    }
}

async fn file_history(
    State(state): State<WebState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<FileQuery>,
) -> Response {
    if require_auth(&state, &headers).is_err() {
        return api_error(StatusCode::UNAUTHORIZED, "Authentication required");
    }
    let project = match resolve_project(&state, &id) {
        Ok(value) => value,
        Err(response) => return response,
    };
    let file = match safe_existing_join(&project, &query.path) {
        Ok(value) => value,
        Err(error) => return api_error(StatusCode::BAD_REQUEST, error),
    };
    match commands::file_history::list_file_history(
        project.to_string_lossy().into_owned(),
        file.to_string_lossy().into_owned(),
    )
    .await
    {
        Ok(entries) => Json(json!({"entries": entries})).into_response(),
        Err(error) => api_error(StatusCode::BAD_REQUEST, error),
    }
}

async fn restore_history(
    State(state): State<WebState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(request): Json<RestoreHistoryRequest>,
) -> Response {
    if let Err(response) =
        require_mutation_roles(&state, &headers, &[UserRole::Admin, UserRole::Editor])
    {
        return response;
    }
    let project = match resolve_project(&state, &id) {
        Ok(value) => value,
        Err(response) => return response,
    };
    let file = match safe_existing_join(&project, &request.path) {
        Ok(value) => value,
        Err(error) => return api_error(StatusCode::BAD_REQUEST, error),
    };
    match commands::file_history::restore_file_history(
        project.to_string_lossy().into_owned(),
        file.to_string_lossy().into_owned(),
        request.entry_id,
    )
    .await
    {
        Ok(contents) => {
            emit_event(&state, &id, "file.changed", json!({"path": request.path}));
            Json(json!({"contents": contents})).into_response()
        }
        Err(error) => api_error(StatusCode::BAD_REQUEST, error),
    }
}

async fn chat_feedback(
    State(state): State<WebState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    if require_auth(&state, &headers).is_err() {
        return api_error(StatusCode::UNAUTHORIZED, "Authentication required");
    }
    let project = match resolve_project(&state, &id) {
        Ok(value) => value,
        Err(response) => return response,
    };
    let path = query.get("path").map(|value| value.as_str()).unwrap_or("");
    let current_hash = if path.is_empty() {
        String::new()
    } else {
        let file = match safe_existing_join(&project, path) {
            Ok(value) => value,
            Err(error) => return api_error(StatusCode::BAD_REQUEST, error),
        };
        match fs::read_to_string(file) {
            Ok(contents) => content_hash(&contents),
            Err(error) => return api_error(StatusCode::BAD_REQUEST, error.to_string()),
        }
    };
    match load_chat_feedback(&project) {
        Ok(mut records) => {
            if !path.is_empty() {
                records.retain(|record| record.page_path == path);
            }
            records.reverse();
            Json(json!({"currentHash": current_hash, "records": records})).into_response()
        }
        Err(error) => api_error(StatusCode::INTERNAL_SERVER_ERROR, error),
    }
}

async fn submit_chat_feedback(
    State(state): State<WebState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(request): Json<SubmitChatFeedbackRequest>,
) -> Response {
    let reviewer = match require_mutation_roles(
        &state,
        &headers,
        &[UserRole::Admin, UserRole::Editor, UserRole::Reviewer],
    ) {
        Ok(value) => value,
        Err(response) => return response,
    };
    if !matches!(request.verdict.as_str(), "correct" | "incorrect") {
        return api_error(
            StatusCode::BAD_REQUEST,
            "Verdict must be correct or incorrect",
        );
    }
    if request.question.chars().count() > 10_000
        || request.answer_excerpt.chars().count() > 20_000
        || request.correction_summary.chars().count() > 4_000
    {
        return api_error(StatusCode::PAYLOAD_TOO_LARGE, "Feedback text is too long");
    }
    let project = match resolve_project(&state, &id) {
        Ok(value) => value,
        Err(response) => return response,
    };
    let mut record = ChatFeedbackRecord {
        id: Uuid::new_v4().to_string(),
        page_path: request.path.clone(),
        verdict: request.verdict.clone(),
        status: "confirmed".into(),
        reviewer: reviewer.user,
        reviewer_display_name: reviewer.display_name,
        question: request.question.trim().to_string(),
        answer_excerpt: request.answer_excerpt.trim().to_string(),
        correction_type: request.correction_type.trim().to_string(),
        correction_summary: request.correction_summary.trim().to_string(),
        original_hash: String::new(),
        resulting_hash: String::new(),
        created_at: chrono::Utc::now().timestamp_millis(),
    };
    if request.verdict == "incorrect" {
        let normalized = request.path.replace('\\', "/");
        if !normalized.starts_with("wiki/") || !normalized.ends_with(".md") {
            return api_error(
                StatusCode::BAD_REQUEST,
                "A Markdown page under wiki/ must be selected",
            );
        }
        if !matches!(
            request.correction_type.as_str(),
            "typo" | "outdated" | "incorrect" | "missing-context" | "other"
        ) {
            return api_error(StatusCode::BAD_REQUEST, "Select a correction type");
        }
        if record.correction_summary.is_empty() {
            return api_error(StatusCode::BAD_REQUEST, "Explain what is wrong");
        }
        if request.corrected_contents.trim().is_empty()
            || request.corrected_contents.len() > 1024 * 1024
        {
            return api_error(
                StatusCode::BAD_REQUEST,
                "Corrected Wiki content must be between 1 byte and 1 MB",
            );
        }
        let file = match safe_existing_join(&project, &request.path) {
            Ok(value) => value,
            Err(error) => return api_error(StatusCode::BAD_REQUEST, error),
        };
        let current = match fs::read_to_string(&file) {
            Ok(value) => value,
            Err(error) => return api_error(StatusCode::BAD_REQUEST, error.to_string()),
        };
        let current_hash = content_hash(&current);
        if request.base_hash != current_hash {
            return (
                StatusCode::CONFLICT,
                Json(json!({
                    "error": "この回答の生成後にWikiページが更新されています。最新内容を読み直してから修正してください。",
                    "currentHash": current_hash,
                })),
            )
                .into_response();
        }
        if current == request.corrected_contents {
            return api_error(
                StatusCode::BAD_REQUEST,
                "The corrected Wiki page is unchanged",
            );
        }
        if let Err(error) = commands::fs::write_file_atomic(
            file.to_string_lossy().into_owned(),
            request.corrected_contents.clone(),
        )
        .await
        {
            return api_error(StatusCode::INTERNAL_SERVER_ERROR, error);
        }
        record.status = "applied".into();
        record.original_hash = current_hash;
        record.resulting_hash = content_hash(&request.corrected_contents);
    }
    let mut records = match load_chat_feedback(&project) {
        Ok(value) => value,
        Err(error) => return api_error(StatusCode::INTERNAL_SERVER_ERROR, error),
    };
    records.push(record.clone());
    if records.len() > 2_000 {
        records.drain(..records.len() - 2_000);
    }
    if let Err(error) = save_chat_feedback(&project, &records) {
        return api_error(StatusCode::INTERNAL_SERVER_ERROR, error);
    }
    emit_event(
        &state,
        &id,
        if request.verdict == "incorrect" {
            "feedback.correction_applied"
        } else {
            "feedback.confirmed"
        },
        json!({"record": record}),
    );
    Json(json!({"record": record})).into_response()
}

async fn search(
    State(state): State<WebState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(request): Json<SearchRequest>,
) -> Response {
    if require_auth(&state, &headers).is_err() {
        return api_error(StatusCode::UNAUTHORIZED, "Authentication required");
    }
    let project = match resolve_project(&state, &id) {
        Ok(value) => value,
        Err(response) => return response,
    };
    match commands::search::search_project(
        project.to_string_lossy().into_owned(),
        request.query,
        request.top_k,
        Some(request.include_content),
        None,
        None,
    )
    .await
    {
        Ok(results) => Json(results).into_response(),
        Err(e) => api_error(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

async fn ingest(
    State(state): State<WebState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(request): Json<IngestRequest>,
) -> Response {
    if let Err(response) =
        require_mutation_roles(&state, &headers, &[UserRole::Admin, UserRole::Editor])
    {
        return response;
    }
    if !request.path.replace('\\', "/").starts_with("raw/sources/") {
        return api_error(
            StatusCode::BAD_REQUEST,
            "Only raw/sources files can be ingested",
        );
    }
    let project = match resolve_project(&state, &id) {
        Ok(value) => value,
        Err(response) => return response,
    };
    let source = match safe_existing_join(&project, &request.path) {
        Ok(value) => value,
        Err(e) => return api_error(StatusCode::BAD_REQUEST, e),
    };
    let source_text =
        match commands::fs::read_file(source.to_string_lossy().into_owned(), Some(true)).await {
            Ok(value) => value,
            Err(e) => return api_error(StatusCode::BAD_REQUEST, e),
        };
    let settings = load_settings(&state);
    if settings.llm_model.trim().is_empty() {
        return api_error(
            StatusCode::BAD_REQUEST,
            "Configure a local LLM model before ingesting",
        );
    }
    let file_name = source
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("source");
    let bounded: String = source_text.chars().take(120_000).collect();
    let prompt = format!(
        "Create a concise, factual Markdown knowledge page from the source below. \
Use headings and bullet points, preserve important names and numbers, and do not invent facts. \
Return Markdown only, beginning with a single # title.\n\nSource file: {file_name}\n\n{bounded}"
    );
    let generated = match call_local_llm(
        &state,
        &settings,
        vec![
            json!({"role":"system","content":"You compile local documents into durable, source-traceable Wiki pages."}),
            json!({"role":"user","content":prompt}),
        ],
        None,
    )
    .await
    {
        Ok(value) => strip_markdown_fence(&value),
        Err(e) => return api_error(StatusCode::BAD_GATEWAY, e),
    };
    let slug = safe_slug(
        Path::new(file_name)
            .file_stem()
            .and_then(|value| value.to_str())
            .unwrap_or("source"),
    );
    let rel_path = format!("wiki/sources/{slug}.md");
    let target = match safe_write_join(&project, &rel_path) {
        Ok(value) => value,
        Err(e) => return api_error(StatusCode::BAD_REQUEST, e),
    };
    let today = chrono::Utc::now().format("%Y-%m-%d").to_string();
    let contents = format!(
        "---\ntype: source\ntitle: \"{}\"\nsources:\n  - \"{}\"\ncreated: {}\nupdated: {}\n---\n\n{}\n",
        file_name.replace('"', "'"),
        request.path.replace('"', "'"),
        today,
        today,
        generated.trim()
    );
    if let Err(e) =
        commands::fs::write_file_atomic(target.to_string_lossy().into_owned(), contents).await
    {
        return api_error(StatusCode::INTERNAL_SERVER_ERROR, e);
    }
    let index_path = project.join("wiki").join("index.md");
    if let Ok(mut index) = fs::read_to_string(&index_path) {
        let link = format!("[[{slug}]]");
        if !index.contains(&link) {
            index.push_str(&format!("\n- {link} — Imported from {file_name}\n"));
            let _ = fs::write(&index_path, index);
        }
    }
    emit_event(
        &state,
        &id,
        "ingest.completed",
        json!({"source":request.path,"wikiPath":rel_path}),
    );
    Json(json!({"wikiPath":rel_path})).into_response()
}

async fn upload(
    State(state): State<WebState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    mut multipart: Multipart,
) -> Response {
    if let Err(response) = require_mutation_roles(&state, &headers, &[UserRole::Admin]) {
        return response;
    }
    let project = match resolve_project(&state, &id) {
        Ok(value) => value,
        Err(response) => return response,
    };
    let mut uploaded = Vec::new();
    loop {
        let field = match multipart.next_field().await {
            Ok(Some(value)) => value,
            Ok(None) => break,
            Err(e) => return api_error(StatusCode::BAD_REQUEST, e.to_string()),
        };
        let Some(raw_name) = field.file_name().map(ToOwned::to_owned) else {
            continue;
        };
        let Some(name) = Path::new(&raw_name).file_name().and_then(|v| v.to_str()) else {
            return api_error(StatusCode::BAD_REQUEST, "Invalid upload filename");
        };
        if name.starts_with('.') {
            return api_error(StatusCode::BAD_REQUEST, "Hidden filenames are not allowed");
        }
        let data = match field.bytes().await {
            Ok(value) => value,
            Err(e) => return api_error(StatusCode::BAD_REQUEST, e.to_string()),
        };
        if data.len() > 100 * 1024 * 1024 {
            return api_error(StatusCode::PAYLOAD_TOO_LARGE, "File exceeds 100 MiB");
        }
        let target = match safe_write_join(&project, &format!("raw/sources/{name}")) {
            Ok(value) => value,
            Err(e) => return api_error(StatusCode::BAD_REQUEST, e),
        };
        if let Err(e) = fs::write(&target, data) {
            return api_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
        }
        uploaded.push(format!("raw/sources/{name}"));
    }
    emit_event(&state, &id, "sources.uploaded", json!({"paths":uploaded}));
    Json(json!({"uploaded":uploaded})).into_response()
}

async fn events(
    State(state): State<WebState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Response {
    if require_auth(&state, &headers).is_err() {
        return api_error(StatusCode::UNAUTHORIZED, "Authentication required");
    }
    if let Err(response) = resolve_project(&state, &id) {
        return response;
    }
    let receiver = state.events.subscribe();
    let stream = futures::stream::unfold(receiver, move |mut receiver| {
        let project_id = id.clone();
        async move {
            loop {
                match receiver.recv().await {
                    Ok(raw) => {
                        let value = serde_json::from_str::<Value>(&raw).unwrap_or(Value::Null);
                        if value.get("projectId").and_then(Value::as_str)
                            == Some(project_id.as_str())
                        {
                            let event_id = value.get("id").and_then(Value::as_str).unwrap_or("");
                            let event_type = value
                                .get("type")
                                .and_then(Value::as_str)
                                .unwrap_or("message");
                            let event = Event::default().id(event_id).event(event_type).data(raw);
                            return Some((Ok::<Event, Infallible>(event), receiver));
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => return None,
                }
            }
        }
    });
    Sse::new(stream)
        .keep_alive(KeepAlive::default())
        .into_response()
}

async fn asset(
    State(state): State<WebState>,
    headers: HeaderMap,
    AxumPath((id, path)): AxumPath<(String, String)>,
) -> Response {
    if require_auth(&state, &headers).is_err() {
        return api_error(StatusCode::UNAUTHORIZED, "Authentication required");
    }
    let project = match resolve_project(&state, &id) {
        Ok(value) => value,
        Err(response) => return response,
    };
    let rel = format!("wiki/media/{path}");
    let target = match safe_existing_join(&project, &rel) {
        Ok(value) => value,
        Err(e) => return api_error(StatusCode::BAD_REQUEST, e),
    };
    let metadata = match fs::metadata(&target) {
        Ok(value) if value.is_file() => value,
        Err(_) => return api_error(StatusCode::NOT_FOUND, "Asset not found"),
        _ => return api_error(StatusCode::NOT_FOUND, "Asset not found"),
    };
    let mime = mime_guess::from_path(&target).first_or_octet_stream();
    let total = metadata.len();
    let etag = format!("W/\"{}-{}\"", total, file_mtime(&target));
    if headers
        .get(header::IF_NONE_MATCH)
        .and_then(|value| value.to_str().ok())
        == Some(etag.as_str())
    {
        return Response::builder()
            .status(StatusCode::NOT_MODIFIED)
            .header(header::ETAG, etag)
            .body(Body::empty())
            .unwrap();
    }
    if total == 0 {
        return Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, mime.as_ref())
            .header(header::CONTENT_LENGTH, "0")
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::ETAG, etag)
            .body(Body::empty())
            .unwrap();
    }
    let mut status = StatusCode::OK;
    let mut content_range = None;
    let mut start = 0_u64;
    let mut end = total - 1;
    if let Some(range) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        match parse_range(range, total) {
            Some((range_start, range_end)) => {
                start = range_start;
                end = range_end;
                status = StatusCode::PARTIAL_CONTENT;
                content_range = Some(format!("bytes {start}-{end}/{total}"));
            }
            None => {
                return Response::builder()
                    .status(StatusCode::RANGE_NOT_SATISFIABLE)
                    .header(header::CONTENT_RANGE, format!("bytes */{total}"))
                    .body(Body::empty())
                    .unwrap();
            }
        }
    }
    let mut file = match tokio::fs::File::open(&target).await {
        Ok(value) => value,
        Err(_) => return api_error(StatusCode::NOT_FOUND, "Asset not found"),
    };
    if file.seek(SeekFrom::Start(start)).await.is_err() {
        return api_error(StatusCode::INTERNAL_SERVER_ERROR, "Could not seek asset");
    }
    let content_length = end - start + 1;
    let body = Body::from_stream(ReaderStream::new(file.take(content_length)));
    let mut response = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, mime.as_ref())
        .header(header::CONTENT_LENGTH, content_length.to_string())
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::ETAG, etag)
        .body(body)
        .unwrap();
    if let Some(value) = content_range {
        response.headers_mut().insert(
            header::CONTENT_RANGE,
            HeaderValue::from_str(&value).unwrap(),
        );
    }
    response
}

async fn get_settings(State(state): State<WebState>, headers: HeaderMap) -> Response {
    if let Err(response) = require_roles(&state, &headers, &[UserRole::Admin]) {
        return response;
    }
    let mut settings = load_settings(&state);
    settings.llm_api_key.clear();
    Json(settings).into_response()
}

async fn put_settings(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(mut settings): Json<ServerSettings>,
) -> Response {
    if let Err(response) = require_mutation_roles(&state, &headers, &[UserRole::Admin]) {
        return response;
    }
    if !matches!(
        settings.llm_provider.as_str(),
        "ollama" | "openai-compatible" | "openrouter"
    ) {
        return api_error(StatusCode::BAD_REQUEST, "Unsupported LLM provider");
    }
    settings.llm_base_url = match normalize_http_url(&settings.llm_base_url) {
        Ok(value) => value,
        Err(e) => return api_error(StatusCode::BAD_REQUEST, e),
    };
    if settings.llm_api_key.is_empty() {
        settings.llm_api_key = load_settings(&state).llm_api_key;
    }
    if settings.llm_provider == "openrouter" && settings.llm_api_key.trim().is_empty() {
        return api_error(StatusCode::BAD_REQUEST, "An OpenRouter API key is required");
    }
    match save_settings(&state, &settings) {
        Ok(()) => {
            settings.llm_api_key.clear();
            Json(settings).into_response()
        }
        Err(e) => api_error(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

async fn llm_models(State(state): State<WebState>, headers: HeaderMap) -> Response {
    if let Err(response) = require_roles(&state, &headers, &[UserRole::Admin]) {
        return response;
    }
    let settings = load_settings(&state);
    match fetch_models(&state, &settings).await {
        Ok(models) => Json(json!({"models":models})).into_response(),
        Err(e) => api_error(StatusCode::BAD_GATEWAY, e),
    }
}

async fn llm_test(State(state): State<WebState>, headers: HeaderMap) -> Response {
    if let Err(response) = require_mutation_roles(&state, &headers, &[UserRole::Admin]) {
        return response;
    }
    let settings = load_settings(&state);
    match fetch_models(&state, &settings).await {
        Ok(models) => Json(json!({"ok":true,"models":models})).into_response(),
        Err(e) => api_error(StatusCode::BAD_GATEWAY, e),
    }
}

async fn llm_chat(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(request): Json<ChatRequest>,
) -> Response {
    if let Err(response) = require_mutation(&state, &headers) {
        return response;
    }
    let settings = load_settings(&state);
    match call_local_llm(&state, &settings, request.messages, request.model).await {
        Ok(content) => Json(json!({
            "choices":[{"message":{"role":"assistant","content":content}}]
        }))
        .into_response(),
        Err(e) => api_error(StatusCode::BAD_GATEWAY, e),
    }
}

async fn call_local_llm(
    state: &WebState,
    settings: &ServerSettings,
    messages: Vec<Value>,
    model_override: Option<String>,
) -> Result<String, String> {
    let model = model_override.unwrap_or_else(|| settings.llm_model.clone());
    if model.trim().is_empty() {
        return Err("Select an LLM model first".into());
    }
    if settings.llm_provider == "openrouter" && settings.llm_api_key.trim().is_empty() {
        return Err("An OpenRouter API key is required".into());
    }
    // Settings may originate from environment variables or a hand-edited JSON
    // file, so validate again immediately before sending prompt content.
    let base = normalize_http_url(&settings.llm_base_url)?;
    let url = llm_chat_url(&settings.llm_provider, &base);
    let mut builder = state.client.post(url).json(&json!({
        "model": model,
        "messages": messages,
        "stream": false
    }));
    if !settings.llm_api_key.is_empty() {
        builder = builder.bearer_auth(&settings.llm_api_key);
    }
    let response = builder
        .send()
        .await
        .map_err(|e| format!("LLM connection failed: {e}"))?;
    let status = response.status();
    let value: Value = response.json().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(format!("LLM returned {status}: {value}"));
    }
    value
        .pointer("/choices/0/message/content")
        .or_else(|| value.pointer("/message/content"))
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
        .ok_or_else(|| "LLM response did not contain message content".into())
}

fn authenticated(state: &WebState, headers: &HeaderMap) -> Option<(String, Session)> {
    let id = cookie_value(headers, SESSION_COOKIE)?;
    let mut sessions = state.sessions.lock().ok()?;
    sessions.retain(|_, value| value.expires_at > Instant::now());
    let session = sessions.get(&id)?.clone();
    Some((id, session))
}

fn require_auth(state: &WebState, headers: &HeaderMap) -> Result<Session, ()> {
    authenticated(state, headers)
        .map(|(_, session)| session)
        .ok_or(())
}

fn require_mutation(state: &WebState, headers: &HeaderMap) -> Result<Session, Response> {
    let session = require_auth(state, headers)
        .map_err(|_| api_error(StatusCode::UNAUTHORIZED, "Authentication required"))?;
    if !valid_origin(headers) {
        return Err(api_error(
            StatusCode::FORBIDDEN,
            "Cross-origin mutation rejected",
        ));
    }
    if !valid_csrf(headers, &session) {
        return Err(api_error(StatusCode::FORBIDDEN, "Invalid CSRF token"));
    }
    Ok(session)
}

fn require_roles(
    state: &WebState,
    headers: &HeaderMap,
    allowed: &[UserRole],
) -> Result<Session, Response> {
    let session = require_auth(state, headers)
        .map_err(|_| api_error(StatusCode::UNAUTHORIZED, "Authentication required"))?;
    if !allowed.contains(&session.role) {
        return Err(api_error(
            StatusCode::FORBIDDEN,
            "Your account does not have permission for this action",
        ));
    }
    Ok(session)
}

fn require_mutation_roles(
    state: &WebState,
    headers: &HeaderMap,
    allowed: &[UserRole],
) -> Result<Session, Response> {
    let session = require_mutation(state, headers)?;
    if !allowed.contains(&session.role) {
        return Err(api_error(
            StatusCode::FORBIDDEN,
            "Your account does not have permission for this action",
        ));
    }
    Ok(session)
}

fn valid_origin(headers: &HeaderMap) -> bool {
    let Some(origin) = headers
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok())
    else {
        // Non-browser same-host tools are still protected by the unguessable
        // CSRF token. Browsers send Origin on every fetch mutation.
        return true;
    };
    let Some(host) = headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
    else {
        return false;
    };
    reqwest::Url::parse(origin)
        .ok()
        .and_then(|url| {
            let domain = url.host_str()?;
            Some(match url.port() {
                Some(port) => format!("{domain}:{port}"),
                None => domain.to_string(),
            })
        })
        .map(|origin_host| origin_host.eq_ignore_ascii_case(host))
        .unwrap_or(false)
}

fn valid_csrf(headers: &HeaderMap, session: &Session) -> bool {
    headers
        .get("x-csrf-token")
        .and_then(|value| value.to_str().ok())
        .map(|value| value == session.csrf)
        .unwrap_or(false)
}

fn cookie_value(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get(header::COOKIE)?
        .to_str()
        .ok()?
        .split(';')
        .find_map(|part| {
            let (key, value) = part.trim().split_once('=')?;
            (key == name).then(|| value.to_string())
        })
}

fn allow_login_attempt(state: &WebState, ip: IpAddr) -> bool {
    let now = Instant::now();
    let mut attempts = state.login_attempts.lock().unwrap();
    let values = attempts.entry(ip).or_default();
    values.retain(|time| now.duration_since(*time) < Duration::from_secs(60));
    if values.len() >= 10 {
        return false;
    }
    values.push(now);
    true
}

fn scan_projects(state: &WebState) -> Result<Vec<ProjectResponse>, String> {
    let mut projects = Vec::new();
    for entry in fs::read_dir(&state.projects_root).map_err(|e| e.to_string())? {
        let path = entry.map_err(|e| e.to_string())?.path();
        if !path.is_dir() || !path.join("schema.md").is_file() || !path.join("wiki").is_dir() {
            continue;
        }
        let id = ensure_project_identity(&path)?;
        let name = path
            .file_name()
            .and_then(|v| v.to_str())
            .unwrap_or("Unknown")
            .to_string();
        projects.push(ProjectResponse {
            id,
            name,
            path: path.to_string_lossy().replace('\\', "/"),
        });
    }
    projects.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(projects)
}

fn ensure_project_identity(project: &Path) -> Result<String, String> {
    let dir = project.join(".llm-wiki");
    let path = dir.join("project.json");
    if let Ok(raw) = fs::read_to_string(&path) {
        if let Ok(value) = serde_json::from_str::<Value>(&raw) {
            if let Some(id) = value.get("id").and_then(Value::as_str) {
                return Ok(id.to_string());
            }
        }
    }
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let id = Uuid::new_v4().to_string();
    fs::write(
        path,
        serde_json::to_vec_pretty(
            &json!({"id":id,"createdAt":chrono::Utc::now().timestamp_millis()}),
        )
        .map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    Ok(id)
}

fn resolve_project(state: &WebState, id: &str) -> Result<PathBuf, Response> {
    let projects =
        scan_projects(state).map_err(|e| api_error(StatusCode::INTERNAL_SERVER_ERROR, e))?;
    let project = projects
        .into_iter()
        .find(|project| project.id == id)
        .ok_or_else(|| api_error(StatusCode::NOT_FOUND, "Project not found"))?;
    let canonical = PathBuf::from(project.path)
        .canonicalize()
        .map_err(|e| api_error(StatusCode::NOT_FOUND, e.to_string()))?;
    if !canonical.starts_with(&state.projects_root) {
        return Err(api_error(
            StatusCode::FORBIDDEN,
            "Project escapes managed root",
        ));
    }
    Ok(canonical)
}

fn safe_existing_join(root: &Path, rel: &str) -> Result<PathBuf, String> {
    validate_relative(rel)?;
    let path = root.join(rel).canonicalize().map_err(|e| e.to_string())?;
    if !path.starts_with(root) {
        return Err("Path escapes project root".into());
    }
    Ok(path)
}

fn safe_write_join(root: &Path, rel: &str) -> Result<PathBuf, String> {
    validate_relative(rel)?;
    let target = root.join(rel);
    if target.exists() {
        let canonical_target = target.canonicalize().map_err(|e| e.to_string())?;
        if !canonical_target.starts_with(root) {
            return Err("Path escapes project root".into());
        }
        return Ok(canonical_target);
    }
    let parent = target.parent().ok_or("Invalid file path")?;
    let canonical_parent = parent.canonicalize().map_err(|e| e.to_string())?;
    if !canonical_parent.starts_with(root) {
        return Err("Path escapes project root".into());
    }
    Ok(target)
}

fn validate_relative(rel: &str) -> Result<(), String> {
    let path = Path::new(rel);
    if rel.is_empty() || path.is_absolute() {
        return Err("A non-empty project-relative path is required".into());
    }
    if path.components().any(|component| {
        matches!(
            component,
            Component::ParentDir | Component::RootDir | Component::Prefix(_)
        )
    }) {
        return Err("Unsafe project-relative path".into());
    }
    Ok(())
}

fn valid_project_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 80
        && name != "."
        && name != ".."
        && !name.starts_with('.')
        && !name
            .chars()
            .any(|c| matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
}

fn users_path(config_root: &Path) -> PathBuf {
    config_root.join("users.json")
}

fn hash_password(password: &str) -> Result<String, String> {
    if password.chars().count() < 12 {
        return Err("Password must contain at least 12 characters".into());
    }
    let salt = SaltString::generate(&mut OsRng);
    Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map(|value| value.to_string())
        .map_err(|error| format!("Hash password: {error}"))
}

fn load_or_bootstrap_users(config_root: &Path) -> Result<Vec<UserAccount>, String> {
    let path = users_path(config_root);
    if path.is_file() {
        let raw = fs::read_to_string(&path).map_err(|error| format!("Read users: {error}"))?;
        let users: Vec<UserAccount> =
            serde_json::from_str(&raw).map_err(|error| format!("Parse users: {error}"))?;
        if users
            .iter()
            .any(|user| user.active && user.role == UserRole::Admin)
        {
            return Ok(users);
        }
        return Err("users.json must contain at least one active administrator".into());
    }
    let username = env::var("LLM_WIKI_ADMIN_USER")
        .unwrap_or_else(|_| "admin".into())
        .trim()
        .to_lowercase();
    if !valid_username(&username) {
        return Err("LLM_WIKI_ADMIN_USER is not a valid username".into());
    }
    let password = env::var("LLM_WIKI_ADMIN_PASSWORD")
        .map_err(|_| "LLM_WIKI_ADMIN_PASSWORD is required on first startup".to_string())?;
    let users = vec![UserAccount {
        display_name: username.clone(),
        username,
        role: UserRole::Admin,
        password_hash: hash_password(&password)?,
        active: true,
        created_at: chrono::Utc::now().timestamp_millis(),
    }];
    save_users(config_root, &users)?;
    Ok(users)
}

fn save_users(config_root: &Path, users: &[UserAccount]) -> Result<(), String> {
    let temporary = config_root.join("users.json.tmp");
    fs::write(
        &temporary,
        serde_json::to_vec_pretty(users).map_err(|error| error.to_string())?,
    )
    .map_err(|error| format!("Write users: {error}"))?;
    let path = users_path(config_root);
    fs::rename(temporary, &path).map_err(|error| format!("Save users: {error}"))?;
    set_private_file_permissions(&path)
}

#[cfg(unix)]
fn set_private_file_permissions(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))
        .map_err(|error| format!("Protect {}: {error}", path.display()))
}

#[cfg(not(unix))]
fn set_private_file_permissions(_path: &Path) -> Result<(), String> {
    Ok(())
}

fn valid_username(username: &str) -> bool {
    (3..=40).contains(&username.len())
        && username.chars().all(|character| {
            character.is_ascii_lowercase()
                || character.is_ascii_digit()
                || matches!(character, '.' | '-' | '_')
        })
}

fn user_response(user: &UserAccount) -> UserResponse {
    UserResponse {
        username: user.username.clone(),
        display_name: user.display_name.clone(),
        role: user.role,
        active: user.active,
        created_at: user.created_at,
    }
}

fn content_hash(contents: &str) -> String {
    format!("{:x}", Sha256::digest(contents.as_bytes()))
}

fn chat_feedback_path(project: &Path) -> PathBuf {
    project.join(".llm-wiki/reviews/chat-feedback.json")
}

fn load_chat_feedback(project: &Path) -> Result<Vec<ChatFeedbackRecord>, String> {
    let path = chat_feedback_path(project);
    if !path.is_file() {
        return Ok(Vec::new());
    }
    fs::read_to_string(path)
        .map_err(|error| error.to_string())
        .and_then(|raw| serde_json::from_str(&raw).map_err(|error| error.to_string()))
}

fn save_chat_feedback(project: &Path, records: &[ChatFeedbackRecord]) -> Result<(), String> {
    let path = chat_feedback_path(project);
    let parent = path.parent().ok_or("Invalid feedback storage path")?;
    fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    let temporary = parent.join("chat-feedback.json.tmp");
    fs::write(
        &temporary,
        serde_json::to_vec_pretty(records).map_err(|error| error.to_string())?,
    )
    .map_err(|error| error.to_string())?;
    fs::rename(temporary, path).map_err(|error| error.to_string())
}

fn settings_path(state: &WebState) -> PathBuf {
    state.config_root.join("server.json")
}

fn load_settings(state: &WebState) -> ServerSettings {
    fs::read_to_string(settings_path(state))
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn save_settings(state: &WebState, settings: &ServerSettings) -> Result<(), String> {
    let temporary = state.config_root.join("server.json.tmp");
    fs::write(
        &temporary,
        serde_json::to_vec_pretty(settings).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    let path = settings_path(state);
    fs::rename(temporary, &path).map_err(|e| e.to_string())?;
    set_private_file_permissions(&path)
}

async fn fetch_models(state: &WebState, settings: &ServerSettings) -> Result<Vec<String>, String> {
    if settings.llm_provider == "openrouter" && settings.llm_api_key.trim().is_empty() {
        return Err("An OpenRouter API key is required".into());
    }
    let base = normalize_http_url(&settings.llm_base_url)?;
    let url = if settings.llm_provider == "ollama" {
        format!(
            "{}/api/tags",
            base.trim_end_matches('/').trim_end_matches("/v1")
        )
    } else {
        format!("{}/models", base.trim_end_matches('/'))
    };
    let mut builder = state.client.get(url);
    if !settings.llm_api_key.is_empty() {
        builder = builder.bearer_auth(&settings.llm_api_key);
    }
    let response = builder.send().await.map_err(|e| e.to_string())?;
    let status = response.status();
    let value: Value = response.json().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(format!("Model server returned {status}: {value}"));
    }
    let array = value
        .get("models")
        .or_else(|| value.get("data"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    Ok(array
        .iter()
        .filter_map(|entry| {
            entry
                .get("name")
                .or_else(|| entry.get("id"))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
        })
        .collect())
}

fn normalize_http_url(value: &str) -> Result<String, String> {
    let trimmed = value.trim().trim_end_matches('/');
    let parsed = reqwest::Url::parse(trimmed).map_err(|e| format!("Invalid LLM URL: {e}"))?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err("LLM URL must be an absolute http:// or https:// URL".into());
    }
    Ok(trimmed.to_string())
}

fn llm_chat_url(provider: &str, base: &str) -> String {
    if provider == "openrouter" {
        format!("{}/chat/completions", base.trim_end_matches('/'))
    } else {
        format!(
            "{}/v1/chat/completions",
            base.trim_end_matches('/').trim_end_matches("/v1")
        )
    }
}

fn safe_slug(value: &str) -> String {
    let mut slug = String::new();
    let mut dash = false;
    for ch in value.chars().flat_map(char::to_lowercase) {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            slug.push(ch);
            dash = false;
        } else if !dash && !slug.is_empty() {
            slug.push('-');
            dash = true;
        }
    }
    let trimmed = slug.trim_matches('-');
    if trimmed.is_empty() {
        format!("source-{}", &Uuid::new_v4().to_string()[..8])
    } else {
        trimmed.chars().take(80).collect()
    }
}

fn strip_markdown_fence(value: &str) -> String {
    let trimmed = value.trim();
    if !trimmed.starts_with("```") {
        return trimmed.to_string();
    }
    let without_open = trimmed
        .strip_prefix("```markdown")
        .or_else(|| trimmed.strip_prefix("```md"))
        .or_else(|| trimmed.strip_prefix("```"))
        .unwrap_or(trimmed)
        .trim_start_matches(|ch| ch == '\r' || ch == '\n');
    without_open
        .strip_suffix("```")
        .unwrap_or(without_open)
        .trim()
        .to_string()
}

fn parse_range(value: &str, total: u64) -> Option<(u64, u64)> {
    let raw = value.strip_prefix("bytes=")?;
    if raw.contains(',') || total == 0 {
        return None;
    }
    let (start, end) = raw.split_once('-')?;
    if start.is_empty() {
        let suffix = end.parse::<u64>().ok()?.min(total);
        return (suffix > 0).then_some((total - suffix, total - 1));
    }
    let start = start.parse::<u64>().ok()?;
    let end = if end.is_empty() {
        total.checked_sub(1)?
    } else {
        end.parse::<u64>().ok()?.min(total.checked_sub(1)?)
    };
    (start <= end && start < total).then_some((start, end))
}

fn file_mtime(path: &Path) -> u64 {
    fs::metadata(path)
        .and_then(|value| value.modified())
        .ok()
        .and_then(|value| value.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|value| value.as_secs())
        .unwrap_or(0)
}

fn api_error(status: StatusCode, message: impl Into<String>) -> Response {
    (status, Json(json!({"error":message.into()}))).into_response()
}

fn emit_event(state: &WebState, project_id: &str, event_type: &str, payload: Value) {
    let _ = state.events.send(
        json!({
            "id": Uuid::new_v4().to_string(),
            "projectId": project_id,
            "type": event_type,
            "payload": payload,
        })
        .to_string(),
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_path_traversal() {
        assert!(validate_relative("../secret").is_err());
        assert!(validate_relative("/etc/passwd").is_err());
        assert!(validate_relative("wiki/page.md").is_ok());
    }

    #[test]
    fn validates_project_names() {
        assert!(valid_project_name("research-notes"));
        assert!(!valid_project_name("../escape"));
        assert!(!valid_project_name(".hidden"));
    }

    #[test]
    fn llm_urls_accept_local_and_external_compatible_servers() {
        assert!(normalize_http_url("http://127.0.0.1:11434").is_ok());
        assert!(normalize_http_url("http://192.168.1.50:11434").is_ok());
        assert!(normalize_http_url("http://host.docker.internal:11434").is_ok());
        assert!(normalize_http_url("https://api.openai.com/v1").is_ok());
        assert!(normalize_http_url("https://ollama.com").is_ok());
        assert!(normalize_http_url("http://8.8.8.8:11434").is_ok());
    }

    #[test]
    fn openrouter_uses_its_api_v1_chat_path_once() {
        assert_eq!(
            llm_chat_url("openrouter", "https://openrouter.ai/api/v1"),
            "https://openrouter.ai/api/v1/chat/completions"
        );
        assert_eq!(
            llm_chat_url("openai-compatible", "http://192.168.1.50:8000/v1"),
            "http://192.168.1.50:8000/v1/chat/completions"
        );
    }

    #[test]
    fn normalizes_local_model_urls() {
        assert_eq!(
            normalize_http_url("http://192.168.1.50:11434/").unwrap(),
            "http://192.168.1.50:11434"
        );
        assert!(normalize_http_url("file:///etc/passwd").is_err());
    }

    #[test]
    fn parses_byte_ranges() {
        assert_eq!(parse_range("bytes=10-19", 100), Some((10, 19)));
        assert_eq!(parse_range("bytes=90-", 100), Some((90, 99)));
        assert_eq!(parse_range("bytes=-10", 100), Some((90, 99)));
        assert_eq!(parse_range("bytes=100-", 100), None);
    }

    #[test]
    fn validates_internal_usernames_and_passwords() {
        assert!(valid_username("reviewer_01"));
        assert!(!valid_username("Admin"));
        assert!(!valid_username("../admin"));
        let hash = hash_password("a-strong-test-password").unwrap();
        let parsed = PasswordHash::new(&hash).unwrap();
        assert!(Argon2::default()
            .verify_password("a-strong-test-password".as_bytes(), &parsed)
            .is_ok());
        assert!(hash_password("short").is_err());
    }

    #[test]
    fn persists_chat_feedback_audit_records() {
        let project = env::temp_dir().join(format!("llm-wiki-feedback-{}", Uuid::new_v4()));
        fs::create_dir_all(project.join(".llm-wiki")).unwrap();
        let record = ChatFeedbackRecord {
            id: "review-1".into(),
            page_path: "wiki/index.md".into(),
            verdict: "incorrect".into(),
            status: "applied".into(),
            reviewer: "expert".into(),
            reviewer_display_name: "Expert User".into(),
            question: "What is the policy?".into(),
            answer_excerpt: "Old answer".into(),
            correction_type: "outdated".into(),
            correction_summary: "The policy changed".into(),
            original_hash: content_hash("old"),
            resulting_hash: content_hash("new"),
            created_at: 1,
        };
        save_chat_feedback(&project, std::slice::from_ref(&record)).unwrap();
        assert_eq!(load_chat_feedback(&project).unwrap()[0].id, record.id);
        let _ = fs::remove_dir_all(project);
    }
}
