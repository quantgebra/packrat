// this keeps an error and its exit code together. Only the application prints errors or chooses the process exit code.
import axios from "axios";
import * as z from "zod";
import {ErrorSchema} from "@/client/protocol";

// =====================================================================================================================
export class CliError extends Error {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    // turn server errors into useful next actions without printing request headers or credentials.
    static from(value: unknown): CliError {
        let result: CliError;
        if (value instanceof CliError) {
            result = value;
        }
        else if (value instanceof z.ZodError) {
            result = new CliError(value.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`).join("\n"), 2);
        }
        else if (axios.isAxiosError(value)) {
            const status: number | undefined = value.response?.status;
            const parsed: z.ZodSafeParseResult<z.infer<typeof ErrorSchema>> = ErrorSchema.safeParse(value.response?.data);
            const code: string = parsed.success ? parsed.data.error : "request_failed";
            const problems: string[] = parsed.success ? parsed.data.problems ?? [] : [];
            const hints: Record<string, string> = {
                transaction_expired: "Start a new transaction and upload the files again.",
                transaction_forbidden: "Use a key belonging to the identity that started this transaction.",
                upload_forbidden: "Maven publishing requires the configured CI publishing key; a personal key can still download.",
                project_publish_forbidden: "Use the Python project's publishing identity.",
                transaction_not_open: "Inspect the transaction. Published files cannot be changed or cancelled; start a new transaction.",
                missing_artifacts: "Upload the missing files into the open transaction, then commit again.",
                missing_checksums: "Upload the missing Maven checksums, then commit again.",
                checksum_mismatch: "Upload the correct file and its checksums before committing.",
                version_exists: "This version is already published. Inspect the original transaction. Retry its commit if needed; use a new version only for different files.",
                unsupported_transaction_format: "Check the format and whether this server has Python support enabled.",
                invalid_dependencies: "Check the resolved dependency bundle JSON schema before updating transaction metadata.",
                unmatched_dependency_bundle: "Every dependency bundle must match a package version or OCI manifest staged in this transaction.",
                transaction_required: "Direct non-transactional publishes are disabled. Start a transaction, push to its transaction endpoint, then commit.",
            };
            let hint: string = hints[code] ?? "Inspect the transaction and check the command arguments.";
            if (!status || status >= 500) {
                hint = "The result may be unknown. Inspect the same transaction before retrying; do not start another upload automatically.";
            }
            else if (status === 401) {
                hint = "Provide a valid PackRat API key through PACKRAT_API_KEY or packrat authenticate.";
            }
            else if (status === 403 && !hints[code]) {
                hint = "The key does not have permission for this operation. Check the transaction or package owner.";
            }
            result = new CliError(`${status ? `HTTP ${status}: ` : "Network error: "}${code}\n${problems.join("\n")}${problems.length ? "\n" : ""}${hint}`, status === 401 || status === 403 ? 3 : status ? 5 : 4);
        }
        else {
            result = new CliError(value instanceof Error ? value.message : "Unexpected CLI error.", 1);
        }
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // process exit code the application uses when printing this error.
    readonly exitCode: number;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(message: string, exitCode: number = 2) {
        super(message);
        this.exitCode = exitCode;
    }
}
