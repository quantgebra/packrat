// this file checks audit service behavior. These tests help catch changes that would break callers or stored data.
// the cases include: drains pending persistence while keeping failures out of the audited operation, and detaches
// background audit writes from any active caller transaction context.

import type {EntityManager} from "@mikro-orm/sql";
import {afterAll, describe, expect, it, MockInstance, vi} from "vitest";
import {AuditService, RequestFacts} from "@/core/audit/audit-service";
import {AuditLogEntity} from "@/core/audit/persistence/audit-log-entity";
import {OciUploadEntity} from "@/modules/oci/persistence/oci-upload-entity";
import {TestDatabase} from "@/tests/support/test-database";

const sharedTestDatabase: TestDatabase = new TestDatabase();

afterAll(async () => {
    await sharedTestDatabase.close();
});

// =====================================================================================================================
// example request identity and address attached to the audit events in this test.
const requestFacts: RequestFacts = {
    requestId: "request-one",
    actor: {
        type: "api_key_user",
        isAdmin: false,
    },
    authMethod: "api_key",
    method: "PUT",
    path: "/maven/example.jar",
    statusCode: 200,
    ip: null,
    userAgent: null,
    latencyMs: 5,
};

describe("AuditService lifecycle", () => {
    it("drains pending persistence while keeping failures out of the audited operation", async () => {
        // check this behavior: drains pending persistence while keeping failures out of the audited operation.
        // the event's transaction waits until the test lets it go on, and then fails.
        let release: () => void = () => {throw new Error("write_not_started");};
        const pending: Promise<void> = new Promise<void>((resolve) => {release = resolve;});
        const mockDatabase: TestDatabase = new TestDatabase();
        try {
            const entityManager: EntityManager = mockDatabase.entityManager();
            const transactional: MockInstance = vi.spyOn(entityManager, "transactional").mockImplementation(async () => {
                await pending;
                throw new Error("database_offline");
            });
            const auditService: AuditService = new AuditService(entityManager);
            expect(() => auditService.record(requestFacts, {action: "MAVEN_RELEASE_CREATED", statusCode: 201})).not.toThrow();
            let isDrained: boolean = false;
            const draining: Promise<void> = auditService.drain().then(() => {isDrained = true;});
            await Promise.resolve();
            expect(isDrained).toBe(false);
            release();
            await draining;
            expect(isDrained).toBe(true);
            expect(transactional).toHaveBeenCalledTimes(1);
        }
        finally {
            await mockDatabase.close();
        }
    });

    it("never hijacks an enclosing transaction's connection or savepoint when record is called mid-transaction", async () => {
        await sharedTestDatabase.reset();
        const rootEntityManager: EntityManager = sharedTestDatabase.entityManager();
        const auditService: AuditService = new AuditService(rootEntityManager);

        await rootEntityManager.transactional(async (entityManager: EntityManager) => {
            OciUploadEntity.create(entityManager, "pypi/withdraw-before-oci");
            auditService.record(
                requestFacts,
                {
                    action: "PYPI_RELEASE_WITHDRAWN",
                    statusCode: 200,
                },
            );
        });

        // an immediate follow-up transaction (such as OciController.beginUpload) must succeed cleanly
        await rootEntityManager.transactional(async (entityManager: EntityManager) => {
            OciUploadEntity.create(entityManager, "platform/telemetry");
        });

        await auditService.drain();

        const savedAuditRows: AuditLogEntity[] = await rootEntityManager.fork().find(
            AuditLogEntity,
            {action: "PYPI_RELEASE_WITHDRAWN"},
        );
        expect(savedAuditRows).toHaveLength(1);
    });
});
