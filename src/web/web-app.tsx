import { useCallback, useEffect, useMemo, useState } from "react"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"
import remarkMath from "remark-math"
import rehypeKatex from "rehype-katex"
import {
  BookOpen, Bot, ClipboardCheck, FileText, Folder, LogOut, Plus, RefreshCw, Save,
  Search, Settings, ThumbsDown, ThumbsUp, Upload, UserPlus, Users, X,
} from "lucide-react"
import { transformImageEmbeds, transformWikilinks } from "@/lib/wikilink-transform"
import {
  assetUrl, chat, createProject, createUser, exportProjectUrl, getChatFeedback, getModels,
  getPageLinks, getSession, getSettings, importProject, ingestSource, listFiles, listProjects,
  listUsers, login, logout, readFile, relativeWikiPath, saveSettings, searchProject,
  submitChatFeedback, testLlm, updateUser, uploadSources, writeFile,
  type ChatFeedbackRecord, type WebFileNode, type WebProject, type WebSession,
  type WebSettings, type WebUser,
} from "./api"

type View = "wiki" | "search" | "chat" | "feedback" | "settings" | "users"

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
  return <AuthenticatedApp session={session} onLogout={() => setSession({ authenticated: false, user: null, displayName: null, role: null, csrfToken: null })} />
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
  const canEdit = session.role === "admin" || session.role === "editor"
  const canReview = canEdit || session.role === "reviewer"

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
          {canEdit && <label title="Import project ZIP" className="ml-auto cursor-pointer rounded-md p-1.5 hover:bg-accent">
            <Upload size={17} />
            <input type="file" accept=".zip,application/zip" className="hidden" onChange={(event) => {
              const file = event.target.files?.[0]
              if (file) void importArchive(file)
              event.target.value = ""
            }} />
          </label>}
          {canEdit && <button onClick={addProject} title="New project" className="rounded-md p-1.5 hover:bg-accent"><Plus size={17} /></button>}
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
          {canReview && <NavButton active={view === "feedback"} icon={<ClipboardCheck size={16} />} label="Feedback" onClick={() => setView("feedback")} />}
          {session.role === "admin" && <NavButton active={view === "settings"} icon={<Settings size={16} />} label="Setup" onClick={() => setView("settings")} />}
          {session.role === "admin" && <NavButton active={view === "users"} icon={<Users size={16} />} label="Users" onClick={() => setView("users")} />}
        </nav>
        <div className="min-h-0 flex-1 overflow-auto p-2">
          {files.map((node) => (
            <FileNodeView key={node.path} node={node} selected={selectedPath} onSelect={(path) => { setSelectedPath(path); setView("wiki"); setEditing(false) }} />
          ))}
        </div>
        {canEdit && <UploadArea project={project} onUploaded={async (paths) => {
          if (!project) return
          setNotice(`Ingesting ${paths.length} source(s) with the local model…`)
          try {
            for (const path of paths) await ingestSource(project.id, path)
            await refreshFiles()
            setNotice("Upload and ingest completed")
          } catch (reason) {
            setNotice(`Uploaded, but ingest failed: ${reason instanceof Error ? reason.message : String(reason)}`)
          }
        }} />}
        <div className="flex items-center border-t p-3 text-xs text-muted-foreground">
          <span className="truncate">{session.displayName || session.user} · {session.role}</span>
          <button onClick={doLogout} className="ml-auto rounded p-1.5 hover:bg-accent" title="Sign out"><LogOut size={16} /></button>
        </div>
      </aside>
      <main className="min-w-0 flex-1 overflow-hidden">
        {notice && <div className="absolute right-5 top-4 z-50 flex items-center gap-2 rounded-lg border bg-card px-4 py-2 text-sm shadow-lg">{notice}<button onClick={() => setNotice("")}><X size={14} /></button></div>}
        {view === "wiki" && (
          <WikiView project={project} files={files} path={selectedPath} content={content} editing={editing} canEdit={canEdit} onEdit={() => setEditing(true)} onCancel={() => setEditing(false)} onChange={setContent} onSave={save} onNavigate={setSelectedPath} />
        )}
        {view === "search" && <SearchView project={project} onOpen={(path) => { setSelectedPath(path); setView("wiki") }} />}
        {view === "chat" && <ChatView project={project} session={session} onWikiUpdated={async (path) => {
          setSelectedPath(path)
          await refreshFiles()
          if (project) setContent(await readFile(project.id, path))
        }} />}
        {view === "feedback" && <FeedbackView project={project} onOpen={(path) => { setSelectedPath(path); setView("wiki") }} />}
        {view === "settings" && <SettingsView />}
        {view === "users" && <UsersView />}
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

function WikiView({ project, files, path, content, editing, canEdit, onEdit, onCancel, onChange, onSave, onNavigate }: {
  project: WebProject | null; files: WebFileNode[]; path: string; content: string; editing: boolean; canEdit: boolean;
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
        </> : canEdit && <button onClick={onEdit} className="ml-2 rounded-lg border px-3 py-1.5 text-sm hover:bg-accent">Edit</button>}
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

interface ChatSource {
  path: string
  title: string
  snippet: string
}

interface ChatUiMessage {
  role: "user" | "assistant"
  content: string
  question?: string
  sources?: ChatSource[]
  feedback?: "correct" | "incorrect"
}

function ChatView({ project, session, onWikiUpdated }: {
  project: WebProject | null
  session: WebSession
  onWikiUpdated: (path: string) => void | Promise<void>
}) {
  const [messages, setMessages] = useState<ChatUiMessage[]>([])
  const [input, setInput] = useState("")
  const [busy, setBusy] = useState(false)
  const [correctionIndex, setCorrectionIndex] = useState<number | null>(null)
  const [feedbackStatus, setFeedbackStatus] = useState("")
  const canReview = session.role === "admin" || session.role === "editor" || session.role === "reviewer"
  async function send(event: React.FormEvent) {
    event.preventDefault()
    if (!input.trim() || busy) return
    const user = { role: "user" as const, content: input.trim() }
    const next = [...messages, user]
    setMessages(next); setInput(""); setBusy(true)
    try {
      const results = project ? (await searchProject(project.id, user.content)).results.slice(0, 5) : []
      const sources = results.map((item) => ({
        path: relativeWikiPath(item.path),
        title: item.title,
        snippet: item.snippet,
      }))
      const context = results.map((item) => `${item.title}:\n${item.content ?? item.snippet}`).join("\n\n")
      const answer = await chat([
        { role: "system", content: `You answer from the user's LLM Wiki. Use the retrieved context when relevant and say when evidence is insufficient.\n\nRetrieved context:\n${context}` },
        ...next.map(({ role, content }) => ({ role, content })),
      ])
      setMessages([...next, { role: "assistant", content: answer, question: user.content, sources }])
    } catch (reason) {
      setMessages([...next, { role: "assistant", content: `Error: ${reason instanceof Error ? reason.message : String(reason)}` }])
    } finally { setBusy(false) }
  }
  async function markCorrect(index: number) {
    if (!project) return
    const message = messages[index]
    try {
      await submitChatFeedback(project.id, {
        verdict: "correct",
        question: message.question ?? "",
        answerExcerpt: message.content,
      })
      setMessages((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, feedback: "correct" } : item))
      setFeedbackStatus("「正しい」と記録しました")
    } catch (reason) {
      setFeedbackStatus(reason instanceof Error ? reason.message : String(reason))
    }
  }
  const correctionMessage = correctionIndex === null ? null : messages[correctionIndex]
  return <div className="relative flex h-full flex-col">
    <div className="min-h-0 flex-1 overflow-auto p-6"><div className="mx-auto max-w-3xl space-y-4">
      {messages.length === 0 && <CenteredMessage text="Wikiについて質問してください。回答の誤りや古い情報は、その場でWikiへ修正できます。" />}
      {messages.map((message, index) => <div key={index} className={`rounded-xl p-4 ${message.role === "user" ? "ml-12 bg-primary text-primary-foreground" : "mr-12 border bg-card"}`}>
        <ReactMarkdown remarkPlugins={[remarkGfm]}>{message.content}</ReactMarkdown>
        {message.role === "assistant" && <>
          {!!message.sources?.length && <div className="mt-4 border-t pt-3">
            <p className="text-xs font-medium text-muted-foreground">参照したWiki</p>
            <div className="mt-2 flex flex-wrap gap-2">{message.sources.map((source) => <span key={source.path} title={source.snippet} className="rounded-md bg-muted px-2 py-1 text-xs">{source.title}</span>)}</div>
          </div>}
          <div className="mt-4 flex items-center gap-2 border-t pt-3">
            <span className="text-xs text-muted-foreground">この回答は正確でしたか？</span>
            {canReview ? <>
              <button disabled={!!message.feedback} onClick={() => void markCorrect(index)} className="flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs text-emerald-700 hover:bg-emerald-50 disabled:opacity-50"><ThumbsUp size={13} />正しい</button>
              <button disabled={!!message.feedback || !message.sources?.length} onClick={() => setCorrectionIndex(index)} className="flex items-center gap-1 rounded-md border border-red-200 px-2.5 py-1 text-xs text-red-700 hover:bg-red-50 disabled:opacity-50"><ThumbsDown size={13} />誤り・古い情報を修正</button>
              {message.feedback && <span className="text-xs font-medium text-emerald-700">記録済み</span>}
            </> : <span className="text-xs">修正にはレビュアー権限が必要です</span>}
          </div>
        </>}
      </div>)}
    </div></div>
    <form onSubmit={send} className="border-t p-4"><div className="mx-auto max-w-3xl">{feedbackStatus && <p className="mb-2 text-xs text-muted-foreground">{feedbackStatus}</p>}<div className="flex gap-2"><input value={input} onChange={(e) => setInput(e.target.value)} className="flex-1 rounded-lg border bg-background px-4 py-2.5" placeholder="Wikiについて質問…" /><button disabled={busy} className="rounded-lg bg-primary px-5 text-primary-foreground disabled:opacity-50">{busy ? "Thinking…" : "Send"}</button></div></div></form>
    {project && correctionMessage && <ChatCorrectionPanel
      project={project}
      message={correctionMessage}
      onClose={() => setCorrectionIndex(null)}
      onApplied={async (path) => {
        setMessages((current) => current.map((item, itemIndex) => itemIndex === correctionIndex ? { ...item, feedback: "incorrect" } : item))
        setCorrectionIndex(null)
        await onWikiUpdated(path)
      }}
    />}
  </div>
}

function ChatCorrectionPanel({ project, message, onClose, onApplied }: {
  project: WebProject
  message: ChatUiMessage
  onClose: () => void
  onApplied: (path: string) => void | Promise<void>
}) {
  const sources = message.sources ?? []
  const [path, setPath] = useState(sources[0]?.path ?? "")
  const [original, setOriginal] = useState("")
  const [corrected, setCorrected] = useState("")
  const [baseHash, setBaseHash] = useState("")
  const [recentRecords, setRecentRecords] = useState<ChatFeedbackRecord[]>([])
  const [correctionType, setCorrectionType] = useState("outdated")
  const [summary, setSummary] = useState("")
  const [status, setStatus] = useState("")
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!path) return
    setStatus("Wikiページを読み込み中…")
    Promise.all([readFile(project.id, path), getChatFeedback(project.id, path)])
      .then(([contents, feedback]) => {
        setOriginal(contents)
        setCorrected(contents)
        setBaseHash(feedback.currentHash)
        setRecentRecords(feedback.records.slice(0, 3))
        setStatus("")
      })
      .catch((reason) => setStatus(reason instanceof Error ? reason.message : String(reason)))
  }, [project.id, path])
  const changedLines = countChangedLines(original, corrected)
  async function applyCorrection() {
    if (!path || !summary.trim() || !baseHash || original === corrected) return
    setBusy(true)
    setStatus("競合を確認してWikiへ反映中…")
    try {
      await submitChatFeedback(project.id, {
        verdict: "incorrect",
        path,
        baseHash,
        question: message.question ?? "",
        answerExcerpt: message.content,
        correctionType,
        correctionSummary: summary.trim(),
        correctedContents: corrected,
      })
      await onApplied(path)
    } catch (reason) {
      setStatus(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }
  return <div className="absolute inset-0 z-40 flex bg-black/40">
    <div className="ml-auto flex h-full w-[min(92vw,1050px)] flex-col bg-background shadow-2xl">
      <header className="flex items-start gap-3 border-b p-5">
        <div><h2 className="text-lg font-semibold">回答の誤りをWikiへ反映</h2><p className="mt-1 text-sm text-muted-foreground">参照元を選び、問題点と修正版を確認してから反映します。元の版は履歴に保存されます。</p></div>
        <button onClick={onClose} className="ml-auto rounded-md p-2 hover:bg-accent"><X size={18} /></button>
      </header>
      <div className="grid min-h-0 flex-1 gap-4 overflow-auto p-5">
        <div className="rounded-lg border bg-muted/30 p-3"><p className="text-xs font-medium text-muted-foreground">問題を見つけた回答</p><p className="mt-1 line-clamp-4 whitespace-pre-wrap text-sm">{message.content}</p></div>
        <div className="grid gap-4 md:grid-cols-3">
          <Field label="修正する参照Wiki"><select value={path} onChange={(event) => setPath(event.target.value)} className="w-full rounded-lg border bg-background px-3 py-2">{sources.map((source) => <option key={source.path} value={source.path}>{source.title}</option>)}</select></Field>
          <Field label="問題の種類"><select value={correctionType} onChange={(event) => setCorrectionType(event.target.value)} className="w-full rounded-lg border bg-background px-3 py-2"><option value="outdated">情報が古い</option><option value="incorrect">事実が誤っている</option><option value="typo">誤記・表記ミス</option><option value="missing-context">説明・前提が不足</option><option value="other">その他</option></select></Field>
          <Field label="問題点（必須）"><input value={summary} onChange={(event) => setSummary(event.target.value)} className="w-full rounded-lg border bg-background px-3 py-2" placeholder="何が誤りで、どう直すか" /></Field>
        </div>
        {recentRecords.length > 0 && <div className="rounded-lg border p-3"><p className="text-xs font-medium text-muted-foreground">このページの最近の確認・修正</p><div className="mt-2 space-y-1">{recentRecords.map((record) => <p key={record.id} className="text-xs"><span className={record.verdict === "incorrect" ? "font-medium text-red-700" : "font-medium text-emerald-700"}>{record.verdict === "incorrect" ? "修正済み" : "正しい"}</span> · {record.reviewerDisplayName} · {new Date(record.createdAt).toLocaleString()} {record.correctionSummary && `— ${record.correctionSummary}`}</p>)}</div></div>}
        <div className="grid min-h-[360px] gap-4 md:grid-cols-2">
          <div className="flex min-h-0 flex-col"><div className="mb-2 text-sm font-medium">現在のWiki（変更前）</div><pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap rounded-lg border bg-muted/40 p-4 text-xs">{original}</pre></div>
          <div className="flex min-h-0 flex-col"><div className="mb-2 flex text-sm font-medium">修正版Wiki <span className="ml-auto text-xs text-muted-foreground">変更行: {changedLines}</span></div><textarea value={corrected} onChange={(event) => setCorrected(event.target.value)} className="min-h-0 flex-1 resize-none rounded-lg border bg-background p-4 font-mono text-xs outline-none focus:ring-2 focus:ring-primary" /></div>
        </div>
      </div>
      <footer className="flex items-center border-t p-4"><p className={`text-sm ${status.includes("changed") || status.includes("変更") ? "text-destructive" : "text-muted-foreground"}`}>{status}</p><button onClick={onClose} className="ml-auto rounded-lg px-4 py-2 hover:bg-accent">キャンセル</button><button disabled={busy || !summary.trim() || !baseHash || original === corrected} onClick={() => void applyCorrection()} className="ml-2 rounded-lg bg-red-600 px-5 py-2 font-medium text-white disabled:opacity-40">{busy ? "反映中…" : "確認した修正をWikiへ反映"}</button></footer>
    </div>
  </div>
}

function countChangedLines(before: string, after: string): number {
  const left = before.split(/\r?\n/)
  const right = after.split(/\r?\n/)
  return Array.from({ length: Math.max(left.length, right.length) }, (_, index) => left[index] === right[index] ? 0 : 1).reduce<number>((sum, value) => sum + value, 0)
}

function FeedbackView({ project, onOpen }: { project: WebProject | null; onOpen: (path: string) => void }) {
  const [records, setRecords] = useState<ChatFeedbackRecord[]>([])
  const [filter, setFilter] = useState<"all" | "incorrect" | "correct">("all")
  const [status, setStatus] = useState("")
  const refresh = useCallback(() => {
    if (!project) return
    setStatus("読み込み中…")
    getChatFeedback(project.id)
      .then((result) => { setRecords(result.records); setStatus("") })
      .catch((reason) => setStatus(reason instanceof Error ? reason.message : String(reason)))
  }, [project])
  useEffect(() => { refresh() }, [refresh])
  if (!project) return <CenteredMessage text="プロジェクトを選択してください。" />
  const visible = records.filter((record) => filter === "all" || record.verdict === filter)
  return <div className="h-full overflow-auto p-8"><div className="mx-auto max-w-4xl">
    <div className="flex items-start"><div><h1 className="text-2xl font-semibold">回答の確認・Wiki修正履歴</h1><p className="mt-2 text-sm text-muted-foreground">チャットで正しいと確認された回答と、Wikiへ反映された修正を監査できます。</p></div><button onClick={refresh} className="ml-auto flex items-center gap-2 rounded-lg border px-3 py-2 text-sm hover:bg-accent"><RefreshCw size={15} />更新</button></div>
    <div className="mt-6 flex gap-2">{(["all", "incorrect", "correct"] as const).map((value) => <button key={value} onClick={() => setFilter(value)} className={`rounded-full px-3 py-1.5 text-sm ${filter === value ? "bg-primary text-primary-foreground" : "border hover:bg-accent"}`}>{value === "all" ? `すべて (${records.length})` : value === "incorrect" ? `Wiki修正 (${records.filter((record) => record.verdict === value).length})` : `正しい (${records.filter((record) => record.verdict === value).length})`}</button>)}</div>
    <div className="mt-5 space-y-3">{visible.map((record) => <article key={record.id} className="rounded-xl border bg-card p-5">
      <div className="flex flex-wrap items-center gap-2"><span className={`rounded-full px-2.5 py-1 text-xs font-semibold ${record.verdict === "incorrect" ? "bg-red-100 text-red-800" : "bg-emerald-100 text-emerald-800"}`}>{record.verdict === "incorrect" ? "Wiki修正済み" : "正しいと確認"}</span><span className="text-sm font-medium">{record.reviewerDisplayName}</span><time className="text-xs text-muted-foreground">{new Date(record.createdAt).toLocaleString()}</time>{record.pagePath && <button onClick={() => onOpen(record.pagePath)} className="ml-auto rounded-md border px-2.5 py-1 text-xs hover:bg-accent">{record.pagePath}</button>}</div>
      {record.question && <p className="mt-3 text-sm"><span className="font-medium">質問:</span> {record.question}</p>}
      {record.correctionSummary && <p className="mt-2 rounded-lg bg-red-50 p-3 text-sm text-red-900"><span className="font-semibold">修正理由:</span> {record.correctionSummary}</p>}
      <details className="mt-3 text-sm"><summary className="cursor-pointer text-muted-foreground">対象となった回答を表示</summary><p className="mt-2 whitespace-pre-wrap rounded-lg bg-muted/40 p-3">{record.answerExcerpt}</p></details>
    </article>)}</div>
    {!visible.length && <CenteredMessage text={status || "該当する確認・修正履歴はありません。"} />}
  </div></div>
}

function UsersView() {
  const [users, setUsers] = useState<WebUser[]>([])
  const [status, setStatus] = useState("")
  const [draft, setDraft] = useState({ username: "", displayName: "", role: "reviewer" as WebUser["role"], password: "" })
  const refresh = useCallback(() => {
    listUsers().then(setUsers).catch((reason) => setStatus(reason instanceof Error ? reason.message : String(reason)))
  }, [])
  useEffect(() => { refresh() }, [refresh])
  async function addUser(event: React.FormEvent) {
    event.preventDefault()
    setStatus("")
    try {
      await createUser(draft)
      setDraft({ username: "", displayName: "", role: "reviewer", password: "" })
      setStatus("ユーザーを追加しました")
      refresh()
    } catch (reason) {
      setStatus(reason instanceof Error ? reason.message : String(reason))
    }
  }
  return <div className="h-full overflow-auto p-8"><div className="mx-auto max-w-4xl">
    <h1 className="text-2xl font-semibold">ユーザーと権限</h1>
    <p className="mt-2 text-sm text-muted-foreground">知見をWikiへ反映する人には「レビュアー」、直接編集や資料投入も行う人には「編集者」を割り当てます。</p>
    <div className="mt-6 grid gap-3 md:grid-cols-4">
      <RoleHelp title="閲覧者" text="Wiki閲覧とチャットのみ" />
      <RoleHelp title="レビュアー" text="回答の正誤評価とWiki修正" />
      <RoleHelp title="編集者" text="レビュアー権限＋直接編集・資料投入" />
      <RoleHelp title="管理者" text="全操作＋ユーザー・LLM設定" />
    </div>
    <form onSubmit={addUser} className="mt-7 rounded-xl border bg-card p-5">
      <h2 className="flex items-center gap-2 font-semibold"><UserPlus size={17} />ユーザーを追加</h2>
      <div className="mt-4 grid gap-3 md:grid-cols-4">
        <Field label="ユーザー名"><input required minLength={3} value={draft.username} onChange={(event) => setDraft({ ...draft, username: event.target.value })} className="w-full rounded-lg border bg-background px-3 py-2" placeholder="yamada" /></Field>
        <Field label="表示名"><input required value={draft.displayName} onChange={(event) => setDraft({ ...draft, displayName: event.target.value })} className="w-full rounded-lg border bg-background px-3 py-2" placeholder="山田 太郎" /></Field>
        <Field label="ロール"><RoleSelect value={draft.role} onChange={(role) => setDraft({ ...draft, role })} /></Field>
        <Field label="初期パスワード"><input required minLength={12} type="password" value={draft.password} onChange={(event) => setDraft({ ...draft, password: event.target.value })} className="w-full rounded-lg border bg-background px-3 py-2" placeholder="12文字以上" /></Field>
      </div>
      <button className="mt-4 rounded-lg bg-primary px-4 py-2 text-primary-foreground">追加する</button>
    </form>
    <div className="mt-6 space-y-3">{users.map((user) => <UserRow key={user.username} user={user} onSaved={refresh} />)}</div>
    {status && <p className="mt-4 text-sm text-muted-foreground">{status}</p>}
  </div></div>
}

function UserRow({ user, onSaved }: { user: WebUser; onSaved: () => void }) {
  const [displayName, setDisplayName] = useState(user.displayName)
  const [role, setRole] = useState(user.role)
  const [active, setActive] = useState(user.active)
  const [password, setPassword] = useState("")
  const [status, setStatus] = useState("")
  async function save() {
    try {
      await updateUser(user.username, { displayName, role, active, password })
      setPassword("")
      setStatus("保存しました")
      onSaved()
    } catch (reason) {
      setStatus(reason instanceof Error ? reason.message : String(reason))
    }
  }
  return <div className={`rounded-xl border p-4 ${active ? "bg-card" : "bg-muted/40 opacity-70"}`}>
    <div className="grid items-end gap-3 md:grid-cols-[1fr_1fr_1fr_auto]">
      <Field label={`ユーザー名: ${user.username}`}><input value={displayName} onChange={(event) => setDisplayName(event.target.value)} className="w-full rounded-lg border bg-background px-3 py-2" /></Field>
      <Field label="ロール"><RoleSelect value={role} onChange={setRole} /></Field>
      <Field label="新しいパスワード（変更時のみ）"><input type="password" minLength={12} value={password} onChange={(event) => setPassword(event.target.value)} className="w-full rounded-lg border bg-background px-3 py-2" placeholder="変更しない" /></Field>
      <div className="flex items-center gap-3 pb-0.5"><label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={active} onChange={(event) => setActive(event.target.checked)} />有効</label><button onClick={() => void save()} className="rounded-lg border px-3 py-2 text-sm hover:bg-accent">保存</button></div>
    </div>
    {status && <p className="mt-2 text-xs text-muted-foreground">{status}</p>}
  </div>
}

function RoleSelect({ value, onChange }: { value: WebUser["role"]; onChange: (role: WebUser["role"]) => void }) {
  return <select value={value} onChange={(event) => onChange(event.target.value as WebUser["role"])} className="w-full rounded-lg border bg-background px-3 py-2"><option value="viewer">閲覧者</option><option value="reviewer">レビュアー</option><option value="editor">編集者</option><option value="admin">管理者</option></select>
}

function RoleHelp({ title, text }: { title: string; text: string }) {
  return <div className="rounded-lg border bg-card p-3"><div className="text-sm font-semibold">{title}</div><div className="mt-1 text-xs text-muted-foreground">{text}</div></div>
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
    <h1 className="text-2xl font-semibold">LLM setup</h1>
    <p className="mt-2 text-sm text-muted-foreground">The address is resolved from inside the container. Use a LAN IP such as http://192.168.1.50:11434, or host.docker.internal for a model running on the Docker host. OpenRouter uses https://openrouter.ai/api/v1 and requires an API key.</p>
    <div className="mt-7 space-y-5 rounded-xl border bg-card p-6">
      <Field label="Protocol"><select value={settings.llmProvider} onChange={(e) => setSettings({ ...settings, llmProvider: e.target.value as WebSettings["llmProvider"] })} className="w-full rounded-lg border bg-background px-3 py-2"><option value="ollama">Ollama</option><option value="openai-compatible">OpenAI-compatible server</option><option value="openrouter">OpenRouter</option></select></Field>
      <Field label={settings.llmProvider === "openrouter" ? "Base URL (https://openrouter.ai/api/v1)" : "Base URL"}><input value={settings.llmBaseUrl} onChange={(e) => setSettings({ ...settings, llmBaseUrl: e.target.value })} className="w-full rounded-lg border bg-background px-3 py-2" /></Field>
      <Field label="Model"><input list="local-models" value={settings.llmModel} onChange={(e) => setSettings({ ...settings, llmModel: e.target.value })} className="w-full rounded-lg border bg-background px-3 py-2" /><datalist id="local-models">{models.map((model) => <option key={model} value={model} />)}</datalist></Field>
      <Field label={settings.llmProvider === "openrouter" ? "OpenRouter API key" : "API key (optional)"}><input type="password" value={settings.llmApiKey} onChange={(e) => setSettings({ ...settings, llmApiKey: e.target.value })} placeholder={settings.llmProvider === "openrouter" ? "Required (leave blank to keep the saved key)" : "Leave empty to keep the saved key"} className="w-full rounded-lg border bg-background px-3 py-2" /></Field>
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
