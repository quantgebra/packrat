// this records who did what in the app. Writes run in the background so an audit database failure does not stop an
// upload or download. The server can wait for pending writes before shutdown.

import type {EntityManager} from "@mikro-orm/sql";
import {AuditLogEntity} from "@/core/audit/persistence/audit-log-entity";
import type {AuditActorType, AuditAuthMethod, AuditLogDetails} from "@/core/audit/persistence/audit-log-entity";

// =====================================================================================================================
// who acted, as the audit log records it: the actor kind and whichever user or key ids apply. It is not an Actor,
// which only stands for someone authenticated: an audit event may also be anonymous, or come from a request that
// was refused before anyone was recognized.
export type AuditActor = {
    // what kind of actor acted.
    type: AuditActorType;
    // internal ID linking this record to a saved user account.
    userId?: string | null;
    // database ID of the API key used for this operation.
    apiKeyId?: string | null;
    // whether this user or actor has administrator access.
    isAdmin?: boolean;
};

// =====================================================================================================================
// the request an audit event happened in: who sent it, how they signed in, and what it asked for.
export type RequestFacts = {
    // the ID linking audit records and other work from one HTTP request.
    requestId: string | null;
    // user or service responsible for the recorded operation.
    actor: AuditActor;
    // authentication method used for this request.
    authMethod: AuditAuthMethod;
    // the HTTP method, such as GET or PUT, saved for this request.
    method: string;
    // request path the action was made to, including its query string.
    path: string;
    // the HTTP status reported for the request or action.
    statusCode: number | null;
    // client IP address saved for auditing.
    ip: string | null;
    // client software description from the User-Agent header.
    userAgent: string | null;
    // elapsed request time in milliseconds.
    latencyMs: number | null;
};

// =====================================================================================================================
// one action to record: what was done to which resource, how it ended, and who did it.
export type AuditEvent = {
    // name of the action recorded in the audit log.
    action: string;
    // kind of resource affected, such as a Maven release or transaction.
    resourceType?: string | null;
    // identifier of the affected resource, such as a package version, a file or a Maven coordinate.
    resourceId?: string | null;
    // the HTTP status reported for the request or action.
    statusCode?: number | null;
    // stable error name used to identify and report a failure.
    errorCode?: string | null;
    // extra facts about the action, saved as JSON.
    details?: AuditLogDetails;
    // user or service responsible for the recorded operation.
    actor?: AuditActor;
    // authentication method used for this request.
    authMethod?: AuditAuthMethod | null;
};

// =====================================================================================================================
// this records who did what in the app.
export class AuditService {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // audit writes still running and awaited during shutdown.
    private readonly pending: Set<Promise<void>> = new Set();
    // the entity manager each event's write opens its own transaction on: the write is work of its own, done after the
    // operation it records, which does not wait for it.
    private readonly entityManager: EntityManager;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(entityManager: EntityManager) {
        this.entityManager = entityManager;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // returns an isolated entity manager when called inside an active transaction context so background audit writes
    // never attach as a savepoint on a caller's connection that may commit before the audit write finishes.
    private targetEntityManager(): EntityManager {
        let result: EntityManager = this.entityManager;
        if (this.entityManager.isInTransaction()) {
            result = this.entityManager.fork({
                clear: true,
                useContext: false,
                disableContextResolution: true,
            });
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // write one audit event and handle a write failure without failing the user's application request.
    private async persist(requestFacts: RequestFacts, event: AuditEvent): Promise<void> {
        const actor: AuditActor = event.actor || requestFacts.actor;
        const targetEntityManager: EntityManager = this.targetEntityManager();
        try {
            await targetEntityManager.transactional((entityManager: EntityManager) => AuditLogEntity.create(
                entityManager,
                {
                    requestId: requestFacts.requestId,
                    actorType: actor.type,
                    actorUserId: actor.userId || null,
                    actorApiKeyId: actor.apiKeyId || null,
                    isActorAdmin: actor.isAdmin || false,
                    authMethod: event.authMethod || requestFacts.authMethod,
                    action: event.action,
                    method: requestFacts.method,
                    path: requestFacts.path,
                    statusCode: event.statusCode ?? requestFacts.statusCode,
                    resourceType: event.resourceType || null,
                    resourceId: event.resourceId || null,
                    ip: requestFacts.ip,
                    userAgent: requestFacts.userAgent,
                    latencyMs: requestFacts.latencyMs,
                    errorCode: event.errorCode || null,
                    details: event.details || {},
                },
            ));
        } catch {
            // audit persistence must not fail the operation being audited
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // start an audit write and track its promise so shutdown can wait for it.
    record(requestFacts: RequestFacts, event: AuditEvent): void {
        const operation: Promise<void> = this.persist(requestFacts, event);
        this.pending.add(operation);
        void operation.finally(() => this.pending.delete(operation));
    }

    // -----------------------------------------------------------------------------------------------------------------
    // wait until all audit writes already in progress have finished.
    async drain(): Promise<void> {
        while (this.pending.size > 0) await Promise.all(this.pending);
    }
}
