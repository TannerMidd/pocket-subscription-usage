/**
 * Claude Code's usage, with a fake `claude` and an empty home folder: no real sign-in is read, and no service is asked.
 * Run it from the drop-in folder of Pi Pocket, where the packages are: `node --test subscription-usage.test.ts`.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";

const root = mkdtempSync(join(tmpdir(), "subscription-usage-"));
const bin = join(root, "bin");
const starts = join(root, "starts");
const answer = join(root, "answer.json");

mkdirSync(bin);
// It notes each start, then answers the usage question with what the test put in the file.
writeFileSync(
    join(bin, "claude"),
    `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(starts)}, (process.env.ANTHROPIC_API_KEY ?? "plan") + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const { request_id, request } = JSON.parse(line);
    if (request.subtype !== "get_usage") process.exit(1);
    console.log("not JSON");
    console.log(JSON.stringify({ type: "system", subtype: "init" }));
    console.log(JSON.stringify({
        type: "control_response",
        response: { request_id, ...JSON.parse(fs.readFileSync(${JSON.stringify(answer)}, "utf8")) },
    }));
});
`,
    { mode: 0o755 },
);
process.env.HOME = root;
process.env.PATH = bin;
process.env.ANTHROPIC_API_KEY = "must-not-reach-claude";
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
globalThis.fetch = () => Promise.reject(new Error("no network in this test"));

const { default: createSubscriptionUsage } = await import("./subscription-usage.ts");

const SIGNED_IN = {
    subtype: "success",
    response: {
        rate_limits_available: true,
        subscription_type: "max",
        rate_limits: {
            limits: [
                { kind: "session", percent: 12, resets_at: "2030-01-01T05:00:00Z" },
                { kind: "weekly_all", percent: 80, severity: "warning", is_active: true },
            ],
            extra_usage: { is_enabled: false },
        },
    },
};

type Handler = (request: object) => Promise<any>;

const cleanups: (() => unknown)[] = [];

/** The module on a stand-in for Pi Pocket, and its routes. */
function load() {
    const routes = new Map<string, Handler>();
    const add = (_method: string, path: string, handler: Handler) => routes.set(path, handler);

    createSubscriptionUsage(undefined, {
        route: add,
        conversationRoute: add,
        command: () => {},
        client: () => {},
        onDispose: (run: () => unknown) => cleanups.push(run),
    } as never);

    return {
        usage: (query = "") => routes.get("usage")!({ query: new URLSearchParams(query) }),
        quota: (provider: string) =>
            routes.get("quota/:source")!({
                conversation: { model: { provider, id: "opus" } },
                query: new URLSearchParams(),
            }),
    };
}

const says = (value: object) => writeFileSync(answer, JSON.stringify(value));
const started = () => (existsSync(starts) ? readFileSync(starts, "utf8").trim().split("\n") : []);
const card = (data: any) => data.reports.find((each: any) => each.id === "claude-code");

beforeEach(() => {
    rmSync(starts, { force: true });
    says(SIGNED_IN);
});

after(async () => {
    await Promise.all(cleanups.map((run) => run()));
    rmSync(root, { recursive: true, force: true });
});

test("a claude-code session's quota comes from Claude Code, on the plan, asked once", async () => {
    const { quota } = load();
    const { label, report } = await quota("claude-code");

    assert.equal(label, "Claude Code");
    assert.deepEqual(report.limits, [
        {
            label: "5-hour session",
            percent: 12,
            resetsAt: "2030-01-01T05:00:00.000Z",
            level: "ok",
            binding: false,
        },
        { label: "Week, all models", percent: 80, level: "warning", binding: true },
    ]);
    assert.deepEqual(report.notes, [
        "Max plan, from Claude Code's sign-in.",
        "Extra usage is off.",
    ]);

    await quota("claude-code");
    // Once, and without the API key that would replace the plan.
    assert.deepEqual(started(), ["plan"]);
});

test("Claude Code is not started for the badge, nor for another provider's session", async () => {
    const { usage, quota } = load();

    assert.equal(card(await usage("background=1")), undefined);
    await quota("anthropic");
    assert.deepEqual(started(), []);

    assert.equal(card(await usage()).ok, true);
    assert.equal(started().length, 1);
    // What the page just read counts for the badge too.
    assert.equal(card(await usage("background=1")).ok, true);
    assert.equal(started().length, 1);
});

test("Claude Code comes first when it answers, and after the plans that did when it does not", async (t) => {
    process.env.DEEPSEEK_API_KEY = "sk-fake";
    t.after(() => delete process.env.DEEPSEEK_API_KEY);
    t.mock.method(globalThis, "fetch", async () =>
        Response.json({ balance_infos: [{ currency: "USD", total_balance: "5" }] }),
    );
    const order = async () =>
        (await load().usage()).reports
            .map((each: any) => each.id)
            .filter((id: string) => id === "claude-code" || id === "deepseek");

    assert.deepEqual(await order(), ["claude-code", "deepseek"]);

    says({ subtype: "error" });
    assert.deepEqual(await order(), ["deepseek", "claude-code"]);
});

test("Claude Code is asked again after 5 minutes, or for a refresh after 10 seconds", async (t) => {
    const minute = 60_000;

    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const { usage } = load();
    const { at } = await usage();

    t.mock.timers.tick(4 * minute);
    // The other plans were read again, and the page tells the time of the oldest numbers.
    assert.equal((await usage()).at, at);
    assert.equal(started().length, 1);

    await usage("fresh=1");
    assert.equal(started().length, 2);
    t.mock.timers.tick(5_000);
    await usage("fresh=1");
    assert.equal(started().length, 2);

    t.mock.timers.tick(5 * minute);
    assert.equal(card(await usage("background=1")), undefined);
    await usage();
    assert.equal(started().length, 3);
});

test("without Claude Code there is no card", async (t) => {
    process.env.PATH = join(root, "nothing-here");
    t.after(() => (process.env.PATH = bin));

    assert.equal(card(await load().usage()), undefined);
});

test("without a plan in Claude Code there is no card", async () => {
    says({ subtype: "success", response: { rate_limits_available: false, rate_limits: null } });

    assert.equal(card(await load().usage()), undefined);
});

test("a Claude Code that cannot tell its usage says so on its card", async () => {
    says({ subtype: "error", error: "Unsupported control request subtype: get_usage" });
    assert.match(card(await load().usage()).error, /update/i);

    says({ subtype: "success", response: { rate_limits_available: true, rate_limits: null } });
    assert.match(card(await load().usage()).error, /try again later/);
});
