import { getFilePathsFromParameters, matchesGlob } from "../protected-patterns"
import type { SessionState, WithParts } from "../state/types"

interface ReadCoverage {
    end: number
    messageIds: Set<string>
}

/**
 * Select the newest complete OpenCode file read per path. Numbered output and
 * the final footer distinguish a complete file from a successful partial read.
 */
export function findProtectedLatestReadMessages(
    messages: readonly WithParts[],
    patterns: readonly string[] | undefined,
    state?: SessionState,
): ReadonlySet<string> {
    const protectedIds = new Set<string>()
    if (!patterns?.length) return protectedIds

    const pending = new Map<string, ReadCoverage>()
    const complete = new Map<string, Set<string>>()
    for (const message of messages) {
        const id = message.info.id
        if (state?.prune.messages.byMessageId.get(id)?.activeBlockIds.length) continue

        for (const part of message.parts) {
            if (
                part.type !== "tool" ||
                part.tool !== "read" ||
                part.state?.status !== "completed"
            ) {
                continue
            }
            const [inputPath] = getFilePathsFromParameters(part.tool, part.state.input)
            const output = part.state.output
            if (!inputPath || typeof output !== "string") continue

            const header =
                /^<path>([^\r\n]+)<\/path>\r?\n<type>file<\/type>\r?\n<content>\r?\n/.exec(output)
            if (!header) continue
            const path = header[1].replaceAll("\\", "/")
            if (
                !patterns.some(
                    (pattern) => matchesGlob(path, pattern) || matchesGlob(inputPath, pattern),
                )
            ) {
                continue
            }

            const footer =
                /\r?\n\((End of file - total (\d+) lines?|Showing lines [^\r\n]+|Output capped at [^\r\n]+)\)\r?\n<\/content>\s*$/.exec(
                    output,
                )
            if (!footer) continue
            const body = output.slice(header[0].length, footer.index).trimEnd()
            const lines = body ? body.split(/\r?\n/) : []
            const start = Number(/^(\d+):/.exec(lines[0] ?? "")?.[1] ?? (lines.length ? NaN : 1))
            const end = start + lines.length - 1
            if (
                !Number.isSafeInteger(start) ||
                start < 1 ||
                lines.some((line, index) => !line.startsWith(`${start + index}:`))
            ) {
                continue
            }
            const total = footer[2] === undefined ? undefined : Number(footer[2])
            if (total !== undefined && end !== total) continue

            // A fresh read from line one starts a new copy. Later chunks may
            // overlap it, but a gap cannot replace the last complete copy.
            const coverage =
                start === 1 ? { end: 0, messageIds: new Set<string>() } : pending.get(path)
            if (!coverage || start > coverage.end + 1 || end < coverage.end) continue
            coverage.end = end
            coverage.messageIds.add(id)
            if (total !== undefined) {
                complete.set(path, coverage.messageIds)
                pending.delete(path)
            } else {
                pending.set(path, coverage)
            }
        }
    }

    for (const ids of complete.values()) {
        for (const id of ids) protectedIds.add(id)
    }
    return protectedIds
}
