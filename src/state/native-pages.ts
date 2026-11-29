import { createHash, randomUUID } from "node:crypto"
import { packMembership, unpackMembership, type PackedMembership } from "./membership-codec"
import type { NativeStateStorage, PersistedSessionState } from "./persistence"

// This bounds one KV write, not a session. A snapshot can have any number of pages.
const PAGE_BYTES = 256 * 1024
const STRING_PIECE = 16 * 1024
const FORMAT = "acp-membership-pages-v1"

interface Manifest {
    acpStorageFormat: typeof FORMAT
    generation: string
    pages: number
    sha256: string
    totals: { tokens: number; messages: number; tools: number }
}

export function pageManifest(value: unknown): Manifest | undefined {
    if (!value || typeof value !== "object" || !("acpStorageFormat" in value)) return
    const manifest = value as Manifest
    if (
        manifest.acpStorageFormat !== FORMAT ||
        !/^[a-f0-9-]{36}$/.test(manifest.generation) ||
        !Number.isSafeInteger(manifest.pages) ||
        manifest.pages < 1 ||
        !/^[a-f0-9]{64}$/.test(manifest.sha256) ||
        !manifest.totals
    ) {
        throw new Error("Invalid or unsupported ACP session-state manifest")
    }
    return manifest
}

// Stop inspecting as soon as the upper bound crosses the inline budget. Calling
// JSON.stringify first would itself fail for existing graphs over V8's string limit.
export function fitsInline(value: unknown): boolean {
    let left = PAGE_BYTES
    function visit(item: unknown): boolean {
        if (typeof item === "string") left -= 3 + 6 * item.length
        else if (item === null || typeof item !== "object") left -= 32
        else {
            left -= 3
            if (Array.isArray(item)) {
                for (const child of item) if (!visit(child)) return false
            } else {
                for (const key of Object.keys(item)) {
                    if (!visit(key) || !visit((item as Record<string, unknown>)[key])) return false
                }
            }
        }
        return left >= 0
    }
    return visit(value)
}

// A page is a JSON array of scalar tokens. Container markers are arrays, so
// no user key, summary or output can collide with them. Containers and even an
// individual escaped string may span pages without a whole-document join/parse.
type Token = null | number | boolean | string | [] | ["object" | "array" | "string"]

function* tokens(value: unknown): Generator<Token> {
    if (typeof value === "string" && value.length > STRING_PIECE) {
        yield ["string"]
        for (let i = 0; i < value.length; i += STRING_PIECE) yield value.slice(i, i + STRING_PIECE)
        yield []
    } else if (Array.isArray(value)) {
        yield ["array"]
        for (const child of value) yield* tokens(child)
        yield []
    } else if (value !== null && typeof value === "object") {
        yield ["object"]
        for (const [key, child] of Object.entries(value)) {
            if (child === undefined) continue
            yield* tokens(key)
            yield* tokens(child)
        }
        yield []
    } else {
        // Match native JSON semantics, including undefined elements in arrays.
        yield (value ?? null) as null | number | boolean | string
    }
}

export function* encodePages(value: unknown): Generator<string> {
    let parts: string[] = []
    let bytes = 2
    for (const token of tokens(value)) {
        const json = JSON.stringify(token)
        const size = Buffer.byteLength(json) + 1
        if (bytes + size > PAGE_BYTES) {
            yield `[${parts.join(",")}]`
            parts = []
            bytes = 2
        }
        parts.push(json)
        bytes += size
    }
    if (parts.length) yield `[${parts.join(",")}]`
}

type Frame =
    | { kind: "object"; value: Record<string, unknown>; key?: string }
    | { kind: "array"; value: unknown[] }
    | { kind: "string"; value: string[] }

export class PageReader {
    private readonly stack: Frame[] = []
    private root?: unknown

    read(page: string): void {
        for (const token of JSON.parse(page) as Token[]) {
            if (!Array.isArray(token)) {
                this.append(token)
            } else if (token.length === 0) {
                const frame = this.stack.pop()
                if (!frame || (frame.kind === "object" && frame.key !== undefined)) {
                    throw new Error("Incomplete ACP state container")
                }
                if (frame.kind === "string") this.append(frame.value.join(""))
                else if (frame.kind === "object") this.append({ ...frame.value })
                else this.append(frame.value)
            } else {
                switch (token[0]) {
                    case "object":
                        this.stack.push({ kind: "object", value: Object.create(null) })
                        break
                    case "array":
                        this.stack.push({ kind: "array", value: [] })
                        break
                    case "string":
                        this.stack.push({ kind: "string", value: [] })
                        break
                    default:
                        throw new Error("Invalid ACP state page token")
                }
            }
        }
    }

    private append(value: unknown): void {
        const frame = this.stack.at(-1)
        if (!frame) {
            if (this.root !== undefined) throw new Error("Duplicate ACP state root")
            this.root = value
        } else if (frame.kind === "array") {
            frame.value.push(value)
        } else if (frame.kind === "string") {
            if (typeof value !== "string") throw new Error("Invalid ACP state string")
            frame.value.push(value)
        } else if (frame.key === undefined) {
            if (typeof value !== "string") throw new Error("Invalid ACP state object key")
            frame.key = value
        } else {
            frame.value[frame.key] = value
            frame.key = undefined
        }
    }

    finish(): unknown {
        if (this.stack.length || !this.root) throw new Error("Incomplete ACP state snapshot")
        return this.root
    }
}

function pageKey(root: string, generation: string, page: number): string {
    // Outside sessions/ so native statistics scans never fetch payload pages.
    return `state-pages/${root}/${generation}/${page}`
}

export class NativeSessionStore {
    // Only paged roots need retirement. Normal initialization observes the last
    // published root; do not fetch a potentially enormous legacy row just to save.
    private readonly published = new Map<string, Manifest>()

    constructor(readonly storage: NativeStateStorage) {}

    async read(key: string): Promise<unknown> {
        let root = await this.storage.get(key)
        for (;;) {
            const manifest = pageManifest(root)
            if (!manifest) {
                this.published.delete(key)
                return root
            }
            const reader = new PageReader()
            const hash = createHash("sha256")
            try {
                for (let i = 0; i < manifest.pages; i++) {
                    const page = await this.storage.get(pageKey(key, manifest.generation, i))
                    if (!Array.isArray(page)) throw new Error(`Missing ACP state page ${i}`)
                    const text = JSON.stringify(page)
                    hash.update(text)
                    reader.read(text)
                }
                if (hash.digest("hex") !== manifest.sha256)
                    throw new Error("ACP state digest mismatch")
                const state = unpackMembership(reader.finish() as PackedMembership)
                this.published.set(key, manifest)
                return state
            } catch (error) {
                // A concurrent publication may have retired pages we were reading.
                // Retry only on a changed root; a damaged current root must fail closed.
                root = await this.storage.get(key)
                if (!root || pageManifest(root)?.generation === manifest.generation) throw error
            }
        }
    }

    private async discard(key: string, generation: string, pages: number): Promise<void> {
        if (!this.storage.remove) return
        for (let i = 0; i < pages; i++) {
            await this.storage.remove(pageKey(key, generation, i)).catch(() => {})
        }
    }

    async write(key: string, state: PersistedSessionState): Promise<void> {
        const previous = this.published.get(key)
        let manifest: Manifest | undefined
        if (!fitsInline(state)) {
            // The save queue snapshots some graph fields by reference. Finish
            // encoding before yielding to I/O so pages and totals describe the
            // same revision, even if another turn mutates those fields.
            const snapshot = Array.from(encodePages(packMembership(state)))
            const generation = randomUUID()
            const hash = createHash("sha256")
            const totals = {
                tokens: state.stats.totalPruneTokens,
                messages: Object.keys(state.prune.messages?.byMessageId ?? {}).length,
                tools: Object.keys(state.prune.tools ?? {}).length,
            }
            let pages = 0
            try {
                for (const text of snapshot) {
                    hash.update(text)
                    // Count before await: a rejected set may already have committed.
                    await this.storage.set(pageKey(key, generation, pages++), JSON.parse(text))
                }
            } catch (error) {
                await this.discard(key, generation, pages)
                throw error
            }
            manifest = {
                acpStorageFormat: FORMAT,
                generation,
                pages,
                sha256: hash.digest("hex"),
                totals,
            }
        }

        // The existing key is the sole commit point. Never expose partial pages.
        try {
            await this.storage.set(key, manifest ?? state)
        } catch (error) {
            if (manifest || previous) {
                // A rejected set can already have committed. Retire only pages
                // known to be unreachable; preserve both if readback also fails.
                let root: unknown
                try {
                    root = await this.storage.get(key)
                } catch {
                    throw error
                }
                const observed = pageManifest(root)
                if (observed) this.published.set(key, observed)
                else this.published.delete(key)
                if (manifest && observed?.generation !== manifest.generation)
                    await this.discard(key, manifest.generation, manifest.pages)
                if (previous && observed?.generation !== previous.generation)
                    await this.discard(key, previous.generation, previous.pages)
            }
            throw error
        }
        if (manifest) this.published.set(key, manifest)
        else this.published.delete(key)
        if (previous) await this.discard(key, previous.generation, previous.pages)
    }
}
