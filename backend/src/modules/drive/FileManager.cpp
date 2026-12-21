#include "observability/Telemetry.hpp"
#include "modules/drive/FileManager.hpp"
#include "infrastructure/database/DatabasePool.hpp"
#include "infrastructure/storage/FileChunker.hpp"
#include <pqxx/pqxx>
#include <algorithm>
#include <exception>
#include <limits>
#include <unordered_set>

namespace {
std::optional<uint64_t> expected_local_chunk_size(uint64_t size_bytes, int total_chunks, int chunk_index) {
    if (chunk_index < 0 || total_chunks <= 0) return std::nullopt;

    constexpr uint64_t chunk_size = FileChunker::MAX_CHUNK_SIZE;
    const auto index = static_cast<uint64_t>(chunk_index);
    if (index > std::numeric_limits<uint64_t>::max() / chunk_size) return std::nullopt;

    const uint64_t offset = index * chunk_size;
    if (offset > size_bytes) return std::nullopt;
    return std::min(chunk_size, size_bytes - offset);
}


}

FileManager::FileManager(DatabasePool& pool, LocalStoragePolicy local_storage_policy)
    : pool_(pool), local_storage_policy_(local_storage_policy) {}

int FileManager::init_upload(uint64_t user_id, std::optional<uint64_t> folder_id,
                              const std::string& enc_name, const std::string& name_hash,
                              const std::string& encrypted_fdk,
                              uint64_t size_bytes, int total_chunks,
                              std::optional<std::string> proxy_external_file_id,
                              std::optional<uint64_t> proxy_size_bytes,
                              std::optional<std::string> proxy_encrypted_fdk,
                              bool is_hidden) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);

    if (folder_id.has_value()) {
        txn.exec("SELECT pg_advisory_xact_lock($1::bigint)", pqxx::params{user_id});
        auto folder_check = txn.exec(
            "SELECT id FROM folders WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL",
            pqxx::params{folder_id.value(), user_id}
        );
        if (folder_check.empty()) {
            throw std::runtime_error("FORBIDDEN");
        }
    }

    auto check_quota = txn.exec(
        "SELECT used_storage_bytes, max_storage_bytes, file_count >= max_files AS full FROM users WHERE id = $1 FOR UPDATE",
        pqxx::params{user_id}
    );
    if (check_quota.empty()) throw std::runtime_error("NOT_FOUND");
    if (check_quota[0]["full"].as<bool>()) throw std::runtime_error("FILE_LIMIT_EXCEEDED");
    uint64_t used = check_quota[0][0].as<uint64_t>();
    uint64_t max = check_quota[0][1].as<uint64_t>();
    const uint64_t effective_max = local_storage_policy_.effective_max_bytes(max);
    if (effective_max > 0 && (size_bytes > effective_max || used > effective_max - size_bytes)) {
        throw std::runtime_error("QUOTA_EXCEEDED");
    }

    txn.exec("UPDATE users SET used_storage_bytes = used_storage_bytes + $1 WHERE id = $2",
             pqxx::params{size_bytes, user_id});

    pqxx::result conflict_check;
    if (folder_id.has_value()) {
        conflict_check = txn.exec(
            "SELECT is_upload_complete FROM files WHERE user_id = $1 AND folder_id = $2 AND name_hash = $3 AND deleted_at IS NULL",
            pqxx::params{user_id, folder_id.value(), name_hash}
        );
    } else {
        conflict_check = txn.exec(
            "SELECT is_upload_complete FROM files WHERE user_id = $1 AND folder_id IS NULL AND name_hash = $2 AND deleted_at IS NULL",
            pqxx::params{user_id, name_hash}
        );
    }

    if (!conflict_check.empty()) {
        throw std::runtime_error(conflict_check[0][0].as<bool>()
            ? "FILE_ALREADY_EXISTS" : "UPLOAD_NAME_IN_USE");
    }

    std::string proxy_ext_id = proxy_external_file_id.has_value() ? txn.quote(proxy_external_file_id.value()) : "NULL::text";
    std::string proxy_size = proxy_size_bytes.has_value() ? std::to_string(proxy_size_bytes.value()) + "::bigint" : "NULL::bigint";
    std::string proxy_fdk = proxy_encrypted_fdk.has_value() ? txn.quote(proxy_encrypted_fdk.value()) : "NULL::text";

    std::string f_id = folder_id.has_value() ? std::to_string(folder_id.value()) + "::bigint" : "NULL::bigint";
    std::string query = "WITH next_id AS (SELECT nextval('files_id_seq') AS id) "
                        "INSERT INTO files (id, user_id, folder_id, encrypted_name, name_hash, encrypted_fdk, size_bytes, total_chunks, "
                        "proxy_external_file_id, proxy_size_bytes, proxy_encrypted_fdk, is_hidden, physical_path) "
                        "SELECT next_id.id, " +
                        std::to_string(user_id) + ", " +
                        f_id + ", " +
                        txn.quote(enc_name) + ", " +
                        txn.quote(name_hash) + ", " +
                        txn.quote(encrypted_fdk) + ", " +
                        std::to_string(size_bytes) + ", " +
                        std::to_string(total_chunks) + ", " +
                        proxy_ext_id + ", " +
                        proxy_size + ", " +
                        proxy_fdk + ", " +
                        (is_hidden ? "TRUE" : "FALSE") + ", "
                        "next_id.id::text || '.dat' FROM next_id RETURNING id";
    int file_id;
    try {
        file_id = txn.exec(query).one_field().as<int>();
    } catch (const pqxx::unique_violation&) {
        throw std::runtime_error("FILE_ALREADY_EXISTS");
    }

    txn.commit();
    return file_id;
}

namespace {
void validate_local_chunk_target(const pqxx::result& file, int chunk_index, size_t binary_size) {
    if (file.empty()) throw std::runtime_error("NOT_FOUND");
    if (file[0][0].as<std::string>() != "local") {
        throw std::runtime_error("INVALID_STORAGE_PROVIDER");
    }
    if (file[0][1].as<bool>()) throw std::runtime_error("UPLOAD_ALREADY_COMPLETE");

    const int total_chunks = file[0][3].as<int>();
    if (chunk_index < 0 || chunk_index >= total_chunks) {
        throw std::runtime_error("INVALID_CHUNK_INDEX");
    }

    const auto expected_size = expected_local_chunk_size(
        file[0][2].as<uint64_t>(), total_chunks, chunk_index);
    if (!expected_size.has_value() || binary_size != *expected_size) {
        throw std::runtime_error("INVALID_CHUNK_SIZE");
    }
}
}

bool FileManager::store_local_chunk(uint64_t file_id, uint64_t user_id, int chunk_index,
                                     const std::string& binary_data, FileChunker& chunker) {
    // A kernel range lock covers validation, I/O and the outcome of the
    // transaction. Other ranges remain writable, even by another replica.
    const auto lease = chunker.lock_write(file_id, chunk_index);
    // Two-int advisory locks use a separate key space from user-level bigint
    // locks. Indexes are nonnegative, so reserve negative keys for receipts.
    const int lock_id = static_cast<int>(file_id & 0x7fffffffULL);
    const int lock_index = ~chunk_index;
    bool acknowledged = false;
    bool already_complete = false;
    uint64_t required_length = 0;
    bool allow_create = false;
    {
        auto conn = pool_.acquire_connection();
        pqxx::nontransaction txn(*conn);
        // Only a crashed writer can have an outstanding COMMIT after its
        // descriptor closed. Wait for that exact receipt, then take a fresh
        // snapshot. Do not mark the file row FOR UPDATE on every preflight.
        txn.exec("SELECT pg_advisory_xact_lock($1::int,$2::int)", pqxx::params{lock_id, lock_index});
        const auto file = txn.exec(
            "SELECT storage_provider, is_upload_complete, size_bytes, total_chunks, "
            "uploaded_chunks_count, greatest(created_at,updated_at)<now()-interval '3 hours', "
            "EXISTS(SELECT FROM file_chunks WHERE file_id=$1 AND chunk_index=$3), "
            "(SELECT max(chunk_index) FROM file_chunks WHERE file_id=$1) "
            "FROM files WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL",
            pqxx::params{file_id, user_id, chunk_index});
        if (file.empty()) throw std::runtime_error("NOT_FOUND");
        already_complete = file[0][1].as<bool>();
        acknowledged = file[0][6].as<bool>();
        allow_create = file[0][7].is_null();
        if (allow_create && file[0][4].as<int>() != 0)
            throw std::runtime_error("UPLOAD_PROGRESS_CONFLICT");
        if (!allow_create) {
            const auto highest = file[0][7].as<uint64_t>();
            required_length = std::min(file[0][2].as<uint64_t>(),
                                       (highest + 1) * FileChunker::MAX_CHUNK_SIZE);
        }
        if (already_complete && acknowledged && file[0][0].as<std::string>() == "local") {
            const auto expected = expected_local_chunk_size(file[0][2].as<uint64_t>(),file[0][3].as<int>(),chunk_index);
            if (!expected || *expected != binary_data.size()) throw std::runtime_error("UPLOAD_ALREADY_COMPLETE");
        } else {
            validate_local_chunk_target(file, chunk_index, binary_data.size());
            if (!acknowledged && file[0][5].as<bool>(false)) {
                // A resumed upload near expiry must survive GC during I/O.
                const auto active = txn.exec(
                    "UPDATE files SET updated_at=now() "
                    "WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL AND NOT is_upload_complete RETURNING id",
                    pqxx::params{file_id, user_id});
                if (active.empty()) throw std::runtime_error("NOT_FOUND");
            }
        }
    }

    if (acknowledged) {
        const size_t offset = static_cast<size_t>(chunk_index) * FileChunker::MAX_CHUNK_SIZE;
        if (chunker.read_file_portion(file_id, offset, binary_data.size()) != binary_data)
            throw std::runtime_error(already_complete ? "UPLOAD_ALREADY_COMPLETE" : "CHUNK_CONTENT_CONFLICT");
        return already_complete;
    }

    // A write at a later offset could recreate the length of a truncated
    // object with holes. Never mask loss of a previously acknowledged range.
    if (!allow_create && chunker.try_get_file_size(file_id).value_or(0) < required_length)
        throw std::runtime_error("CHUNK_WRITE_FAILED");
    if (!chunker.write_chunk(file_id, chunk_index, binary_data, allow_create)) {
        throw std::runtime_error("CHUNK_WRITE_FAILED");
    }

    // Etapa 3: transacao curta com FOR UPDATE confirma que o arquivo segue ativo antes do commit.
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    const auto file = txn.exec(
        "SELECT storage_provider, is_upload_complete, size_bytes, total_chunks, "
        "pg_advisory_xact_lock($3::int,$4::int) "
        "FROM files WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL FOR UPDATE",
        pqxx::params{file_id, user_id, lock_id, lock_index});
    validate_local_chunk_target(file, chunk_index, binary_data.size());

    const auto progress = txn.exec(
        "WITH receipt AS ("
        "  INSERT INTO file_chunks (file_id, chunk_index) VALUES ($1, $2) "
        "  ON CONFLICT DO NOTHING RETURNING file_id"
        ") UPDATE files SET "
        "uploaded_chunks_count = uploaded_chunks_count + 1, updated_at=statement_timestamp(), "
        "is_upload_complete = (uploaded_chunks_count + 1 = total_chunks) "
        "WHERE id = (SELECT file_id FROM receipt) AND user_id = $3 AND deleted_at IS NULL "
        "AND is_upload_complete = FALSE AND uploaded_chunks_count < total_chunks "
        "RETURNING is_upload_complete",
        pqxx::params{file_id, chunk_index, user_id});
    if (progress.size() != 1) throw std::runtime_error("UPLOAD_PROGRESS_CONFLICT");
    const bool completed = progress.one_field().as<bool>();
    // Completion and the last ACK publish the sparse file atomically to readers.
    if (completed && chunker.get_file_size(file_id) != file[0][2].as<uint64_t>()) {
        throw std::runtime_error("CHUNK_WRITE_FAILED");
    }
    txn.commit();
    return completed;
}

bool FileManager::can_user_download(uint64_t file_id, uint64_t user_id) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    auto result = txn.exec(
        "SELECT is_upload_complete FROM files WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL",
        pqxx::params{file_id, user_id}
    );
    txn.commit();

    if (result.empty()) {
        throw std::runtime_error("NOT_FOUND");
    }

    if (!result[0][0].as<bool>()) {
        throw std::runtime_error("INCOMPLETE");
    }

    return true;
}


void FileManager::cancel_pending_local_upload(uint64_t file_id, uint64_t user_id, FileChunker& chunker) {
    const auto lease = chunker.lock_write(file_id, std::nullopt);
    {
        auto conn = pool_.acquire_connection();
        pqxx::work txn(*conn);
        txn.exec("SELECT id FROM users WHERE id = $1 FOR UPDATE", pqxx::params{user_id});
        const auto row = txn.exec(
            "SELECT is_upload_complete, size_bytes FROM files "
            "WHERE id = $1 AND user_id = $2 AND storage_provider = 'local' "
            "AND deleted_at IS NULL FOR UPDATE",
            pqxx::params{file_id, user_id});
        if (row.empty()) throw std::runtime_error("NOT_FOUND");
        if (row[0][0].as<bool>()) throw std::runtime_error("UPLOAD_COMPLETE");
        txn.exec("DELETE FROM files WHERE id = $1", pqxx::params{file_id});
        txn.exec(
            "UPDATE users SET used_storage_bytes = GREATEST(0, used_storage_bytes - $1) WHERE id = $2",
            pqxx::params{row[0][1].as<uint64_t>(), user_id});
        txn.commit();
    }
    chunker.delete_file(file_id);
}

std::vector<crow::json::wvalue> FileManager::get_pending_uploads(uint64_t user_id,
                                                                 int limit, int offset) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);

    auto result = txn.exec(
        "SELECT id, folder_id, encrypted_name, size_bytes, total_chunks, encrypted_fdk, storage_provider, external_storage_id, uploaded_chunks_count FROM files "
        "WHERE user_id = $1 AND is_upload_complete = false AND deleted_at IS NULL AND is_hidden = false "
        "ORDER BY id DESC LIMIT $2 OFFSET $3",
        pqxx::params{user_id, limit, offset}
    );

    std::vector<crow::json::wvalue> files;
    for (const auto& row : result) {
        crow::json::wvalue item;
        item["id"] = row[0].as<int>();

        if (row[1].is_null()) {
            item["folder_id"] = nullptr;
        } else {
            item["folder_id"] = row[1].as<int>();
        }

        item["encrypted_name"] = row[2].as<std::string>();
        item["size_bytes"] = row[3].as<int64_t>();
        item["total_chunks"] = row[4].as<int>();
        item["encrypted_fdk"] = row[5].as<std::string>();
        item["storage_provider"] = row[6].as<std::string>();
        item["external_storage_id"] = row[7].is_null()
            ? crow::json::wvalue(nullptr)
            : crow::json::wvalue(row[7].as<int64_t>());
        item["uploaded_chunks_count"] = row[8].as<int>();

        files.push_back(std::move(item));
    }

    txn.commit();
    return files;
}

PendingGoogleRecoveryFile FileManager::get_pending_google_recovery_file(uint64_t file_id, uint64_t user_id) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    auto result = txn.exec(
        "SELECT f.name_hash, f.storage_provider, f.external_storage_id, f.is_upload_complete, f.size_bytes, "
        "(s.id IS NOT NULL), s.root_folder_id "
        "FROM files f "
        "LEFT JOIN user_external_storages s ON s.id = f.external_storage_id "
        "AND s.user_id = f.user_id AND s.provider = 'google_drive' AND s.is_unlinking = FALSE "
        "WHERE f.id = $1 AND f.user_id = $2 AND f.deleted_at IS NULL",
        pqxx::params{file_id, user_id});
    txn.commit();

    if (result.empty()) throw std::runtime_error("NOT_FOUND");
    if (result[0][3].as<bool>()) throw std::runtime_error("UPLOAD_COMPLETE");
    if (result[0][1].as<std::string>() != "google_drive") {
        throw std::runtime_error("STORAGE_PROVIDER_MISMATCH");
    }
    if (result[0][2].is_null() || !result[0][5].as<bool>()) throw std::runtime_error("STORAGE_NOT_FOUND");

    return PendingGoogleRecoveryFile{
        result[0][2].as<uint64_t>(),
        result[0][0].as<std::string>(),
        result[0][4].as<uint64_t>(),
        result[0][6].as<std::string>(""),
    };
}

PendingGoogleRecoveryFile FileManager::mark_pending_google_upload_cancelled(uint64_t file_id, uint64_t user_id) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    const auto result = txn.exec(
        "SELECT f.name_hash, f.storage_provider, f.external_storage_id, f.is_upload_complete, "
        "f.external_file_id, f.size_bytes, "
        "EXISTS (SELECT 1 FROM user_external_storages s "
        "WHERE s.id = f.external_storage_id AND s.user_id = f.user_id "
        "AND s.provider = 'google_drive' AND s.is_unlinking = FALSE) "
        "FROM files f WHERE f.id = $1 AND f.user_id = $2 FOR UPDATE",
        pqxx::params{file_id, user_id});

    if (result.empty()) throw std::runtime_error("NOT_FOUND");
    if (result[0][3].as<bool>()) throw std::runtime_error("UPLOAD_COMPLETE");
    if (result[0][1].is_null() || result[0][1].as<std::string>() != "google_drive") {
        throw std::runtime_error("STORAGE_PROVIDER_MISMATCH");
    }
    if (!result[0][4].is_null()) throw std::runtime_error("EXTERNAL_UPLOAD_ALREADY_FINALIZED");
    if (result[0][2].is_null() || !result[0][6].as<bool>()) {
        throw std::runtime_error("STORAGE_NOT_FOUND");
    }

    const auto marked = txn.exec(
        // Detached internal cleanup rows are GC-owned and must not re-enter Trash/folder lifecycle.
        "UPDATE files SET deleted_at = COALESCE(deleted_at, CURRENT_TIMESTAMP), "
        "is_external_cleanup_pending = TRUE, folder_id = NULL "
        "WHERE id = $1 AND user_id = $2 AND storage_provider = 'google_drive' "
        "AND is_upload_complete = FALSE AND external_file_id IS NULL "
        "AND external_storage_id IS NOT NULL "
        "RETURNING name_hash, external_storage_id, size_bytes",
        pqxx::params{file_id, user_id});
    if (marked.empty()) throw std::runtime_error("NOT_FOUND");
    txn.commit();

    return PendingGoogleRecoveryFile{
        marked[0][1].as<uint64_t>(),
        marked[0][0].as<std::string>(),
        marked[0][2].as<uint64_t>(),
    };
}

void FileManager::require_pending_local_recovery_file(uint64_t file_id, uint64_t user_id) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    auto result = txn.exec(
        "SELECT storage_provider, is_upload_complete, "
        "EXISTS (SELECT 1 FROM file_chunks WHERE file_id = files.id AND chunk_index = 0) "
        "FROM files WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL",
        pqxx::params{file_id, user_id});
    txn.commit();

    if (result.empty()) throw std::runtime_error("NOT_FOUND");
    if (result[0][1].as<bool>()) throw std::runtime_error("UPLOAD_COMPLETE");
    if (result[0][0].is_null() || result[0][0].as<std::string>() != "local") {
        throw std::runtime_error("STORAGE_PROVIDER_MISMATCH");
    }
    if (!result[0][2].as<bool>()) throw std::runtime_error("RECOVERY_CHUNK_ZERO_MISSING");
}


std::vector<int> FileManager::get_uploaded_chunks(uint64_t file_id, uint64_t user_id) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);

    auto result = txn.exec(
        "SELECT is_upload_complete FROM files WHERE id = $1 AND user_id = $2",
        pqxx::params{file_id, user_id}
    );

    if (result.empty()) {
        throw std::runtime_error("NOT_FOUND");
    }

    if (result[0][0].as<bool>()) {
        throw std::runtime_error("ALREADY_COMPLETE");
    }

    auto chunks_result = txn.exec(
        "SELECT chunk_index FROM file_chunks WHERE file_id = $1 ORDER BY chunk_index ASC",
        pqxx::params{file_id}
    );

    std::vector<int> chunks;
    for (const auto& row : chunks_result) {
        chunks.push_back(row[0].as<int>());
    }

    txn.commit();
    return chunks;
}




int FileManager::init_external_upload(uint64_t user_id, std::optional<uint64_t> folder_id,
                                       const std::string& enc_name, const std::string& name_hash,
                                       const std::string& encrypted_fdk,
                                       uint64_t size_bytes, const std::string& storage_provider,
                                       std::optional<uint64_t> external_storage_id,
                                       std::optional<std::string> proxy_external_file_id,
                                       std::optional<uint64_t> proxy_size_bytes,
                                       std::optional<std::string> proxy_encrypted_fdk,
                                       bool is_hidden) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);

    if (folder_id.has_value()) {
        txn.exec("SELECT pg_advisory_xact_lock($1::bigint)", pqxx::params{user_id});
        auto folder_check = txn.exec(
            "SELECT id FROM folders WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL",
            pqxx::params{folder_id.value(), user_id}
        );
        if (folder_check.empty()) {
            throw std::runtime_error("FORBIDDEN");
        }
    }

    if (storage_provider == "google_drive" && external_storage_id.has_value()) {
        const auto storage = txn.exec(
            "SELECT id FROM user_external_storages "
            "WHERE id = $1 AND user_id = $2 AND provider = 'google_drive' "
            "AND is_unlinking = FALSE FOR SHARE",
            pqxx::params{external_storage_id.value(), user_id});
        if (storage.empty()) {
            throw std::runtime_error("EXTERNAL_UPLOAD_INIT_CONFLICT");
        }
    }

    auto check_quota = txn.exec(
        "SELECT used_storage_bytes, max_files, file_count FROM users WHERE id = $1 FOR UPDATE",
        pqxx::params{user_id}
    );
    if (check_quota.empty()) throw std::runtime_error("NOT_FOUND");
    const uint64_t max_files = check_quota[0][1].as<uint64_t>();
    const uint64_t used_files = check_quota[0][2].as<uint64_t>();
    if (used_files >= max_files) {
        throw std::runtime_error("FILE_LIMIT_EXCEEDED");
    }
    const uint64_t metadata_cost = 2048;
    txn.exec("UPDATE users SET used_storage_bytes = used_storage_bytes + $1 WHERE id = $2",
             pqxx::params{metadata_cost, user_id});

    pqxx::result conflict_check;
    if (folder_id.has_value()) {
        conflict_check = txn.exec(
            "SELECT is_upload_complete FROM files WHERE user_id = $1 AND folder_id = $2 AND name_hash = $3 AND deleted_at IS NULL",
            pqxx::params{user_id, folder_id.value(), name_hash}
        );
    } else {
        conflict_check = txn.exec(
            "SELECT is_upload_complete FROM files WHERE user_id = $1 AND folder_id IS NULL AND name_hash = $2 AND deleted_at IS NULL",
            pqxx::params{user_id, name_hash}
        );
    }

    if (!conflict_check.empty()) {
        throw std::runtime_error(conflict_check[0][0].as<bool>()
            ? "FILE_ALREADY_EXISTS" : "UPLOAD_NAME_IN_USE");
    }

    std::string proxy_ext_id = proxy_external_file_id.has_value() ? txn.quote(proxy_external_file_id.value()) : "NULL";
    std::string proxy_size = proxy_size_bytes.has_value() ? std::to_string(proxy_size_bytes.value()) : "NULL";
    std::string proxy_fdk = proxy_encrypted_fdk.has_value() ? txn.quote(proxy_encrypted_fdk.value()) : "NULL";

    std::string f_id = folder_id.has_value() ? std::to_string(folder_id.value()) : "NULL";
    std::string ext_id = external_storage_id.has_value() ? std::to_string(external_storage_id.value()) : "NULL";

    std::string query = "INSERT INTO files (user_id, folder_id, encrypted_name, name_hash, encrypted_fdk, size_bytes, total_chunks, "
                        "is_upload_complete, storage_provider, external_storage_id, proxy_external_file_id, proxy_size_bytes, "
                        "proxy_encrypted_fdk, is_hidden) VALUES (" +
                        std::to_string(user_id) + ", " +
                        f_id + ", " +
                        txn.quote(enc_name) + ", " +
                        txn.quote(name_hash) + ", " +
                        txn.quote(encrypted_fdk) + ", " +
                        std::to_string(size_bytes) + ", " +
                        "0, FALSE, " +
                        txn.quote(storage_provider) + ", " +
                        ext_id + ", " +
                        proxy_ext_id + ", " +
                        proxy_size + ", " +
                        proxy_fdk + ", " +
                        (is_hidden ? "TRUE" : "FALSE") +
                        ") RETURNING id";
    int file_id;
    try {
        file_id = txn.exec(query).one_field().as<int>();
    } catch (const pqxx::unique_violation&) {
        throw std::runtime_error("FILE_ALREADY_EXISTS");
    }
    txn.commit();
    return file_id;
}

std::vector<BatchInitResult> FileManager::batch_init_uploads(uint64_t user_id, const std::vector<BatchInitItem>& files) {
    if (files.empty()) return {};

    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);

    uint64_t total_local_bytes = 0;
    uint64_t total_metadata_cost = 0;
    const uint64_t metadata_cost = 2048;

    std::vector<uint64_t> google_storage_ids;
    std::vector<uint64_t> folder_ids;
    for (const auto& file : files) {
        if (file.folder_id.has_value()) {
            folder_ids.push_back(file.folder_id.value());
        }
        if (file.storage_provider == "google_drive") {
            if (!file.external_storage_id.has_value()) {
                throw std::runtime_error("EXTERNAL_UPLOAD_INIT_CONFLICT");
            }
            google_storage_ids.push_back(file.external_storage_id.value());
        }
        if (file.storage_provider == "local") {
            total_local_bytes += file.size_bytes;
        } else {
            total_metadata_cost += metadata_cost;
        }
    }

    if (!folder_ids.empty()) {
        txn.exec("SELECT pg_advisory_xact_lock($1::bigint)", pqxx::params{user_id});
    }

    if (!google_storage_ids.empty()) {
        std::sort(google_storage_ids.begin(), google_storage_ids.end());
        google_storage_ids.erase(
            std::unique(google_storage_ids.begin(), google_storage_ids.end()), google_storage_ids.end());
        const auto storages = txn.exec(
            "SELECT id FROM user_external_storages "
            "WHERE id = ANY($1::bigint[]) AND user_id = $2 AND provider = 'google_drive' "
            "AND is_unlinking = FALSE FOR SHARE",
            pqxx::params{google_storage_ids, user_id});
        if (static_cast<size_t>(storages.size()) != google_storage_ids.size()) {
            throw std::runtime_error("EXTERNAL_UPLOAD_INIT_CONFLICT");
        }
    }

    if (!folder_ids.empty()) {
        std::sort(folder_ids.begin(), folder_ids.end());
        folder_ids.erase(std::unique(folder_ids.begin(), folder_ids.end()), folder_ids.end());
        const auto folder_count = txn.exec(
            "SELECT COUNT(*) FROM folders WHERE id = ANY($1::bigint[]) AND user_id = $2 AND deleted_at IS NULL",
            pqxx::params{folder_ids, user_id});
        if (folder_count.empty() || folder_count[0][0].as<size_t>() != folder_ids.size()) {
            throw std::runtime_error("FORBIDDEN_FOLDER");
        }
    }

    uint64_t total_cost = total_local_bytes + total_metadata_cost;

    auto check_limits = txn.exec(
        "SELECT used_storage_bytes, max_storage_bytes, max_files, file_count FROM users WHERE id = $1 FOR UPDATE",
        pqxx::params{user_id}
    );
    if (check_limits.empty()) throw std::runtime_error("NOT_FOUND");
    const uint64_t used = check_limits[0][0].as<uint64_t>();
    const uint64_t max = check_limits[0][1].as<uint64_t>();
    const uint64_t max_files = check_limits[0][2].as<uint64_t>();
    const uint64_t effective_max = local_storage_policy_.effective_max_bytes(max);
    if (total_local_bytes > 0 && effective_max > 0 &&
        (total_cost > effective_max || used > effective_max - total_cost)) {
        throw std::runtime_error("QUOTA_EXCEEDED");
    }
    const uint64_t used_files = check_limits[0][3].as<uint64_t>();
    if (used_files + files.size() > max_files) {
        throw std::runtime_error("FILE_LIMIT_EXCEEDED");
    }

    txn.exec("UPDATE users SET used_storage_bytes = used_storage_bytes + $1 WHERE id = $2",
             pqxx::params{total_cost, user_id});

    std::string query = "INSERT INTO files (id, user_id, folder_id, encrypted_name, name_hash, encrypted_fdk, "
                        "size_bytes, total_chunks, is_upload_complete, storage_provider, external_storage_id, "
                        "proxy_external_file_id, proxy_size_bytes, proxy_encrypted_fdk, is_hidden, physical_path) "
                        "SELECT v.id, v.user_id, v.folder_id, v.encrypted_name, v.name_hash, v.encrypted_fdk, "
                        "v.size_bytes, v.total_chunks, v.is_upload_complete, v.storage_provider, v.external_storage_id, "
                        "v.proxy_external_file_id, v.proxy_size_bytes, v.proxy_encrypted_fdk, v.is_hidden, "
                        "CASE WHEN v.storage_provider = 'local' THEN v.id::text || '.dat' ELSE NULL END "
                        "FROM (VALUES ";

    for (size_t i = 0; i < files.size(); ++i) {
        if (i > 0) query += ", ";

        std::string f_id = files[i].folder_id.has_value() ? std::to_string(files[i].folder_id.value()) + "::bigint" : "NULL::bigint";
        std::string ext_id = files[i].external_storage_id.has_value() ? std::to_string(files[i].external_storage_id.value()) + "::bigint" : "NULL::bigint";
        int chunks = files[i].storage_provider == "local" ? files[i].total_chunks : 0;
        // External uploads become complete only after finalize_external_upload stores the provider ID.
        bool is_complete = false;

        std::string proxy_ext_id = files[i].proxy_external_file_id.has_value() ? txn.quote(files[i].proxy_external_file_id.value()) : "NULL::text";
        std::string proxy_size = files[i].proxy_size_bytes.has_value() ? std::to_string(files[i].proxy_size_bytes.value()) + "::bigint" : "NULL::bigint";
        std::string proxy_fdk = files[i].proxy_encrypted_fdk.has_value() ? txn.quote(files[i].proxy_encrypted_fdk.value()) : "NULL::text";
        std::string is_hidden = files[i].is_hidden ? "TRUE" : "FALSE";

        query += "(nextval('files_id_seq'), " +
                 std::to_string(user_id) + ", " +
                 f_id + ", " +
                 txn.quote(files[i].enc_name) + ", " +
                 txn.quote(files[i].name_hash) + ", " +
                 txn.quote(files[i].encrypted_fdk) + ", " +
                 std::to_string(files[i].size_bytes) + ", " +
                 std::to_string(chunks) + ", " +
                 (is_complete ? "TRUE" : "FALSE") + ", " +
                 txn.quote(files[i].storage_provider) + ", " +
                 ext_id + ", " +
                 proxy_ext_id + ", " +
                 proxy_size + ", " +
                 proxy_fdk + ", " +
                 is_hidden + ")";
    }

    query += ") AS v(id, user_id, folder_id, encrypted_name, name_hash, encrypted_fdk, "
             "size_bytes, total_chunks, is_upload_complete, storage_provider, external_storage_id, "
             "proxy_external_file_id, proxy_size_bytes, proxy_encrypted_fdk, is_hidden) "
             "RETURNING id, folder_id, name_hash, storage_provider";

    std::vector<BatchInitResult> results;

    try {
        auto result = txn.exec(query);
        results.reserve(result.size());
        for (auto row : result) {
            BatchInitResult res;
            res.file_id = row[0].as<int>();
            if (row[1].is_null()) res.folder_id = std::nullopt;
            else res.folder_id = row[1].as<uint64_t>();
            res.name_hash = row[2].as<std::string>();
            res.storage_provider = row[3].as<std::string>();
            results.push_back(res);
        }

        txn.commit();
        return results;
    } catch (const pqxx::unique_violation& e) {
        throw std::runtime_error("FILE_ALREADY_EXISTS");
    }
}

void FileManager::finalize_external_upload(uint64_t file_id, uint64_t user_id,
                                            const std::string& external_file_id,
                                            std::optional<uint64_t> verified_storage) {
    if (external_file_id.empty()) {
        throw std::invalid_argument("EXTERNAL_FILE_ID_REQUIRED");
    }

    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);

    auto result = txn.exec(
        "SELECT user_id, storage_provider, is_upload_complete, external_storage_id, external_file_id FROM files "
        "WHERE id = $1 AND deleted_at IS NULL",
        pqxx::params{file_id}
    );

    if (result.empty()) {
        throw std::runtime_error("NOT_FOUND");
    }

    if (result[0]["user_id"].as<uint64_t>() != user_id) {
        throw std::runtime_error("FORBIDDEN");
    }

    std::string provider = result[0]["storage_provider"].as<std::string>();
    bool already_complete = result[0]["is_upload_complete"].as<bool>();

    if (provider == "local") {
        throw std::runtime_error("INVALID_STORAGE_PROVIDER");
    }

    if (already_complete) {
        if (result[0]["external_file_id"].as<std::string>("") == external_file_id) return;
        throw std::runtime_error("ALREADY_COMPLETE");
    }

    if (result[0]["external_storage_id"].is_null()) {
        throw std::runtime_error("EXTERNAL_STORAGE_UNAVAILABLE");
    }
    const auto external_storage_id = result[0]["external_storage_id"].as<uint64_t>();

    if (verified_storage && *verified_storage != external_storage_id) throw std::runtime_error("FINALIZE_CONFLICT");
    const auto storage = txn.exec(
        "SELECT id FROM user_external_storages "
        "WHERE id = $1 AND user_id = $2 AND provider = 'google_drive' "
        "AND is_unlinking = FALSE FOR SHARE",
        pqxx::params{external_storage_id, user_id}
    );
    if (storage.empty()) {
        throw std::runtime_error("EXTERNAL_STORAGE_UNAVAILABLE");
    }

    const auto updated = txn.exec(
        "UPDATE files SET external_file_id = $1, is_upload_complete = TRUE "
        "WHERE id = $2 AND user_id = $3 AND deleted_at IS NULL "
        "AND storage_provider = 'google_drive' AND external_storage_id = $4 "
        "AND is_upload_complete = FALSE RETURNING id",
        pqxx::params{external_file_id, file_id, user_id, external_storage_id}
    );
    if (updated.empty()) {
        if (!txn.exec("SELECT 1 FROM files WHERE id=$1 AND user_id=$2 AND external_file_id=$3 "
                      "AND external_storage_id=$4 AND deleted_at IS NULL AND is_upload_complete",
                      pqxx::params{file_id, user_id, external_file_id, external_storage_id}).empty()) return;
        throw std::runtime_error("FINALIZE_CONFLICT");
    }

    txn.commit();
}

DownloadMetadata FileManager::get_download_metadata(uint64_t file_id, uint64_t user_id) {
    auto conn = pool_.acquire_connection();
    const auto started = NanikaTelemetry::Clock::now();
    const auto result = [&] {
        try {
            pqxx::work txn(*conn);
            auto rows = txn.exec(
                "SELECT storage_provider, is_upload_complete, encrypted_name, size_bytes, "
                "external_file_id, external_storage_id "
                "FROM files WHERE id = $1 AND user_id = $2",
                pqxx::params{file_id, user_id});
            txn.commit();
            return rows;
        } catch (...) {
            NanikaTelemetry::observe("postgres_file_lookup", "query_error", started);
            throw;
        }
    }();
    NanikaTelemetry::observe("postgres_file_lookup", result.empty() ? "not_found" : "success", started);

    if (result.empty()) {
        throw std::runtime_error("NOT_FOUND");
    }

    DownloadMetadata metadata;
    metadata.storage_provider = result[0][0].is_null()
        ? "local" : result[0][0].as<std::string>();
    metadata.is_upload_complete = result[0][1].as<bool>();
    metadata.encrypted_name = result[0][2].as<std::string>();
    metadata.size_bytes = result[0][3].as<uint64_t>();
    if (!result[0][4].is_null()) {
        metadata.external_file_id = result[0][4].as<std::string>();
    }
    if (!result[0][5].is_null()) {
        metadata.external_storage_id = result[0][5].as<uint64_t>();
    }
    return metadata;
}

std::string FileManager::get_storage_provider(uint64_t file_id, uint64_t user_id) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);

    auto result = txn.exec(
        "SELECT storage_provider FROM files WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL",
        pqxx::params{file_id, user_id}
    );

    txn.commit();

    if (result.empty()) {
        throw std::runtime_error("NOT_FOUND");
    }

    return result[0][0].is_null() ? "local" : result[0][0].as<std::string>();
}


std::vector<ExternalSyncFile> FileManager::get_external_sync_map(
    uint64_t user_id, uint64_t external_storage_id, uint64_t after_id, std::optional<int> limit) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);

    const std::string query =
        "SELECT id, external_file_id FROM files "
        "WHERE user_id = $1 AND external_storage_id = $2 AND deleted_at IS NULL AND external_file_id IS NOT NULL";
    auto result = limit
        ? txn.exec(query + " AND id > $3 ORDER BY id LIMIT $4",
                   pqxx::params{user_id, external_storage_id, after_id, *limit})
        : txn.exec(query, pqxx::params{user_id, external_storage_id});
    txn.commit();

    std::vector<ExternalSyncFile> map;
    map.reserve(result.size());
    for (const auto& row : result) {
        map.push_back({
            row[0].as<uint64_t>(),
            row[1].as<std::string>()
        });
    }
    return map;
}

void FileManager::cleanup_external_sync(uint64_t user_id, uint64_t external_storage_id, const std::vector<std::string>& missing_external_ids) {
    if (missing_external_ids.empty()) return;

    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);

    std::string array_literal = "{";
    for (size_t i = 0; i < missing_external_ids.size(); ++i) {
        if (i > 0) array_literal += ",";
        array_literal += "\"" + txn.esc(missing_external_ids[i]) + "\"";
    }
    array_literal += "}";


    txn.exec(
        "UPDATE files SET deleted_at = CURRENT_TIMESTAMP "
        "WHERE user_id = $1 AND external_storage_id = $2 AND external_file_id = ANY($3::text[]) AND deleted_at IS NULL",
        pqxx::params{user_id, external_storage_id, array_literal}
    );

    txn.commit();
}
