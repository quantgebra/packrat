// this is the contract every pluggable package module fulfills. The server builds modules through the registry,
// wires siblings, and collects publishers for the shared transaction service. A module's HTTP routes and sidebar entry
// belong to its HTTP adapter (http/http-module.ts), so a module itself never depends on the web framework.

import type {TransactionParticipant} from "@/core/transactions/transaction-participant";
import type {TransactionPublisher} from "@/core/transactions/transaction-publisher";
import type {EntityManager} from "@mikro-orm/sql";
import type {Mount} from "@/core/namespace/mount";
import type {CatalogReader} from "@/core/catalog/catalog-reader";

// =====================================================================================================================
// the boot context handed to every module factory: where the body came from and the core values modules need.
export type ModuleBootSettings = {
    // config file path used in error messages, or "<programmatic>" for option-built modules.
    source: string;
    // core data root; module storage roots default against it.
    dataRoot: string;
    // what is published, for modules that read from the catalog instead of a store of their own.
    catalogReader: CatalogReader;
};

// =====================================================================================================================
// one pluggable package module: its storage and the publishers that connect its uploads to the shared lifecycle.
export interface PackRatModule {

    // module name matching its registry key and config file base name.
    readonly name: string;
    // transaction publishers connecting the module's uploads to the shared lifecycle.
    readonly publishers: TransactionPublisher[];
    // optional participants connecting non-catalog transactional staging (such as OCI) to the shared lifecycle.
    readonly participants?: TransactionParticipant[];

    // -----------------------------------------------------------------------------------------------------------------
    // read what the module keeps in the database and needs before it serves, such as the repositories it serves, in the
    // transaction that the server's startup opened.
    open?(entityManager: EntityManager): Promise<void>;

    // -----------------------------------------------------------------------------------------------------------------
    // the repositories this module serves, as they are now; a module may add repositories while running.
    mounts(): Mount[];

    // -----------------------------------------------------------------------------------------------------------------
    // wire sibling modules after every module is built, when the module has cross-module needs.
    connect?(modules: PackRatModule[]): void;
}
