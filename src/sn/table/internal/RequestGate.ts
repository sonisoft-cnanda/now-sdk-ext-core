import type { IHttpResponse } from '../../../comm/http/IHttpResponse';

/**
 * How many reads of one instance run at once, and how a read that the instance put off is retried.
 *
 * An instance works through the requests of one session one at a time and makes the rest wait. A request that
 * waits too long is answered HTTP 202 with no rows. Seen on a real instance: a table profile that sent thirteen
 * reads at once had three of them answered 202, and reported those parts as unavailable. With five at once,
 * twenty profiles had none.
 *
 * So reads go through a gate: a few at a time, and a 202 is asked again after a pause. More at once buys little
 * anyway, since the instance does not run them side by side; what overlaps is the time on the wire.
 */
export const REQUEST_GATE = {
    /** Reads in flight at once, per instance. */
    limit: 4,
    /** Pauses before asking again after a 202, in milliseconds. One retry per entry. */
    retryDelays: [300, 700, 1500]
};

class Gate {
    private _running = 0;
    private readonly _waiting: Array<() => void> = [];

    public async run<T>(task: () => Promise<T>): Promise<T> {
        if (this._running >= Math.max(1, REQUEST_GATE.limit)) await new Promise<void>(resolve => this._waiting.push(resolve));
        else this._running++;
        try {
            return await task();
        } finally {
            // The place goes straight to the next in line. Freeing it first let a caller that arrived before the
            // waiter woke take it as well, one over the limit.
            const next = this._waiting.shift();
            if (next) next();
            else this._running--;
        }
    }
}

const gates = new WeakMap<object, Gate>();

/** The gate of an instance: every reader of that instance shares it. */
function gateFor(instance: object): Gate {
    let gate = gates.get(instance);
    if (!gate) {
        gate = new Gate();
        gates.set(instance, gate);
    }
    return gate;
}

const pause = (ms: number): Promise<void> => (ms > 0 ? new Promise(resolve => setTimeout(resolve, ms)) : Promise.resolve());

/**
 * Run a read through the instance's gate. A 202 is retried after a pause, outside the gate so that a waiting
 * read does not hold a place; the last answer is returned whatever it is, for the caller to report.
 */
export async function gatedRead<T>(instance: object, read: () => Promise<IHttpResponse<T>>): Promise<IHttpResponse<T>> {
    const gate = gateFor(instance);
    let response = await gate.run(read);
    for (const delay of REQUEST_GATE.retryDelays) {
        if (response?.status !== 202) break;
        await pause(delay);
        response = await gate.run(read);
    }
    return response;
}
