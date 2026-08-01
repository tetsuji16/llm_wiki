import { create } from "zustand"
import type { LintResult } from "@/lib/lint"

const MAX_LINT_ITEMS = 2000
export interface LintItem {
  id: string
  type: LintResult["type"]
  severity: LintResult["severity"]
  page: string
  detail: string
  affectedPages?: string[]
  brokenTarget?: string
  suggestedTarget?: string
  suggestedSource?: string
  createdAt: number
}

function lintResultToItem(result: LintResult): LintItem {
  return {
    type: result.type,
    severity: result.severity,
    page: result.page,
    detail: result.detail,
    affectedPages: result.affectedPages,
    brokenTarget: result.brokenTarget,
    suggestedTarget: result.suggestedTarget,
    suggestedSource: result.suggestedSource,
    id: `lint-${++counter}`,
    createdAt: Date.now(),
  }
}

function syncCounterFromItems(items: readonly LintItem[]): void {
  for (const item of items) {
    const match = /^lint-(\d+)$/.exec(item.id)
    if (!match) continue
    const idNumber = Number(match[1])
    if (Number.isFinite(idNumber) && idNumber > counter) {
      counter = idNumber
    }
  }
}

function capLintItems(items: LintItem[]): LintItem[] {
  if (items.length <= MAX_LINT_ITEMS) return items

  // Lint items have no resolved state. Preserve warnings first, then retain
  // the newest informational items in the remaining space.
  const warnings = items.filter((item) => item.severity === "warning")
  const infoSlots = Math.max(0, MAX_LINT_ITEMS - warnings.length)
  const keep = new Set([
    ...warnings.slice(-MAX_LINT_ITEMS).map((item) => item.id),
    ...items.filter((item) => item.severity !== "warning").slice(-infoSlots).map((item) => item.id),
  ])
  return items.filter((item) => keep.has(item.id))
}

interface LintState {
  items: LintItem[]
  setItems: (items: LintItem[]) => void
  addItems: (results: LintResult[]) => void
  removeItem: (id: string) => void
  removeItems: (ids: string[]) => void
  clearItems: () => void
}

let counter = 0

export const useLintStore = create<LintState>((set) => ({
  items: [],

  setItems: (items) => {
    syncCounterFromItems(items)
    set({ items: capLintItems(items) })
  },

  addItems: (results) =>
    set((state) => {
      const newItems = results.map(lintResultToItem)
      return { items: capLintItems(state.items.concat(newItems)) }
    }),

  removeItem: (id) =>
    set((state) => ({
      items: state.items.filter((item) => item.id !== id),
    })),

  removeItems: (ids) =>
    set((state) => {
      const remove = new Set(ids)
      return {
        items: state.items.filter((item) => !remove.has(item.id)),
      }
    }),

  clearItems: () => set({ items: [] }),
}))
