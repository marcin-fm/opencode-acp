import assert from "node:assert/strict"
import { readFile, writeFile, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { Logger } from "../src/logger"
import { createSessionState, SessionStateRegistry } from "../src/state"
import { NativeSessionStore, pageManifest } from "../src/state/native-pages"
import {
    configureNativeStateStorage,
    loadAllSessionStats,
    loadSessionState,
    snapshotSessionState,
    type NativeStateStorage,
    type PersistedSessionState,
} from "../src/state/persistence"
import { readForkBackup, writeForkBackup } from "../src/state/recovery-backup"

const key = "sessions/large"
const logger = new Logger(false, "silent")
const pageBytes = 256 * 1024

function snapshot(large = true): PersistedSessionState {
    const state = createSessionState()
    state.stats.totalPruneTokens = 19
    const messageIds = Array.from({ length: large ? 1500 : 3 }, (_, i) => `msg_${i}`)
    const toolIds = messageIds.map((_, i) => `call_${i}`)
    for (let i = 1; i <= (large ? 12 : 1); i++) {
        state.prune.messages.blocksById.set(i, {
            blockId: i,
            runId: i,
            active: i === 1,
            deactivatedByUser: i !== 1,
            compressedTokens: 19,
            summaryTokens: 1,
            durationMs: 0,
            topic: `topic ${i}`,
            startId: "m00001",
            endId: "m00002",
            anchorMessageId: messageIds[0],
            compressMessageId: `compress_${i}`,
            includedBlockIds: [],
            consumedBlockIds: [],
            parentBlockIds: [],
            createdAt: 1,
            survivedCount: 0,
            summary: `summary ${i}`,
            directMessageIds: [messageIds[1], messageIds[0]],
            directToolIds: [toolIds[2], toolIds[0]],
            effectiveMessageIds: [...messageIds].reverse(),
            effectiveToolIds: [...toolIds.slice(i), ...toolIds.slice(0, i)],
        })
    }
    for (const id of messageIds) {
        state.prune.messages.byMessageId.set(id, {
            tokenCount: 2,
            activeBlockIds: [1],
            allBlockIds: [2, 1],
        })
    }
    // Cross page and string-piece boundaries, including escaped text, a lone
    // surrogate, and object keys that must survive an ordinary JSON round trip.
    state.stickyTruncations = Object.fromEntries([
        ["__proto__", "plain data"],
        ["output", large ? `\ud800${"a\\\n🍋".repeat(60000)}` : "short"],
    ])
    return JSON.parse(JSON.stringify(snapshotSessionState(state)))
}

function memoryStorage() {
    const rows = new Map<string, string>()
    const writes: string[] = []
    const reads: string[] = []
    const adapter: NativeStateStorage = {
        async get(id) {
            reads.push(id)
            const json = rows.get(id)
            return json === undefined ? undefined : JSON.parse(json)
        },
        async set(id, value) {
            const json = JSON.stringify(value)
            assert.ok(Buffer.byteLength(json) <= pageBytes, `oversized native write: ${id}`)
            writes.push(id)
            rows.set(id, json)
        },
        async remove(id) {
            rows.delete(id)
        },
        async scan({ prefix }) {
            return {
                entries: Array.from(rows, ([key, value]) => ({ key, value }))
                    .filter((row) => row.key.startsWith(prefix))
                    .map((row) => ({ key: row.key, value: JSON.parse(row.value) })),
            }
        },
    }
    return { rows, writes, reads, adapter }
}

test("legacy native state migrates on save and reloads losslessly from bounded records", async (t) => {
    const { rows, writes, adapter, reads } = memoryStorage()
    const state = snapshot()
    rows.set(key, JSON.stringify(state))
    const store = new NativeSessionStore(adapter)
    assert.deepEqual(await store.read(key), state)
    await store.write(key, state)
    assert.equal(writes.at(-1), key)
    assert.ok(pageManifest(JSON.parse(rows.get(key)!))!.pages > 1)
    assert.ok(writes.slice(0, -1).every((id) => !id.startsWith("sessions/")))

    const restarted = new NativeSessionStore(adapter)
    const restored = (await restarted.read(key)) as PersistedSessionState
    assert.deepEqual(restored, state)
    const entries = Object.values(restored.prune.messages!.byMessageId)
    entries[0].allBlockIds.push(222)
    assert.deepEqual(entries[1].allBlockIds, [2, 1])
    configureNativeStateStorage(adapter)
    t.after(() => configureNativeStateStorage(undefined))
    const previousReads = reads.length
    assert.deepEqual(await loadAllSessionStats(logger), {
        totalTokens: 19,
        totalMessages: 1500,
        totalTools: 0,
        sessionCount: 1,
    })
    assert.equal(reads.length, previousReads)
    assert.equal((await loadSessionState("large", logger))?.stats.totalPruneTokens, 19)

    const small = snapshot(false)
    await restarted.write(key, small)
    assert.deepEqual([...rows.keys()], [key])
    assert.deepEqual(await restarted.read(key), small)
})

test("a paged save commits one snapshot even when the live graph changes during I/O", async () => {
    const { adapter } = memoryStorage()
    const state = snapshot()
    const expected = structuredClone(state)
    const set = adapter.set
    let mutated = false
    adapter.set = async (id, value) => {
        await set(id, value)
        if (!mutated) {
            mutated = true
            state.stats.totalPruneTokens++
            state.prune.messages!.blocksById["1"].parentBlockIds.push(123)
            state.stickyTruncations!.output = "later output"
        }
    }
    const store = new NativeSessionStore(adapter)
    await store.write(key, state)
    assert.deepEqual(((await store.read(key)) as PersistedSessionState).stats, expected.stats)
    assert.deepEqual(await store.read(key), expected)
    assert.equal(
        pageManifest(await adapter.get(key))?.totals.tokens,
        expected.stats.totalPruneTokens,
    )
})

for (const failure of ["page", "before root", "after root"] as const) {
    test(`failed write (${failure}) leaves a complete generation and can be retried`, async () => {
        const { adapter, rows } = memoryStorage()
        const store = new NativeSessionStore(adapter)
        const old = snapshot()
        const next = { ...old, sessionName: "next" }
        await store.write(key, old)
        const oldKeys = [...rows.keys()].filter((id) => id !== key)
        const set = adapter.set
        let written = 0
        adapter.set = async (id, value) => {
            if (failure === "before root" && id === key) throw new Error(failure)
            await set(id, value)
            if (
                (failure === "after root" && id === key) ||
                (failure === "page" && ++written === 2)
            ) {
                throw new Error(failure)
            }
        }
        await assert.rejects(store.write(key, next), new RegExp(failure))
        const visible = failure === "after root" ? next : old
        assert.deepEqual(await new NativeSessionStore(adapter).read(key), visible)
        assert.equal(rows.size, oldKeys.length + 1)
        adapter.set = set
        await store.write(key, next)
        assert.deepEqual(await store.read(key), next)
        assert.ok(oldKeys.every((id) => !rows.has(id)))
    })
}

test("missing and corrupted pages reject initialization without replacing existing state", async (t) => {
    const { adapter, rows, writes } = memoryStorage()
    const state = snapshot()
    await new NativeSessionStore(adapter).write(key, state)
    const pageKey = writes[0]
    const original = rows.get(pageKey)!
    const root = rows.get(key)
    const count = writes.length
    configureNativeStateStorage(adapter)
    t.after(() => configureNativeStateStorage(undefined))
    const registry = new SessionStateRegistry(logger)
    const client = { session: { get: async () => ({}) } }
    rows.delete(pageKey)
    const starts = await Promise.allSettled([
        registry.getOrCreate(client, "large", []),
        registry.getOrCreate(client, "large", []),
    ])
    for (const start of starts) {
        assert.equal(start.status, "rejected")
        assert.match(String(start.reason), /Missing ACP state page/)
    }
    assert.equal(registry.get("large"), undefined)
    const changed = original.replace("msg_1", "msg_X")
    assert.notEqual(changed, original)
    rows.set(pageKey, changed)
    await assert.rejects(registry.getOrCreate(client, "large", []), /digest mismatch/)
    assert.equal(rows.get(key), root)
    assert.equal(writes.length, count)
    rows.set(pageKey, original)
    const [a, b] = await Promise.all([
        registry.getOrCreate(client, "large", []),
        registry.getOrCreate(client, "large", []),
    ])
    assert.equal(a, b)
    assert.equal(a.prune.messages.blocksById.size, 12)
})

test("large recovery backups preserve both snapshots and reject incomplete data", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "acp-paged-backup-"))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const path = join(dir, "backup.json")
    const before = snapshot()
    const backup = { sessionId: "large", before, after: { ...before, sessionName: "repaired" } }
    await writeForkBackup(path, backup)
    assert.deepEqual(await readForkBackup(path), backup)
    const lines = (await readFile(path, "utf8")).trimEnd().split("\n")
    assert.ok(lines.length > 3)
    await writeFile(path, lines.slice(0, -1).join("\n"))
    await assert.rejects(readForkBackup(path), /Incomplete ACP recovery backup/)
    lines[lines.length - 1] = `],"sha256":"invalid"}`
    await writeFile(path, lines.join("\n"))
    await assert.rejects(readForkBackup(path), /checksum/)
})
