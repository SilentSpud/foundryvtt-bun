/** Child process lifecycle handling. */

import { constants } from "node:os";

import { type Logger, silentLogger } from "./logging.ts";

/** Shell-style exit status: the exit code, or 128 + signal number. */
export function exitStatus(proc: {
    exitCode: number | null;
    signalCode: NodeJS.Signals | number | null;
}): number {
    if (proc.exitCode !== null) {
        return proc.exitCode;
    }
    const signal = proc.signalCode;
    if (typeof signal === "number") {
        return 128 + signal;
    }
    return 128 + (signal ? (constants.signals[signal] ?? 0) : 0);
}

export interface RunChildOptions {
    env?: Record<string, string | undefined>;
    cwd?: string;
    logger?: Logger;
    /**
     * Signals forwarded to the child.  Settles only once the child exits: as
     * PID 1, returning early would get it SIGKILLed mid-shutdown.
     */
    forward?: NodeJS.Signals[];
    /** Signals received but not forwarded (the child gets them itself). */
    ignore?: NodeJS.Signals[];
}

/** Run a command with inherited stdio and resolve to its exit status. */
export async function runChild(
    argv: string[],
    options: RunChildOptions = {},
): Promise<number> {
    const logger = options.logger ?? silentLogger;
    // Register handlers before spawning: a signal that arrived between the
    // spawn and the registration would kill us with the default action and
    // orphan the child.  Signals received before the child exists are queued.
    let proc: Bun.Subprocess | undefined;
    const pending: NodeJS.Signals[] = [];
    const handlers: [NodeJS.Signals, () => void][] = [
        ...(options.forward ?? []).map(
            (signal): [NodeJS.Signals, () => void] => [
                signal,
                () => {
                    if (!proc) {
                        pending.push(signal);
                        return;
                    }
                    logger.debug(
                        `Sending ${signal} signal to child pid: ${proc.pid}`,
                    );
                    proc.kill(signal);
                },
            ],
        ),
        ...(options.ignore ?? []).map(
            (signal): [NodeJS.Signals, () => void] => [signal, () => {}],
        ),
    ];
    for (const [signal, handler] of handlers) {
        process.on(signal, handler);
    }
    try {
        const child = Bun.spawn(argv, {
            cwd: options.cwd,
            env: options.env,
            stdio: ["inherit", "inherit", "inherit"],
        });
        proc = child;
        for (const signal of pending.splice(0)) {
            logger.debug(`Sending ${signal} signal to child pid: ${child.pid}`);
            child.kill(signal);
        }
        logger.debug(`Waiting for child pid: ${child.pid} to exit.`);
        await child.exited;
        return exitStatus(child);
    } finally {
        for (const [signal, handler] of handlers) {
            process.off(signal, handler);
        }
    }
}
