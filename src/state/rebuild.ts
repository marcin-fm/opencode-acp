/**
 * Fork-recovery: reconstruct ACP compression state from message history.
 *
 * When a session is forked, OpenCode copies all messages (including completed
 * `compress` tool parts) but regenerates message IDs. ACP's persisted state is
 * keyed off the original session ID and original raw message IDs, so the fork
 * session starts with empty prune state → no pruning → context overflow.
 *
 * This module replays historical `compress` tool invocations in chronological
 * order, rebuilding `CompressionBlock`s / `byMessageId` / `activeByAnchorMessageId`
 * using the fork's NEW raw IDs. Legacy refs (mNNNNN) are fork-stable when
 * assigned in nonhost transcript order. Host-aware refs may instead have been
 * backfilled; those invocations require existing aliases when hosts are present.
 *
 * The rebuilt state is an approximation: protected-content enrichments that
 * were appended to summaries at original-compress-time are not re-derived
 * (only the raw model summary from the tool input is available). This is
 * acceptable — protected tool outputs survive in visible context anyway, and
 * the primary goal (pruning compressed messages to avoid overflow) is met.
 */
import type { GCConfig, PluginConfig } from "../config"
import type { Logger } from "../logger"
import { assignMessageRefs, parseMessageRef } from "../message-ids"
import { isHostInput } from "../messages/query"
import {
    buildSearchContext,
    resolveAnchorMessageId,
    resolveBoundaryIds,
    resolveSelection,
} from "../compress/search"
import { filterProtectedToolMessages } from "../compress/protected-content"
import { findProtectedLatestReadMessages } from "../compress/latest-read"
import { resolveRanges } from "../compress/range-utils"
import {
    allocateBlockId,
    allocateRunId,
    applyCompressionState,
    wrapCompressedSummary,
} from "../compress/state"
import { countTokens } from "../context-usage"
import { createHash } from "node:crypto"
import type { PersistedSessionState } from "./persistence"
import { createPruneMessagesState } from "./utils"
import type {
    BoundaryReference,
    CompressRangeToolArgs,
    CompressRangeEntry,
    CompressMessageToolArgs,
    CompressMessageEntry,
    SearchContext,
    SelectionResolution,
} from "../compress/types"
import type { SessionState, WithParts } from "./types"

interface CompressInvocation {
    messageId: string
    callId: string | undefined
    input: unknown
    hostInputRefs: boolean
    excludedPinnedRefs: string[]
}

function collectCompressInvocations(messages: WithParts[]): CompressInvocation[] {
    const invocations: CompressInvocation[] = []
    for (const message of messages) {
        const parts = Array.isArray(message.parts) ? message.parts : []
        for (const part of parts) {
            if (part.type !== "tool" || part.tool !== "acp_compress") {
                continue
            }
            if (part.state?.status !== "completed") {
                continue
            }

            const input = part.state?.input
            if (!input || typeof input !== "object") {
                continue
            }

            const excludedPinnedRefs = part.state?.metadata?.acpExcludedPinnedRefs
            invocations.push({
                messageId: message.info.id,
                callId: typeof part.callID === "string" ? part.callID : undefined,
                input,
                hostInputRefs: part.state?.metadata?.acpHostInputRefs === true,
                excludedPinnedRefs: Array.isArray(excludedPinnedRefs)
                    ? excludedPinnedRefs.filter((ref): ref is string => typeof ref === "string")
                    : [],
            })
        }
    }
    return invocations
}

/** Range-mode entries have `startId`/`endId`; message-mode entries have `messageId`. */
function isRangeInput(input: any): boolean {
    const content = Array.isArray(input?.content) ? input.content : []
    const first = content[0]
    return !!first && typeof first.startId === "string"
}

function extractBoundaryConsumedBlocks(
    startReference: BoundaryReference,
    endReference: BoundaryReference,
): number[] {
    const consumed: number[] = []
    const seen = new Set<number>()
    for (const ref of [startReference, endReference]) {
        if (
            ref.kind === "compressed-block" &&
            ref.blockId !== undefined &&
            !seen.has(ref.blockId)
        ) {
            seen.add(ref.blockId)
            consumed.push(ref.blockId)
        }
    }
    return consumed
}

function dedupeBlockIds(ids: number[]): number[] {
    const seen = new Set<number>()
    const result: number[] = []
    for (const id of ids) {
        if (!Number.isInteger(id) || id <= 0) continue
        if (seen.has(id)) continue
        seen.add(id)
        result.push(id)
    }
    return result
}

function fingerprintMessage(message: WithParts): string {
    const parts = (message.parts ?? []).map((part) => {
        if (part.type === "text") {
            return { type: "text", text: part.text }
        }
        if (part.type === "tool") {
            // Forks can omit historical compress inputs, which is precisely the
            // case parent-state transfer must recover from.
            if (part.tool === "acp_compress") {
                return { type: "tool", tool: part.tool, status: part.state?.status }
            }
            return {
                type: "tool",
                tool: part.tool,
                status: part.state?.status,
                input: part.state?.input,
                output: part.state?.status === "completed" ? part.state.output : undefined,
            }
        }
        return { type: part.type }
    })
    return createHash("sha256")
        .update(JSON.stringify({ role: message.info.role, parts }))
        .digest("hex")
}

interface ForkIdMap {
    messages: Map<string, string>
    tools: Map<string, string>
}

// Native fork provenance gives us an ordered copy, independently of when the
// source assigned its aliases. Verify the copy before seeding the probe maps.
function seedVerifiedForkRefs(
    state: SessionState,
    parentRefs: NonNullable<PersistedSessionState["messageIds"]>,
    parentMessages: WithParts[],
    forkMessages: WithParts[],
): boolean {
    if (parentMessages.length > forkMessages.length) return false
    for (const [index, source] of parentMessages.entries()) {
        const target = forkMessages[index]
        if (fingerprintMessage(source) !== fingerprintMessage(target)) return false
        const ref = parentRefs.byRawId[source.info.id]
        if (!ref) continue
        const refIndex = parseMessageRef(ref)
        if (refIndex === null || parentRefs.byRef[ref] !== source.info.id) return false
        const raw = target.info.id
        const existingRef = state.messageIds.byRawId.get(raw)
        const existingRaw = state.messageIds.byRef.get(ref)
        if ((existingRef && existingRef !== ref) || (existingRaw && existingRaw !== raw)) {
            return false
        }
        state.messageIds.byRawId.set(raw, ref)
        state.messageIds.byRef.set(ref, raw)
        state.messageIds.nextRef = Math.max(state.messageIds.nextRef, refIndex + 1)
    }
    state.messageIds.nextRef = Math.max(state.messageIds.nextRef, parentRefs.nextRef)
    return true
}

function mapForkIds(
    state: SessionState,
    parent: PersistedSessionState,
    parentMessages: WithParts[],
    forkMessages: WithParts[],
): ForkIdMap | null {
    const parentRefs = parent.messageIds?.byRef
    if (!parentRefs) return null

    const parentById = new Map(parentMessages.map((message) => [message.info.id, message]))
    const forkById = new Map(forkMessages.map((message) => [message.info.id, message]))
    const messages = new Map<string, string>()
    const tools = new Map<string, string>()

    for (const [ref, parentId] of Object.entries(parentRefs)) {
        const forkId = state.messageIds.byRef.get(ref)
        if (!forkId) continue
        const parentMessage = parentById.get(parentId)
        const forkMessage = forkById.get(forkId)
        if (!parentMessage || !forkMessage) continue
        if (fingerprintMessage(parentMessage) !== fingerprintMessage(forkMessage)) continue
        messages.set(parentId, forkId)
        for (let index = 0; index < parentMessage.parts.length; index++) {
            const parentPart = parentMessage.parts[index]
            const forkPart = forkMessage.parts[index]
            if (
                parentPart?.type === "tool" &&
                typeof parentPart.callID === "string" &&
                forkPart?.type === "tool" &&
                forkPart.tool === parentPart.tool &&
                typeof forkPart.callID === "string"
            ) {
                tools.set(parentPart.callID, forkPart.callID)
            }
        }
    }

    return { messages, tools }
}

function translateIds(ids: string[], mapped: Map<string, string>): string[] | null {
    const translated = ids.map((id) => mapped.get(id))
    return translated.some((id) => !id) ? null : (translated as string[])
}

/** Restrict source matching to the history actually copied by the fork. */
export function limitForkSourceHistory(
    messages: WithParts[],
    boundary: { type: "before" | "through"; messageID: string },
): WithParts[] {
    const index = messages.findIndex((message) => message.info.id === boundary.messageID)
    return index < 0 ? [] : messages.slice(0, index + (boundary.type === "through" ? 1 : 0))
}

/**
 * Restore pre-fork compression blocks from the parent state when the fork's
 * copied history no longer includes replayable compress inputs. This is
 * intentionally all-or-nothing for active blocks: an uncertain mapping falls
 * back to normal history replay instead of risking an incorrect prune.
 */
export function restoreForkCompressionState(
    state: SessionState,
    forkMessages: WithParts[],
    parent: PersistedSessionState,
    parentMessages: WithParts[],
    logger: Logger,
    verifiedForkProvenance = false,
): number {
    if (!parent.prune.messages || !parent.messageIds) return 0

    // A host-aware parent's alias chronology cannot be inferred from a fork:
    // hosts may have been backfilled after older aliases were already issued.
    // Without fork aliases, leave the raw history intact instead of guessing.
    if (
        !verifiedForkProvenance &&
        state.messageIds.byRawId.size === 0 &&
        parentMessages.some(
            (message) => isHostInput(message) && parent.messageIds?.byRawId[message.info.id],
        )
    ) {
        return 0
    }

    const forkState = {
        ...state,
        messageIds: {
            ...state.messageIds,
            byRawId: new Map(state.messageIds.byRawId),
            byRef: new Map(state.messageIds.byRef),
        },
    }
    if (
        verifiedForkProvenance &&
        !seedVerifiedForkRefs(forkState, parent.messageIds, parentMessages, forkMessages)
    ) {
        return 0
    }
    assignMessageRefs(
        forkState,
        forkMessages.filter((message) => !isHostInput(message)),
    )
    assignMessageRefs(forkState, forkMessages)
    const mapped = mapForkIds(forkState, parent, parentMessages, forkMessages)
    if (!mapped) return 0

    const parentBlocks = Object.values(parent.prune.messages.blocksById)
    const translatedBlocks = new Map<number, (typeof parentBlocks)[number]>()
    for (const block of parentBlocks) {
        const anchorMessageId = mapped.messages.get(block.anchorMessageId)
        const compressMessageId = mapped.messages.get(block.compressMessageId)
        const directMessageIds = translateIds(block.directMessageIds, mapped.messages)
        const effectiveMessageIds = translateIds(block.effectiveMessageIds, mapped.messages)
        const directToolIds = translateIds(block.directToolIds, mapped.tools)
        const effectiveToolIds = translateIds(block.effectiveToolIds, mapped.tools)
        const compressCallId = block.compressCallId
            ? mapped.tools.get(block.compressCallId)
            : undefined
        if (
            !anchorMessageId ||
            !compressMessageId ||
            !directMessageIds ||
            !effectiveMessageIds ||
            !directToolIds ||
            !effectiveToolIds ||
            (block.compressCallId && !compressCallId)
        ) {
            continue
        }
        translatedBlocks.set(block.blockId, {
            ...block,
            anchorMessageId,
            compressMessageId,
            compressCallId,
            directMessageIds,
            directToolIds,
            effectiveMessageIds,
            effectiveToolIds,
        })
    }

    const activeParentIds = new Set(parent.prune.messages.activeBlockIds)
    if (
        activeParentIds.size === 0 ||
        Array.from(activeParentIds).some((blockId) => !translatedBlocks.has(blockId))
    ) {
        return 0
    }

    const copiedBlockIds = new Set(translatedBlocks.keys())
    for (const block of translatedBlocks.values()) {
        if (
            block.active &&
            [...block.consumedBlockIds, ...block.includedBlockIds].some(
                (blockId) => !copiedBlockIds.has(blockId),
            )
        ) {
            return 0
        }
    }

    const messagesState = createPruneMessagesState()
    for (const block of translatedBlocks.values()) {
        messagesState.blocksById.set(block.blockId, block)
        if (block.active) {
            messagesState.activeBlockIds.add(block.blockId)
            messagesState.activeByAnchorMessageId.set(block.anchorMessageId, block.blockId)
        }
    }
    for (const [parentMessageId, entry] of Object.entries(parent.prune.messages.byMessageId)) {
        const forkMessageId = mapped.messages.get(parentMessageId)
        if (!forkMessageId) continue
        const allBlockIds = entry.allBlockIds.filter((blockId) => copiedBlockIds.has(blockId))
        if (allBlockIds.length === 0) continue
        messagesState.byMessageId.set(forkMessageId, {
            tokenCount: entry.tokenCount,
            allBlockIds,
            activeBlockIds: allBlockIds.filter((blockId) =>
                messagesState.activeBlockIds.has(blockId),
            ),
        })
    }
    messagesState.nextBlockId = Math.max(parent.prune.messages.nextBlockId, ...copiedBlockIds) + 1
    messagesState.nextRunId = parent.prune.messages.nextRunId
    messagesState.membershipsVerified = true
    state.prune.messages = messagesState
    state.messageIds = forkState.messageIds
    // Only inherit frozen outputs whose source calls were verified in the
    // supplied (fork-boundary-limited) history, using the fork's call IDs.
    for (const [callID, output] of Object.entries(parent.stickyTruncations ?? {})) {
        const forkCallID = mapped.tools.get(callID)
        if (forkCallID && typeof output === "string") {
            state.stickyTruncations[forkCallID] = output
        }
    }

    logger.info("fork: restored compression state from parent", {
        blocks: copiedBlockIds.size,
        activeBlocks: messagesState.activeBlockIds.size,
    })
    return copiedBlockIds.size
}

/**
 * Replay a single range-mode compress invocation.
 * Mirrors `createCompressRangeTool.execute` (src/compress/range.ts):
 *   resolveRanges → filterProtectedToolMessages → per-entry block allocation.
 *
 * Returns the number of blocks created.
 */
function rebuildRangeInvocation(
    state: SessionState,
    input: CompressRangeToolArgs,
    searchContext: SearchContext,
    invocation: CompressInvocation,
    protectedTools: string[],
    protectedFilePatterns: string[],
    latestReads: ReadonlySet<string>,
    gcConfig: GCConfig | undefined,
    logger: Logger,
): number {
    // Resolve ALL entries against the pre-invocation state (mirrors range.ts:
    // resolveRanges runs before any block from this call is created).
    const plans = resolveRanges(input, searchContext, state)

    const runId = allocateRunId(state)
    let created = 0

    for (const plan of plans) {
        // [Bug 39] Hard-exclude protected tool messages so they survive in
        // visible context instead of being pruned.
        const filteredSelection = filterProtectedToolMessages(
            plan.selection,
            searchContext,
            protectedTools,
            protectedFilePatterns,
            latestReads,
        )
        if (filteredSelection.messageIds.length === 0) {
            continue
        }

        // Auto-detect consumed blocks: requiredBlockIds (active blocks whose
        // anchor falls in range) + boundary blocks (when start/end is a bN ref).
        const boundaryConsumed = extractBoundaryConsumedBlocks(
            filteredSelection.startReference,
            filteredSelection.endReference,
        )
        const consumedBlockIds = dedupeBlockIds([
            ...filteredSelection.requiredBlockIds,
            ...boundaryConsumed,
        ])

        const blockId = allocateBlockId(state)
        const storedSummary = wrapCompressedSummary(blockId, plan.entry.summary)
        const summaryTokens = countTokens(storedSummary)

        applyCompressionState(
            state,
            {
                topic: plan.entry.topic ?? input.topic ?? "",
                batchTopic: typeof input.topic === "string" ? input.topic : undefined,
                startId: plan.entry.startId,
                endId: plan.entry.endId,
                mode: "range",
                runId,
                compressMessageId: invocation.messageId,
                compressCallId: invocation.callId,
                summaryTokens,
            },
            filteredSelection,
            plan.anchorMessageId,
            blockId,
            storedSummary,
            consumedBlockIds,
            gcConfig,
        )
        created++
    }

    return created
}

/** Mirrors `resolveMessage` (src/compress/message-utils.ts) but skips invalid
 *  entries gracefully instead of throwing. */
function resolveMessageEntry(
    entry: CompressMessageEntry,
    searchContext: SearchContext,
    state: SessionState,
): { selection: SelectionResolution; anchorMessageId: string } | null {
    const normalizedRef = entry.messageId.trim()
    if (normalizedRef.toUpperCase() === "BLOCKED") {
        return null
    }

    const ref = normalizedRef.toLowerCase()
    if (!/^m\d{4,5}$/.test(ref)) {
        return null
    }

    const messageId = state.messageIds.byRef.get(ref)
    if (!messageId) {
        return null
    }
    if (!searchContext.rawMessagesById.has(messageId)) {
        return null
    }

    try {
        const { startReference, endReference } = resolveBoundaryIds(searchContext, state, ref, ref)
        const selection = resolveSelection(searchContext, startReference, endReference)
        return {
            selection,
            anchorMessageId: resolveAnchorMessageId(startReference),
        }
    } catch {
        return null
    }
}

/**
 * Replay a single message-mode compress invocation (historical backward-compat).
 *   per-entry resolve → block allocation with consumedBlockIds = [].
 *
 * Returns the number of blocks created.
 */
function rebuildMessageInvocation(
    state: SessionState,
    input: CompressMessageToolArgs,
    searchContext: SearchContext,
    invocation: CompressInvocation,
    latestReads: ReadonlySet<string>,
    gcConfig: GCConfig | undefined,
): number {
    const runId = allocateRunId(state)
    let created = 0

    for (const entry of input.content) {
        const resolved = resolveMessageEntry(entry, searchContext, state)
        if (!resolved || resolved.selection.messageIds.some((id) => latestReads.has(id))) {
            continue
        }

        const blockId = allocateBlockId(state)
        const storedSummary = wrapCompressedSummary(blockId, entry.summary)
        const summaryTokens = countTokens(storedSummary)

        applyCompressionState(
            state,
            {
                topic: entry.topic,
                batchTopic: typeof input.topic === "string" ? input.topic : undefined,
                startId: entry.messageId,
                endId: entry.messageId,
                mode: "message",
                runId,
                compressMessageId: invocation.messageId,
                compressCallId: invocation.callId,
                summaryTokens,
            },
            resolved.selection,
            resolved.anchorMessageId,
            blockId,
            storedSummary,
            [],
            gcConfig,
        )
        created++
    }

    return created
}

/**
 * Reconstruct compression state by replaying historical `compress` tool
 * invocations from message history. Called when no persisted state exists
 * (fork scenario).
 *
 * @returns number of compression blocks reconstructed.
 */
export function rebuildCompressionState(
    state: SessionState,
    messages: WithParts[],
    config: PluginConfig,
    logger: Logger,
): number {
    // Reconstruct historical selections independently of today's UI pins.
    messages = messages.map((message) =>
        message.pinned ? { ...message, pinned: undefined } : message,
    )
    const invocations = collectCompressInvocations(messages)
    if (invocations.length === 0) {
        assignMessageRefs(state, messages)
        return 0
    }

    // Capture reliable aliases before allocating any locally. Legacy tool
    // inputs used a transcript without host inputs; reserve that epoch first,
    // then append host aliases without shifting historical references.
    const existingRefs = new Map(state.messageIds.byRef)
    const hasHostInputs = messages.some(isHostInput)
    const legacyMessages = messages.filter((message) => !isHostInput(message))
    assignMessageRefs(state, legacyMessages)
    assignMessageRefs(state, messages)

    const protectedTools = config.compress.protectedTools
    const protectedFilePatterns = config.protectedFilePatterns
    const gcConfig = config.gc

    let rebuilt = 0

    for (const invocation of invocations) {
        if (invocation.hostInputRefs && hasHostInputs) {
            const content = (invocation.input as { content?: unknown }).content
            const hasReliableRefs =
                existingRefs.size > 0 &&
                Array.isArray(content) &&
                content.every((entry) => {
                    const refs = isRangeInput(invocation.input)
                        ? [entry?.startId, entry?.endId]
                        : [entry?.messageId]
                    return refs.every(
                        (ref) =>
                            typeof ref === "string" &&
                            (parseMessageRef(ref) === null ||
                                existingRefs.has(ref.trim().toLowerCase())),
                    )
                })
            if (!hasReliableRefs) {
                logger.warn("rebuild: host-input aliases unavailable, stopping history replay")
                break
            }
        }
        // Old invocations must not accidentally prune a host input that was
        // absent from their original ref/selection view.
        const history = invocation.hostInputRefs ? messages : legacyMessages
        const searchContext = buildSearchContext(state, history)
        const protectedIds = new Set(
            config.protectedLatestReadPatterns?.length
                ? findProtectedLatestReadMessages(
                      history.slice(
                          0,
                          history.findIndex((message) => message.info.id === invocation.messageId) +
                              1,
                      ),
                      config.protectedLatestReadPatterns,
                      state,
                  )
                : [],
        )
        for (const ref of invocation.excludedPinnedRefs) {
            const id = state.messageIds.byRef.get(ref)
            if (id) protectedIds.add(id)
        }

        try {
            if (isRangeInput(invocation.input)) {
                rebuilt += rebuildRangeInvocation(
                    state,
                    invocation.input as CompressRangeToolArgs,
                    searchContext,
                    invocation,
                    protectedTools,
                    protectedFilePatterns,
                    protectedIds,
                    gcConfig,
                    logger,
                )
            } else {
                rebuilt += rebuildMessageInvocation(
                    state,
                    invocation.input as CompressMessageToolArgs,
                    searchContext,
                    invocation,
                    protectedIds,
                    gcConfig,
                )
            }
        } catch (err: any) {
            logger.warn("rebuild: failed to replay compress invocation, skipping", {
                error: err instanceof Error ? err.message : String(err),
            })
        }
    }

    if (rebuilt > 0) {
        logger.info(`rebuild: reconstructed ${rebuilt} compression block(s) from history`)
    }

    return rebuilt
}
