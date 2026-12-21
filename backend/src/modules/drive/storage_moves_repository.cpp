#include "FileManager.hpp"
#include "infrastructure/database/DatabasePool.hpp"
#include "infrastructure/storage/FileChunker.hpp"
#include <pqxx/pqxx>
#include <algorithm>
#include <exception>
#include <unordered_map>
#include <unordered_set>

namespace {

void schedule_google_reconciliation(pqxx::transaction_base& txn, uint64_t move_id, uint64_t storage_id) {
    txn.exec(
        "INSERT INTO pending_storage_move_reconciliations "
        "(move_job_id,external_storage_id,expires_at) VALUES($1,$2,CURRENT_TIMESTAMP+INTERVAL '7 days') "
        "ON CONFLICT (move_job_id) DO NOTHING",
        pqxx::params{move_id, storage_id});
}

void cleanup_uncommitted_local_targets(pqxx::transaction_base& txn, FileChunker* chunker, uint64_t move_id) {
    if (!chunker) return;
    const auto move = txn.exec(
        "SELECT j.file_id,j.source_provider,j.target_provider,f.storage_provider "
        "FROM storage_move_jobs j JOIN files f ON f.id=j.file_id "
        "WHERE j.id=$1 FOR UPDATE",
        pqxx::params{move_id});
    if (move.empty() || move[0][1].as<std::string>() != "google_drive" ||
        move[0][2].as<std::string>() != "local" || move[0][3].as<std::string>() != "google_drive") return;

    const uint64_t file_id = move[0][0].as<uint64_t>();
    struct Item { uint64_t id; bool proxy; };
    std::vector<Item> items;
    for (const auto& row : txn.exec("SELECT id,role FROM storage_move_items WHERE move_job_id=$1 FOR UPDATE", pqxx::params{move_id})) {
        items.push_back({row[0].as<uint64_t>(), row[1].as<std::string>() == "proxy"});
    }
    for (const auto& item : items) {
        chunker->delete_move_file(item.id);
        chunker->delete_uncommitted_move_target(file_id, item.proxy);
    }
}

void restore_uncommitted_local_source(pqxx::transaction_base& txn, FileChunker* chunker, uint64_t move_id) {
    if (!chunker) return;
    const auto move = txn.exec(
        "SELECT j.file_id,j.source_provider,j.target_provider,f.storage_provider,f.size_bytes,f.proxy_size_bytes "
        "FROM storage_move_jobs j JOIN files f ON f.id=j.file_id WHERE j.id=$1 FOR UPDATE",
        pqxx::params{move_id});
    if (move.empty() || move[0][1].as<std::string>() != "local" ||
        move[0][2].as<std::string>() != "google_drive" || move[0][3].as<std::string>() != "local") return;

    const uint64_t file_id = move[0][0].as<uint64_t>();
    const uint64_t original_size = move[0][4].as<uint64_t>();
    const std::optional<uint64_t> proxy_size = move[0][5].is_null()
        ? std::nullopt : std::optional<uint64_t>(move[0][5].as<uint64_t>());

    const auto canonical_size = chunker->try_get_file_size(file_id);
    const auto quarantined_size = chunker->try_get_quarantined_file_size(move_id);
    if (canonical_size && quarantined_size) throw std::runtime_error("STORAGE_MOVE_TARGET_CONFLICT");
    if (!canonical_size && !quarantined_size) throw std::runtime_error("STORAGE_MOVE_TARGET_INCOMPLETE");
    if ((canonical_size && *canonical_size != original_size) ||
        (quarantined_size && *quarantined_size != original_size)) {
        throw std::runtime_error("STORAGE_MOVE_TARGET_INCOMPLETE");
    }

    const auto canonical_proxy_size = chunker->try_get_proxy_file_size(file_id);
    const auto quarantined_proxy_size = chunker->try_get_quarantined_proxy_size(move_id);
    if (!proxy_size.has_value()) {
        if (canonical_proxy_size || quarantined_proxy_size) throw std::runtime_error("STORAGE_MOVE_TARGET_CONFLICT");
    } else {
        if (canonical_proxy_size && quarantined_proxy_size) throw std::runtime_error("STORAGE_MOVE_TARGET_CONFLICT");
        if (!canonical_proxy_size && !quarantined_proxy_size) throw std::runtime_error("STORAGE_MOVE_TARGET_INCOMPLETE");
        if ((canonical_proxy_size && *canonical_proxy_size != *proxy_size) ||
            (quarantined_proxy_size && *quarantined_proxy_size != *proxy_size)) {
            throw std::runtime_error("STORAGE_MOVE_TARGET_INCOMPLETE");
        }
    }

    if (quarantined_size) chunker->restore_quarantined_file(file_id, move_id);
    if (quarantined_proxy_size) chunker->restore_quarantined_proxy(file_id, move_id);
}

crow::json::wvalue build_storage_move_item_json(const pqxx::row& item_row) {
    crow::json::wvalue item;
    item["id"] = item_row["id"].as<int64_t>();
    item["file_id"] = item_row["file_id"].as<int64_t>();
    item["role"] = item_row["role"].as<std::string>();
    if (!item_row["source_external_file_id"].is_null()) {
        item["source_external_file_id"] = item_row["source_external_file_id"].as<std::string>();
    }
    if (!item_row["target_external_file_id"].is_null()) {
        item["target_external_file_id"] = item_row["target_external_file_id"].as<std::string>();
    }
    item["total_bytes"] = item_row["total_bytes"].as<int64_t>();
    item["transferred_bytes"] = item_row["transferred_bytes"].as<int64_t>();
    item["status"] = item_row["status"].as<std::string>();
    return item;
}

crow::json::wvalue build_storage_move_json(const pqxx::row& row,
                                           std::vector<crow::json::wvalue> items) {
    crow::json::wvalue job;
    job["id"] = row["id"].as<int64_t>();
    job["file_id"] = row["file_id"].as<int64_t>();
    job["status"] = row["status"].as<std::string>();
    job["source_provider"] = row["source_provider"].as<std::string>();
    job["source_external_storage_id"] = row["source_external_storage_id"].is_null()
        ? crow::json::wvalue(nullptr)
        : crow::json::wvalue(row["source_external_storage_id"].as<int64_t>());
    job["target_provider"] = row["target_provider"].as<std::string>();
    job["target_external_storage_id"] = row["target_external_storage_id"].is_null()
        ? crow::json::wvalue(nullptr)
        : crow::json::wvalue(row["target_external_storage_id"].as<int64_t>());
    job["total_bytes"] = row["total_bytes"].as<int64_t>();
    job["transferred_bytes"] = row["transferred_bytes"].as<int64_t>();
    if (!row["error_code"].is_null()) job["error_code"] = row["error_code"].as<std::string>();
    if (!row["error_detail"].is_null()) job["error_detail"] = row["error_detail"].as<std::string>();
    job["is_retryable"] = row["is_retryable"].as<bool>();
    if (!row["failure_stage"].is_null()) job["failure_stage"] = row["failure_stage"].as<std::string>();
    job["created_at"] = row["created_at"].as<std::string>();
    job["updated_at"] = row["updated_at"].as<std::string>();
    if (!row["completed_at"].is_null()) job["completed_at"] = row["completed_at"].as<std::string>();
    job["items"] = std::move(items);
    return job;
}

crow::json::wvalue serialize_storage_move(pqxx::transaction_base& txn, uint64_t user_id, uint64_t move_id) {
    auto jobs = txn.exec(
        "SELECT id, file_id, status, source_provider, source_external_storage_id, target_provider, target_external_storage_id, "
        "total_bytes, transferred_bytes, error_code, error_detail, is_retryable, failure_stage, created_at, updated_at, completed_at "
        "FROM storage_move_jobs WHERE id = $1 AND user_id = $2",
        pqxx::params{move_id, user_id});
    if (jobs.empty()) throw std::runtime_error("STORAGE_MOVE_NOT_FOUND");

    auto rows = txn.exec(
        "SELECT id, file_id, role, source_external_file_id, target_external_file_id, total_bytes, transferred_bytes, status "
        "FROM storage_move_items WHERE move_job_id = $1 ORDER BY id",
        pqxx::params{move_id});
    std::vector<crow::json::wvalue> items;
    items.reserve(rows.size());
    for (const auto& item_row : rows) {
        items.push_back(build_storage_move_item_json(item_row));
    }
    return build_storage_move_json(jobs[0], std::move(items));
}

uint64_t quota_charge(const std::string& provider, uint64_t ciphertext_bytes) {
    return provider == "local" ? ciphertext_bytes : 2048;
}

}  // namespace

crow::json::wvalue FileManager::start_storage_move(uint64_t user_id, uint64_t file_id,
                                                   const std::string& target_provider,
                                                   std::optional<uint64_t> target_external_storage_id,
                                                   std::optional<uint64_t> target_available_bytes) {
    if (target_provider != "local" && target_provider != "google_drive") throw std::invalid_argument("STORAGE_TARGET_NOT_FOUND");
    if (target_provider == "local" && target_external_storage_id.has_value()) throw std::invalid_argument("STORAGE_TARGET_NOT_FOUND");
    if (target_provider == "google_drive" && !target_external_storage_id.has_value()) throw std::invalid_argument("STORAGE_TARGET_NOT_FOUND");

    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    auto user = txn.exec("SELECT used_storage_bytes, max_storage_bytes FROM users WHERE id = $1 FOR UPDATE", pqxx::params{user_id});
    if (user.empty()) throw std::runtime_error("NOT_FOUND");
    auto files = txn.exec(
        "SELECT storage_provider, external_storage_id, size_bytes, proxy_external_file_id, proxy_physical_path, proxy_size_bytes, "
        "external_file_id, is_upload_complete, is_hidden, deleted_at IS NOT NULL FROM files WHERE id = $1 AND user_id = $2 FOR UPDATE",
        pqxx::params{file_id, user_id});
    if (files.empty()) throw std::runtime_error("NOT_FOUND");
    const auto& file = files[0];
    if (!file[7].as<bool>() || file[8].as<bool>() || file[9].as<bool>()) throw std::runtime_error("STORAGE_MOVE_INVALID_STATE");
    const std::string source_provider = file[0].as<std::string>();
    const std::optional<uint64_t> source_storage = file[1].is_null()
        ? std::nullopt : std::optional<uint64_t>(file[1].as<uint64_t>());
    if (source_provider == target_provider && source_storage == target_external_storage_id) throw std::runtime_error("SAME_STORAGE_TARGET");

    if (target_external_storage_id.has_value()) {
        auto target = txn.exec(
            "SELECT is_unlinking FROM user_external_storages WHERE id = $1 AND user_id = $2 AND provider = 'google_drive' FOR UPDATE",
            pqxx::params{*target_external_storage_id, user_id});
        if (target.empty()) throw std::runtime_error("STORAGE_TARGET_NOT_FOUND");
        if (target[0][0].as<bool>()) throw std::runtime_error("STORAGE_TARGET_UNAVAILABLE");
    }
    if (source_provider == "local" && target_provider == "google_drive") {
        auto shares = txn.exec("SELECT 1 FROM shared_links WHERE file_id = $1", pqxx::params{file_id});
        if (!shares.empty()) throw std::runtime_error("ACTIVE_PUBLIC_SHARE");
    }

    const uint64_t original_size = file[2].as<uint64_t>();
    const bool has_proxy = !file[5].is_null() &&
        ((source_provider == "google_drive" && !file[3].is_null()) || (source_provider == "local" && !file[4].is_null()));
    const uint64_t proxy_size = has_proxy ? file[5].as<uint64_t>() : 0;
    const uint64_t total_bytes = original_size + proxy_size;
    auto reserved = txn.exec(
        "SELECT COALESCE(SUM(reserved_bytes), 0) FROM storage_move_jobs WHERE user_id = $1 "
        "AND target_provider = $2 AND (($2 = 'local' AND target_external_storage_id IS NULL) OR target_external_storage_id = $3) "
        "AND status IN ('prepared','transferring','paused','target_uploaded','committing','cleanup_pending')",
        pqxx::params{user_id, target_provider, target_external_storage_id.value_or(0)});
    const uint64_t already_reserved = reserved[0][0].as<uint64_t>();
    if (target_provider == "local") {
        const uint64_t used = user[0][0].as<uint64_t>();
        const uint64_t max = user[0][1].as<uint64_t>();
        const uint64_t effective_max = local_storage_policy_.effective_max_bytes(max);
        if (effective_max > 0 &&
            (total_bytes > effective_max || used > effective_max - total_bytes ||
             already_reserved > effective_max - used - total_bytes)) {
            throw std::runtime_error("INSUFFICIENT_STORAGE");
        }
    } else if (target_available_bytes.has_value() &&
               (total_bytes > *target_available_bytes || already_reserved > *target_available_bytes - total_bytes)) {
        throw std::runtime_error("INSUFFICIENT_STORAGE");
    }

    auto inserted = txn.exec(
        "INSERT INTO storage_move_jobs (user_id, file_id, source_provider, source_external_storage_id, target_provider, target_external_storage_id, total_bytes, reserved_bytes) "
        "VALUES ($1,$2,$3,$4,$5,$6,$7,$7) RETURNING id",
        pqxx::params{user_id, file_id, source_provider, source_storage, target_provider, target_external_storage_id, total_bytes});
    const uint64_t move_id = inserted[0][0].as<uint64_t>();
    txn.exec(
        "INSERT INTO storage_move_items (move_job_id, file_id, role, source_external_file_id, total_bytes) VALUES ($1,$2,'original',$3,$4)",
        pqxx::params{move_id, file_id,
            source_provider == "google_drive" && !file[6].is_null() ? std::optional<std::string>(file[6].as<std::string>()) : std::nullopt,
            original_size});
    if (has_proxy) {
        txn.exec(
            "INSERT INTO storage_move_items (move_job_id, file_id, role, source_external_file_id, total_bytes) VALUES ($1,$2,'proxy',$3,$4)",
            pqxx::params{move_id, file_id,
                source_provider == "google_drive" ? std::optional<std::string>(file[3].as<std::string>()) : std::nullopt,
                proxy_size});
    }
    auto response = serialize_storage_move(txn, user_id, move_id);
    txn.commit();
    return response;
}

crow::json::wvalue FileManager::get_storage_move(uint64_t user_id, uint64_t move_id) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    auto result = serialize_storage_move(txn, user_id, move_id);
    txn.commit();
    return result;
}

crow::json::wvalue FileManager::get_active_storage_moves(uint64_t user_id) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    auto job_rows = txn.exec(
        "SELECT id, file_id, status, source_provider, source_external_storage_id, target_provider, target_external_storage_id, "
        "total_bytes, transferred_bytes, error_code, error_detail, is_retryable, failure_stage, created_at, updated_at, completed_at "
        "FROM storage_move_jobs WHERE user_id = $1 AND status IN ('prepared','transferring','paused','target_uploaded','committing','cleanup_pending','failed') "
        "ORDER BY created_at",
        pqxx::params{user_id});

    std::vector<uint64_t> job_ids;
    job_ids.reserve(job_rows.size());
    for (const auto& row : job_rows) {
        job_ids.push_back(row["id"].as<uint64_t>());
    }

    std::unordered_map<uint64_t, std::vector<crow::json::wvalue>> items_by_job;
    if (!job_ids.empty()) {
        auto item_rows = txn.exec(
            "SELECT move_job_id, id, file_id, role, source_external_file_id, target_external_file_id, total_bytes, transferred_bytes, status "
            "FROM storage_move_items WHERE move_job_id = ANY($1::bigint[]) ORDER BY move_job_id, id",
            pqxx::params{job_ids});
        for (const auto& item_row : item_rows) {
            items_by_job[item_row["move_job_id"].as<uint64_t>()].push_back(
                build_storage_move_item_json(item_row));
        }
    }

    std::vector<crow::json::wvalue> jobs;
    jobs.reserve(job_rows.size());
    for (const auto& row : job_rows) {
        const uint64_t job_id = row["id"].as<uint64_t>();
        auto it = items_by_job.find(job_id);
        std::vector<crow::json::wvalue> job_items = it != items_by_job.end()
            ? std::move(it->second)
            : std::vector<crow::json::wvalue>{};
        jobs.push_back(build_storage_move_json(row, std::move(job_items)));
    }
    crow::json::wvalue response;
    response["moves"] = std::move(jobs);
    txn.commit();
    return response;
}

void FileManager::set_storage_move_status(uint64_t user_id, uint64_t move_id, const std::string& status) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    pqxx::result result;
    if (status == "paused") {
        result = txn.exec(
            "UPDATE storage_move_jobs SET status = 'paused', updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND user_id = $2 AND status IN ('prepared','transferring','target_uploaded','paused') RETURNING id",
            pqxx::params{move_id, user_id});
    } else if (status == "transferring") {
        result = txn.exec(
            "UPDATE storage_move_jobs SET status = 'transferring', error_code = NULL, error_detail = NULL, failure_stage = NULL, is_retryable = FALSE, updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND user_id = $2 AND status IN ('prepared','transferring') RETURNING id",
            pqxx::params{move_id, user_id});
    } else if (status == "resume") {
        const auto items = txn.exec(
            "SELECT i.status FROM storage_move_items i "
            "JOIN storage_move_jobs j ON j.id=i.move_job_id "
            "WHERE i.move_job_id=$1 AND j.user_id=$2 FOR UPDATE",
            pqxx::params{move_id, user_id});
        bool all_uploaded = !items.empty();
        for (const auto& item : items) {
            const auto item_status = item[0].as<std::string>();
            if (item_status != "target_uploaded" && item_status != "completed") {
                all_uploaded = false;
                break;
            }
        }
        const std::string next_status = all_uploaded ? "target_uploaded" : "transferring";
        result = txn.exec(
            "UPDATE storage_move_jobs SET status = $1, error_code = NULL, error_detail = NULL, failure_stage = NULL, is_retryable = FALSE, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND user_id = $3 AND status IN ('paused','prepared','transferring') RETURNING id",
            pqxx::params{next_status, move_id, user_id});
    } else {
        throw std::invalid_argument("STORAGE_MOVE_INVALID_STATE");
    }
    if (result.empty()) throw std::runtime_error("STORAGE_MOVE_INVALID_STATE");
    txn.commit();
}

namespace {
uint64_t lock_local_move(pqxx::work& txn, uint64_t user_id, uint64_t move_id, uint64_t item_id,
                         int index, size_t size) {
    const auto item = txn.exec(
        "SELECT i.total_bytes, i.transferred_bytes, j.status, i.status "
        "FROM storage_move_jobs j JOIN storage_move_items i ON i.move_job_id=j.id "
        "WHERE j.id=$1 AND j.user_id=$2 AND i.id=$3 AND j.target_provider='local' FOR UPDATE",
        pqxx::params{move_id, user_id, item_id});
    if (item.empty()) throw std::runtime_error("STORAGE_MOVE_NOT_FOUND");
    for (const auto column : {2, 3}) {
        const auto state = item[0][column].as<std::string>();
        if (state != "prepared" && state != "transferring")
            throw std::runtime_error("STORAGE_MOVE_INVALID_STATE");
    }
    const uint64_t total = item[0][0].as<uint64_t>();
    constexpr uint64_t block = FileChunker::MAX_CHUNK_SIZE;
    const auto offset = static_cast<uint64_t>(index) * block;
    if (index < 0 || (total == 0 ? index != 0 : offset >= total) ||
        size != std::min(block, total - offset))
        throw std::runtime_error("STORAGE_MOVE_TARGET_INCOMPLETE");
    return item[0][1].as<uint64_t>();
}
}

uint64_t FileManager::store_storage_move_chunk(uint64_t user_id, uint64_t move_id, uint64_t item_id,
                                                int chunk_index, std::string_view data, FileChunker& chunker) {
    const auto lease = chunker.lock_write(item_id, chunk_index, true);
    bool acknowledged = false;
    bool allow_create = false;
    uint64_t required_length = 0;
    uint64_t transferred = 0;
    {
        auto conn = pool_.acquire_connection();
        pqxx::work txn(*conn);
        transferred = lock_local_move(txn, user_id, move_id, item_id, chunk_index, data.size());
        const auto receipts = txn.exec(
            "SELECT EXISTS (SELECT FROM storage_move_chunks WHERE move_item_id=$1 AND chunk_index=$2), "
            "(SELECT chunk_index*$3::bigint + size_bytes FROM storage_move_chunks "
            "WHERE move_item_id=$1 ORDER BY chunk_index DESC LIMIT 1)",
            pqxx::params{item_id, chunk_index, FileChunker::MAX_CHUNK_SIZE});
        acknowledged = receipts[0][0].as<bool>();
        allow_create = receipts[0][1].is_null();
        required_length = receipts[0][1].as<uint64_t>(0);
        txn.commit();
    }
    if (acknowledged) {
        if (!chunker.matches_move_chunk(item_id, chunk_index, data))
            throw std::runtime_error("STORAGE_MOVE_TARGET_CONFLICT");
        return transferred;
    }
    if (!allow_create && chunker.try_get_move_file_size(item_id).value_or(0) < required_length)
        throw std::runtime_error("STORAGE_MOVE_TARGET_INCOMPLETE");
    if (!chunker.write_move_chunk(item_id, chunk_index, data, allow_create))
        throw std::runtime_error("STORAGE_MOVE_TARGET_INCOMPLETE");

    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    lock_local_move(txn, user_id, move_id, item_id, chunk_index, data.size());
    const auto inserted = txn.exec(
        "INSERT INTO storage_move_chunks (move_item_id, chunk_index, size_bytes) VALUES ($1,$2,$3) "
        "ON CONFLICT DO NOTHING RETURNING chunk_index",
        pqxx::params{item_id, chunk_index, data.size()});
    if (inserted.empty()) throw std::runtime_error("STORAGE_MOVE_TARGET_CONFLICT");
    const auto bytes = txn.exec("SELECT SUM(size_bytes) FROM storage_move_chunks WHERE move_item_id=$1",
                                pqxx::params{item_id});
    transferred = bytes[0][0].as<uint64_t>();
    txn.exec("UPDATE storage_move_items SET transferred_bytes=$1,status='transferring' WHERE id=$2",
             pqxx::params{transferred, item_id});
    txn.exec(
        "UPDATE storage_move_jobs SET transferred_bytes=(SELECT SUM(transferred_bytes) FROM storage_move_items "
        "WHERE move_job_id=$1), status='transferring', updated_at=CURRENT_TIMESTAMP WHERE id=$1",
        pqxx::params{move_id});
    txn.commit();
    return transferred;
}

void FileManager::update_storage_move_progress(uint64_t user_id, uint64_t move_id, uint64_t item_id,
                                               uint64_t transferred_bytes) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    auto item = txn.exec(
        "SELECT i.total_bytes,j.status,i.status,j.target_provider,i.transferred_bytes FROM storage_move_items i JOIN storage_move_jobs j ON j.id=i.move_job_id "
        "WHERE i.id=$1 AND i.move_job_id=$2 AND j.user_id=$3 FOR UPDATE",
        pqxx::params{item_id,move_id,user_id});
    if (item.empty()) throw std::runtime_error("STORAGE_MOVE_NOT_FOUND");
    const std::string job_status = item[0][1].as<std::string>();
    const std::string item_status = item[0][2].as<std::string>();
    if (job_status == "paused" || job_status == "cancelled" || job_status == "failed" ||
        job_status == "target_uploaded" || job_status == "committing" || job_status == "cleanup_pending" ||
        job_status == "completed" || item_status == "target_uploaded" || item_status == "completed" ||
        transferred_bytes > item[0][0].as<uint64_t>()) throw std::runtime_error("STORAGE_MOVE_INVALID_STATE");
    // Local staging advances only on committed block receipts. A reported offset
    // from the browser cannot fill a missing range.
    if (item[0][3].as<std::string>() == "local") {
        if (transferred_bytes > item[0][4].as<uint64_t>())
            throw std::runtime_error("STORAGE_MOVE_TARGET_INCOMPLETE");
        txn.commit();
        return;
    }
    txn.exec("UPDATE storage_move_items SET transferred_bytes=GREATEST(transferred_bytes,$1),status='transferring' WHERE id=$2",pqxx::params{transferred_bytes,item_id});
    txn.exec(
        "UPDATE storage_move_jobs SET transferred_bytes=(SELECT COALESCE(SUM(transferred_bytes),0) FROM storage_move_items WHERE move_job_id=$1),status='transferring',updated_at=CURRENT_TIMESTAMP WHERE id=$1",
        pqxx::params{move_id});
    txn.commit();
}

void FileManager::mark_storage_move_item_uploaded(uint64_t user_id, uint64_t move_id, uint64_t item_id,
                                                  std::optional<std::string> target_external_file_id) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    auto item = txn.exec(
        "SELECT i.total_bytes, i.transferred_bytes, j.target_provider, i.status, i.target_external_file_id, j.status FROM storage_move_items i JOIN storage_move_jobs j ON j.id=i.move_job_id "
        "WHERE i.id=$1 AND i.move_job_id=$2 AND j.user_id=$3 FOR UPDATE",
        pqxx::params{item_id, move_id, user_id});
    if (item.empty()) throw std::runtime_error("STORAGE_MOVE_NOT_FOUND");
    const std::string provider = item[0][2].as<std::string>();
    const std::string item_status = item[0][3].as<std::string>();
    const std::string job_status = item[0][5].as<std::string>();
    if ((provider == "google_drive") != target_external_file_id.has_value()) throw std::runtime_error("STORAGE_MOVE_TARGET_INCOMPLETE");
    if (item_status == "cancelled" || item_status == "failed") throw std::runtime_error("STORAGE_MOVE_INVALID_STATE");
    if (item_status == "target_uploaded" || item_status == "completed") {
        const auto existing = item[0][4].is_null() ? std::optional<std::string>() : std::optional<std::string>(item[0][4].as<std::string>());
        if (existing != target_external_file_id) throw std::runtime_error("STORAGE_MOVE_TARGET_CONFLICT");
        txn.commit();
        return;
    }
    if (job_status == "cancelled" || job_status == "failed" || job_status == "completed" ||
        job_status == "cleanup_pending" || job_status == "committing") {
        throw std::runtime_error("STORAGE_MOVE_INVALID_STATE");
    }
    if (provider == "local") {
        const uint64_t total = item[0][0].as<uint64_t>();
        constexpr uint64_t block = FileChunker::MAX_CHUNK_SIZE;
        const uint64_t chunks = total == 0 ? 1 : 1 + (total - 1) / block;
        // A tail block alone can give a sparse file its final length.
        const auto valid = txn.exec(
            "SELECT COUNT(*)=$2 AND bool_and(chunk_index<$2 AND "
            "size_bytes=LEAST($3::bigint,$4::bigint-chunk_index*$3::bigint)) "
            "FROM storage_move_chunks WHERE move_item_id=$1",
            pqxx::params{item_id, chunks, block, total});
        if (item[0][1].as<uint64_t>() != total || !valid.one_field().as<bool>(false))
            throw std::runtime_error("STORAGE_MOVE_TARGET_INCOMPLETE");
    }
    txn.exec(
        "UPDATE storage_move_items SET status='target_uploaded', transferred_bytes=total_bytes, target_external_file_id=$1 WHERE id=$2",
        pqxx::params{target_external_file_id, item_id});
    auto remaining = txn.exec("SELECT COUNT(*) FROM storage_move_items WHERE move_job_id=$1 AND status NOT IN ('target_uploaded','completed')", pqxx::params{move_id});
    if (remaining[0][0].as<int>() == 0) txn.exec("UPDATE storage_move_jobs SET status='target_uploaded', updated_at=CURRENT_TIMESTAMP WHERE id=$1", pqxx::params{move_id});
    txn.commit();
}

void FileManager::record_storage_move_failure(uint64_t user_id, uint64_t move_id,
                                              const std::string& error_code, const std::string& failure_stage,
                                              bool retryable,
                                              const std::vector<std::string>& additional_external_file_ids,
                                              FileChunker* chunker) {
    static const std::unordered_set<std::string> codes{
        "SOURCE_READ_FAILED", "GOOGLE_TARGET_SESSION_FAILED", "GOOGLE_TARGET_WRITE_FAILED",
        "GOOGLE_TARGET_ACK_FAILED", "LOCAL_TARGET_WRITE_FAILED", "STORAGE_MOVE_NETWORK_FAILED",
        "STORAGE_MOVE_TARGET_INCOMPLETE", "STORAGE_MOVE_INVALID_STATE"
    };
    static const std::unordered_set<std::string> stages{
        "prepare", "source_metadata", "source_read", "target_session", "target_write", "target_ack", "commit", "cleanup"
    };
    if (codes.find(error_code) == codes.end() || stages.find(failure_stage) == stages.end()) throw std::invalid_argument("STORAGE_MOVE_INVALID_FAILURE");
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    auto job = txn.exec("SELECT status,target_provider,target_external_storage_id FROM storage_move_jobs WHERE id=$1 AND user_id=$2 FOR UPDATE", pqxx::params{move_id,user_id});
    if (job.empty()) throw std::runtime_error("STORAGE_MOVE_NOT_FOUND");
    const std::string status = job[0][0].as<std::string>();
    if (status == "completed" || status == "cancelled" || status == "cleanup_pending") throw std::runtime_error("STORAGE_MOVE_INVALID_STATE");
    if (status == "failed") {
        txn.commit();
        return;
    }
    if (!retryable) {
        cleanup_uncommitted_local_targets(txn, chunker, move_id);
        restore_uncommitted_local_source(txn, chunker, move_id);
    }
    if (retryable) {
        txn.exec("UPDATE storage_move_jobs SET status='paused',error_code=$1,error_detail=$2,is_retryable=TRUE,failure_stage=$3,updated_at=CURRENT_TIMESTAMP WHERE id=$4",
                 pqxx::params{error_code,"Falha recuperavel durante a transferencia",failure_stage,move_id});
    } else {
        if (job[0][1].as<std::string>() == "google_drive" && !job[0][2].is_null()) {
            schedule_google_reconciliation(txn, move_id, job[0][2].as<uint64_t>());
            txn.exec("INSERT INTO pending_external_deletions(external_file_id,external_storage_id,move_job_id) SELECT target_external_file_id,$1,$2 FROM storage_move_items WHERE move_job_id=$2 AND target_external_file_id IS NOT NULL ON CONFLICT DO NOTHING",
                     pqxx::params{job[0][2].as<uint64_t>(),move_id});
            for (const auto& external_id : additional_external_file_ids) {
                txn.exec("INSERT INTO pending_external_deletions(external_file_id,external_storage_id,move_job_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
                         pqxx::params{external_id,job[0][2].as<uint64_t>(),move_id});
            }
        }
        txn.exec("UPDATE storage_move_items SET status='failed' WHERE move_job_id=$1 AND status NOT IN ('completed','target_uploaded')", pqxx::params{move_id});
        txn.exec("UPDATE storage_move_jobs SET status='failed',reserved_bytes=0,error_code=$1,error_detail=$2,is_retryable=FALSE,failure_stage=$3,completed_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=$4",
                 pqxx::params{error_code,"Falha permanente durante a transferencia",failure_stage,move_id});
    }
    txn.commit();
}

void FileManager::clear_storage_move(uint64_t user_id, uint64_t move_id) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    auto row = txn.exec("SELECT status FROM storage_move_jobs WHERE id=$1 AND user_id=$2 FOR UPDATE", pqxx::params{move_id,user_id});
    if (row.empty()) throw std::runtime_error("STORAGE_MOVE_NOT_FOUND");
    const std::string status = row[0][0].as<std::string>();
    if (status != "completed" && status != "cancelled" && status != "failed") throw std::runtime_error("STORAGE_MOVE_INVALID_STATE");
    auto pending = txn.exec(
        "SELECT 1 FROM pending_local_deletions WHERE move_job_id=$1 "
        "UNION ALL SELECT 1 FROM pending_external_deletions WHERE move_job_id=$1 "
        "UNION ALL SELECT 1 FROM pending_storage_move_reconciliations WHERE move_job_id=$1 LIMIT 1",
        pqxx::params{move_id});
    if (!pending.empty()) throw std::runtime_error("STORAGE_MOVE_CLEANUP_PENDING");
    txn.exec("DELETE FROM storage_move_jobs WHERE id=$1", pqxx::params{move_id});
    txn.commit();
}

crow::json::wvalue FileManager::cancel_storage_move(uint64_t user_id, uint64_t move_id,
                                                    const std::vector<std::string>& additional_external_file_ids,
                                                    FileChunker* chunker) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    auto job = txn.exec(
        "SELECT status,target_provider,target_external_storage_id FROM storage_move_jobs WHERE id=$1 AND user_id=$2 FOR UPDATE",
        pqxx::params{move_id,user_id});
    if (job.empty()) throw std::runtime_error("STORAGE_MOVE_NOT_FOUND");
    const std::string status = job[0][0].as<std::string>();
    if (status == "completed" || status == "cleanup_pending" || status == "committing") throw std::runtime_error("STORAGE_MOVE_INVALID_STATE");
    if (status != "cancelled") {
        cleanup_uncommitted_local_targets(txn, chunker, move_id);
        restore_uncommitted_local_source(txn, chunker, move_id);
        if (job[0][1].as<std::string>() == "google_drive" && !job[0][2].is_null()) {
            schedule_google_reconciliation(txn, move_id, job[0][2].as<uint64_t>());
            txn.exec(
                "INSERT INTO pending_external_deletions(external_file_id,external_storage_id,move_job_id) "
                "SELECT target_external_file_id,$1,$2 FROM storage_move_items "
                "WHERE move_job_id=$2 AND target_external_file_id IS NOT NULL ON CONFLICT DO NOTHING",
                pqxx::params{job[0][2].as<uint64_t>(),move_id});
            for (const auto& external_id : additional_external_file_ids) {
                txn.exec("INSERT INTO pending_external_deletions(external_file_id,external_storage_id,move_job_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
                         pqxx::params{external_id,job[0][2].as<uint64_t>(),move_id});
            }
        }
        txn.exec("UPDATE storage_move_jobs SET status='cancelled', reserved_bytes=0, updated_at=CURRENT_TIMESTAMP, completed_at=CURRENT_TIMESTAMP WHERE id=$1", pqxx::params{move_id});
        txn.exec("UPDATE storage_move_items SET status='cancelled' WHERE move_job_id=$1 AND status <> 'completed'", pqxx::params{move_id});
    }
    auto result = serialize_storage_move(txn, user_id, move_id);
    txn.commit();
    return result;
}

crow::json::wvalue FileManager::complete_storage_move(uint64_t user_id, uint64_t move_id, FileChunker& chunker) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    auto jobs = txn.exec(
        "SELECT file_id,status,source_provider,source_external_storage_id,target_provider,target_external_storage_id,total_bytes "
        "FROM storage_move_jobs WHERE id=$1 AND user_id=$2 FOR UPDATE",
        pqxx::params{move_id,user_id});
    if (jobs.empty()) throw std::runtime_error("STORAGE_MOVE_NOT_FOUND");
    const auto& job = jobs[0];
    const std::string status = job[1].as<std::string>();
    if (status == "completed" || status == "cleanup_pending") {
        auto result = serialize_storage_move(txn,user_id,move_id);
        txn.commit();
        return result;
    }
    if (status != "target_uploaded") throw std::runtime_error("STORAGE_MOVE_TARGET_INCOMPLETE");
    const uint64_t file_id = job[0].as<uint64_t>();
    const std::string source_provider = job[2].as<std::string>();
    const std::string target_provider = job[4].as<std::string>();
    struct MoveItem {
        uint64_t id;
        std::string role;
        uint64_t total_bytes;
        std::optional<std::string> target_external_file_id;
        std::string status;
    };
    std::vector<MoveItem> items;
    for (const auto& row : txn.exec(
        "SELECT id,role,total_bytes,target_external_file_id,status FROM storage_move_items "
        "WHERE move_job_id=$1 ORDER BY id FOR UPDATE", pqxx::params{move_id})) {
        MoveItem item{
            row[0].as<uint64_t>(), row[1].as<std::string>(), row[2].as<uint64_t>(),
            row[3].is_null() ? std::nullopt : std::optional<std::string>(row[3].as<std::string>()),
            row[4].as<std::string>()};
        if (item.status != "target_uploaded" && item.status != "completed") {
            throw std::runtime_error("STORAGE_MOVE_TARGET_INCOMPLETE");
        }
        items.push_back(std::move(item));
    }
    if (items.empty()) throw std::runtime_error("STORAGE_MOVE_TARGET_INCOMPLETE");

    auto file = txn.exec(
        "SELECT size_bytes,proxy_size_bytes,external_file_id,proxy_external_file_id FROM files "
        "WHERE id=$1 AND user_id=$2 FOR UPDATE",pqxx::params{file_id,user_id});
    if (file.empty()) throw std::runtime_error("STORAGE_MOVE_NOT_FOUND");
    const uint64_t file_size = file[0][0].as<uint64_t>();
    const std::optional<uint64_t> proxy_size = file[0][1].is_null()
        ? std::nullopt : std::optional<uint64_t>(file[0][1].as<uint64_t>());
    std::optional<size_t> original_index;
    std::optional<size_t> proxy_index;
    for (size_t index = 0; index < items.size(); ++index) {
        auto& item = items[index];
        const uint64_t expected_size = item.role == "original"
            ? file_size : item.role == "proxy" && proxy_size ? *proxy_size : 0;
        if (item.role == "original") {
            if (original_index) throw std::runtime_error("STORAGE_MOVE_INVALID_STATE");
            original_index = index;
        } else if (item.role == "proxy") {
            if (proxy_index || !proxy_size) throw std::runtime_error("STORAGE_MOVE_INVALID_STATE");
            proxy_index = index;
        } else {
            throw std::runtime_error("STORAGE_MOVE_INVALID_STATE");
        }
        if (item.total_bytes != expected_size) throw std::runtime_error("STORAGE_MOVE_TARGET_INCOMPLETE");
        if (target_provider == "local" && item.target_external_file_id) {
            throw std::runtime_error("STORAGE_MOVE_TARGET_CONFLICT");
        }
        if (target_provider == "google_drive" && !item.target_external_file_id) {
            throw std::runtime_error("STORAGE_MOVE_TARGET_INCOMPLETE");
        }
    }
    if (!original_index || proxy_size.has_value() != proxy_index.has_value()) {
        throw std::runtime_error("STORAGE_MOVE_TARGET_INCOMPLETE");
    }

    struct PhysicalArtifact { uint64_t item_id; bool proxy; };
    std::vector<PhysicalArtifact> promoted;
    std::vector<PhysicalArtifact> quarantined;
    auto track_artifact = [](std::vector<PhysicalArtifact>& artifacts, uint64_t item_id, bool proxy) {
        for (const auto& artifact : artifacts) {
            if (artifact.item_id == item_id && artifact.proxy == proxy) return;
        }
        artifacts.push_back({item_id, proxy});
    };
    if (target_provider == "local") {
        for (const auto& item : items) {
            const auto staging_size = chunker.try_get_move_file_size(item.id);
            const auto final_size = item.role == "original"
                ? chunker.try_get_file_size(file_id)
                : chunker.try_get_proxy_file_size(file_id);
            if (staging_size && final_size) throw std::runtime_error("STORAGE_MOVE_TARGET_CONFLICT");
            if (!staging_size && !final_size) throw std::runtime_error("STORAGE_MOVE_TARGET_INCOMPLETE");
            if ((staging_size && *staging_size != item.total_bytes) ||
                (final_size && *final_size != item.total_bytes)) {
                throw std::runtime_error("STORAGE_MOVE_TARGET_INCOMPLETE");
            }
            if (final_size) track_artifact(promoted, item.id, item.role == "proxy");
        }
    }

    bool needs_quarantine_original = false;
    bool needs_quarantine_proxy = false;
    if (source_provider == "local") {
        const auto canonical_size = chunker.try_get_file_size(file_id);
        const auto quarantined_size = chunker.try_get_quarantined_file_size(move_id);
        if (canonical_size && quarantined_size) throw std::runtime_error("STORAGE_MOVE_TARGET_CONFLICT");
        if (!canonical_size && !quarantined_size) throw std::runtime_error("STORAGE_MOVE_TARGET_INCOMPLETE");
        if ((canonical_size && *canonical_size != file_size) ||
            (quarantined_size && *quarantined_size != file_size)) {
            throw std::runtime_error("STORAGE_MOVE_TARGET_INCOMPLETE");
        }
        needs_quarantine_original = canonical_size.has_value();
        if (quarantined_size) track_artifact(quarantined, file_id, false);

        const auto canonical_proxy_size = chunker.try_get_proxy_file_size(file_id);
        const auto quarantined_proxy_size = chunker.try_get_quarantined_proxy_size(move_id);
        if (!proxy_size.has_value()) {
            if (canonical_proxy_size || quarantined_proxy_size) throw std::runtime_error("STORAGE_MOVE_TARGET_CONFLICT");
        } else {
            if (canonical_proxy_size && quarantined_proxy_size) throw std::runtime_error("STORAGE_MOVE_TARGET_CONFLICT");
            if (!canonical_proxy_size && !quarantined_proxy_size) throw std::runtime_error("STORAGE_MOVE_TARGET_INCOMPLETE");
            if ((canonical_proxy_size && *canonical_proxy_size != *proxy_size) ||
                (quarantined_proxy_size && *quarantined_proxy_size != *proxy_size)) {
                throw std::runtime_error("STORAGE_MOVE_TARGET_INCOMPLETE");
            }
            needs_quarantine_proxy = canonical_proxy_size.has_value();
            if (quarantined_proxy_size) track_artifact(quarantined, file_id, true);
        }
    }

    txn.exec("UPDATE storage_move_jobs SET status='committing',updated_at=CURRENT_TIMESTAMP WHERE id=$1",pqxx::params{move_id});
    bool commit_attempted = false;
    try {
        if (target_provider == "local") {
            for (const auto& item : items) {
                if (chunker.try_get_move_file_size(item.id)) {
                    if (item.role == "original") chunker.promote_move_file(item.id,file_id);
                    else chunker.promote_move_proxy(item.id,file_id);
                    track_artifact(promoted, item.id, item.role == "proxy");
                }
            }
        }
        if (source_provider == "local") {
            if (needs_quarantine_original) {
                chunker.quarantine_file(file_id, move_id);
                track_artifact(quarantined, file_id, false);
            }
            if (needs_quarantine_proxy) {
                chunker.quarantine_proxy(file_id, move_id);
                track_artifact(quarantined, file_id, true);
            }
        }

    const uint64_t ciphertext_size = job[6].as<uint64_t>();
    const uint64_t source_charge = quota_charge(source_provider, ciphertext_size);
    const uint64_t target_charge = quota_charge(target_provider, ciphertext_size);
    const auto& original = items[*original_index];
    const std::optional<std::string> proxy_external_file_id = proxy_index
        ? items[*proxy_index].target_external_file_id : std::nullopt;
    std::optional<std::string> target_external_file_id = original.target_external_file_id;
    txn.exec(
        "UPDATE files SET storage_provider=$1, external_storage_id=$2, external_file_id=$3, physical_path=$4, "
        "proxy_external_file_id=$5, proxy_physical_path=$6 WHERE id=$7",
        pqxx::params{target_provider,
            target_provider == "google_drive" ? std::optional<uint64_t>(job[5].as<uint64_t>()) : std::nullopt,
            target_external_file_id,
            target_provider == "local" ? std::optional<std::string>(std::to_string(file_id)+".dat") : std::nullopt,
            proxy_external_file_id,
            target_provider == "local" && proxy_index ? std::optional<std::string>(std::to_string(file_id)+".proxy.dat") : std::nullopt,
            file_id});
    if (target_charge >= source_charge) {
        txn.exec("UPDATE users SET used_storage_bytes=used_storage_bytes+$1 WHERE id=$2",pqxx::params{target_charge-source_charge,user_id});
    } else {
        txn.exec("UPDATE users SET used_storage_bytes=GREATEST(0,used_storage_bytes-$1) WHERE id=$2",pqxx::params{source_charge-target_charge,user_id});
    }
    if (source_provider == "google_drive") {
        if (!file[0][2].is_null() && !job[3].is_null()) txn.exec(
            "INSERT INTO pending_external_deletions(external_file_id,external_storage_id,move_job_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
            pqxx::params{file[0][2].as<std::string>(),job[3].as<uint64_t>(),move_id});
        if (!file[0][3].is_null() && !job[3].is_null()) txn.exec(
            "INSERT INTO pending_external_deletions(external_file_id,external_storage_id,move_job_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
            pqxx::params{file[0][3].as<std::string>(),job[3].as<uint64_t>(),move_id});
    } else {
        txn.exec("INSERT INTO pending_local_deletions(move_job_id) VALUES($1) ON CONFLICT DO NOTHING",pqxx::params{move_id});
    }
    txn.exec("UPDATE storage_move_items SET status='completed' WHERE move_job_id=$1",pqxx::params{move_id});
    txn.exec("UPDATE storage_move_jobs SET status='cleanup_pending',reserved_bytes=0,transferred_bytes=total_bytes,updated_at=CURRENT_TIMESTAMP WHERE id=$1",pqxx::params{move_id});
    if (source_provider == "google_drive") {
        txn.exec(
            "UPDATE storage_move_jobs SET status='completed',completed_at=CURRENT_TIMESTAMP WHERE id=$1 "
            "AND NOT EXISTS (SELECT 1 FROM pending_external_deletions WHERE move_job_id=$1) "
            "AND NOT EXISTS (SELECT 1 FROM pending_local_deletions WHERE move_job_id=$1) "
            "AND NOT EXISTS (SELECT 1 FROM pending_storage_move_reconciliations WHERE move_job_id=$1)",
            pqxx::params{move_id});
    }
        auto result = serialize_storage_move(txn,user_id,move_id);
        commit_attempted = true;
        txn.commit();
        return result;
    } catch (...) {
        const auto original_error = std::current_exception();
        if (commit_attempted) std::rethrow_exception(original_error);

        bool rollback_failed = false;
        for (auto it = quarantined.rbegin(); it != quarantined.rend(); ++it) {
            try {
                if (it->proxy) chunker.restore_quarantined_proxy(file_id, move_id);
                else chunker.restore_quarantined_file(file_id, move_id);
            } catch (...) {
                rollback_failed = true;
            }
        }
        for (auto it = promoted.rbegin(); it != promoted.rend(); ++it) {
            try {
                if (it->proxy) chunker.demote_move_proxy(it->item_id, file_id);
                else chunker.demote_move_file(it->item_id, file_id);
            } catch (...) {
                rollback_failed = true;
            }
        }
        if (rollback_failed) throw std::runtime_error("STORAGE_MOVE_ROLLBACK_FAILED");
        std::rethrow_exception(original_error);
    }
}
