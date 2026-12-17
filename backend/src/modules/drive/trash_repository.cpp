#include "trash_page.hpp"
#include "catalog_mutations.hpp"
#include "FileManager.hpp"
#include "infrastructure/database/DatabasePool.hpp"
#include "infrastructure/storage/FileChunker.hpp"
#include <pqxx/pqxx>

std::optional<std::string> FileManager::delete_file(uint64_t file_id, uint64_t user_id) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);

    auto update_res = txn.exec(
        "UPDATE files SET deleted_at = CURRENT_TIMESTAMP "
        "WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL RETURNING external_file_id",
        pqxx::params{file_id, user_id}
    );
    if (update_res.empty()) {
        const auto trashed = txn.exec(
            "SELECT 1 FROM files WHERE id = $1 AND user_id = $2 AND deleted_at IS NOT NULL "
            "AND is_external_cleanup_pending = FALSE", pqxx::params{file_id, user_id});
        throw std::runtime_error(trashed.empty() ? "NOT_FOUND" : "FILE_ALREADY_TRASHED");
    }

    std::optional<std::string> external_id;
    if (!update_res.empty() && !update_res[0][0].is_null()) {
        external_id = update_res[0][0].as<std::string>();
    }

    txn.commit();
    return external_id;
}

int FileManager::batch_delete_files(uint64_t user_id, const std::vector<int>& file_ids) {
    if (file_ids.empty()) return 0;

    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);

    std::string array_str;
    array_str.reserve(file_ids.size() * 11 + 2);
    array_str.push_back('{');
    for (size_t i = 0; i < file_ids.size(); ++i) {
        array_str += std::to_string(file_ids[i]);
        if (i < file_ids.size() - 1) array_str.push_back(',');
    }
    array_str.push_back('}');

    auto result = txn.exec(
        "UPDATE files SET deleted_at = CURRENT_TIMESTAMP WHERE user_id = $1 AND id = ANY($2::int[]) AND deleted_at IS NULL",
        pqxx::params{user_id, array_str}
    );

    txn.commit();
    return result.affected_rows();
}

crow::json::wvalue FileManager::get_trash(uint64_t user_id) {
    return nanika::drive::read_trash_page(pool_, user_id, {});
}

crow::json::wvalue nanika::drive::read_trash_page(DatabasePool& pool, uint64_t user_id, const TrashPage& page) {
    auto conn = pool.acquire_connection();
    pqxx::work txn(*conn);
    const std::string file_sql =
        "SELECT f.id, f.encrypted_name, f.size_bytes, f.folder_id, f.storage_provider, "
        "f.external_storage_id, f.encrypted_fdk, f.deleted_at IS DISTINCT FROM p.deleted_at, "
        "to_char(COALESCE(f.updated_at, f.created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
        "to_char(f.deleted_at::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') "
        "FROM files f LEFT JOIN folders p ON p.id = f.folder_id AND p.user_id=f.user_id "
        "WHERE f.user_id = $1 AND f.deleted_at IS NOT NULL AND f.is_external_cleanup_pending = FALSE";
    const std::string folder_sql =
        "SELECT f.id, f.encrypted_name, f.parent_id, f.deleted_at IS DISTINCT FROM p.deleted_at, "
        "to_char(COALESCE(f.updated_at, f.created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
        "to_char(f.deleted_at::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') "
        "FROM folders f LEFT JOIN folders p ON p.id = f.parent_id AND p.user_id=f.user_id "
        "WHERE f.user_id = $1 AND f.deleted_at IS NOT NULL";
    const auto map_files = [](const pqxx::row& row) {
        crow::json::wvalue f;
        f["id"] = row[0].as<int>();
        f["encrypted_name"] = row[1].as<std::string>();
        f["size_bytes"] = row[2].as<int64_t>();
        if (!row[3].is_null()) {
            f["folder_id"] = row[3].as<int>();
        } else {
            f["folder_id"] = nullptr;
        }
        f["storage_provider"] = row[4].as<std::string>();
        f["external_storage_id"] = row[5].is_null()
            ? crow::json::wvalue(nullptr)
            : crow::json::wvalue(row[5].as<int64_t>());
        f["encrypted_fdk"] = row[6].as<std::string>();
        f["is_trash_root"] = row[7].as<bool>();
        if (!row[8].is_null()) f["updated_at"] = row[8].as<std::string>();
        f["deleted_at"] = row[9].as<std::string>();
        return f;
    };
    const auto map_folders = [](const pqxx::row& row) {
        crow::json::wvalue d;
        d["id"] = row[0].as<int>();
        d["encrypted_name"] = row[1].as<std::string>();
        if (!row[2].is_null()) {
            d["parent_id"] = row[2].as<int>();
        } else {
            d["parent_id"] = nullptr;
        }
        d["is_trash_root"] = row[3].as<bool>();
        if (!row[4].is_null()) d["updated_at"] = row[4].as<std::string>();
        d["deleted_at"] = row[5].as<std::string>();
        return d;
    };

    const bool first = !page.after_file && !page.after_folder;
    crow::json::wvalue res;
    auto read = [&](const std::string& sql, const std::string& parent, uint64_t after,
                    const char* key, const char* next, auto map) {
        std::vector<crow::json::wvalue> rows;
        uint64_t cursor = 0;
        if (first || after) {
            const auto result = txn.exec(sql + " AND f.id > $2 ORDER BY f.id LIMIT $3",
                                         pqxx::params{user_id,after,page.limit+1});
            for (const auto& row : result) {
                if (rows.size() == page.limit) {
                    cursor = result[static_cast<pqxx::result::size_type>(page.limit-1)][0].as<uint64_t>();
                    break;
                }
                rows.push_back(map(row));
            }
            // Preview rows never advance the cursor. The client reconciles them by ID.
            if (cursor && first && page.preview) {
                const auto visible = *page.preview == 0
                    ? "f.deleted_at IS DISTINCT FROM p.deleted_at"
                    : "f." + parent + "=$3";
                const auto preview = sql + " AND f.id > $2 AND " + visible + " ORDER BY f.id LIMIT 60";
                const auto extra = *page.preview == 0
                    ? txn.exec(preview,pqxx::params{user_id,cursor})
                    : txn.exec(preview,pqxx::params{user_id,cursor,*page.preview});
                for (const auto& row : extra) rows.push_back(map(row));
            }
        }
        res[key] = std::move(rows);
        res[next] = cursor;
    };
    read(file_sql,"folder_id",page.after_file,"files","next_file",map_files);
    read(folder_sql,"parent_id",page.after_folder,"folders","next_folder",map_folders);
    txn.commit();
    return res;
}

std::optional<std::string> FileManager::restore_file(uint64_t file_id, uint64_t user_id,
    const std::string& encrypted_name, const std::string& name_hash,
    const std::optional<std::string>& encrypted_name_fdk) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    auto result = nanika::drive::mutations::restore_file(txn, file_id, user_id, encrypted_name, name_hash, encrypted_name_fdk);
    txn.commit();
    return result;
}

std::optional<std::string> nanika::drive::mutations::restore_file(pqxx::work& txn, uint64_t file_id, uint64_t user_id,
    const std::string& encrypted_name, const std::string& name_hash,
    const std::optional<std::string>& encrypted_name_fdk) {

    // Serialize with folder trash and restore so the destination cannot become
    // trashed while this file is being restored under it.
    txn.exec("SELECT pg_advisory_xact_lock($1::bigint)", pqxx::params{user_id});

    try {
        const auto name_conflict = txn.exec(
            "SELECT 1 FROM files f JOIN folders p ON p.user_id = f.user_id "
            "AND p.parent_id IS NOT DISTINCT FROM f.folder_id AND p.deleted_at IS NULL "
            "AND p.name_hash = COALESCE(NULLIF($3, ''), f.name_hash) "
            "WHERE f.id = $1 AND f.user_id = $2 AND f.deleted_at IS NOT NULL "
            "AND f.is_external_cleanup_pending = FALSE",
            pqxx::params{file_id, user_id, name_hash});
        if (!name_conflict.empty()) throw std::runtime_error("FILE_ALREADY_EXISTS");
        auto res = txn.exec(
            "UPDATE files "
            "SET deleted_at = NULL, "
            "    encrypted_name = COALESCE(NULLIF($3, ''), encrypted_name), "
            "    name_hash = COALESCE(NULLIF($4, ''), name_hash) "
            "WHERE id = $1 AND user_id = $2 AND deleted_at IS NOT NULL "
            "AND is_external_cleanup_pending = FALSE "
            "AND (folder_id IS NULL OR EXISTS ("
            "    SELECT 1 FROM folders WHERE id = files.folder_id "
            "    AND user_id = files.user_id AND deleted_at IS NULL"
            ")) "
            "RETURNING external_file_id",
            pqxx::params{file_id, user_id, encrypted_name, name_hash}
        );

        if (res.empty()) {
            const auto trashed = txn.exec(
                "SELECT folder_id FROM files WHERE id = $1 AND user_id = $2 "
                "AND deleted_at IS NOT NULL AND is_external_cleanup_pending = FALSE",
                pqxx::params{file_id, user_id});
            if (!trashed.empty() && !trashed[0][0].is_null()) {
                throw std::runtime_error("RESTORE_PARENT_UNAVAILABLE");
            }
            throw std::runtime_error("NOT_FOUND");
        }

        if (encrypted_name_fdk) {
            txn.exec("UPDATE shared_links SET encrypted_name_fdk = $1 WHERE file_id = $2",
                     pqxx::params{*encrypted_name_fdk, file_id});
        }
        std::optional<std::string> external_id;
        if (!res[0][0].is_null()) {
            external_id = res[0][0].as<std::string>();
        }

        return external_id;
    } catch (const pqxx::unique_violation&) {
        throw std::runtime_error("FILE_ALREADY_EXISTS");
    }
}

std::optional<std::string> FileManager::hard_delete_file(uint64_t file_id, uint64_t user_id, FileChunker* chunker) {
    std::optional<std::string> ext_file_id_opt;
    std::optional<uint64_t> local_file_id;

    {
        auto conn = pool_.acquire_connection();
        pqxx::work txn(*conn);

        auto deleted_files_res = txn.exec(
            "WITH deleted_file AS ("
            "  DELETE FROM files WHERE id = $1 AND user_id = $2 AND deleted_at IS NOT NULL "
            "AND is_external_cleanup_pending = FALSE "
            "  RETURNING id, storage_provider, size_bytes, external_file_id, external_storage_id"
            ") "
            "SELECT id, storage_provider, size_bytes, external_file_id, external_storage_id FROM deleted_file",
            pqxx::params{file_id, user_id}
        );

        if (deleted_files_res.empty()) {
            throw std::runtime_error("NOT_FOUND");
        }

        auto row = deleted_files_res[0];
        const auto fid = row[0].as<uint64_t>();
        const std::string provider = row[1].as<std::string>();
        const uint64_t size = row[2].as<uint64_t>();
        const uint64_t freed_bytes = (provider == "local") ? size : 2048;

        if (provider == "google_drive") {
            if (!row[3].is_null() && !row[4].is_null()) {
                const std::string ext_file_id = row[3].as<std::string>();
                ext_file_id_opt = ext_file_id;
                txn.exec("INSERT INTO pending_external_deletions (external_file_id, external_storage_id) VALUES ($1, $2)",
                         pqxx::params{ext_file_id, row[4].as<uint64_t>()});
            }
        } else {
            local_file_id = fid;
        }

        if (freed_bytes > 0) {
            txn.exec("UPDATE users SET used_storage_bytes = GREATEST(0, used_storage_bytes - $1) WHERE id = $2",
                     pqxx::params{freed_bytes, user_id});
        }

        txn.commit();
    }

    if (local_file_id && chunker) {
        chunker->delete_file(*local_file_id);
    }
    return ext_file_id_opt;
}

BatchHardDeleteResult FileManager::batch_hard_delete_files(uint64_t user_id, const std::vector<int>& file_ids, FileChunker* chunker) {
    if (file_ids.empty()) return {};

    BatchHardDeleteResult result;
    std::vector<uint64_t> local_file_ids;

    {
        auto conn = pool_.acquire_connection();
        pqxx::work txn(*conn);

        std::string arr_str;
        arr_str.reserve(file_ids.size() * 11 + 2);
        arr_str.push_back('{');
        for (size_t i = 0; i < file_ids.size(); ++i) {
            arr_str += std::to_string(file_ids[i]);
            if (i < file_ids.size() - 1) arr_str.push_back(',');
        }
        arr_str.push_back('}');

        auto deleted_files_res = txn.exec(
            "WITH deleted_files AS ("
            "  DELETE FROM files WHERE id = ANY($1::int[]) AND user_id = $2 AND deleted_at IS NOT NULL "
            "AND is_external_cleanup_pending = FALSE "
            "  RETURNING id, storage_provider, size_bytes, external_file_id, external_storage_id"
            "), inserted_ext AS ("
            "  INSERT INTO pending_external_deletions (external_file_id, external_storage_id) "
            "  SELECT external_file_id, external_storage_id FROM deleted_files "
            "  WHERE storage_provider = 'google_drive' AND external_file_id IS NOT NULL AND external_storage_id IS NOT NULL"
            ") "
            "SELECT id, storage_provider, size_bytes, external_file_id FROM deleted_files",
            pqxx::params{arr_str, user_id}
        );

        uint64_t total_freed_bytes = 0;
        for (auto row : deleted_files_res) {
            const auto fid = row[0].as<uint64_t>();
            const std::string provider = row[1].as<std::string>();
            const uint64_t size = row[2].as<uint64_t>();
            const uint64_t freed_bytes = (provider == "local") ? size : 2048;
            total_freed_bytes += freed_bytes;

            if (provider == "google_drive") {
                if (!row[3].is_null()) {
                    result.external_files.push_back(row[3].as<std::string>());
                }
            } else {
                local_file_ids.push_back(fid);
            }
            result.deleted_count++;
        }

        if (total_freed_bytes > 0) {
            txn.exec("UPDATE users SET used_storage_bytes = GREATEST(0, used_storage_bytes - $1) WHERE id = $2",
                     pqxx::params{total_freed_bytes, user_id});
        }

        txn.commit();
    }

    if (chunker) {
        for (const auto file_id : local_file_ids) {
            chunker->delete_file(file_id);
        }
    }
    return result;
}

std::vector<std::string> FileManager::empty_trash(uint64_t user_id, FileChunker* chunker) {
    std::vector<std::string> external_files;
    std::vector<uint64_t> local_file_ids;

    {
        auto conn = pool_.acquire_connection();
        pqxx::work txn(*conn);

        auto deleted_files_res = txn.exec(
            "WITH deleted_files AS ("
            "  DELETE FROM files WHERE user_id = $1 AND deleted_at IS NOT NULL "
            "AND is_external_cleanup_pending = FALSE "
            "  RETURNING id, storage_provider, size_bytes, external_file_id, external_storage_id"
            "), inserted_ext AS ("
            "  INSERT INTO pending_external_deletions (external_file_id, external_storage_id) "
            "  SELECT external_file_id, external_storage_id FROM deleted_files "
            "  WHERE storage_provider = 'google_drive' AND external_file_id IS NOT NULL AND external_storage_id IS NOT NULL"
            ") "
            "SELECT id, storage_provider, size_bytes, external_file_id FROM deleted_files",
            pqxx::params{user_id}
        );

        uint64_t freed_bytes = 0;
        for (const auto& row : deleted_files_res) {
            const auto fid = row[0].as<uint64_t>();
            const std::string provider = row[1].as<std::string>();
            const uint64_t size = row[2].as<uint64_t>();

            freed_bytes += (provider == "local") ? size : 2048;

            if (provider == "google_drive") {
                if (!row[3].is_null()) {
                    external_files.push_back(row[3].as<std::string>());
                }
            } else {
                local_file_ids.push_back(fid);
            }
        }

        if (freed_bytes > 0) {
            txn.exec("UPDATE users SET used_storage_bytes = GREATEST(0, used_storage_bytes - $1) WHERE id = $2",
                     pqxx::params{freed_bytes, user_id});
        }

        txn.exec("DELETE FROM folders WHERE user_id = $1 AND deleted_at IS NOT NULL", pqxx::params{user_id});

        txn.commit();
    }

    if (chunker) {
        for (const auto file_id : local_file_ids) {
            chunker->delete_file(file_id);
        }
    }
    return external_files;
}
