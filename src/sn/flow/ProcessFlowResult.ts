import { IHttpResponse } from "../../comm/http/IHttpResponse";

/**
 * Shared readers for ProcessFlow (`/api/now/processflow/...`) responses and for the
 * errors core's request layer throws.
 *
 * ProcessFlow wraps everything in `{"result": ...}`. For most endpoints `result` is an
 * object `{data, errorMessage, errorCode, ...}`; `versioning/create_version` answers
 * `{"result": ""}`. The readers here never throw: they return `undefined` for a shape
 * they do not recognise, so the caller can report a typed failure.
 *
 * This is the module `FlowManager._extractProcessFlowResult` / `_readProcessFlowResult`
 * should move to; `FlowManager` itself is unchanged by NSE-114.
 */

/** An error reported inside a ProcessFlow result envelope (HTTP 200 with a failure). */
export interface ProcessFlowEnvelopeError {
    /** The numeric `errorCode`, when the envelope carried one. */
    errorCode?: number;
    /** The envelope's `errorMessage`, or a generated message for a bare non-zero code. */
    errorMessage: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}

/**
 * Read `result` out of a ProcessFlow response, tolerating both the Axios-style
 * (`data.result`) and RequestHandler-style (`bodyObject.result`) shapes.
 *
 * Returns the value as is, including an empty string (`create_version`), or
 * `undefined` when neither shape has a `result` key.
 */
export function readProcessFlowResult(response: IHttpResponse<unknown> | null | undefined): unknown {
    if (!response) {
        return undefined;
    }
    const data = asRecord(response.data);
    if (data && "result" in data) {
        return data["result"];
    }
    const body = asRecord(response.bodyObject);
    if (body && "result" in body) {
        return body["result"];
    }
    return undefined;
}

/**
 * Detect an error reported inside a ProcessFlow result envelope, with the semantics
 * `FlowManager` already uses: a non-zero `errorCode` is an error, and so is a non-empty
 * `errorMessage` with no code at all. A numeric string code (`"0"`, `"500"`) is read as
 * a number. Anything that is not an object (an empty string, an array) carries no error.
 */
export function readProcessFlowError(result: unknown): ProcessFlowEnvelopeError | undefined {
    const record = asRecord(result);
    if (!record) {
        return undefined;
    }
    const rawCode = record["errorCode"];
    let errorCode: number | undefined;
    if (typeof rawCode === "number" && Number.isFinite(rawCode)) {
        errorCode = rawCode;
    } else if (typeof rawCode === "string" && /^-?\d+$/.test(rawCode.trim())) {
        errorCode = Number(rawCode.trim());
    }
    const rawMessage = record["errorMessage"];
    const errorMessage = typeof rawMessage === "string" ? rawMessage.trim() : "";

    if (errorCode !== undefined && errorCode !== 0) {
        return { errorCode, errorMessage: errorMessage || `ProcessFlow API reported error code ${errorCode}.` };
    }
    if (errorCode === undefined && errorMessage.length > 0) {
        return { errorMessage };
    }
    return undefined;
}

/** `result.data` as a plain object, or `undefined` when it is absent or not an object. */
export function readProcessFlowData(result: unknown): Record<string, unknown> | undefined {
    return asRecord(asRecord(result)?.["data"]);
}

/**
 * The HTTP status of a failed request, recovered from the message core's request layer
 * throws for any non-2xx (`Error during request. Status: <n> Body: <body>`, or
 * `Request failed with status <n>` for a sensitive request). `undefined` for anything
 * else: a timeout, a network error, a refusal.
 */
export function httpStatusFromRequestError(error: unknown): number | undefined {
    const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
    const match = /(?:Status:|with status)\s*(\d{3})\b/.exec(message);
    return match ? Number(match[1]) : undefined;
}

/**
 * The JSON response body of a failed request, recovered from the message core's request
 * layer throws for any non-2xx (`Error during request. Status: <n> Body: <body>`). The
 * layer has no option to return a non-2xx response, so endpoints that answer a result
 * body with a failure status (`wfa_fluent/activate_flows` answers 422 with per-flow
 * results) can only be read this way. `undefined` when there is no body, it is not JSON,
 * or the request was sensitive (its message carries no body).
 *
 * The body can carry record data: never log or return it to a caller unfiltered.
 */
export function requestErrorBody(error: unknown): unknown {
    const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
    if (!/^Error during request\. Status: \d{3} Body: /.test(message)) {
        return undefined;
    }
    const text = message.substring(message.indexOf(" Body: ") + " Body: ".length).trim();
    if (!text || text === "[no response body]") {
        return undefined;
    }
    try {
        return JSON.parse(text) as unknown;
    } catch {
        return undefined;
    }
}

/**
 * A request error's message without the response body (which can carry record data),
 * cut to 200 characters. Safe to return to a caller or to log.
 */
export function summarizeRequestError(error: unknown): string {
    const message = error instanceof Error ? error.message : typeof error === "string" ? error : "unknown error";
    const bodyIndex = message.indexOf(" Body:");
    const withoutBody = bodyIndex >= 0 ? message.substring(0, bodyIndex) : message;
    return withoutBody.length > 200 ? `${withoutBody.substring(0, 200)}…` : withoutBody;
}
