import type { PersistedSessionState } from "./persistence"
import type { CompressionBlock, PrunedMessageEntry } from "./types"

// Runs are (first dictionary index, count) pairs, in the original order.
// Direct and effective membership are both authoritative: neither is inferred
// from the other or from the current block graph.
const memberFields = [
    "directMessageIds",
    "effectiveMessageIds",
    "directToolIds",
    "effectiveToolIds",
] as const
type MemberField = (typeof memberFields)[number]
type PackedBlock = Omit<CompressionBlock, MemberField> & Record<MemberField, number[]>
type PackedMessage = Omit<PrunedMessageEntry, "allBlockIds"> & { allBlockIds: number }

export interface PackedMembership {
    messageIds: string[]
    toolIds: string[]
    blockLists: number[][]
    blocks: Record<string, PackedBlock>
    messages: Record<string, PackedMessage>
    // All other fields, including aliases, summaries, stats and sticky outputs,
    // retain their existing JSON representation.
    state: PersistedSessionState
}

class Dictionary {
    readonly ids: string[] = []
    private readonly indexes = new Map<string, number>()

    pack(ids: string[]): number[] {
        const runs: number[] = []
        for (const id of ids) {
            let index = this.indexes.get(id)
            if (index === undefined) {
                index = this.ids.length
                this.ids.push(id)
                this.indexes.set(id, index)
            }
            const end = runs.length
            if (end && index === runs[end - 2] + runs[end - 1]) runs[end - 1]++
            else runs.push(index, 1)
        }
        return runs
    }
}

export function packMembership(state: PersistedSessionState): PackedMembership {
    const graph = state.prune.messages
    const messageIds = new Dictionary()
    const toolIds = new Dictionary()
    const blocks: Record<string, PackedBlock> = Object.create(null)
    for (const [key, block] of Object.entries(graph?.blocksById ?? {})) {
        blocks[key] = {
            ...block,
            directMessageIds: messageIds.pack(block.directMessageIds),
            effectiveMessageIds: messageIds.pack(block.effectiveMessageIds),
            directToolIds: toolIds.pack(block.directToolIds),
            effectiveToolIds: toolIds.pack(block.effectiveToolIds),
        }
    }
    const messages: Record<string, PackedMessage> = Object.create(null)
    const blockLists: number[][] = []
    const listIndexes = new Map<string, number>()
    for (const [key, entry] of Object.entries(graph?.byMessageId ?? {})) {
        // Valid block IDs are integers, so a comma-separated key is unambiguous.
        const signature = entry.allBlockIds.join(",")
        let index = listIndexes.get(signature)
        if (index === undefined) {
            index = blockLists.length
            blockLists.push(entry.allBlockIds)
            listIndexes.set(signature, index)
        }
        messages[key] = { ...entry, allBlockIds: index }
    }
    return {
        messageIds: messageIds.ids,
        toolIds: toolIds.ids,
        blockLists,
        blocks,
        messages,
        state: {
            ...state,
            prune: graph
                ? { ...state.prune, messages: { ...graph, blocksById: {}, byMessageId: {} } }
                : state.prune,
        },
    }
}

function unpackRuns(dictionary: string[], runs: number[]): string[] {
    if (!Array.isArray(runs) || runs.length % 2) throw new Error("Invalid ACP membership runs")
    const ids: string[] = []
    for (let i = 0; i < runs.length; i += 2) {
        const start = runs[i]
        const count = runs[i + 1]
        if (
            !Number.isSafeInteger(start) ||
            !Number.isSafeInteger(count) ||
            start < 0 ||
            count < 1 ||
            start + count > dictionary.length
        ) {
            throw new Error("Invalid ACP membership reference")
        }
        for (let j = start; j < start + count; j++) ids.push(dictionary[j])
    }
    return ids
}

export function unpackMembership(packed: PackedMembership): PersistedSessionState {
    const { state, messageIds, toolIds, blockLists } = packed
    const graph = state.prune.messages
    if (!graph) return state
    const blocks: Record<string, CompressionBlock> = Object.create(null)
    for (const [key, block] of Object.entries(packed.blocks)) {
        blocks[key] = {
            ...block,
            directMessageIds: unpackRuns(messageIds, block.directMessageIds),
            effectiveMessageIds: unpackRuns(messageIds, block.effectiveMessageIds),
            directToolIds: unpackRuns(toolIds, block.directToolIds),
            effectiveToolIds: unpackRuns(toolIds, block.effectiveToolIds),
        }
    }
    const messages: Record<string, PrunedMessageEntry> = Object.create(null)
    for (const [key, entry] of Object.entries(packed.messages)) {
        const ids = blockLists[entry.allBlockIds]
        if (!Array.isArray(ids)) throw new Error("Invalid ACP block list reference")
        messages[key] = { ...entry, allBlockIds: ids.slice() }
    }
    return {
        ...state,
        prune: {
            ...state.prune,
            messages: { ...graph, blocksById: { ...blocks }, byMessageId: { ...messages } },
        },
    }
}
