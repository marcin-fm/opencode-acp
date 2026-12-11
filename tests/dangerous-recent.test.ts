import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { getConfig } from "../src/config"
import { countMessageCharacters, estimateAllMessageTokensFast } from "../src/context-usage"
import { Logger } from "../src/logger"
import { assignMessageRefs } from "../src/message-ids"
import { prune } from "../src/messages/prune"
import { PromptStore } from "../src/prompts/store"
import { createSessionState, ensureSessionInitialized } from "../src/state"
import { configureNativeStateStorage } from "../src/state/persistence"
import { fetchV2SessionMessages, fromV2SessionMessages } from "../src/v2/messages"
import { rebuildCompressionState } from "../src/state/rebuild"
import { createCompressRangeTool } from "../src/compress/range"
import { prepareExecutableRangePlans } from "../src/compress/range-utils"
import { buildSearchContext } from "../src/compress/search"
import { clearSmartPlanSession } from "../src/compress/smart-plan"
import type { CompressRangeToolArgs, ToolFactoryContext } from "../src/compress/types"

function assistant(id: string, text = id.repeat(40).slice(0, 40)) {
    return { id, type: "assistant", content: [{ type: "text", text }] }
}

async function fixture(
    t: TestContext,
    history: any[] = [assistant("old"), assistant("recent-a"), assistant("recent-b")],
) {
    const sandbox = await mkdtemp(join(tmpdir(), "acp-dangerous-recent-"))
    const keys = ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "OPENCODE_CONFIG_DIR"] as const
    const previous = keys.map((key) => process.env[key])
    for (const key of keys) process.env[key] = sandbox
    const storage = new Map<string, unknown>()
    configureNativeStateStorage({
        get: async (key) => structuredClone(storage.get(key)),
        set: async (key, value) => {
            storage.set(key, structuredClone(value))
        },
    })
    const sessionID = "dangerous-recent"
    t.after(async () => {
        clearSmartPlanSession(sessionID)
        configureNativeStateStorage(undefined)
        keys.forEach((key, index) => {
            if (previous[index] === undefined) delete process.env[key]
            else process.env[key] = previous[index]
        })
        await rm(sandbox, { recursive: true, force: true })
    })
    const logger = new Logger(false, "silent")
    const config = getConfig({ directory: sandbox })
    config.compress.images.enabled = false
    config.qualityGate.enabled = false
    config.compress.smartPlanRequired = false
    config.compress.minCompressRange = 0
    config.compress.lastSegmentSoftBlock = true
    config.compress.preserveLastUserMessage = true
    config.compress.preserveRecentMessages = 2
    config.compress.preserveRecentTokens = 0
    config.compress.protectedTools = []
    config.protectedFilePatterns = []
    const pins: Array<{ id: string; role: string; sessionID?: string }> = []
    const client = {
        session: {
            context: async () => history,
            get: async () => ({
                id: sessionID,
                metadata: { openchamber: { context_obligatory_messages: pins } },
            }),
            synthetic: async () => {},
        },
    }
    const state = createSessionState()
    const messages = fromV2SessionMessages(history, sessionID)
    await ensureSessionInitialized(client, state, sessionID, logger, messages, config)
    assignMessageRefs(state, messages)
    const search = buildSearchContext(state, messages)
    const ref = (id: string) => state.messageIds.byRawId.get(id)!
    const entry = (start: string, end = start) => ({
        startId: ref(start),
        endId: ref(end),
        summary: "Recent investigation completed.",
    })
    const plan = (args: CompressRangeToolArgs) =>
        prepareExecutableRangePlans(args, search, state, config, logger)
    const tool = () =>
        createCompressRangeTool({
            client,
            registry: { get: () => state },
            logger,
            config,
            prompts: new PromptStore(logger, sandbox),
            assertPermission: async () => {},
        } as unknown as ToolFactoryContext)
    const toolContext = { sessionID, messageID: "current", id: "compress-call" }
    return {
        config,
        state,
        messages,
        entry,
        plan,
        tool,
        toolContext,
        storage,
        logger,
        client,
        pins,
    }
}

test("OpenChamber pins protect originals, follow pin changes and preserve historical selection", async (t) => {
    const current = { id: "current", type: "assistant", content: [] as unknown[] }
    const history = [
        { id: "prompt", type: "user", text: "Investigate the failure." },
        assistant("folded", "ORIGINAL_FOLDED_PAYLOAD"),
        { id: "pinned", type: "user", text: "ORIGINAL_PINNED_PAYLOAD" },
        assistant("tail"),
        { id: "followup", type: "user", text: "Continue the investigation." },
        current,
    ]
    const f = await fixture(t, history)
    const { sessionID } = f.toolContext
    const input = {
        topic: "Earlier work",
        content: [f.entry("folded", "tail")],
        dangerous: true,
    }
    f.pins.push(
        { id: "pinned", role: "user", sessionID },
        { id: "folded", role: "assistant", sessionID: "other-session" },
        { id: "tail", role: "user", sessionID },
    )
    const result = await f.tool().execute(input as never, f.toolContext as never)
    assert.deepEqual(result.metadata?.acpExcludedPinnedRefs, [f.entry("pinned").startId])
    assert.match(result.content as string, /1 requested message\(s\) were NOT compressed/)
    const block = [...f.state.prune.messages.blocksById.values()][0]!
    assert.deepEqual(block.directMessageIds, ["folded", "tail"])

    current.content.push({
        type: "tool",
        id: f.toolContext.id,
        name: "acp_compress",
        state: { status: "completed", input, content: result.content, metadata: result.metadata },
    })
    const project = async () => {
        const messages = await fetchV2SessionMessages(f.client, sessionID, undefined, f.logger)
        prune(f.state, f.logger, f.config, messages)
        return messages.map((message) => message.info.id)
    }
    assert.ok(!(await project()).includes("folded"))
    f.pins.splice(0, f.pins.length, { id: "folded", role: "assistant", sessionID })
    assert.ok((await project()).includes("folded"))
    assert.ok(block.active)
    assert.deepEqual(block.directMessageIds, ["folded", "tail"])

    const replay = createSessionState()
    const raw = await fetchV2SessionMessages(f.client, sessionID, undefined, f.logger)
    assert.equal(rebuildCompressionState(replay, raw, f.config, f.logger), 1)
    const rebuiltBlock = [...replay.prune.messages.blocksById.values()][0]!
    assert.deepEqual(rebuiltBlock.directMessageIds, block.directMessageIds)

    f.pins.length = 0
    assert.ok(!(await project()).includes("folded"))
    assert.ok((await project()).includes("pinned"))
})

for (const mode of ["messages", "tokens"] as const) {
    test(`dangerous bypasses only explicitly opted-in recent ${mode} protection, including batches`, async (t) => {
        const f = await fixture(t)
        f.config.compress.preserveRecentMessages = mode === "messages" ? 2 : 0
        f.config.compress.preserveRecentTokens = mode === "tokens" ? 20 : 0
        const content = [f.entry("old", "recent-a"), f.entry("recent-b")]
        for (const dangerous of [undefined, false, true]) {
            const args = {
                topic: "Recent work",
                content,
                ...(dangerous === undefined ? {} : { dangerous }),
            }
            const result = f.plan(args)
            assert.deepEqual(
                result.plans.map((plan) => plan.selection.messageIds),
                dangerous === true ? [["old", "recent-a"], ["recent-b"]] : [["old"]],
            )
            assert.equal(result.totalChars, dangerous === true ? 120 : 40)
            const selected = result.plans.flatMap((plan) => [...plan.selection.messageTokenById])
            assert.deepEqual(
                selected,
                (dangerous === true ? ["old", "recent-a", "recent-b"] : ["old"]).map((id) => [
                    id,
                    10,
                ]),
            )
            if (dangerous !== true) {
                assert.throws(
                    () => f.plan({ ...args, content: [f.entry("recent-a", "recent-b")] }),
                    /All selected messages were filtered out/,
                )
            }
        }
    })
}

test("dangerous retains wildcard tool, V2 file path and last real user protection", async (t) => {
    const f = await fixture(t, [
        assistant("old"),
        {
            id: "protected-tool",
            type: "assistant",
            content: [
                { type: "tool", id: "lookup", name: "memory_lookup", input: {}, result: "secret" },
            ],
        },
        {
            id: "protected-file",
            type: "assistant",
            content: [
                {
                    type: "tool",
                    id: "read",
                    name: "read",
                    input: { path: "docs/AGENTS.md" },
                    result: "rules",
                },
            ],
        },
        { id: "human", type: "user", text: "Keep this real user request visible." },
        { id: "host", type: "synthetic", text: "Delivered worker report." },
        assistant("recent"),
    ])
    f.config.compress.protectedTools = ["memory_*"]
    f.config.protectedFilePatterns = ["**/AGENTS.md"]
    f.config.compress.preserveRecentMessages = 20
    const result = f.plan({ topic: "Mixed", content: [f.entry("old", "recent")], dangerous: true })
    const selection = result.plans[0]!.selection
    assert.deepEqual(selection.messageIds, ["old", "host", "recent"])
    assert.deepEqual(selection.toolIds, [])
    const remaining = f.messages.filter((message) => selection.messageIds.includes(message.info.id))
    assert.deepEqual(
        [...selection.messageTokenById],
        remaining.map((message) => [message.info.id, estimateAllMessageTokensFast(message)]),
    )
    assert.equal(
        result.totalChars,
        remaining.reduce((sum, message) => sum + countMessageCharacters(message), 0),
    )
    f.config.compress.minCompressRange = result.totalChars + 1
    assert.throws(
        () => f.plan({ topic: "Mixed", content: [f.entry("old", "recent")], dangerous: true }),
        /Range too small/,
    )
})

test("dangerous does not change ranges when recent protection is disabled", async (t) => {
    const f = await fixture(t)
    for (const softBlock of [true, false]) {
        f.config.compress.lastSegmentSoftBlock = softBlock
        f.config.compress.preserveRecentMessages = softBlock ? 0 : 20
        f.config.compress.preserveRecentTokens = softBlock ? 0 : 1000
        const args = { topic: "Unprotected", content: [f.entry("old", "recent-b")] }
        const baseline = f.plan(args)
        assert.deepEqual(baseline.plans[0]!.selection.messageIds, ["old", "recent-a", "recent-b"])
        for (const dangerous of [false, true])
            assert.deepEqual(f.plan({ ...args, dangerous }), baseline)
    }
})

test("latest-read protection keeps complete copies across partial and failed rereads", async (t) => {
    const path = "/docs/policies.md"
    const read = (
        id: string,
        lines: string,
        footer: string,
        status: "completed" | "error" = "completed",
        filePath = path,
    ) => ({
        id,
        type: "assistant",
        content: [
            {
                type: "tool",
                id: `${id}-call`,
                name: "read",
                state: {
                    status,
                    input: { filePath },
                    content: `<path>${filePath}</path>\n<type>file</type>\n<content>\n${lines}\n\n(${footer})\n</content>`,
                },
            },
        ],
    })
    const eof = "End of file - total 2 lines"
    const partial = "Showing lines 1-1 of 2. Use offset=2 to continue."
    const f = await fixture(t, [
        read("old", "1: First\n2: Second", eof),
        read("chunk-start", "1: New first", partial),
        read("chunk-end", "2: New second", eof),
        read("incomplete", "1: Latest first", partial),
        read("failed", "1: Failed first\n2: Failed second", eof, "error"),
        read("other-file", "1: Other rules\n2: More rules", eof, "completed", "/other/policies.md"),
        assistant("tail"),
    ])
    f.config.protectedLatestReadPatterns = ["**/policies.md"]
    const args = { topic: "Policy reads", content: [f.entry("old", "tail")], dangerous: true }
    assert.deepEqual(f.plan(args).plans[0]!.selection.messageIds, [
        "old",
        "incomplete",
        "failed",
        "tail",
    ])

    f.config.protectedFilePatterns = [path]
    assert.deepEqual(f.plan(args).plans[0]!.selection.messageIds, ["tail"])
})

test("latest-read protection recognizes native OpenCode file pages", async (t) => {
    const filePath = "/docs/policies.md"
    const read = (id: string, content: string, path = filePath) => ({
        id,
        type: "assistant",
        content: [
            {
                type: "tool",
                id: `${id}-call`,
                name: "read",
                state: { status: "completed", input: { path }, content },
            },
        ],
    })
    const f = await fixture(t, [
        read("old-native", `Read file ${filePath}, lines 1-2\n1: First\n2: Second`),
        read(
            "native-start",
            `Read file ${filePath}, lines 1-1\n1: New first\n[Output truncated. Continue reading with offset: 2]`,
        ),
        read("native-end", `Read file ${filePath}, lines 2-2\n2: `),
        read(
            "partial-native",
            `Read file ${filePath}, lines 1-1\n1: Later first\n[Output truncated. Continue reading with offset: 2]`,
        ),
        read("clipped-native", `Read file ${filePath}, lines 1-2\n1: Missing the rest`),
        read(
            "oversized-native",
            `Read file ${filePath}, line 1\n1: [line 1 is oversized]\nshort excerpt`,
        ),
        read(
            "past-end",
            `Read file ${filePath}, lines 2-2 (offset 5 is past the end; the file has 2 lines)\n2: Tail`,
        ),
        read("empty-native", "Read file /other/policies.md, 0 lines", "/other/policies.md"),
        assistant("tail"),
    ])
    f.config.protectedLatestReadPatterns = ["**/policies.md"]
    const args = {
        topic: "Policy reads",
        content: [f.entry("old-native", "tail")],
        dangerous: true,
    }
    assert.deepEqual(f.plan(args).plans[0]!.selection.messageIds, [
        "old-native",
        "partial-native",
        "clipped-native",
        "oversized-native",
        "past-end",
        "tail",
    ])
})

for (const dangerous of [undefined, false, true]) {
    test(`compress tool ${String(dangerous)} ${dangerous ? "folds" : "preserves"} a recent message`, async (t) => {
        const f = await fixture(t, [
            { id: "prompt", type: "user", text: "Investigate the failure." },
            assistant("old"),
            assistant("recent", "ORIGINAL_RECENT_PAYLOAD ".repeat(100)),
            { id: "current", type: "assistant", content: [] },
        ])
        const args = {
            topic: "Recent work",
            content: [f.entry("recent")],
            ...(dangerous === undefined ? {} : { dangerous }),
        }
        const before = structuredClone(f.state.prune)
        const execute = () => f.tool().execute(args as never, f.toolContext as never)
        if (dangerous === true) {
            const result = await execute()
            assert.match(JSON.stringify(result), /Compressed 1 messages/)
            const block = [...f.state.prune.messages.blocksById.values()][0]!
            assert.deepEqual(block.directMessageIds, ["recent"])
            assert.deepEqual(block.effectiveMessageIds, ["recent"])
            assert.equal(block.active, true)
            assert.ok(f.storage.size > 0)
        } else {
            await assert.rejects(execute, /All selected messages were filtered out/)
            assert.deepEqual(f.state.prune, before)
            assert.equal(f.storage.size, 0)
        }
        prune(f.state, f.logger, f.config, f.messages)
        assert.equal(
            f.messages.some((message) => message.info.id === "recent"),
            dangerous !== true,
        )
        assert.equal(
            JSON.stringify(f.messages).includes("ORIGINAL_RECENT_PAYLOAD"),
            dangerous !== true,
        )
    })
}

test("dangerous still runs the pre-commit quality gate", async (t) => {
    const f = await fixture(t, [
        assistant("recent", "Important evidence and decisions. ".repeat(300)),
    ])
    f.config.qualityGate.enabled = true
    const before = structuredClone(f.state.prune)
    await assert.rejects(
        () =>
            f.tool().execute(
                {
                    topic: "Recent work",
                    content: [{ ...f.entry("recent"), summary: "x" }],
                    dangerous: true,
                } as never,
                f.toolContext as never,
            ),
        /COMPRESSION REJECTED — QUALITY GATE FAILURE/,
    )
    assert.deepEqual(f.state.prune, before)
    assert.equal(f.state.qualityGateRetryPending, true)
    assert.equal(f.storage.size, 0)
})

test("dangerous cannot bypass the required smart plan or mutate compression state on rejection", async (t) => {
    const f = await fixture(t)
    f.config.compress.smartPlanRequired = true
    clearSmartPlanSession(f.toolContext.sessionID)
    const before = structuredClone({ prune: f.state.prune, stats: f.state.stats })
    await assert.rejects(
        () =>
            f.tool().execute(
                {
                    topic: "Recent work",
                    content: [f.entry("recent-b")],
                    dangerous: true,
                } as never,
                f.toolContext as never,
            ),
        /No smart compression plan is armed/,
    )
    assert.deepEqual({ prune: f.state.prune, stats: f.state.stats }, before)
    assert.equal(f.storage.size, 0)
})
