import { createHash } from "node:crypto"
import { createReadStream, createWriteStream } from "node:fs"
import { readFile, writeFile } from "node:fs/promises"
import { createInterface } from "node:readline"
import { pipeline } from "node:stream/promises"
import { packMembership, unpackMembership, type PackedMembership } from "./membership-codec"
import { encodePages, fitsInline, PageReader } from "./native-pages"
import type { PersistedSessionState } from "./persistence"

export type RecoverySnapshot = string | PersistedSessionState

interface Backup {
    sessionId: string
    storageDir?: string
    before: RecoverySnapshot
    after: PersistedSessionState
}

// Keep existing backups readable and small backups in their original JSON format.
// Each payload line of the paged variant is independently parseable, even when
// the expanded before/after pair cannot be represented by a single JS string.
const HEADER = '{"acpRecoveryFormat":1,"pages":['

export async function writeForkBackup(path: string, backup: Backup): Promise<void> {
    const options = { mode: 0o600, flag: "wx" }
    if (typeof backup.before === "string" && fitsInline(backup)) {
        await writeFile(path, JSON.stringify(backup, null, 2), options)
        return
    }
    function* lines() {
        const before =
            typeof backup.before === "string" ? backup.before : packMembership(backup.before)
        const hash = createHash("sha256")
        yield HEADER + "\n"
        let separator = ""
        for (const page of encodePages({
            ...backup,
            before,
            after: packMembership(backup.after),
        })) {
            hash.update(page)
            yield separator + page + "\n"
            separator = ","
        }
        yield `],"sha256":"${hash.digest("hex")}"}\n`
    }
    await pipeline(lines(), createWriteStream(path, { flags: options.flag, mode: options.mode }))
}

export async function readForkBackup(path: string): Promise<Backup> {
    const stream = createReadStream(path, { encoding: "utf8" })
    const lines = createInterface({ input: stream, crlfDelay: Infinity })
    try {
        const iterator = lines[Symbol.asyncIterator]()
        if ((await iterator.next()).value !== HEADER)
            return JSON.parse(await readFile(path, "utf8"))
        const reader = new PageReader()
        const hash = createHash("sha256")
        let verified = false
        for await (const line of iterator) {
            if (verified) throw new Error("Unexpected data after ACP recovery backup")
            if (line.startsWith("],")) {
                if (line !== `],"sha256":"${hash.digest("hex")}"}`) {
                    throw new Error("Invalid ACP recovery backup checksum")
                }
                verified = true
            } else {
                const page = line.startsWith(",") ? line.slice(1) : line
                hash.update(page)
                reader.read(page)
            }
        }
        if (!verified) throw new Error("Incomplete ACP recovery backup")
        const packed = reader.finish() as {
            sessionId: string
            storageDir?: string
            before: string | PackedMembership
            after: PackedMembership
        }
        return {
            ...packed,
            before:
                typeof packed.before === "string" ? packed.before : unpackMembership(packed.before),
            after: unpackMembership(packed.after),
        }
    } finally {
        lines.close()
        stream.destroy()
    }
}
