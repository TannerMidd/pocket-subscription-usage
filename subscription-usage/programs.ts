/**
 * The command-line programs that tell a plan's usage themselves: Codex and Claude Code. Each reads and renews its own
 * sign-in, so no token passes through here. A program is started for one question, and stopped.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";

/** Words this module wrote itself, safe to show. Anything else that goes wrong is told in fixed words. */
export class Said extends Error {}

type Answer = Record<string, any>;

type Question = {
    command: string;
    args: string[];
    env?: NodeJS.ProcessEnv;
    /** The first message to the program. */
    first: object;
    /** Reads one message from the program: gives the answer once it is there, and throws when there will be none. */
    read: (message: Answer, send: (message: object) => void) => Answer | undefined;
    /** What to say when the program ends before it answered. */
    stopped: string;
};

/** Start a program that talks in lines of JSON over stdio, and ask it one question. */
function ask(
    { command, args, env, first, read, stopped }: Question,
    signal: AbortSignal,
    children: Set<ChildProcess>,
): Promise<Answer> {
    return new Promise((resolve, reject) => {
        if (signal.aborted) {
            reject(signal.reason);

            return;
        }

        const child = spawn(command, args, {
            cwd: homedir(),
            env,
            windowsHide: true,
            stdio: ["pipe", "pipe", "ignore"],
        });
        let done = false;

        // Kept until it ends: the module going waits for it. `close` comes when it ended, and when it never started (no
        // such program to run), when `exit` does not.
        children.add(child);
        child.once("close", () => children.delete(child));

        const finish = (run: () => void) => {
            if (done) {
                return;
            }

            done = true;
            signal.removeEventListener("abort", stop);
            child.stdin.end();
            child.kill();
            // A program that does not stop when asked is stopped for good.
            setTimeout(() => {
                if (child.exitCode === null && child.signalCode === null) {
                    child.kill("SIGKILL");
                }
            }, 2000).unref();
            run();
        };

        const stop = () => finish(() => reject(signal.reason));
        const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);

        signal.addEventListener("abort", stop, { once: true });
        child.stdin.on("error", () => {});
        child.stdout.on("error", () => {});
        child.on("error", (error) => finish(() => reject(error)));
        child.on("exit", () => finish(() => reject(new Said(stopped))));

        // Nothing in here may throw: a throw in a stream's handler is not this promise's to catch, and would stop the
        // whole server.
        createInterface({ input: child.stdout }).on("line", (line) => {
            try {
                if (done) {
                    return;
                }

                let message: unknown;

                try {
                    message = JSON.parse(line);
                } catch {
                    return;
                }

                if (message === null || typeof message !== "object" || Array.isArray(message)) {
                    return;
                }

                const answer = read(message, send);

                if (answer !== undefined) {
                    finish(() => resolve(answer));
                }
            } catch (error) {
                finish(() => reject(error));
            }
        });

        send(first);
    });
}

const missing = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";

/** The limits of the Codex CLI's account, from its own app server (`codex app-server`, JSON-RPC over stdio). */
export async function askCodex(signal: AbortSignal, children: Set<ChildProcess>): Promise<Answer> {
    try {
        return await ask(
            {
                command: "codex",
                args: ["app-server"],
                first: {
                    method: "initialize",
                    id: 0,
                    params: {
                        clientInfo: {
                            name: "pi_pocket_usage",
                            title: "Pi Pocket subscription usage",
                            version: "1.0.0",
                        },
                        capabilities: null,
                    },
                },
                read: ({ id, result, method }, send) => {
                    // Requests and notifications from Codex carry a method: only answers to ours count.
                    if (method !== undefined) {
                        return undefined;
                    }

                    if (id === 0) {
                        send({ method: "initialized" });
                        send({ method: "account/rateLimits/read", id: 1 });
                    } else if (id === 1) {
                        if (result !== null && typeof result === "object") {
                            return result;
                        }

                        throw new Said(
                            "Codex could not read the limits: run codex login, then try again.",
                        );
                    }

                    return undefined;
                },
                stopped: "Codex stopped before it answered: run codex login, then try again.",
            },
            signal,
            children,
        );
    } catch (error) {
        throw missing(error)
            ? new Said(
                  "The Codex CLI is not installed on the server: install it, then run codex login.",
              )
            : error;
    }
}

/** What would replace the person's sign-in, or comes from a Claude Code around the server: Pi Pocket's own list. */
const NOT_PASSED =
    /^(?:ANTHROPIC_|CLAUDECODE$|CLAUDE_CODE_(?:USE_|ENTRYPOINT|EXTRA_BODY|EFFORT_LEVEL|SESSION))/i;

/**
 * What Claude Code's `/usage` shows, as data, or none when it is not installed. It sends no prompt, so no model runs
 * and none of the plan is used. Anthropic calls this request experimental: a version without it answers with an error.
 */
export async function askClaudeCode(
    signal: AbortSignal,
    children: Set<ChildProcess>,
): Promise<Answer | undefined> {
    const env: NodeJS.ProcessEnv = Object.fromEntries(
        Object.entries(process.env).filter(([name]) => !NOT_PASSED.test(name)),
    );

    if (process.platform !== "win32") {
        // Where its installers put it, for a Pi Pocket that a desktop started: Pi Pocket looks there too.
        env.PATH = [
            env.PATH,
            join(homedir(), ".local", "bin"),
            "/opt/homebrew/bin",
            "/usr/local/bin",
        ]
            .filter(Boolean)
            .join(delimiter);
    }

    try {
        return await ask(
            {
                command: "claude",
                // As Pi Pocket starts it: no tools, settings, hooks, or MCP servers, and no session kept.
                args: [
                    "-p",
                    "--input-format",
                    "stream-json",
                    "--output-format",
                    "stream-json",
                    "--verbose",
                    "--tools",
                    "",
                    "--setting-sources",
                    "",
                    "--strict-mcp-config",
                    "--disable-slash-commands",
                    "--no-session-persistence",
                    "--permission-mode",
                    "dontAsk",
                ],
                env: { ...env, DISABLE_AUTOUPDATER: "1" },
                first: {
                    type: "control_request",
                    request_id: "usage",
                    // Without a scan of the week's transcripts, which this has no use for.
                    request: { subtype: "get_usage", skip_behaviors: true },
                },
                read: ({ type, response }) => {
                    if (type !== "control_response" || response?.request_id !== "usage") {
                        return undefined;
                    }

                    if (response.subtype !== "success" || !response.response) {
                        throw new Said(
                            "This Claude Code does not tell its usage: update it (claude update), then try again.",
                        );
                    }

                    return response.response;
                },
                stopped:
                    "Claude Code stopped before it answered: run claude update, then try again.",
            },
            signal,
            children,
        );
    } catch (error) {
        if (missing(error)) {
            return undefined;
        }

        throw error;
    }
}
