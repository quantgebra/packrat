// this takes a small snapshot of an HTTP request for audit records. The audit service can then use the actor,
// request ID, and timing without depending on Express request objects.

import type {Request, Response} from "express";
import type {RequestFacts} from "@/core/audit/audit-service";

// =====================================================================================================================
// this takes a small snapshot of an HTTP request for audit records.
export class ExpressRequestFacts implements RequestFacts {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // the ID linking audit records and other work from one HTTP request.
    readonly requestId: RequestFacts["requestId"];
    // user or service responsible for the recorded operation.
    readonly actor: RequestFacts["actor"];
    // authentication method used for this request.
    readonly authMethod: RequestFacts["authMethod"];
    // the HTTP method, such as GET or PUT, saved for this request.
    readonly method: RequestFacts["method"];
    // request path the action was made to, including its query string.
    readonly path: RequestFacts["path"];
    // the HTTP status reported for the request or action.
    readonly statusCode: RequestFacts["statusCode"];
    // client IP address saved for auditing.
    readonly ip: RequestFacts["ip"];
    // client software description from the User-Agent header.
    readonly userAgent: RequestFacts["userAgent"];
    // elapsed request time in milliseconds.
    readonly latencyMs: RequestFacts["latencyMs"];

    // -----------------------------------------------------------------------------------------------------------------
    constructor(req: Request, res: Response | null = null) {
        let method: RequestFacts["authMethod"];
        if (req.auth?.kind === "session_user") {
            method = "session";
        }
        else if (req.auth?.kind === "api_key_user") {
            method = "api_key";
        }
        else {
            method = req.get("Authorization") || req.get("X-NuGet-ApiKey") ? "api_key" : "none";
        }
        const requestFacts: RequestFacts = {
            requestId: req.requestId || null,
            actor: req.auth
                ? {
                    type: req.auth.kind,
                    userId: req.auth.userId || null,
                    apiKeyId: req.auth.apiKeyId || null,
                    isAdmin: req.auth.isAdmin,
                }
                : {type: "anonymous"},
            authMethod: method,
            method: req.method,
            path: req.originalUrl || req.path,
            statusCode: res?.statusCode ?? null,
            ip: (req.socket ? req.ip : null) || req.socket?.remoteAddress || null,
            userAgent: req.get("user-agent") || null,
            latencyMs: req.requestStartedAt ? Math.max(Date.now() - req.requestStartedAt, 0) : null,
        };
        this.requestId = requestFacts.requestId;
        this.actor = requestFacts.actor;
        this.authMethod = requestFacts.authMethod;
        this.method = requestFacts.method;
        this.path = requestFacts.path;
        this.statusCode = requestFacts.statusCode;
        this.ip = requestFacts.ip;
        this.userAgent = requestFacts.userAgent;
        this.latencyMs = requestFacts.latencyMs;
    }
}
