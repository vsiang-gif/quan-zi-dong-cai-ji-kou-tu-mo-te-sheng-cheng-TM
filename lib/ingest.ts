import { kickAuto } from "./auto"
import { db, getAccessKey, getSettings, now, updateProduct } from "./db"
import { langFromSite } from "./config"
import { extFromType, hashBuffer, saveFile } from "./files"
import { detectTone } from "./compose"
import { runAfterCut } from "./pipeline"

// 批量导入已抠好的印花时，标题/模特图一个一个排队出，别同时打爆 AI。
const g = globalThis as unknown as { __podPrintAfter?: Promise<unknown> }
function queueAfterCut(id: number) {
  g.__podPrintAfter = (g.__podPrintAfter ?? Promise.resolve()).then(() => runAfterCut(id)).catch(() => {})
}

async function ingestPrint(
  image: { buf: Buffer; type: string },
  input: IngestInput,
  site: string,
  lang: string,
  sourceUrl: string | null,
  title: string,
): Promise<{ id: number; created: boolean }> {
  const hash = hashBuffer(image.buf)
  const dup = db().prepare("SELECT id FROM products WHERE image_hash = ?").get(hash) as { id: number } | undefined
  if (dup) return { id: dup.id, created: false }

  const ts = now()
  const info = db()
    .prepare(
      `INSERT INTO products (site, lang, source_url, original_title, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(site, lang, sourceUrl, title, input.device ?? null, ts, ts)
  const id = Number(info.lastInsertRowid)
  const rel = await saveFile("print", id, image.buf, extFromType(image.type, input.imageUrl))
  updateProduct(id, {
    print_image: rel,
    print_tone: await detectTone(image.buf),
    image_hash: hash,
    cut_status: "done",
    cut_error: null,
    cut_by: "导入",
    qualified: 0,
    pipeline_error: null,
  })
  queueAfterCut(id)
  return { id, created: true }
}

export function checkKey(req: Request): boolean {
  const key = req.headers.get("x-pod-key") || new URL(req.url).searchParams.get("key")
  return !!key && key === getAccessKey()
}

export const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, x-pod-key",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
}

export type IngestInput = {
  site?: string
  lang?: string
  sourceUrl?: string
  title?: string
  imageUrl?: string
  imageBase64?: string
  device?: string
  // 不填则按设置里的「采集入库去向」；网页里手动添加商品会明确传 library
  target?: "inbox" | "library"
  // print：图片本身就是已经抠好的印花（透明底），直接入库为「已抠图」，不再走抠图队列
  kind?: "original" | "print"
}

async function fetchImage(url: string, referer?: string): Promise<{ buf: Buffer; type: string }> {
  const res = await fetch(url, {
    headers: {
      "user-agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
      ...(referer ? { referer } : {}),
    },
    signal: AbortSignal.timeout(20000),
  })
  if (!res.ok) throw new Error(`下载主图失败 ${res.status}`)
  return { buf: Buffer.from(await res.arrayBuffer()), type: res.headers.get("content-type") || "" }
}

export async function ingestProduct(input: IngestInput): Promise<{ id: number; created: boolean; inbox?: boolean }> {
  const site = (input.site || "other").trim()
  const lang = input.lang || langFromSite(site)
  const sourceUrl = input.sourceUrl?.trim() || null
  const title = (input.title || "").trim()

  let image: { buf: Buffer; type: string } | null = null
  if (input.imageBase64) {
    const m = input.imageBase64.match(/^data:([^;]+);base64,(.*)$/)
    image = m
      ? { buf: Buffer.from(m[2], "base64"), type: m[1] }
      : { buf: Buffer.from(input.imageBase64, "base64"), type: "image/jpeg" }
  } else if (input.imageUrl) {
    image = await fetchImage(input.imageUrl, sourceUrl ?? undefined)
  }
  if (!image) throw new Error("缺少主图（imageUrl 或 imageBase64）")

  if (input.kind === "print") return ingestPrint(image, input, site, lang, sourceUrl, title)

  // 同一张原主图（内容一样）收集箱和商品库里都只留一份，不管链接是不是同一个。
  const hash = hashBuffer(image.buf)

  if ((input.target ?? getSettings().ingestTarget) === "inbox") {
    const dup = (sourceUrl
      ? (db().prepare("SELECT id FROM inbox WHERE source_url = ?").get(sourceUrl) ??
        db().prepare("SELECT id FROM products WHERE source_url = ?").get(sourceUrl))
      : undefined) ??
      db().prepare("SELECT id FROM inbox WHERE image_hash = ?").get(hash) ??
      db().prepare("SELECT id FROM products WHERE image_hash = ?").get(hash)
    if (dup) return { id: (dup as { id: number }).id, created: false, inbox: true }
    const info = db()
      .prepare(
        `INSERT INTO inbox (site, lang, source_url, original_title, image_hash, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(site, lang, sourceUrl, title, hash, input.device ?? null, now())
    const inboxId = Number(info.lastInsertRowid)
    const rel = await saveFile("orig", inboxId, image.buf, extFromType(image.type, input.imageUrl))
    db().prepare("UPDATE inbox SET original_image = ? WHERE id = ?").run(rel, inboxId)
    return { id: inboxId, created: true, inbox: true }
  }

  const existing = (sourceUrl
    ? (db().prepare("SELECT id FROM products WHERE source_url = ?").get(sourceUrl) as { id: number } | undefined)
    : undefined) ?? (db().prepare("SELECT id FROM products WHERE image_hash = ?").get(hash) as { id: number } | undefined)
  const sameHash = existing && (db().prepare("SELECT image_hash FROM products WHERE id = ?").get(existing.id) as { image_hash: string | null }).image_hash === hash
  if (sameHash) return { id: existing!.id, created: false }

  let id: number
  let created = false
  if (existing) {
    id = existing.id
  } else {
    const ts = now()
    const info = db()
      .prepare(
        `INSERT INTO products (site, lang, source_url, original_title, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(site, lang, sourceUrl, title, input.device ?? null, ts, ts)
    id = Number(info.lastInsertRowid)
    created = true
  }

  const rel = await saveFile("orig", id, image.buf, extFromType(image.type, input.imageUrl))
  updateProduct(id, {
    original_image: rel,
    image_hash: hash,
    qualified: 0,
    original_title: title || undefined,
    site,
    lang,
    ...(created ? {} : { cut_status: "pending", cut_error: null }),
  })
  kickAuto()
  return { id, created }
}
