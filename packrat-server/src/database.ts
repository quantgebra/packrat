// this is the database that holds every record: SQLite by default, as a file under the data root, or Postgres when a
// postgres:// URL is configured. It registers the schema of every record of the core, and those of the shared auth and
// RBAC packages that PackRat shares with YardDog (users, logins, accounts, roles and keys), because only the root knows
// about all of them; every feature receives an entity manager and never imports this file.
import * as fs from "node:fs";
import * as path from "node:path";
import {EntitySchema} from "@mikro-orm/core";
import {MikroORM, NodeSqliteDialect, SqliteDriver} from "@mikro-orm/sql";
import {MikroORM as PostgreSqlMikroORM} from "@mikro-orm/postgresql";
import type {EntityManager} from "@mikro-orm/sql";
import * as authSchemasModule from "@quantgebra/barnowl-auth/AuthSchemas.js";
import {AuthMigrations} from "@quantgebra/barnowl-auth/migrations/AuthMigrations.js";
import * as rbacSchemasModule from "@quantgebra/barnowl-rbac/RbacSchemas.js";
import {RepositoryEntitySchema} from "@/core/namespace/repository-entity";
import {GrantRuleRecordSchema} from "@/core/auth/persistence/grant-rule-record";
import {AuditLogEntitySchema} from "@/core/audit/persistence/audit-log-entity";
import {DownloadCountEntitySchema} from "@/core/stats/download-count-entity";
import {ArtifactDependencyEntitySchema} from "@/core/dependencies/artifact-dependency-entity";
import {TransactionEntitySchema} from "@/core/transactions/transaction-entity";
import {TransactionFileEntitySchema} from "@/core/transactions/transaction-file-entity";
import {CatalogPackageEntitySchema} from "@/core/catalog/catalog-package-entity";
import {CatalogVersionEntitySchema} from "@/core/catalog/catalog-version-entity";
import {CatalogFileEntitySchema} from "@/core/catalog/catalog-file-entity";
import {CatalogCommitEntitySchema} from "@/core/catalog/catalog-commit-entity";
import {CatalogSequenceEntitySchema} from "@/core/catalog/catalog-sequence-entity";
import {PypiFileMetadataEntitySchema} from "@/modules/pypi/persistence/pypi-file-metadata-entity";
import {PypiWithdrawalEntitySchema} from "@/modules/pypi/persistence/pypi-withdrawal-entity";
import {NugetNuspecEntitySchema} from "@/modules/nuget/persistence/nuget-nuspec-entity";
import {NpmManifestEntitySchema} from "@/modules/npm/persistence/npm-manifest-entity";
import {OciBlobEntitySchema} from "@/modules/oci/persistence/oci-blob-entity";
import {OciManifestEntitySchema} from "@/modules/oci/persistence/oci-manifest-entity";
import {OciTagEntitySchema} from "@/modules/oci/persistence/oci-tag-entity";
import {OciUploadEntitySchema} from "@/modules/oci/persistence/oci-upload-entity";
import {TransactionOciBlobEntitySchema} from "@/modules/oci/persistence/transaction-oci-blob-entity";
import {TransactionOciManifestEntitySchema} from "@/modules/oci/persistence/transaction-oci-manifest-entity";
import {TransactionOciTagEntitySchema} from "@/modules/oci/persistence/transaction-oci-tag-entity";

// =====================================================================================================================
// one row returned by SQLite's pragma table_info(...) query.
type SqliteColumnInfoRow = {
    name?: unknown;
};

// =====================================================================================================================
export class Database {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // the SQLite file name that keeps everything in memory, used by tests.
    static readonly inMemory: string = ":memory:";
    // every record the server keeps.
    private static readonly schemas: EntitySchema[] = [
        RepositoryEntitySchema,
        GrantRuleRecordSchema,
        AuditLogEntitySchema,
        DownloadCountEntitySchema,
        ArtifactDependencyEntitySchema,
        TransactionEntitySchema,
        TransactionFileEntitySchema,
        CatalogPackageEntitySchema,
        CatalogVersionEntitySchema,
        CatalogFileEntitySchema,
        CatalogCommitEntitySchema,
        CatalogSequenceEntitySchema,
        PypiFileMetadataEntitySchema,
        PypiWithdrawalEntitySchema,
        NugetNuspecEntitySchema,
        NpmManifestEntitySchema,
        OciBlobEntitySchema,
        OciManifestEntitySchema,
        OciTagEntitySchema,
        OciUploadEntitySchema,
        TransactionOciBlobEntitySchema,
        TransactionOciManifestEntitySchema,
        TransactionOciTagEntitySchema,
        ...authSchemasModule.AUTH_SCHEMAS,
        ...rbacSchemasModule.RBAC_SCHEMAS,
    ] as EntitySchema[];

    // -----------------------------------------------------------------------------------------------------------------
    // the ORM for a Postgres URL, or for a SQLite file, creating the file's folder; nothing connects yet.
    protected static orm(url: string | null, sqliteFile: string): MikroORM {
        let result: MikroORM;
        if (url !== null) {
            if (!/^postgres(ql)?:\/\//.test(url)) {
                throw new Error("DATABASE_URL must be a postgres:// URL; leave it unset to use SQLite");
            }
            // the Postgres ORM's own entity manager type is narrower than the SQL one every repository is written
            // against; they are the same at run time, so it is widened here, once.
            const postgres: PostgreSqlMikroORM = new PostgreSqlMikroORM({
                clientUrl: url,
                entities: Database.schemas,
            });
            result = postgres as unknown as MikroORM;
        }
        else {
            if (sqliteFile !== Database.inMemory) {
                fs.mkdirSync(path.dirname(sqliteFile), {recursive: true});
            }
            result = new MikroORM({
                driver: SqliteDriver,
                dbName: sqliteFile,
                driverOptions: new NodeSqliteDialect(sqliteFile),
                entities: Database.schemas,
            });
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // open the configured database and bring its tables up to date with the records.
    static async open(url: string | null, sqliteFile: string): Promise<Database> {
        const result: Database = new Database(Database.orm(url, sqliteFile));
        await result.updateSchema();
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // the ORM, which owns the connection.
    private readonly orm: MikroORM;

    // -----------------------------------------------------------------------------------------------------------------
    protected constructor(orm: MikroORM) {
        this.orm = orm;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // whether this is a SQLite database.
    get isSqlite(): boolean {
        return this.orm.driver instanceof SqliteDriver;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // create missing tables, columns and indexes, so the database matches the records; a SQLite file also gets a
    // write-ahead log, so readers never wait for a writer. Until PackRat is released there are no migrations.
    async updateSchema(): Promise<void> {
        const filePath: string = String(this.orm.config.get("dbName"));
        if (this.isSqlite && filePath !== Database.inMemory) {
            await this.entityManager().getConnection().execute("pragma journal_mode = wal");
        }
        if (this.isSqlite) {
            await this.upgradeSqliteAuditLogsIfNeeded();
            await AuthMigrations.run(this.entityManager().getConnection(), "sqlite");
        }
        else {
            await AuthMigrations.run(this.entityManager().getConnection(), "postgresql");
        }
        await this.orm.schema.update({safe: true});
        await this.normalizeLegacyAuditValues();
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the entity manager records are read and written with; the classes that use it fork it for each operation, so no
    // operation sees records cached by an earlier one.
    entityManager(): EntityManager {
        return this.orm.em;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // remove every record, keeping the tables; for tests.
    protected async clear(): Promise<void> {
        await this.orm.schema.clear();
    }

    // -----------------------------------------------------------------------------------------------------------------
    async close(): Promise<void> {
        await this.orm.close();
    }

    // -----------------------------------------------------------------------------------------------------------------
    // SQLite cannot execute ALTER TABLE audit_logs DROP COLUMN actor_upload_key_id when actor_upload_key_id appears in
    // a table-level FOREIGN KEY constraint. When upgrading an existing SQLite database that still has that column,
    // rebuild audit_logs atomically without actor_upload_key_id (and drop the retired upload_key* tables) before
    // MikroORM diffs the schema.
    private async upgradeSqliteAuditLogsIfNeeded(): Promise<void> {
        const connection: ReturnType<EntityManager["getConnection"]> = this.entityManager().getConnection();
        const rawColumns: unknown = await connection.execute("pragma table_info('audit_logs')");
        const columns: SqliteColumnInfoRow[] = Array.isArray(rawColumns) ? rawColumns as SqliteColumnInfoRow[] : [];
        const hasLegacyUploadKeyColumn: boolean = columns.some((column) => column.name === "actor_upload_key_id");
        if (hasLegacyUploadKeyColumn) {
            await connection.execute("pragma foreign_keys = off");
            try {
                await connection.execute("begin immediate");
                try {
                    await connection.execute("drop table if exists `audit_logs__migrated`");
                    await connection.execute(
                        "create table `audit_logs__migrated` ("
                        + "`id` integer not null primary key autoincrement, "
                        + "`ts` datetime not null, "
                        + "`request_id` text null, "
                        + "`actor_type` text not null, "
                        + "`actor_user_id` text null, "
                        + "`actor_api_key_id` text null, "
                        + "`is_actor_admin` integer not null, "
                        + "`auth_method` text null, "
                        + "`action` text not null, "
                        + "`method` text null, "
                        + "`path` text null, "
                        + "`status_code` integer null, "
                        + "`resource_type` text null, "
                        + "`resource_id` text null, "
                        + "`ip` text null, "
                        + "`user_agent` text null, "
                        + "`latency_ms` integer null, "
                        + "`error_code` text null, "
                        + "`details` json not null, "
                        + "constraint `audit_logs_actor_user_id_foreign` foreign key (`actor_user_id`) "
                        + "references `app_user` (`id`) on delete set null, "
                        + "constraint `audit_logs_actor_api_key_id_foreign` foreign key (`actor_api_key_id`) "
                        + "references `app_api_key` (`id`) on delete set null"
                        + ")",
                    );
                    await connection.execute(
                        "insert into `audit_logs__migrated` ("
                        + "`id`, `ts`, `request_id`, `actor_type`, `actor_user_id`, `actor_api_key_id`, "
                        + "`is_actor_admin`, `auth_method`, `action`, `method`, `path`, `status_code`, "
                        + "`resource_type`, `resource_id`, `ip`, `user_agent`, `latency_ms`, `error_code`, `details`"
                        + ") select "
                        + "`id`, `ts`, `request_id`, "
                        + "case when `actor_type` = 'upload_client_key' then 'api_key_user' else `actor_type` end, "
                        + "case when `actor_user_id` in (select `id` from `app_user`) then `actor_user_id` else null end, "
                        + "case when `actor_api_key_id` in (select `id` from `app_api_key`) then `actor_api_key_id` else null end, "
                        + "`is_actor_admin`, "
                        + "case when `auth_method` = 'upload_key' then 'api_key' else `auth_method` end, "
                        + "`action`, `method`, `path`, `status_code`, "
                        + "`resource_type`, `resource_id`, `ip`, `user_agent`, `latency_ms`, `error_code`, `details` "
                        + "from `audit_logs`",
                    );
                    await connection.execute("drop table `audit_logs`");
                    await connection.execute("alter table `audit_logs__migrated` rename to `audit_logs`");
                    await connection.execute("drop table if exists `upload_key_repositories`");
                    await connection.execute("drop table if exists `upload_keys`");
                    await connection.execute("commit");
                }
                catch (error: unknown) {
                    await connection.execute("rollback");
                    throw error;
                }
            }
            finally {
                await connection.execute("pragma foreign_keys = on");
            }
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // normalize retired upload-key actor labels in historical audit rows so /monitoring reads them under the unified
    // API key vocabulary on both SQLite and Postgres.
    private async normalizeLegacyAuditValues(): Promise<void> {
        const connection: ReturnType<EntityManager["getConnection"]> = this.entityManager().getConnection();
        await connection.execute(
            "update audit_logs set actor_type = 'api_key_user' where actor_type = 'upload_client_key'",
        );
        await connection.execute(
            "update audit_logs set auth_method = 'api_key' where auth_method = 'upload_key'",
        );
    }
}
