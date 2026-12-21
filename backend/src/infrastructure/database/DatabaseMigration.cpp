#include "infrastructure/database/DatabaseMigration.hpp"
#include "SchemaIdentity.hpp"

#include <iostream>
#include <stdexcept>

namespace {

bool identity_exists(pqxx::transaction_base& transaction) {
    return transaction.exec(R"(
        SELECT to_regclass(format('%I.nanika_schema', current_schema())) IS NOT NULL
    )").one_field().as<bool>();
}

bool has_current_identity(pqxx::transaction_base& transaction) {
    // Missing fingerprints must fail the read-only check even for a matching version.
    return !transaction.exec(
        "SELECT 1 FROM nanika_schema s WHERE singleton AND version = $1 AND name = $2 "
        "AND to_jsonb(s)->>'checksum' = $3",
        pqxx::params{SchemaIdentity::version, SchemaIdentity::name, SchemaIdentity::checksum}).empty();
}

}  // namespace

bool DatabaseMigration::is_compatible(DatabasePool& pool) {
    auto connection = pool.acquire_connection();
    pqxx::read_transaction transaction(*connection);
    return identity_exists(transaction) && has_current_identity(transaction);
}

bool DatabaseMigration::run(DatabasePool& pool) {
    try {
        auto connection = pool.acquire_connection();
        pqxx::work transaction(*connection);
        transaction.exec("SELECT pg_advisory_xact_lock(748272931)");

        if (identity_exists(transaction)) {
            if (!has_current_identity(transaction)) {
                throw std::runtime_error("SCHEMA_VERSION_UNSUPPORTED");
            }
        } else {
            const bool fresh = transaction.exec(R"(
                SELECT n.oid IS NOT NULL
                   AND NOT EXISTS (SELECT FROM pg_class c WHERE c.relnamespace = n.oid)
                   AND NOT EXISTS (SELECT FROM pg_proc p WHERE p.pronamespace = n.oid)
                   AND NOT EXISTS (SELECT FROM pg_type t WHERE t.typnamespace = n.oid)
                FROM (SELECT current_schema() AS name) s
                LEFT JOIN pg_namespace n ON n.nspname = s.name
            )").one_field().as<bool>();
            if (!fresh) throw std::runtime_error("SCHEMA_BASELINE_REQUIRES_EMPTY_NAMESPACE");

            transaction.exec(SchemaIdentity::baseline_sql());
            transaction.exec(
                "INSERT INTO nanika_schema (singleton, version, name, checksum) VALUES (TRUE, $1, $2, $3)",
                pqxx::params{SchemaIdentity::version, SchemaIdentity::name, SchemaIdentity::checksum});
        }
        transaction.commit();
        return true;
    } catch (const std::exception& error) {
        std::cerr << "[DB] Erro crítico no schema: " << error.what() << '\n';
        return false;
    }
}
