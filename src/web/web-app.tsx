import { useCallback, useEffect, useMemo, useState } from "react"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"
import remarkMath from "remark-math"
import rehypeKatex from "rehype-katex"
import {
  BookOpen, Bot, FileText, Folder, LogOut, Plus, RefreshCw, Save,
  Search, Settings, Upload, X,
} from "lucide-react"
import { transformImageEmbeds, transformWikilinks } from "@/lib/wikilink-transform"
import {
  assetUrl, chat, createProject, exportProjectUrl, getModels, getPageLinks, getSession,
  getSettings, importProject, ingestSource, listFiles, listProjects, login, logout, readFile,
  relativeWikiPath, saveSettings,
  searchProject, testLlm, uploadSources, writeFile,
  type WebFileNode, type WebProject, type WebSession, type WebSettings,
} from "./api"

type View = "wiki" | "search" | "chat" | "settings"

export function WebApp() {
  const [session, setSession] = useState<WebSession | null>(null)
  const [error, setError] = useState("")

  useEffect(() => {
    getSession().then(setSession).catch((reason) => setError(String(reason)))
  }, [])

  if (!session) return <CenteredMessage text={error || "Loading LLM Wiki…"} />
  if (!session.authenticated) {
    return <LoginScreen onLogin={setSession} />
  }
  return <AuthenticatedApp session={session} onLogout={() => setSession({ authenticated: false, user: null, csrfToken: null })} />
}

function LoginScreen({ onLogin }: { onLogin: (session: WebSession) => void }) {
  const [username, setUsername] = useState("admin")
  const [password, setPassword] = useState("")
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    setBusy(true)
    setError("")
    try {
      onLogin(await login(username, password))
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-muted/40 p-6">
      <form onSubmit={submit} className="w-full max-w-sm rounded-2xl border bg-card p-7 shadow-xl">
        <div className="mb-6 flex items-center gap-3">
          <div className="rounded-xl bg-primary p-2.5 text-primary-foreground"><BookOpen size={24} /></div>
          <div><h1 className="text-xl font-semibold">LLM Wiki</h1><p className="text-sm text-muted-foreground">Private knowledge workspace</p></div>
        </div>
        <label className="mb-4 block text-sm font-medium">Username
          <input className="mt-1.5 w-full rounded-lg border bg-background px-3 py-2" value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" />
        </label>
        <label className="mb-4 block text-sm font-medium">Password
          <input className="mt-1.5 w-full rounded-lg border bg-background px-3 py-2" value={password} onChange={(e) => setPassword(e.target.value)} type="password" autoComplete="current-password" autoFocus />
        </label>
        {error && <p className="mb-4 rounded-lg bg-destructive/10 p-3 text-sm text-destructive">{error}</p>}
        <button disabled={busy} className="w-full rounded-lg bg-primary px-4 py-2.5 font-medium text-primary-foreground disabled:opacity-50">
          {busy ? "Signing in…" : "Sign in"}
        </button>
      </form>
    </main>
  )
}

function AuthenticatedApp({ session, onLogout }: { session: WebSession; onLogout: () => void }) {
  const [projects, setProjects] = useState<WebProject[]>([])
  const [project, setProject] = useState<WebProject | null>(null)
  const [files, setFiles] = useState<WebFileNode[]>([])
  const [selectedPath, setSelectedPath] = useState("")
  const [content, setContent] = useState("")
  const [view, setView] = useState<View>("wiki")
  const [editing, setEditing] = useState(false)
  const [notice, setNotice] = useState("")

  const refreshProjects = useCallback(async () => {
    const result = await listProjects()
    setProjects(result)
    const route = parseWikiRoute()
    setProject((current) => result.find((item) => item.id === route.projectId) ?? current ?? result[0] ?? null)
  }, [])

  useEffect(() => { void refreshProjects() }, [refreshProjects])

  const refreshFiles = useCallback(async () => {
    if (!project) return
    const result = await listFiles(project.id)
    setFiles(result)
    const route = parseWikiRoute()
    const requested = route.projectId === project.id && route.pagePath
      ? `wiki/${route.pagePath}`
      : ""
    const first = requested || findDefaultPage(result)
    if (first) setSelectedPath((current) => current || first)
  }, [project])

  useEffect(() => {
    setFiles([])
    setSelectedPath("")
    setContent("")
    void refreshFiles()
  }, [project?.id, refreshFiles])

  useEffect(() => {
    if (!project) return
    const stream = new EventSource(`/api/v1/projects/${project.id}/events`)
    const refresh = () => void refreshFiles()
    stream.addEventListener("file.changed", refresh)
    stream.addEventListener("ingest.completed", refresh)
    return () => stream.close()
  }, [project, refreshFiles])

  useEffect(() => {
    if (!project || !selectedPath) return
    readFile(project.id, selectedPath)
      .then(setContent)
      .catch((reason) => setNotice(reason instanceof Error ? reason.message : String(reason)))
    const page = selectedPath.replace(/^wiki\//, "")
    history.replaceState(null, "", `/wiki/${project.id}/${page}`)
  }, [project, selectedPath])

  async function doLogout() {
    await logout()
    onLogout()
  }

  async function addProject() {
    const name = window.prompt("New project name")
    if (!name?.trim()) return
    try {
      const created = await createProject(name.trim())
      await refreshProjects()
      setProject(created)
    } catch (reason) {
      setNotice(reason instanceof Error ? reason.message : String(reason))
    }
  }

  async function importArchive(file: File) {
    const suggested = file.name.replace(/\.zip$/i, "")
    const name = window.prompt("Imported project name", suggested)
    if (!name?.trim()) return
    setNotice("Importing project archive…")
    try {
      const imported = await importProject(name.trim(), file)
      await refreshProjects()
      setProject(imported)
      setNotice("Project imported")
    } catch (reason) {
      setNotice(reason instanceof Error ? reason.message : String(reason))
    }
  }

  async function save() {
    if (!project || !selectedPath) return
    await writeFile(project.id, selectedPath, content)
    setEditing(false)
    setNotice("Saved")
    window.setTimeout(() => setNotice(""), 1800)
  }

  return (
    <div className="flex h-screen overflow-hidden bg-background text-foreground">
      <aside className="flex w-72 shrink-0 flex-col border-r bg-muted/20">
        <div className="flex h-14 items-center gap-2 border-b px-4">
          <BookOpen size={20} />
          <span className="font-semibold">LLM Wiki</span>
          <label title="Import project ZIP" className="ml-auto cursor-pointer rounded-md p-1.5 hover:bg-accent">
            <Upload size={17} />
            <input type="file" accept=".zip,application/zip" className="hidden" onChange={(event) => {
              const file = event.target.files?.[0]
              if (file) void importArchive(file)
              event.target.value = ""
            }} />
          </label>
          <button onClick={addProject} title="New project" className="rounded-md p-1.5 hover:bg-accent"><Plus size={17} /></button>
        </div>
        <div className="border-b p-3">
          <select value={project?.id ?? ""} onChange={(e) => setProject(projects.find((item) => item.id === e.target.value) ?? null)} className="w-full rounded-lg border bg-background px-2 py-2 text-sm">
            {projects.length === 0 && <option value="">No projects</option>}
            {projects.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </div>
        <nav className="flex gap-1 border-b p-2">
          <NavButton active={view === "wiki"} icon={<FileText size={16} />} label="Wiki" onClick={() => setView("wiki")} />
          <NavButton active={view === "search"} icon={<Search size={16} />} label="Search" onClick={() => setView("search")} />
          <NavButton active={view === "chat"} icon={<Bot size={16} />} label="Chat" onClick={() => setView("chat")} />
          <NavButton active={view === "settings"} icon={<Settings size={16} />} label="Setup" onClick={() => setView("settings")} />
        </nav>
        <div className="min-h-0 flex-1 overflow-auto p-2">
          {files.map((node) => (
            <FileNodeView key={node.path} node={node} selected={selectedPath} onSelect={(path) => { setSelectedPath(path); setView("wiki"); setEditing(false) }} />
          ))}
        </div>
        <UploadArea project={project} onUploaded={async (paths) => {
          if (!project) return
          setNotice(`Ingesting ${paths.length} source(s) with the local model…`)
          try {
            for (const path of paths) await ingestSource(project.id, path)
            await refreshFiles()
            setNotice("Upload and ingest completed")
          } catch (reason) {
            setNotice(`Uploaded, but ingest failed: ${reason instanceof Error ? reason.message : String(reason)}`)
          }
        }} />
        <div className="flex items-center border-t p-3 text-xs text-muted-foreground">
          <span className="truncate">{session.user}</span>
          <button onClick={doLogout} className="ml-auto rounded p-1.5 hover:bg-accent" title="Sign out"><LogOut size={16} /></button>
        </div>
      </aside>
      <main className="min-w-0 flex-1 overflow-hidden">
        {notice && <div className="absolute right-5 top-4 z-50 flex items-center gap-2 rounded-lg border bg-card px-4 py-2 text-sm shadow-lg">{notice}<button onClick={() => setNotice("")}><X size={14} /></button></div>}
        {view === "wiki" && (
          <WikiView project={project} files={files} path={selectedPath} content={content} editing={editing} onEdit={() => setEditing(true)} onCancel={() => setEditing(false)} onChange={setContent} onSave={save} onNavigate={setSelectedPath} />
        )}
        {view === "search" && <SearchView project={project} onOpen={(path) => { setSelectedPath(path); setView("wiki") }} />}
        {view === "chat" && <ChatView project={project} />}
        {view === "settings" && <SettingsView />}
      </main>
    </div>
  )
}

function NavButton({ active, icon, label, onClick }: { active: boolean; icon: React.ReactNode; label: string; onClick: () => void }) {
  return <button onClick={onClick} title={label} className={`flex flex-1 items-center justify-center rounded-md p-2 ${active ? "bg-primary text-primary-foreground" : "hover:bg-accent"}`}>{icon}</button>
}

function FileNodeView({ node, selected, onSelect, depth = 0 }: { node: WebFileNode; selected: string; onSelect: (path: string) => void; depth?: number }) {
  const [open, setOpen] = useState(true)
  const path = relativeWikiPath(node.path)
  if (node.is_dir) return (
    <div>
      <button onClick={() => setOpen(!open)} className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-accent" style={{ paddingLeft: 8 + depth * 12 }}>
        <Folder size={15} className="text-muted-foreground" />{node.name}
      </button>
      {open && node.children?.map((child) => <FileNodeView key={child.path} node={child} selected={selected} onSelect={onSelect} depth={depth + 1} />)}
    </div>
  )
  if (!node.name.toLowerCase().endsWith(".md")) return null
  return <button onClick={() => onSelect(path)} className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm ${selected === path ? "bg-accent font-medium" : "hover:bg-accent/60"}`} style={{ paddingLeft: 8 + depth * 12 }}><FileText size={14} />{node.name.replace(/\.md$/i, "")}</button>
}

function WikiView({ project, files, path, content, editing, onEdit, onCancel, onChange, onSave, onNavigate }: {
  project: WebProject | null; files: WebFileNode[]; path: string; content: string; editing: boolean;
  onEdit: () => void; onCancel: () => void; onChange: (value: string) => void; onSave: () => void; onNavigate: (path: string) => void
}) {
  if (!project || !path) return <CenteredMessage text="Create or select a project to browse its Wiki." />
  return (
    <div className="flex h-full flex-col">
      <header className="flex h-14 items-center border-b px-5">
        <span className="truncate text-sm text-muted-foreground">{path}</span>
        {!editing && <a href={exportProjectUrl(project.id)} className="ml-auto rounded-lg border px-3 py-1.5 text-sm hover:bg-accent">Export ZIP</a>}
        {editing ? <>
          <button onClick={onCancel} className="ml-auto rounded-lg px-3 py-1.5 text-sm hover:bg-accent">Cancel</button>
          <button onClick={onSave} className="ml-2 flex items-center gap-2 rounded-lg bg-primary px-3 py-1.5 text-sm text-primary-foreground"><Save size={15} />Save</button>
        </> : <button onClick={onEdit} className="ml-2 rounded-lg border px-3 py-1.5 text-sm hover:bg-accent">Edit</button>}
      </header>
      {editing
        ? <textarea value={content} onChange={(e) => onChange(e.target.value)} className="min-h-0 flex-1 resize-none bg-background p-6 font-mono text-sm outline-none" spellCheck={false} />
        : <article className="wiki-web-markdown min-h-0 flex-1 overflow-auto px-8 py-7"><div className="mx-auto max-w-4xl">
            <WikiMarkdown project={project} files={files} path={path} content={content} onNavigate={onNavigate} />
          </div></article>}
    </div>
  )
}

function WikiMarkdown({ project, files, path, content, onNavigate }: { project: WebProject; files: WebFileNode[]; path: string; content: string; onNavigate: (path: string) => void }) {
  const [backlinks, setBacklinks] = useState<Array<{ title: string; path: string | null }>>([])
  const transformed = useMemo(() => {
    const body = content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "")
    return transformWikilinks(transformImageEmbeds(body))
  }, [content])
  const flat = useMemo(() => flattenFiles(files), [files])
  useEffect(() => {
    getPageLinks(project.id, path)
      .then((links) => setBacklinks(links.backlinks))
      .catch(() => setBacklinks([]))
  }, [project.id, path, content])
  return <><ReactMarkdown remarkPlugins={[remarkGfm, remarkMath]} rehypePlugins={[rehypeKatex]} components={{
    a: ({ href, children }) => {
      if (href?.startsWith("#")) {
        const target = decodeURIComponent(href.slice(1)).toLowerCase().replace(/\.md$/, "")
        return <a href={href} onClick={(event) => {
          const match = flat.find((item) => item.name.replace(/\.md$/i, "").toLowerCase() === target)
          if (match) { event.preventDefault(); onNavigate(relativeWikiPath(match.path)) }
        }}>{children}</a>
      }
      return <a href={href} target="_blank" rel="noreferrer">{children}</a>
    },
    img: ({ src, alt }) => <img src={src ? assetUrl(project.id, resolveImagePath(path, src)) : ""} alt={alt ?? ""} className="my-5 max-h-[70vh] rounded-lg border object-contain" />,
    code: ({ className, children, ...props }) => {
      if (className === "language-mermaid") {
        return <WebMermaid code={String(children).replace(/\n$/, "")} />
      }
      return <code className={className} {...props}>{children}</code>
    },
  }}>{transformed}</ReactMarkdown>
    {backlinks.length > 0 && <section className="mt-12 border-t pt-5">
      <h2 className="text-base font-semibold">Backlinks</h2>
      <div className="mt-2 flex flex-wrap gap-2">{backlinks.map((link) => (
        <button key={`${link.path}-${link.title}`} onClick={() => link.path && onNavigate(relativeWikiPath(link.path))} className="rounded-md border px-2.5 py-1 text-sm hover:bg-accent">{link.title}</button>
      ))}</div>
    </section>}
  </>
}

function SearchView({ project, onOpen }: { project: WebProject | null; onOpen: (path: string) => void }) {
  const [query, setQuery] = useState("")
  const [results, setResults] = useState<Array<{ path: string; title: string; snippet: string }>>([])
  async function run(event: React.FormEvent) {
    event.preventDefault()
    if (project && query.trim()) setResults((await searchProject(project.id, query)).results)
  }
  return <div className="h-full overflow-auto p-8"><div className="mx-auto max-w-3xl">
    <h1 className="mb-5 text-2xl font-semibold">Search Wiki</h1>
    <form onSubmit={run} className="flex gap-2"><input value={query} onChange={(e) => setQuery(e.target.value)} className="flex-1 rounded-lg border bg-background px-4 py-2.5" placeholder="Search your knowledge base…" /><button className="rounded-lg bg-primary px-4 text-primary-foreground">Search</button></form>
    <div className="mt-6 space-y-3">{results.map((result) => <button key={result.path} onClick={() => onOpen(relativeWikiPath(result.path))} className="block w-full rounded-xl border p-4 text-left hover:bg-accent"><h2 className="font-medium">{result.title}</h2><p className="mt-1 text-sm text-muted-foreground">{result.snippet}</p></button>)}</div>
  </div></div>
}

function ChatView({ project }: { project: WebProject | null }) {
  const [messages, setMessages] = useState<Array<{ role: "user" | "assistant"; content: string }>>([])
  const [input, setInput] = useState("")
  const [busy, setBusy] = useState(false)
  async function send(event: React.FormEvent) {
    event.preventDefault()
    if (!input.trim() || busy) return
    const user = { role: "user" as const, content: input.trim() }
    const next = [...messages, user]
    setMessages(next); setInput(""); setBusy(true)
    try {
      const context = project ? (await searchProject(project.id, user.content)).results.slice(0, 5).map((item) => `${item.title}:\n${item.content ?? item.snippet}`).join("\n\n") : ""
      const answer = await chat([
        { role: "system", content: `You answer from the user's LLM Wiki. Use the retrieved context when relevant and say when evidence is insufficient.\n\nRetrieved context:\n${context}` },
        ...next,
      ])
      setMessages([...next, { role: "assistant", content: answer }])
    } catch (reason) {
      setMessages([...next, { role: "assistant", content: `Error: ${reason instanceof Error ? reason.message : String(reason)}` }])
    } finally { setBusy(false) }
  }
  return <div className="flex h-full flex-col"><div className="min-h-0 flex-1 overflow-auto p-6"><div className="mx-auto max-w-3xl space-y-4">{messages.length === 0 && <CenteredMessage text="Ask your local model about this Wiki." />}{messages.map((message, index) => <div key={index} className={`rounded-xl p-4 ${message.role === "user" ? "ml-12 bg-primary text-primary-foreground" : "mr-12 border bg-card"}`}><ReactMarkdown remarkPlugins={[remarkGfm]}>{message.content}</ReactMarkdown></div>)}</div></div><form onSubmit={send} className="border-t p-4"><div className="mx-auto flex max-w-3xl gap-2"><input value={input} onChange={(e) => setInput(e.target.value)} className="flex-1 rounded-lg border bg-background px-4 py-2.5" placeholder="Ask about your Wiki…" /><button disabled={busy} className="rounded-lg bg-primary px-5 text-primary-foreground disabled:opacity-50">{busy ? "Thinking…" : "Send"}</button></div></form></div>
}

function SettingsView() {
  const [settings, setSettings] = useState<WebSettings | null>(null)
  const [models, setModels] = useState<string[]>([])
  const [status, setStatus] = useState("")
  useEffect(() => { getSettings().then(setSettings).catch((e) => setStatus(String(e))) }, [])
  if (!settings) return <CenteredMessage text={status || "Loading settings…"} />
  async function saveAndTest() {
    if (!settings) return
    setStatus("Saving and connecting…")
    try {
      await saveSettings(settings)
      const found = await testLlm()
      setModels(found)
      setStatus(`Connected. ${found.length} model(s) found.`)
    } catch (reason) { setStatus(reason instanceof Error ? reason.message : String(reason)) }
  }
  async function refreshModels() {
    try { setModels(await getModels()) } catch (reason) { setStatus(reason instanceof Error ? reason.message : String(reason)) }
  }
  return <div className="h-full overflow-auto p-8"><div className="mx-auto max-w-2xl">
    <h1 className="text-2xl font-semibold">Local model setup</h1>
    <p className="mt-2 text-sm text-muted-foreground">The address is resolved from inside the container. Use a LAN IP such as http://192.168.1.50:11434, or host.docker.internal for a model running on the Docker host.</p>
    <div className="mt-7 space-y-5 rounded-xl border bg-card p-6">
      <Field label="Protocol"><select value={settings.llmProvider} onChange={(e) => setSettings({ ...settings, llmProvider: e.target.value as WebSettings["llmProvider"] })} className="w-full rounded-lg border bg-background px-3 py-2"><option value="ollama">Ollama</option><option value="openai-compatible">OpenAI-compatible local server</option></select></Field>
      <Field label="Base URL"><input value={settings.llmBaseUrl} onChange={(e) => setSettings({ ...settings, llmBaseUrl: e.target.value })} className="w-full rounded-lg border bg-background px-3 py-2" /></Field>
      <Field label="Model"><input list="local-models" value={settings.llmModel} onChange={(e) => setSettings({ ...settings, llmModel: e.target.value })} className="w-full rounded-lg border bg-background px-3 py-2" /><datalist id="local-models">{models.map((model) => <option key={model} value={model} />)}</datalist></Field>
      <Field label="API key (optional)"><input type="password" value={settings.llmApiKey} onChange={(e) => setSettings({ ...settings, llmApiKey: e.target.value })} placeholder="Leave empty to keep the saved key" className="w-full rounded-lg border bg-background px-3 py-2" /></Field>
      <div className="flex gap-2"><button onClick={saveAndTest} className="rounded-lg bg-primary px-4 py-2 text-primary-foreground">Save & test</button><button onClick={refreshModels} className="flex items-center gap-2 rounded-lg border px-4 py-2 hover:bg-accent"><RefreshCw size={15} />Models</button></div>
      {status && <p className="text-sm text-muted-foreground">{status}</p>}
    </div>
  </div></div>
}

function UploadArea({ project, onUploaded }: { project: WebProject | null; onUploaded: (paths: string[]) => void | Promise<void> }) {
  const [busy, setBusy] = useState(false)
  return <label className="m-3 flex cursor-pointer items-center justify-center gap-2 rounded-lg border border-dashed p-3 text-sm text-muted-foreground hover:bg-accent">
    <Upload size={16} />{busy ? "Uploading…" : "Upload sources"}
    <input type="file" multiple className="hidden" disabled={!project || busy} onChange={async (e) => {
      if (!project || !e.target.files?.length) return
      setBusy(true)
      try { await onUploaded(await uploadSources(project.id, e.target.files)) } finally { setBusy(false); e.target.value = "" }
    }} />
  </label>
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <label className="block text-sm font-medium">{label}<div className="mt-1.5">{children}</div></label>
}

function CenteredMessage({ text }: { text: string }) {
  return <div className="flex h-full min-h-[12rem] items-center justify-center p-8 text-center text-muted-foreground">{text}</div>
}

function flattenFiles(nodes: WebFileNode[]): WebFileNode[] {
  return nodes.flatMap((node) => [node, ...(node.children ? flattenFiles(node.children) : [])])
}

function findDefaultPage(nodes: WebFileNode[]): string {
  const flat = flattenFiles(nodes)
  const preferred = flat.find((node) => node.name === "index.md") ?? flat.find((node) => node.name.endsWith(".md"))
  return preferred ? relativeWikiPath(preferred.path) : ""
}

function parseWikiRoute(): { projectId: string; pagePath: string } {
  const match = location.pathname.match(/^\/wiki\/([^/]+)\/?(.*)$/)
  return { projectId: match?.[1] ?? "", pagePath: decodeURIComponent(match?.[2] ?? "") }
}

function resolveImagePath(pagePath: string, src: string): string {
  if (src.startsWith("media/") || src.includes("wiki/media/")) return src
  const base = pagePath.split("/").slice(0, -1)
  for (const part of src.split("/")) {
    if (part === "..") base.pop()
    else if (part !== ".") base.push(part)
  }
  return base.join("/")
}

interface BrowserMermaid {
  initialize(config: Record<string, unknown>): void
  render(id: string, code: string): Promise<{ svg: string }>
}

let mermaidLoader: Promise<BrowserMermaid> | null = null

function loadBrowserMermaid(): Promise<BrowserMermaid> {
  if (mermaidLoader) return mermaidLoader
  mermaidLoader = new Promise((resolve, reject) => {
    const existing = (window as typeof window & { mermaid?: BrowserMermaid }).mermaid
    if (existing) {
      resolve(existing)
      return
    }
    const script = document.createElement("script")
    script.src = "/vendor/mermaid.min.js"
    script.async = true
    script.onload = () => {
      const loaded = (window as typeof window & { mermaid?: BrowserMermaid }).mermaid
      if (!loaded) {
        reject(new Error("Mermaid loaded without a browser API"))
        return
      }
      loaded.initialize({ startOnLoad: false, securityLevel: "strict", theme: "default" })
      resolve(loaded)
    }
    script.onerror = () => reject(new Error("Failed to load Mermaid renderer"))
    document.head.appendChild(script)
  })
  return mermaidLoader
}

function WebMermaid({ code }: { code: string }) {
  const [svg, setSvg] = useState("")
  const [error, setError] = useState("")
  useEffect(() => {
    let cancelled = false
    loadBrowserMermaid()
      .then((mermaid) => mermaid.render(`web-mermaid-${crypto.randomUUID()}`, code))
      .then((result) => { if (!cancelled) setSvg(result.svg) })
      .catch((reason) => { if (!cancelled) setError(reason instanceof Error ? reason.message : String(reason)) })
    return () => { cancelled = true }
  }, [code])
  if (error) return <pre className="text-destructive">{error}</pre>
  if (!svg) return <div className="my-4 rounded-lg border p-4 text-sm text-muted-foreground">Rendering diagram…</div>
  return <div className="my-5 overflow-auto rounded-lg border bg-white p-4" dangerouslySetInnerHTML={{ __html: svg }} />
}
