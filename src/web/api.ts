export interface WebSession {
  authenticated: boolean
  user: string | null
  displayName: string | null
  role: "admin" | "editor" | "reviewer" | "viewer" | null
  csrfToken: string | null
}

export interface WebUser {
  username: string
  displayName: string
  role: "admin" | "editor" | "reviewer" | "viewer"
  active: boolean
  createdAt: number
}

export interface ChatFeedbackRecord {
  id: string
  pagePath: string
  verdict: "correct" | "incorrect"
  status: "confirmed" | "applied"
  reviewer: string
  reviewerDisplayName: string
  question: string
  answerExcerpt: string
  correctionType: string
  correctionSummary: string
  originalHash: string
  resultingHash: string
  createdAt: number
}

export interface WebProject {
  id: string
  name: string
  path: string
}

export interface WebFileNode {
  name: string
  path: string
  is_dir: boolean
  children?: WebFileNode[]
}

export interface WebSettings {
  llmProvider: "ollama" | "openai-compatible" | "openrouter"
  llmBaseUrl: string
  llmModel: string
  llmApiKey: string
  embeddingBaseUrl: string
  embeddingModel: string
}

let csrfToken = ""

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers)
  if (init.body && !(init.body instanceof FormData)) headers.set("content-type", "application/json")
  if (init.method && !["GET", "HEAD"].includes(init.method.toUpperCase()) && csrfToken) {
    headers.set("x-csrf-token", csrfToken)
  }
  const response = await fetch(`/api/v1${path}`, {
    ...init,
    headers,
    credentials: "same-origin",
  })
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as { error?: string }
    throw new Error(body.error || `${response.status} ${response.statusText}`)
  }
  if (response.status === 204) return undefined as T
  return response.json() as Promise<T>
}

export async function getSession(): Promise<WebSession> {
  const session = await request<WebSession>("/auth/session")
  csrfToken = session.csrfToken ?? ""
  return session
}

export async function login(username: string, password: string): Promise<WebSession> {
  const session = await request<WebSession>("/auth/login", {
    method: "POST",
    body: JSON.stringify({ username, password }),
  })
  csrfToken = session.csrfToken ?? ""
  return session
}

export async function logout(): Promise<void> {
  await request("/auth/logout", { method: "POST" })
  csrfToken = ""
}

export async function listUsers(): Promise<WebUser[]> {
  return (await request<{ users: WebUser[] }>("/users")).users
}

export function createUser(input: {
  username: string
  displayName: string
  role: WebUser["role"]
  password: string
}): Promise<WebUser> {
  return request("/users", { method: "POST", body: JSON.stringify(input) })
}

export function updateUser(username: string, input: {
  displayName: string
  role: WebUser["role"]
  active: boolean
  password?: string
}): Promise<WebUser> {
  return request(`/users/${encodeURIComponent(username)}`, {
    method: "PUT",
    body: JSON.stringify(input),
  })
}

export async function listProjects(): Promise<WebProject[]> {
  return (await request<{ projects: WebProject[] }>("/projects")).projects
}

export function createProject(name: string): Promise<WebProject> {
  return request("/projects", { method: "POST", body: JSON.stringify({ name }) })
}

export function importProject(name: string, file: File): Promise<WebProject> {
  const form = new FormData()
  form.append("name", name)
  form.append("file", file, file.name)
  return request("/projects/import", { method: "POST", body: form })
}

export function exportProjectUrl(projectId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/export`
}

export async function listFiles(projectId: string): Promise<WebFileNode[]> {
  return (await request<{ files: WebFileNode[] }>(`/projects/${projectId}/files`)).files
}

export async function readFile(projectId: string, path: string): Promise<string> {
  const result = await request<{ contents: string }>(
    `/projects/${projectId}/file?path=${encodeURIComponent(path)}`,
  )
  return result.contents
}

export function writeFile(projectId: string, path: string, contents: string): Promise<void> {
  return request(`/projects/${projectId}/file`, {
    method: "PUT",
    body: JSON.stringify({ path, contents }),
  })
}

export interface WebPageLink {
  title: string
  path: string | null
  snippet: string | null
}

export function getPageLinks(projectId: string, path: string): Promise<{
  outgoing: WebPageLink[]
  backlinks: WebPageLink[]
  missing: WebPageLink[]
}> {
  return request(`/projects/${projectId}/links?path=${encodeURIComponent(path)}`)
}

export async function searchProject(projectId: string, query: string) {
  return request<{
    results: Array<{ path: string; title: string; snippet: string; score: number; content?: string }>
  }>(`/projects/${projectId}/search`, {
    method: "POST",
    body: JSON.stringify({ query, top_k: 20, include_content: true }),
  })
}

export async function ingestSource(projectId: string, path: string): Promise<string> {
  const result = await request<{ wikiPath: string }>(`/projects/${projectId}/ingest`, {
    method: "POST",
    body: JSON.stringify({ path }),
  })
  return result.wikiPath
}

export async function uploadSources(projectId: string, files: FileList | File[]): Promise<string[]> {
  const form = new FormData()
  Array.from(files).forEach((file) => form.append("files", file, file.name))
  const result = await request<{ uploaded: string[] }>(`/projects/${projectId}/upload`, {
    method: "POST",
    body: form,
  })
  return result.uploaded
}

export function getSettings(): Promise<WebSettings> {
  return request("/settings")
}

export function saveSettings(settings: WebSettings): Promise<WebSettings> {
  return request("/settings", { method: "PUT", body: JSON.stringify(settings) })
}

export async function getModels(): Promise<string[]> {
  return (await request<{ models: string[] }>("/llm/models")).models
}

export async function testLlm(): Promise<string[]> {
  return (await request<{ models: string[] }>("/llm/test", { method: "POST" })).models
}

export async function chat(
  messages: Array<{ role: "system" | "user" | "assistant"; content: string }>,
): Promise<string> {
  const response = await request<{
    choices?: Array<{ message?: { content?: string } }>
    message?: { content?: string }
  }>("/llm/chat", { method: "POST", body: JSON.stringify({ messages }) })
  return response.choices?.[0]?.message?.content ?? response.message?.content ?? ""
}

export function getChatFeedback(projectId: string, path = ""): Promise<{
  currentHash: string
  records: ChatFeedbackRecord[]
}> {
  const query = path ? `?path=${encodeURIComponent(path)}` : ""
  return request(`/projects/${projectId}/feedback${query}`)
}

export function submitChatFeedback(projectId: string, input: {
  verdict: "correct" | "incorrect"
  path?: string
  baseHash?: string
  question: string
  answerExcerpt: string
  correctionType?: string
  correctionSummary?: string
  correctedContents?: string
}): Promise<{ record: ChatFeedbackRecord }> {
  return request(`/projects/${projectId}/feedback`, {
    method: "POST",
    body: JSON.stringify({
      path: "",
      baseHash: "",
      correctionType: "",
      correctionSummary: "",
      correctedContents: "",
      ...input,
    }),
  })
}

export function relativeWikiPath(absolutePath: string): string {
  const normalized = absolutePath.replace(/\\/g, "/")
  const marker = "/wiki/"
  const index = normalized.lastIndexOf(marker)
  return index >= 0 ? `wiki/${normalized.slice(index + marker.length)}` : normalized
}

export function assetUrl(projectId: string, markdownSrc: string): string {
  const clean = markdownSrc.replace(/\\/g, "/").replace(/^\.?\//, "")
  const media = clean.includes("wiki/media/")
    ? clean.split("wiki/media/")[1]
    : clean.startsWith("media/")
      ? clean.slice("media/".length)
      : clean
  return `/api/v1/projects/${encodeURIComponent(projectId)}/assets/${media.split("/").map(encodeURIComponent).join("/")}`
}
