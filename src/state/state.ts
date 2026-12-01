import { existsSync } from "fs"
import { join } from "path"
import { cwd } from "process"
import type { ArchivedImageEntry, SessionState, WithParts } from "./types"
import type { PluginConfig } from "../config"
import type { Logger } from "../logger"
import {
    applyPendingCompressionDurations,
    type CompressionTimingState,
    type PendingCompressionDuration,
} from "../compress/timing"
import {
    getDefaultStorageDir,
    loadSessionState,
    resolveStorageDir,
    saveSessionState,
    assertSessionNotRecovering,
    retireRecoveryState,
} from "./persistence"
import { createModelLimitCatalog } from "./model-limits"
import {
    rebuildCompressionState,
    restoreForkCompressionState,
    limitForkSourceHistory,
} from "./rebuild"
import {
    getSessionRelations,
    findLastCompactionTimestamp,
    countTurns,
    resetOnCompaction,
    createPruneMessagesState,
    loadPruneMessagesState,
    collectTurnNudgeAnchors,
} from "./utils"
import { parseMessageRef, formatMessageRef } from "../message-ids"
import { fetchV2SessionMessages } from "../v2/messages"

/**
 * Per-turn state update (compaction detection + turn count). Extracted from the
 * old `checkSession`; session-switch + init now live in SessionStateRegistry.
 */
export async function updatePerTurnState(
    state: SessionState,
    logger: Logger,
    messages: WithParts[],
): Promise<void> {
    const lastCompactionTimestamp = findLastCompactionTimestamp(messages)
    if (lastCompactionTimestamp > state.lastCompaction) {
        state.lastCompaction = lastCompactionTimestamp
        resetOnCompaction(state)
        logger.info("Detected compaction - reset stale state", {
            timestamp: lastCompactionTimestamp,
        })

        saveSessionState(state, logger).catch((error) => {
            logger.warn("Failed to persist state reset after compaction", {
                error: error instanceof Error ? error.message : String(error),
            })
        })
    }

    state.currentTurn = countTurns(state, messages)
}

// Soft cap on held sessions — guards a long-lived plugin process (daemon mode)
// from unbounded growth. Evicted sessions reload from persisted JSON on next
// access; modelContextLimit and all persisted fields survive eviction.
const REGISTRY_SOFT_CAP = 32
const MODEL_LIMIT_RETRY_INTERVAL_MS = 30_000

// [FIX #33] Per-session state. Replaces the single shared SessionState singleton
// whose resetSessionState-on-switch wiped modelContextLimit (set only by
// system.transform, which fires AFTER messages.transform) and flipped
// isSubAgent across interleaved sessions. Each session now keeps its
// own state for its lifetime — no reset-on-switch.
//
// compressionTiming is SHARED (hoisted here) rather than per-session: the `event`
// hook carries no sessionID, and a per-session map would let the event hook
// delete start entries in the wrong session (leaving the owning session
// dangling). One shared map = correct record/consume; the apply step
// iterates all sessions and only the owner matches (applied > 0).
export class SessionStateRegistry {
    private readonly states = new Map<string, SessionState>()
    private readonly initializing = new Map<string, { state: SessionState; ready: Promise<void> }>()
    readonly compressionTiming: CompressionTimingState = {
        startsByCallId: new Map<string, number>(),
        pendingByCallId: new Map<string, PendingCompressionDuration>(),
    }

    // [FIX #312] Model-limit catalog (full rationale in ./model-limits.ts):
    // lets the messages hook reconcile state.modelContextLimit against the
    // model named on the request's user message instead of waiting one turn
    // for the system hook. Shared implementation — the test registry stub
    // composes the same factory.
    private readonly catalog: ReturnType<typeof createModelLimitCatalog>

    constructor(
        private readonly logger: Logger,
        private readonly projectDir?: string,
    ) {
        this.catalog = createModelLimitCatalog(logger)
    }

    recordModelLimit(
        providerId: string | undefined,
        modelId: string | undefined,
        limit: number | undefined,
    ): void {
        this.catalog.record(providerId, modelId, limit)
    }

    resolveModelLimit(
        providerId: string | undefined,
        modelId: string | undefined,
    ): number | undefined {
        return this.catalog.resolve(providerId, modelId)
    }

    /** Best-effort seed from the V2 model catalog; returns the number of recorded entries. */
    hydrateModelLimitsFromClient(client: unknown): Promise<number> {
        return this.catalog.hydrateFromClient(client)
    }

    // Initialization can precede provider readiness. Retry request-time misses,
    // sharing in-flight work and cooling down completed attempts so an unknown
    // model cannot cause a catalog request on every turn. Cache hits never wait.
    private lazyHydration: Promise<number> | undefined
    private nextModelLimitRetryAt = 0

    async hydrateAndResolve(
        client: unknown,
        providerId: string,
        modelId: string,
    ): Promise<number | undefined> {
        const existing = this.catalog.resolve(providerId, modelId)
        if (existing !== undefined) {
            return existing
        }
        if (!this.lazyHydration && Date.now() >= this.nextModelLimitRetryAt) {
            this.lazyHydration = this.catalog.hydrateFromClient(client).finally(() => {
                this.nextModelLimitRetryAt = Date.now() + MODEL_LIMIT_RETRY_INTERVAL_MS
                this.lazyHydration = undefined
            })
        }
        await this.lazyHydration
        const limit = this.catalog.resolve(providerId, modelId)
        this.logger.debug("Model limit catalog lookup", {
            model: `${providerId}/${modelId}`,
            reason: limit === undefined ? "model_not_found" : "model",
            retryAfterMs:
                limit === undefined ? Math.max(0, this.nextModelLimitRetryAt - Date.now()) : 0,
        })
        return limit
    }

    get(sessionId: string): SessionState | undefined {
        const state = this.states.get(sessionId)
        assertSessionNotRecovering(sessionId, state?.storageDir)
        return state
    }

    /** Reload persisted state after an explicit maintenance operation. */
    invalidate(sessionId: string): void {
        const state = this.states.get(sessionId) ?? this.initializing.get(sessionId)?.state
        if (state) retireRecoveryState(state)
        this.states.delete(sessionId)
        this.initializing.delete(sessionId)
    }

    all(): SessionState[] {
        return Array.from(this.states.values())
    }

    get size(): number {
        return this.states.size
    }

    // Publish only initialized states. Concurrent callers share the same work,
    // and a failed initialization leaves the next request free to retry.
    async getOrCreate(
        client: any,
        sessionId: string,
        messages: WithParts[],
        config?: PluginConfig,
    ): Promise<SessionState> {
        const existing = this.states.get(sessionId)
        const pending = this.initializing.get(sessionId)
        assertSessionNotRecovering(
            sessionId,
            existing?.storageDir ??
                pending?.state.storageDir ??
                (config?.storagePath
                    ? resolveStorageDir(config.storagePath, this.projectDir ?? cwd())
                    : undefined),
        )
        if (existing) return existing
        if (pending) {
            await pending.ready
            return pending.state
        }

        const state = createSessionState()
        // Keep timing consumption private until initialization and its writes succeed.
        state.compressionTiming = {
            startsByCallId: this.compressionTiming.startsByCallId,
            pendingByCallId: new Map(),
        }
        const ready = ensureSessionInitialized(
            client,
            state,
            sessionId,
            this.logger,
            messages,
            config,
            this.projectDir,
        ).then(async () => {
            const pending = state.compressionTiming.pendingByCallId
            while (true) {
                if (this.initializing.get(sessionId)?.state !== state) {
                    throw new Error("Session state was invalidated during initialization; retry.")
                }
                pending.clear()
                const replay = new Map(
                    Array.from(this.compressionTiming.pendingByCallId, ([key, entry]) => {
                        const value = { ...entry }
                        pending.set(key, value)
                        return [key, { entry, value }] as const
                    }),
                )
                if (applyPendingCompressionDurations(state) === 0) break
                await saveSessionState(state, this.logger)
                if (this.initializing.get(sessionId)?.state !== state) {
                    throw new Error("Session state was invalidated during initialization; retry.")
                }
                for (const [key, { entry, value }] of replay) {
                    if (
                        !pending.has(key) &&
                        this.compressionTiming.pendingByCallId.get(key) === entry &&
                        entry.messageId === value.messageId &&
                        entry.callId === value.callId &&
                        entry.durationMs === value.durationMs
                    ) {
                        this.compressionTiming.pendingByCallId.delete(key)
                    }
                }
            }
            // No await between the final replay check and publication: later events
            // see the initialized state and use the normal event persistence path.
            state.compressionTiming = this.compressionTiming
            this.states.set(sessionId, state)
            this.enforceSoftCap()
        })
        this.initializing.set(sessionId, { state, ready })
        try {
            await ready
            return state
        } catch (error: unknown) {
            this.logger.error("Failed to initialize session state", {
                error: error instanceof Error ? error.message : String(error),
            })
            throw error
        } finally {
            if (this.initializing.get(sessionId)?.state === state) {
                this.initializing.delete(sessionId)
            }
        }
    }

    private enforceSoftCap(): void {
        if (this.states.size <= REGISTRY_SOFT_CAP) return
        const oldest = this.states.keys().next().value
        if (oldest !== undefined) {
            this.states.delete(oldest as string)
            this.logger.info("SessionStateRegistry evicted session (soft cap)", {
                sessionId: oldest,
                remaining: this.states.size,
            })
        }
    }
}

export function createSessionState(): SessionState {
    return {
        sessionId: null,
        isSubAgent: false,
        compressPermission: undefined,
        prune: {
            messages: createPruneMessagesState(),
        },
        nudges: {
            contextLimitAnchors: new Set<string>(),
            turnNudgeAnchors: new Set<string>(),
            iterationNudgeAnchors: new Set<string>(),
            lastPerMessageNudgeTurn: 0,
            lastPerMessageNudgeTokens: undefined,
            lastNudgeShownTokens: undefined,
            lastToolOutputNudgeTokens: undefined,
            lastTier2NudgeTokens: undefined,
            lastTier3NudgeTokens: undefined,
            shouldInjectThisTurn: undefined,
            compressBaselineSet: false,
            lastProcessedCompressMessageId: undefined,
        },
        stats: {
            pruneTokenCounter: 0,
            totalPruneTokens: 0,
        },
        compressionTiming: {
            startsByCallId: new Map<string, number>(),
            pendingByCallId: new Map(),
        },
        toolIdList: [],
        messageIds: {
            byRawId: new Map<string, string>(),
            byRef: new Map<string, string>(),
            nextRef: 1,
        },
        lastCompaction: 0,
        currentTurn: 0,
        modelContextLimit: undefined,
        modelProviderID: undefined,
        modelID: undefined,
        systemPromptTokens: undefined,
        storageDir: undefined,
        qualityGateRetryPending: false,
        noContextLimitWarned: false,
        imageArchive: {},
        imagePruneDone: false,
        stickyTruncations: {},
    }
}

export function resetSessionState(state: SessionState): void {
    state.sessionId = null
    state.visibleHostInputIds = undefined
    state.isSubAgent = false
    state.compressPermission = undefined
    state.prune = {
        messages: createPruneMessagesState(),
    }
    state.nudges = {
        contextLimitAnchors: new Set<string>(),
        turnNudgeAnchors: new Set<string>(),
        iterationNudgeAnchors: new Set<string>(),
        lastPerMessageNudgeTurn: 0,
        lastPerMessageNudgeTokens: undefined,
        lastNudgeShownTokens: undefined,
        lastToolOutputNudgeTokens: undefined,
        lastTier2NudgeTokens: undefined,
        lastTier3NudgeTokens: undefined,
        shouldInjectThisTurn: undefined,
        compressBaselineSet: false,
        lastProcessedCompressMessageId: undefined,
    }
    state.stats = {
        pruneTokenCounter: 0,
        totalPruneTokens: 0,
    }
    state.toolIdList = []
    state.messageIds = {
        byRawId: new Map<string, string>(),
        byRef: new Map<string, string>(),
        nextRef: 1,
    }
    state.lastCompaction = 0
    state.currentTurn = 0
    state.modelContextLimit = undefined
    state.modelProviderID = undefined
    state.modelID = undefined
    state.systemPromptTokens = undefined
    state.storageDir = undefined
    state.qualityGateRetryPending = false
    state.noContextLimitWarned = false
    state.imageArchive = {}
    state.imagePruneDone = false
    state.stickyTruncations = {}
}

export async function ensureSessionInitialized(
    client: any,
    state: SessionState,
    sessionId: string,
    logger: Logger,
    messages: WithParts[],
    config?: PluginConfig,
    projectDir?: string,
): Promise<void> {
    if (state.sessionId === sessionId) {
        return
    }

    resetSessionState(state)
    state.sessionId = sessionId
    // Resolve the configured storage location once per session (transient).
    // Relative paths resolve against projectDir (opencode's directory),
    // falling back to process.cwd() when the caller has no directory context.
    state.storageDir = config?.storagePath
        ? resolveStorageDir(config.storagePath, projectDir ?? cwd())
        : undefined

    const relations = await getSessionRelations(client, sessionId)
    // Fork provenance is independent of the subagent relationship.
    const parentSessionId = relations.fork?.sessionID ?? relations.parentID
    const isChildSession = relations.parentID !== undefined
    state.isSubAgent = isChildSession

    state.lastCompaction = findLastCompactionTimestamp(messages)
    state.currentTurn = countTurns(state, messages)
    state.nudges.turnNudgeAnchors = collectTurnNudgeAnchors(messages)

    const persisted = await loadSessionState(sessionId, logger, state.storageDir)
    if (persisted === null) {
        // Fork recovery: a fork gets new raw IDs and may omit historical
        // compress inputs. Prefer translating the parent state; replay remains
        // the cross-machine and legacy fallback.
        // The parent state transfer below is preferred for forks; replay remains
        // the cross-machine and legacy fallback.
        // storagePath points elsewhere but the session file still sits at the
        // default location (e.g. the user just configured storagePath). No
        // auto-migration — warn once (this init path runs once per session).
        const defaultPath = join(getDefaultStorageDir(), `${sessionId}.json`)
        if (state.storageDir && existsSync(defaultPath)) {
            logger.warn(
                "storagePath is set but no valid state was found there; a state file exists at the default location — move it manually to keep history",
                { sessionId, storageDir: state.storageDir, defaultPath },
            )
        }
        // Fork recovery: no persisted state for this session. If config is
        // available, replay historical compress tool invocations to rebuild
        // pruning state using the current session's message IDs.
        if (config) {
            let restored = 0
            if (parentSessionId) {
                try {
                    const parent = await loadSessionState(parentSessionId, logger, state.storageDir)
                    // Preserve parent-only inheritance. Explicit forks translate
                    // call IDs only after the boundary and block mapping succeed.
                    if (!relations.fork && parent?.stickyTruncations) {
                        for (const [callID, output] of Object.entries(parent.stickyTruncations)) {
                            if (typeof output === "string") {
                                state.stickyTruncations[callID] = output
                            }
                        }
                    }
                    let parentMessages = parent
                        ? await fetchV2SessionMessages(client, parentSessionId)
                        : []
                    if (relations.fork) {
                        // Never match against source messages beyond the fork point.
                        parentMessages = limitForkSourceHistory(
                            parentMessages,
                            relations.fork.boundary,
                        )
                    }
                    if (parent && parentMessages.length > 0) {
                        // The live request may omit deliveries or lower attachments.
                        // Verify the copied prefix using durable history on both sides.
                        const forkMessages = relations.fork
                            ? await fetchV2SessionMessages(client, sessionId)
                            : messages
                        // Standard subagents skip their first user prompt when
                        // assigning refs. A copied fork needs that prompt to
                        // match the parent state, but only for this transfer.
                        state.isSubAgent = false
                        try {
                            restored = restoreForkCompressionState(
                                state,
                                forkMessages,
                                parent,
                                parentMessages,
                                logger,
                                Boolean(relations.fork),
                            )
                        } finally {
                            state.isSubAgent = isChildSession
                        }
                    }
                } catch (error: any) {
                    logger.warn("fork: parent state transfer unavailable, replaying history", {
                        parentSessionId,
                        error: error?.message,
                    })
                }
            }

            const rebuilt =
                restored > 0 ? 0 : rebuildCompressionState(state, messages, config, logger)
            if (restored > 0 || rebuilt > 0) {
                await saveSessionState(state, logger)
            }
        }
        state.isSubAgent = isChildSession
        return
    }

    state.isSubAgent = isChildSession
    state.prune.messages = loadPruneMessagesState(persisted.prune.messages)
    state.nudges.contextLimitAnchors = new Set<string>(persisted.nudges.contextLimitAnchors || [])
    state.nudges.turnNudgeAnchors = new Set<string>([
        ...state.nudges.turnNudgeAnchors,
        ...(persisted.nudges.turnNudgeAnchors || []),
    ])
    state.nudges.iterationNudgeAnchors = new Set<string>(
        persisted.nudges.iterationNudgeAnchors || [],
    )
    state.nudges.lastPerMessageNudgeTurn = persisted.nudges.lastPerMessageNudgeTurn ?? 0
    state.nudges.lastPerMessageNudgeTokens = persisted.nudges.lastPerMessageNudgeTokens
    state.nudges.lastNudgeShownTokens = persisted.nudges.lastNudgeShownTokens
    state.nudges.lastToolOutputNudgeTokens = persisted.nudges.lastToolOutputNudgeTokens
    state.nudges.lastTier2NudgeTokens =
        persisted.nudges.lastTier2NudgeTokens ?? persisted.nudges.lastTierNudgeTokens
    state.nudges.lastTier3NudgeTokens = persisted.nudges.lastTier3NudgeTokens
    state.nudges.compressBaselineSet = persisted.nudges.compressBaselineSet ?? false
    state.stats = {
        pruneTokenCounter: persisted.stats?.pruneTokenCounter || 0,
        totalPruneTokens: persisted.stats?.totalPruneTokens || 0,
        imagesArchived: persisted.stats?.imagesArchived,
        imageBytesArchived: persisted.stats?.imageBytesArchived,
    }
    // [Issue #478] Restore the archived-image metadata index from persisted
    // state, dropping malformed entries (defensive: state files are user-visible).
    if (persisted.imageArchive && typeof persisted.imageArchive === "object") {
        for (const [rawId, entries] of Object.entries(persisted.imageArchive)) {
            if (!Array.isArray(entries)) continue
            const valid = entries.filter(
                (e): e is ArchivedImageEntry =>
                    !!e &&
                    typeof e.path === "string" &&
                    typeof e.mediaType === "string" &&
                    typeof e.bytes === "number",
            )
            if (valid.length > 0) {
                state.imageArchive[rawId] = valid
            }
        }
    }
    // [Issue #485] Restore sticky emergency truncations (callID → frozen
    // truncated output). Defensive: drop non-string entries.
    const persistedSticky = persisted.stickyTruncations
    if (persistedSticky && typeof persistedSticky === "object") {
        for (const [callID, output] of Object.entries(persistedSticky as Record<string, unknown>)) {
            if (typeof output === "string") {
                state.stickyTruncations[callID] = output
            }
        }
    }

    const persistedAny = persisted as any
    if (persistedAny._persistedMessageIds) {
        state.messageIds = {
            byRawId: new Map(Object.entries(persistedAny._persistedMessageIds.byRawId || {})),
            byRef: new Map(Object.entries(persistedAny._persistedMessageIds.byRef || {})),
            nextRef: persistedAny._persistedMessageIds.nextRef || 1,
        }
        // [FIX Bug 29] Auto-cleanup stale synthetic message refs from persistence
        for (const [rawId, ref] of state.messageIds.byRawId) {
            if (rawId.startsWith("msg_acp_summary_") || rawId.startsWith("msg_acp_text_")) {
                state.messageIds.byRawId.delete(rawId)
                state.messageIds.byRef.delete(ref)
            }
        }
        // Migrate 4-digit refs (m0001) to 5-digit (m00001) for msgid expansion
        for (const [rawId, oldRef] of state.messageIds.byRawId) {
            const parsed = parseMessageRef(oldRef)
            if (parsed !== null) {
                const newRef = formatMessageRef(parsed)
                if (newRef !== oldRef) {
                    state.messageIds.byRawId.set(rawId, newRef)
                    state.messageIds.byRef.delete(oldRef)
                    state.messageIds.byRef.set(newRef, rawId)
                }
            }
        }
    }
    if (persistedAny._persistedLastCompaction !== undefined) {
        state.lastCompaction = Math.max(state.lastCompaction, persistedAny._persistedLastCompaction)
    }
    if (typeof persisted.modelContextLimit === "number" && persisted.modelContextLimit > 0) {
        state.modelContextLimit = persisted.modelContextLimit
        // Restore the identity pair together with the limit (persisted as a
        // pair in saveSessionState) so the messages-hook staleness check
        // survives restarts. Invalid/absent limit → fresh undefined pair.
        state.modelProviderID = persisted.modelProviderID
        state.modelID = persisted.modelID
    }

    const applied = applyPendingCompressionDurations(state)
    if (applied > 0) {
        await saveSessionState(state, logger)
    }
    // [FIX Bug 1] Always save after initialization to persist messageIds + lastCompaction
    await saveSessionState(state, logger)
}
