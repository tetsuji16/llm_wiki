import { copyFile, mkdir } from "node:fs/promises"
import { resolve } from "node:path"

const destination = resolve("dist", "vendor")
await mkdir(destination, { recursive: true })
await copyFile(
  resolve("node_modules", "mermaid", "dist", "mermaid.min.js"),
  resolve(destination, "mermaid.min.js"),
)
