"use client"

import { useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { call } from "./api"

function toBase64(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = reject
    reader.readAsDataURL(file)
  })
}

type Job = { imageUrl: string } | { file: File }

// 同时跑几个，避免一次选几百张时把本机卡死。
const CONCURRENCY = 3

type Kind = "original" | "print"

const KINDS: { value: Kind; label: string; hint: string }[] = [
  { value: "original", label: "原主图（自动抠图）", hint: "导入后进入抠图队列，抠完自动出标题和模特图" },
  { value: "print", label: "已抠好的印花", hint: "请用透明底 PNG；直接入库为「已抠图」，不再抠图，按设置自动出标题和模特图" },
]

export function AddProduct({ onAdded }: { onAdded: () => void }) {
  const [kind, setKind] = useState<Kind>("original")
  const [urlText, setUrlText] = useState("")
  const [files, setFiles] = useState<File[]>([])
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)

  const urls = urlText
    .split(/[\s,，]+/)
    .map((s) => s.trim())
    .filter((s) => /^https?:\/\//i.test(s))
  const total = urls.length + files.length

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!total) return
    setBusy(true)
    setError(null)
    const jobs: Job[] = [...urls.map((imageUrl) => ({ imageUrl })), ...files.map((file) => ({ file }))]
    let done = 0
    let added = 0
    let duplicated = 0
    const failures: string[] = []
    const queue = [...jobs]
    const worker = async () => {
      for (let job = queue.shift(); job; job = queue.shift()) {
        try {
          const res = await call<{ created?: boolean }>("/api/products", "POST", {
            kind,
            imageUrl: "imageUrl" in job ? job.imageUrl : undefined,
            imageBase64: "file" in job ? await toBase64(job.file) : undefined,
          })
          if (res?.created === false) duplicated++
          else added++
        } catch (err) {
          const name = "file" in job ? job.file.name : job.imageUrl
          failures.push(`${name}：${err instanceof Error ? err.message : "添加失败"}`)
        }
        done++
        setProgress(`正在添加 ${done}/${jobs.length}…`)
      }
    }
    setProgress(`正在添加 0/${jobs.length}…`)
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, worker))
    setBusy(false)
    setProgress(`已添加 ${added} 个${duplicated ? `，${duplicated} 个已在库里（重复已跳过）` : ""}${failures.length ? `，${failures.length} 个失败` : ""}`)
    if (failures.length) setError(failures.slice(0, 5).join("\n") + (failures.length > 5 ? `\n…另外 ${failures.length - 5} 个` : ""))
    if (added) {
      setUrlText("")
      setFiles([])
      if (fileInput.current) fileInput.current.value = ""
    }
    onAdded()
  }

  const field =
    "rounded-md border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"

  return (
    <form onSubmit={submit} className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">手动添加商品</h2>
        <div role="radiogroup" aria-label="导入类型" className="flex rounded-md bg-muted p-0.5 text-sm">
          {KINDS.map((k) => (
            <button
              key={k.value}
              type="button"
              role="radio"
              aria-checked={kind === k.value}
              disabled={busy}
              onClick={() => setKind(k.value)}
              className={`rounded px-3 py-1 transition-colors ${
                kind === k.value ? "bg-background font-medium shadow-sm" : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {k.label}
            </button>
          ))}
        </div>
      </div>
      <p className="-mt-1 text-xs text-muted-foreground">{KINDS.find((k) => k.value === kind)?.hint}</p>
      <div className="flex flex-col gap-3 md:flex-row md:items-start">
        <textarea
          aria-label={kind === "print" ? "印花图链接" : "主图链接"}
          placeholder={
            kind === "print"
              ? "已抠好的印花图链接，可一次粘贴多个（每行一个）；或右侧选择文件"
              : "主图链接，可一次粘贴多个（每行一个）；或右侧选择文件"
          }
          value={urlText}
          onChange={(e) => setUrlText(e.target.value)}
          disabled={busy}
          rows={2}
          className={`${field} min-w-0 flex-1 resize-y`}
        />
        <label className="flex h-9 shrink-0 cursor-pointer items-center rounded-md border border-input px-3 text-sm hover:bg-accent">
          {files.length ? `已选 ${files.length} 张图片` : kind === "print" ? "选择印花文件（可多选）" : "选择文件（可多选）"}
          <input
            ref={fileInput}
            type="file"
            accept="image/*"
            multiple
            disabled={busy}
            className="sr-only"
            onChange={(e) => setFiles(Array.from(e.target.files ?? []))}
          />
        </label>
        <Button type="submit" disabled={busy || total === 0} className="shrink-0">
          {busy ? "添加中…" : total > 1 ? `批量添加（${total}）` : "添加"}
        </Button>
      </div>
      {progress && (
        <p role="status" className="text-xs text-muted-foreground">
          {progress}
        </p>
      )}
      {error && (
        <p role="alert" className="whitespace-pre-line break-all text-xs text-red-700">
          {error}
        </p>
      )}
    </form>
  )
}
