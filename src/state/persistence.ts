/**
 * State persistence module for ACP plugin.
 * Persists pruned tool IDs across sessions so they survive OpenCode restarts.
 * Storage location: $XDG_DATA_HOME/opencode/storage/plugin/acp/{sessionId}.json
 * by default, or the directory configured via `storagePath` (see resolveStorageDir).
 */

import * as fs from "fs/promises"
import { existsSync } from "fs"
import { homedir } from "os"
import { isAbsolute, join } from "path"
import type {
    ArchivedImageEntry,
    CompressionBlock,
    PrunedMessageEntry,
    SessionState,
    SessionStats,
} from "./types"
import type { Logger } from "../logger"
import { serializePruneMessagesState } from "./utils"
import { fitsInline, NativeSessionStore, pageManifest } from "./native-pages"
import { readForkBackup, writeForkBackup, type RecoverySnapshot } from "./recovery-backup"
import { randomUUID } from "node:crypto"

export interface NativeStateStorage {
    get(key: string): Promise<unknown>
    set(key: string, value: unknown): Promise<void>
    remove?(key: string): Promise<void>
    scan?(options: { prefix: string; after?: string; limit?: number }): Promise<{
        entries: ReadonlyArray<{ key: string; value: unknown }>
        next?: string
    }>
}

let nativeStateStorage: NativeSessionStore | undefined

export function configureNativeStateStorage(storage: NativeStateStorage | undefined): void {
    nativeStateStorage = storage && new NativeSessionStore(storage)
}

function nativeStateKey(sessionId: string): string {
    return `sessions/${encodeURIComponent(sessionId)}`
}

/** Prune state as stored on disk */
export interface PersistedPruneMessagesState {
    byMessageId: Record<string, PrunedMessageEntry>
    blocksById: Record<string, CompressionBlock>
    activeBlockIds: number[]
    activeByAnchorMessageId: Record<string, number>
    nextBlockId: number
    nextRunId: number
    markedForCleanup?: number[]
}

export interface PersistedPrune {
    tools?: Record<string, number>
    messages?: PersistedPruneMessagesState
}

export interface PersistedNudges {
    contextLimitAnchors: string[]
    turnNudgeAnchors?: string[]
    iterationNudgeAnchors?: string[]
    lastPerMessageNudgeTurn?: number
    lastPerMessageNudgeTokens?: number
    lastNudgeShownTokens?: number
    lastToolOutputNudgeTokens?: number
    lastTier2NudgeTokens?: number
    lastTier3NudgeTokens?: number
    /** @deprecated use lastTier2NudgeTokens — migrated on load */
    lastTierNudgeTokens?: number
    compressBaselineSet?: boolean
}

export interface PersistedMessageIds {
    byRawId: Record<string, string>
    byRef: Record<string, string>
    nextRef: number
}

export interface PersistedSessionState {
    sessionName?: string
    prune: PersistedPrune
    nudges: PersistedNudges
    stats: SessionStats
    lastUpdated: string
    messageIds?: PersistedMessageIds
    lastCompaction?: number
    modelContextLimit?: number
    modelProviderID?: string
    modelID?: string
    /** [Issue #478] Archived image metadata index (raw message ID → entries) */
    imageArchive?: Record<string, ArchivedImageEntry[]>
    /** [Issue #485] Sticky emergency truncations (tool call ID → frozen truncated output) */
    stickyTruncations?: Record<string, string>
}

/** Default storage directory: $XDG_DATA_HOME/opencode/storage/plugin/acp */
export function getDefaultStorageDir(): string {
    return join(
        process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"),
        "opencode",
        "storage",
        "plugin",
        "acp",
    )
}

/**
 * Resolve the configured `storagePath` to an absolute directory.
 * - undefined/empty → default location
 * - `~` or `~/...` → expanded against the home directory
 * - absolute → used as-is
 * - relative → resolved against `projectDir` (opencode's working directory)
 */
export function resolveStorageDir(configured: string | undefined, projectDir: string): string {
    const trimmed = configured?.trim()
    if (!trimmed) {
        return getDefaultStorageDir()
    }
    if (trimmed === "~") {
        return homedir()
    }
    if (trimmed.startsWith("~/")) {
        return join(homedir(), trimmed.slice(2))
    }
    if (isAbsolute(trimmed)) {
        return trimmed
    }
    return join(projectDir, trimmed)
}

function getStorageDir(override?: string): string {
    return override || getDefaultStorageDir()
}

function getSessionFilePath(sessionId: string, storageDir?: string): string {
    return join(getStorageDir(storageDir), `${sessionId}.json`)
}

async function writePersistedSessionState(
    sessionId: string,
    state: PersistedSessionState,
    logger: Logger,
    storageDir?: string,
): Promise<void> {
    if (storageDir === undefined && nativeStateStorage) {
        await nativeStateStorage.write(nativeStateKey(sessionId), state)
        logger.info("Saved session state to OpenCode storage", {
            sessionId,
            totalTokensSaved: state.stats.totalPruneTokens,
        })
        return
    }

    // Capture file path synchronously before any await — prevents race condition
    // when fire-and-forget saves execute after XDG_DATA_HOME has changed (tests).
    const filePath = getSessionFilePath(sessionId, storageDir)
    const dir = getStorageDir(storageDir)
    if (!existsSync(dir)) {
        await fs.mkdir(dir, { recursive: true })
    }

    const content = JSON.stringify(state, null, 2)
    await fs.writeFile(filePath, content, "utf-8")

    logger.info("Saved session state to disk", {
        sessionId,
        totalTokensSaved: state.stats.totalPruneTokens,
    })
}

// [FIX Bug 6] Removed try/catch — errors now propagate to callers so they know save failed
//
// [Issue #384] Ordered, coalescing per-session save queue.
// Long sessions trigger several saves per transform (sync deactivation, batch
// cleanup, nudge anchors, compaction reset, tool finalize). Previously each
// was an independent fire-and-forget whole-file write: overlapping writes
// could complete out of request order (a stale snapshot overwriting a fresh
// one) and bursts produced redundant full-file serializations. Now:
//   - the snapshot is captured at enqueue time (payloads by reference); late
//     serialization at write time only sees strictly-newer values, which is safe
//     because inter-save mutations are additive/monotonic;
//   - a single FIFO writer per session drains snapshots in request order, so
//     on-disk content always reflects the most recent request;
//   - snapshots enqueued before the writer starts are coalesced into ONE
//     write of the latest snapshot — it was serialized after every other in
//     the batch from the same live state, so it is strictly newer;
//   - every caller resolves once its snapshot (or a newer one superseding it)
//     is durable; a failed write rejects that batch's callers (Bug 6 kept).
interface PendingSave {
    sessionId: string
    state: PersistedSessionState
    storageDir?: string
    logger: Logger
}

interface SaveQueue {
    pending: PendingSave[]
    waiters: Array<{ resolve: () => void; reject: (err: unknown) => void }>
    draining: boolean
}

const saveQueues = new Map<string, SaveQueue>()

function saveQueueKey(sessionId: string, storageDir?: string): string {
    return `${sessionId}\u0000${storageDir ?? ""}`
}

export function saveSessionState(
    sessionState: SessionState,
    logger: Logger,
    sessionName?: string,
): Promise<void> {
    if (retiredRecoveryStates.has(sessionState)) {
        return Promise.reject(
            new Error("Session state was replaced by fork recovery; reload it before saving."),
        )
    }
    if (!sessionState.sessionId) {
        return Promise.resolve()
    }

    if (recoveringSessions.has(saveQueueKey(sessionState.sessionId, sessionState.storageDir))) {
        return Promise.reject(new Error("Fork recovery is in progress; retry after it completes."))
    }
    const state = snapshotSessionState(sessionState, sessionName)

    return enqueueSessionSave(sessionState.sessionId, state, logger, sessionState.storageDir)
}

export function snapshotSessionState(
    sessionState: SessionState,
    sessionName?: string,
): PersistedSessionState {
    return {
        sessionName: sessionName,
        prune: {
            messages: serializePruneMessagesState(sessionState.prune.messages),
        },
        nudges: {
            contextLimitAnchors: Array.from(sessionState.nudges.contextLimitAnchors),
            turnNudgeAnchors: Array.from(sessionState.nudges.turnNudgeAnchors),
            iterationNudgeAnchors: Array.from(sessionState.nudges.iterationNudgeAnchors),
            lastPerMessageNudgeTurn: sessionState.nudges.lastPerMessageNudgeTurn ?? 0,
            lastPerMessageNudgeTokens: sessionState.nudges.lastPerMessageNudgeTokens,
            lastNudgeShownTokens: sessionState.nudges.lastNudgeShownTokens,
            lastToolOutputNudgeTokens: sessionState.nudges.lastToolOutputNudgeTokens,
            lastTier2NudgeTokens: sessionState.nudges.lastTier2NudgeTokens,
            lastTier3NudgeTokens: sessionState.nudges.lastTier3NudgeTokens,
            compressBaselineSet: sessionState.nudges.compressBaselineSet,
        },
        stats: sessionState.stats,
        lastUpdated: new Date().toISOString(),
        messageIds: {
            byRawId: Object.fromEntries(sessionState.messageIds.byRawId),
            byRef: Object.fromEntries(sessionState.messageIds.byRef),
            nextRef: sessionState.messageIds.nextRef,
        },
        lastCompaction: sessionState.lastCompaction,
        modelContextLimit: sessionState.modelContextLimit,
        modelProviderID: sessionState.modelProviderID,
        modelID: sessionState.modelID,
        imageArchive: sessionState.imageArchive,
        stickyTruncations: sessionState.stickyTruncations,
    }
}

function enqueueSessionSave(
    sessionId: string,
    state: PersistedSessionState,
    logger: Logger,
    storageDir?: string,
): Promise<void> {
    const key = saveQueueKey(sessionId, storageDir)
    let queue = saveQueues.get(key)
    if (!queue) {
        queue = { pending: [], waiters: [], draining: false }
        saveQueues.set(key, queue)
    }

    const promise = new Promise<void>((resolve, reject) => {
        queue!.waiters.push({ resolve, reject })
    })
    queue.pending.push({ sessionId, state, storageDir, logger })

    // Macrotask boundary: synchronous bursts pile onto one batch before I/O.
    if (!queue.draining) {
        queue.draining = true
        setImmediate(() => drainSaveQueue(key))
    }

    return promise
}

function drainSaveQueue(key: string): void {
    const queue = saveQueues.get(key)
    if (!queue || queue.pending.length === 0) {
        if (queue) {
            queue.draining = false
            if (queue.waiters.length === 0) saveQueues.delete(key)
        }
        return
    }

    // Take the current batch; entries arriving during the write below become
    // the next batch, preserving request order across drains.
    const batch = queue.pending.splice(0, queue.pending.length)
    const waiters = queue.waiters.splice(0, batch.length)
    const latest = batch[batch.length - 1]

    writePersistedSessionState(latest.sessionId, latest.state, latest.logger, latest.storageDir)
        .then(() => {
            for (const waiter of waiters) waiter.resolve()
        })
        .catch((err: unknown) => {
            for (const waiter of waiters) waiter.reject(err)
        })
        .finally(() => {
            const q = saveQueues.get(key)
            if (!q) return
            if (q.pending.length > 0) {
                drainSaveQueue(key)
            } else {
                q.draining = false
                if (q.waiters.length === 0) saveQueues.delete(key)
            }
        })
}

// Recovery is an explicit maintenance operation, never part of initialization.
// The guard covers this plugin instance; shared cross-process writers are unsupported.
const recoveringSessions = new Set<string>()
const retiredRecoveryStates = new WeakSet<SessionState>()

export function retireRecoveryState(state: SessionState): void {
    retiredRecoveryStates.add(state)
}

export function assertSessionNotRecovering(sessionId: string, storageDir?: string): void {
    if (recoveringSessions.has(saveQueueKey(sessionId, storageDir))) {
        throw new Error("Fork recovery is in progress; retry after it completes.")
    }
}

export async function withSessionRecovery<T>(
    sessionId: string,
    storageDir: string | undefined,
    action: () => Promise<T>,
): Promise<T> {
    const key = saveQueueKey(sessionId, storageDir)
    assertSessionNotRecovering(sessionId, storageDir)
    if (saveQueues.has(key)) {
        throw new Error("Session saves are pending. Wait for the session to be idle and retry.")
    }
    recoveringSessions.add(key)
    try {
        return await action()
    } finally {
        recoveringSessions.delete(key)
    }
}

/** Read without normalization: recovery must distinguish missing from valid empty state. */
export async function readRecoveryState(
    sessionId: string,
    storageDir?: string,
): Promise<RecoverySnapshot> {
    if (storageDir === undefined && nativeStateStorage) {
        const value = await nativeStateStorage.read(nativeStateKey(sessionId))
        if (value === undefined || value === null) throw new Error("No persisted session state.")
        return fitsInline(value) ? JSON.stringify(value) : (value as PersistedSessionState)
    }
    return fs.readFile(getSessionFilePath(sessionId, storageDir), "utf8")
}

export function recoveryValue(snapshot: RecoverySnapshot): PersistedSessionState {
    return typeof snapshot === "string" ? JSON.parse(snapshot) : snapshot
}

function recoveryBackupPath(id: string, storageDir?: string): string {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error("Invalid recovery backup ID.")
    return join(getStorageDir(storageDir), "fork-recovery-backups", `${id}.json`)
}

export async function backupForkRecovery(
    sessionId: string,
    storageDir: string | undefined,
    before: RecoverySnapshot,
    after: PersistedSessionState,
): Promise<{ id: string; path: string }> {
    const id = randomUUID()
    const path = recoveryBackupPath(id, storageDir)
    await fs.mkdir(join(getStorageDir(storageDir), "fork-recovery-backups"), {
        recursive: true,
        mode: 0o700,
    })
    await writeForkBackup(path, { sessionId, storageDir, before, after })
    return { id, path }
}

// Snapshot objects can still contain optional undefined fields discarded by JSON storage.
// Compare in place so a large graph does not require another full-sized string or clone.
function equalJson(a: unknown, b: unknown): boolean {
    if (a === b) return true
    if (!a || !b || typeof a !== "object" || typeof b !== "object") return false
    if (Array.isArray(a)) {
        return (
            Array.isArray(b) &&
            a.length === b.length &&
            a.every((item, i) => equalJson(item ?? null, b[i] ?? null))
        )
    }
    if (Array.isArray(b)) return false
    const left = a as Record<string, unknown>
    const right = b as Record<string, unknown>
    return (
        Object.keys(left).every((key) =>
            equalJson(left[key], Object.hasOwn(right, key) ? right[key] : undefined),
        ) && Object.keys(right).every((key) => right[key] === undefined || Object.hasOwn(left, key))
    )
}

export function sameRecoveryState(
    left: RecoverySnapshot,
    right: RecoverySnapshot,
    exact = false,
): boolean {
    if (exact && typeof left === "string" && typeof right === "string") return left === right
    const a = recoveryValue(left)
    const b = recoveryValue(right)
    if (exact) return equalJson(a, b)
    return equalJson({ ...a, lastUpdated: undefined }, { ...b, lastUpdated: undefined })
}

// Recovery uses an atomic file replacement, or the host's single-key set.
// Ordinary saves retain their existing queue and behavior.
export async function writeRecoveryState(
    sessionId: string,
    storageDir: string | undefined,
    content: RecoverySnapshot,
): Promise<void> {
    if (!recoveringSessions.has(saveQueueKey(sessionId, storageDir))) {
        throw new Error("Recovery write requires the session maintenance guard.")
    }
    if (storageDir === undefined && nativeStateStorage) {
        await nativeStateStorage.write(nativeStateKey(sessionId), recoveryValue(content))
        return
    }
    const path = getSessionFilePath(sessionId, storageDir)
    const temporary = `${path}.${randomUUID()}.tmp`
    try {
        await fs.writeFile(
            temporary,
            typeof content === "string" ? content : JSON.stringify(content, null, 2),
            { flag: "wx", mode: 0o600 },
        )
        await fs.rename(temporary, path)
    } finally {
        await fs.rm(temporary, { force: true })
    }
}

export async function rollbackForkRecovery(
    sessionId: string,
    storageDir: string | undefined,
    id: string,
    unchanged: () => boolean = () => true,
    invalidate: () => void = () => {},
): Promise<void> {
    const backup = await readForkBackup(recoveryBackupPath(id, storageDir))
    if (backup.sessionId !== sessionId || backup.storageDir !== storageDir) {
        throw new Error("Backup belongs to a different session or storage location.")
    }
    const current = await readRecoveryState(sessionId, storageDir)
    if (!sameRecoveryState(current, backup.after)) {
        throw new Error(
            "Session has changed since recovery; rollback refused to preserve newer work.",
        )
    }
    recoveryValue(backup.before)
    if (!unchanged()) throw new Error("Session changed during rollback; retry while idle.")
    try {
        await writeRecoveryState(sessionId, storageDir, backup.before)
    } finally {
        // A host set may throw after committing; never reuse the old live snapshot.
        invalidate()
    }
}

export async function loadSessionState(
    sessionId: string,
    logger: Logger,
    storageDir?: string,
): Promise<PersistedSessionState | null> {
    try {
        let state: PersistedSessionState
        if (storageDir === undefined && nativeStateStorage) {
            const value = await nativeStateStorage.read(nativeStateKey(sessionId))
            if (value === undefined || value === null) return null
            state = value as PersistedSessionState
        } else {
            const filePath = getSessionFilePath(sessionId, storageDir)

            if (!existsSync(filePath)) {
                return null
            }

            const content = await fs.readFile(filePath, "utf-8")
            state = JSON.parse(content) as PersistedSessionState
        }

        const hasPruneMessages = state?.prune?.messages && typeof state.prune.messages === "object"
        const hasNudgeFormat = state?.nudges && typeof state.nudges === "object"
        if (!state || !state.prune || !hasPruneMessages || !state.stats || !hasNudgeFormat) {
            if (storageDir === undefined && nativeStateStorage) {
                throw new Error("Invalid native ACP session state")
            }
            logger.warn("Invalid persisted session state, ignoring", {
                sessionId: sessionId,
            })
            return null
        }

        const rawContextLimitAnchors = Array.isArray(state.nudges.contextLimitAnchors)
            ? state.nudges.contextLimitAnchors
            : []
        const validAnchors = rawContextLimitAnchors.filter(
            (entry): entry is string => typeof entry === "string",
        )
        const dedupedAnchors = [...new Set(validAnchors)]
        if (validAnchors.length !== rawContextLimitAnchors.length) {
            logger.warn("Filtered out malformed contextLimitAnchors entries", {
                sessionId: sessionId,
                original: rawContextLimitAnchors.length,
                valid: validAnchors.length,
            })
        }
        state.nudges.contextLimitAnchors = dedupedAnchors

        const rawTurnNudgeAnchors = Array.isArray(state.nudges.turnNudgeAnchors)
            ? state.nudges.turnNudgeAnchors
            : []
        const validSoftAnchors = rawTurnNudgeAnchors.filter(
            (entry): entry is string => typeof entry === "string",
        )
        const dedupedSoftAnchors = [...new Set(validSoftAnchors)]
        if (validSoftAnchors.length !== rawTurnNudgeAnchors.length) {
            logger.warn("Filtered out malformed turnNudgeAnchors entries", {
                sessionId: sessionId,
                original: rawTurnNudgeAnchors.length,
                valid: validSoftAnchors.length,
            })
        }
        state.nudges.turnNudgeAnchors = dedupedSoftAnchors

        const rawIterationNudgeAnchors = Array.isArray(state.nudges.iterationNudgeAnchors)
            ? state.nudges.iterationNudgeAnchors
            : []
        const validIterationAnchors = rawIterationNudgeAnchors.filter(
            (entry): entry is string => typeof entry === "string",
        )
        const dedupedIterationAnchors = [...new Set(validIterationAnchors)]
        if (validIterationAnchors.length !== rawIterationNudgeAnchors.length) {
            logger.warn("Filtered out malformed iterationNudgeAnchors entries", {
                sessionId: sessionId,
                original: rawIterationNudgeAnchors.length,
                valid: validIterationAnchors.length,
            })
        }
        state.nudges.iterationNudgeAnchors = dedupedIterationAnchors

        const persistedMessageIds = (state as any).messageIds as PersistedMessageIds | undefined
        if (persistedMessageIds) {
            ;(state as any)._persistedMessageIds = persistedMessageIds
        }
        const persistedLastCompaction = (state as any).lastCompaction as number | undefined
        if (persistedLastCompaction !== undefined) {
            ;(state as any)._persistedLastCompaction = persistedLastCompaction
        }

        logger.info(
            nativeStateStorage && storageDir === undefined
                ? "Loaded session state from OpenCode storage"
                : "Loaded session state from disk",
            { sessionId },
        )

        return state
    } catch (error: any) {
        logger.warn("Failed to load session state", {
            sessionId: sessionId,
            error: error?.message,
        })
        // An unavailable native record is not an absent session. Do not replay
        // history and overwrite persisted state after a transient read failure.
        if (storageDir === undefined && nativeStateStorage) throw error
        return null
    }
}

export interface AggregatedStats {
    totalTokens: number
    totalTools: number
    totalMessages: number
    sessionCount: number
}

export async function loadAllSessionStats(
    logger: Logger,
    storageDir?: string,
): Promise<AggregatedStats> {
    const result: AggregatedStats = {
        totalTokens: 0,
        totalTools: 0,
        totalMessages: 0,
        sessionCount: 0,
    }

    try {
        if (storageDir === undefined && nativeStateStorage?.storage.scan) {
            let cursor: string | undefined
            do {
                const page = await nativeStateStorage.storage.scan({
                    prefix: "sessions/",
                    after: cursor,
                })
                for (const entry of page.entries) {
                    const manifest = pageManifest(entry.value)
                    if (manifest) {
                        if (manifest.totals.tokens) {
                            result.totalTokens += manifest.totals.tokens
                            result.totalMessages += manifest.totals.messages
                            result.totalTools += manifest.totals.tools
                            result.sessionCount++
                        }
                        continue
                    }
                    const state = entry.value as PersistedSessionState
                    if (state?.stats?.totalPruneTokens && state?.prune) {
                        result.totalTokens += state.stats.totalPruneTokens
                        result.totalTools += Object.keys(state.prune.tools || {}).length
                        result.totalMessages += Object.keys(
                            state.prune.messages?.byMessageId || {},
                        ).length
                        result.sessionCount++
                    }
                }
                cursor = page.next
            } while (cursor)
            return result
        }

        const dir = getStorageDir(storageDir)
        if (!existsSync(dir)) {
            return result
        }

        const files = await fs.readdir(dir)
        const jsonFiles = files.filter((f) => f.endsWith(".json"))

        for (const file of jsonFiles) {
            try {
                const filePath = join(dir, file)
                const content = await fs.readFile(filePath, "utf-8")
                const state = JSON.parse(content) as PersistedSessionState

                if (state?.stats?.totalPruneTokens && state?.prune) {
                    result.totalTokens += state.stats.totalPruneTokens
                    const legacy = (state.prune as { tools?: Record<string, unknown> }).tools
                    result.totalTools += legacy ? Object.keys(legacy).length : 0
                    result.totalMessages += state.prune.messages?.byMessageId
                        ? Object.keys(state.prune.messages.byMessageId).length
                        : 0
                    result.sessionCount++
                }
            } catch {
                // Skip invalid files
            }
        }

        logger.debug("Loaded all-time stats", result)
    } catch (error: any) {
        logger.warn("Failed to load all-time stats", { error: error?.message })
    }

    return result
}
