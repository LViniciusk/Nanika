#include "catalog_mutations.hpp"
#include "modules/drive/FolderManager.hpp"
#include "infrastructure/database/DatabasePool.hpp"
#include "infrastructure/storage/FileChunker.hpp"
#include "shared/http/JsonBuffer.hpp"
#include <pqxx/pqxx>
#include <algorithm>
#include <cctype>
#include <queue>
#include <stdexcept>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <vector>

namespace {

constexpr size_t MAX_BATCH_FOLDERS = 1000;
constexpr size_t MAX_TREE_DEPTH = 128;
constexpr size_t MAX_CLIENT_REF_LENGTH = 128;
constexpr size_t MAX_ENCRYPTED_NAME_LENGTH = 64 * 1024;
constexpr size_t MAX_NAME_HASH_LENGTH = 128;

std::string to_pg_bigint_array(const std::vector<uint64_t>& ids) {
    std::string result = "{";
    for (size_t i = 0; i < ids.size(); ++i) {
        if (i > 0) result += ',';
        result += std::to_string(ids[i]);
    }
    result += '}';
    return result;
}

void lock_user_pins(pqxx::work& txn, uint64_t user_id) {
    // ponytail: one PostgreSQL transaction lock per user; replace only if pin throughput demands finer granularity.
    txn.exec("SELECT pg_advisory_xact_lock($1::bigint)", pqxx::params{user_id});
}

void lock_user_folders(pqxx::work& txn, uint64_t user_id) {
    // A single transaction-scoped lock serializes same-user folder topology writes.
    txn.exec("SELECT pg_advisory_xact_lock($1::bigint)", pqxx::params{user_id});
}

std::optional<uint64_t> find_trash_tree_authority(
    pqxx::work& txn,
    uint64_t folder_id,
    uint64_t user_id) {
    const auto rows = txn.exec(
        "WITH RECURSIVE ancestors AS ("
        "  SELECT id, parent_id, deleted_at, 0 AS depth "
        "  FROM folders WHERE id = $1 AND user_id = $2 "
        "  UNION ALL "
        "  SELECT parent.id, parent.parent_id, parent.deleted_at, ancestors.depth + 1 "
        "  FROM folders parent "
        "  INNER JOIN ancestors ON ancestors.parent_id = parent.id "
        "  WHERE parent.user_id = $2 AND ancestors.deleted_at IS NOT NULL"
        ") "
        "SELECT id FROM ancestors "
        "WHERE deleted_at IS NOT NULL "
        "ORDER BY depth DESC LIMIT 1",
        pqxx::params{folder_id, user_id});

    if (rows.empty()) return std::nullopt;
    return rows[0][0].as<uint64_t>();
}

uint64_t lock_trash_tree_authority(pqxx::work& txn, uint64_t folder_id, uint64_t user_id) {
    const auto authority = find_trash_tree_authority(txn, folder_id, user_id);
    if (!authority.has_value()) throw std::runtime_error("NOT_FOUND");

    const auto locked = txn.exec(
        "SELECT id FROM folders "
        "WHERE id = $1 AND user_id = $2 AND deleted_at IS NOT NULL "
        "FOR UPDATE",
        pqxx::params{*authority, user_id});
    if (locked.empty()) throw std::runtime_error("NOT_FOUND");

    const auto target = txn.exec(
        "WITH RECURSIVE ancestors AS ("
        "  SELECT id, parent_id, deleted_at "
        "  FROM folders WHERE id = $1 AND user_id = $2 "
        "  UNION ALL "
        "  SELECT parent.id, parent.parent_id, parent.deleted_at "
        "  FROM folders parent "
        "  INNER JOIN ancestors ON ancestors.parent_id = parent.id "
        "  WHERE parent.user_id = $2 AND ancestors.deleted_at IS NOT NULL"
        ") "
        "SELECT 1 FROM ancestors "
        "WHERE id = $3 AND deleted_at IS NOT NULL LIMIT 1",
        pqxx::params{folder_id, user_id, *authority});
    if (target.empty()) throw std::runtime_error("NOT_FOUND");

    return *authority;
}

void require_no_pending_folder_uploads(pqxx::work& txn, const std::string& ids, uint64_t user_id) {
    const auto pending = txn.exec(
        "WITH RECURSIVE folder_tree AS ("
        "  SELECT id FROM folders WHERE id = ANY($1::bigint[]) AND user_id = $2 "
        "  UNION "
        "  SELECT f.id FROM folders f JOIN folder_tree ft ON f.parent_id = ft.id "
        "  WHERE f.user_id = $2 AND f.deleted_at IS NULL"
        ") SELECT 1 FROM files f JOIN folder_tree ft ON ft.id = f.folder_id "
        "WHERE f.user_id = $2 AND f.deleted_at IS NULL AND NOT f.is_upload_complete LIMIT 1",
        pqxx::params{ids, user_id});
    if (!pending.empty()) throw std::runtime_error("FOLDER_UPLOAD_IN_PROGRESS");
}

const std::string trash_deletion_tree =
    "WITH RECURSIVE folder_tree AS ("
    "  SELECT id, deleted_at FROM folders WHERE id = ANY($1::bigint[]) AND user_id = $2 "
    "  UNION "
    "  SELECT f.id, f.deleted_at FROM folders f JOIN folder_tree ft ON f.parent_id = ft.id "
    "  WHERE f.user_id = $2 AND f.deleted_at = ft.deleted_at"
    ") ";

pqxx::result delete_trash_group_files(pqxx::work& txn, const std::string& ids, uint64_t user_id) {
    // Detach separately trashed items before deleting folders with cascading foreign keys.
    txn.exec(trash_deletion_tree +
        "UPDATE folders f SET parent_id = NULL FROM folder_tree ft "
        "WHERE f.parent_id = ft.id AND f.user_id = $2 AND f.id NOT IN (SELECT id FROM folder_tree)",
        pqxx::params{ids, user_id});
    txn.exec(trash_deletion_tree +
        "UPDATE files f SET folder_id = NULL FROM folder_tree ft "
        "WHERE f.folder_id = ft.id AND f.user_id = $2 "
        "AND (f.deleted_at IS DISTINCT FROM ft.deleted_at OR f.is_external_cleanup_pending)",
        pqxx::params{ids, user_id});
    return txn.exec(trash_deletion_tree +
        "DELETE FROM files WHERE folder_id IN (SELECT id FROM folder_tree) AND user_id = $2 "
        "RETURNING id, storage_provider, size_bytes, external_file_id, external_storage_id",
        pqxx::params{ids, user_id});
}

void delete_trash_group_folders(pqxx::work& txn, const std::string& ids, uint64_t user_id) {
    txn.exec(trash_deletion_tree + "DELETE FROM folders WHERE id IN (SELECT id FROM folder_tree)",
        pqxx::params{ids, user_id});
}

std::vector<uint64_t> normalize_folder_ids(const std::vector<int>& folder_ids) {
    std::vector<uint64_t> normalized;
    normalized.reserve(folder_ids.size());
    for (const int folder_id : folder_ids) {
        if (folder_id > 0) normalized.push_back(static_cast<uint64_t>(folder_id));
    }
    std::sort(normalized.begin(), normalized.end());
    normalized.erase(std::unique(normalized.begin(), normalized.end()), normalized.end());
    return normalized;
}

bool is_valid_client_ref(const std::string& value) {
    if (value.empty() || value.size() > MAX_CLIENT_REF_LENGTH || value == "." || value == "..") {
        return false;
    }
    for (const unsigned char ch : value) {
        if (!(std::isalnum(ch) || ch == '-' || ch == '_')) {
            return false;
        }
    }
    return true;
}

void validate_batch_structure(const std::vector<BatchCreateFolderItem>& folders) {
    if (folders.empty() || folders.size() > MAX_BATCH_FOLDERS) {
        throw std::runtime_error("BAD_REQUEST");
    }

    std::unordered_map<std::string, size_t> by_ref;
    by_ref.reserve(folders.size());
    for (size_t i = 0; i < folders.size(); ++i) {
        const auto& folder = folders[i];
        if (!is_valid_client_ref(folder.client_ref) || !by_ref.emplace(folder.client_ref, i).second ||
            folder.encrypted_name.empty() || folder.encrypted_name.size() > MAX_ENCRYPTED_NAME_LENGTH ||
            folder.name_hash.empty() || folder.name_hash.size() > MAX_NAME_HASH_LENGTH) {
            throw std::runtime_error("BAD_REQUEST");
        }
        if (folder.parent_client_ref.has_value() && !is_valid_client_ref(*folder.parent_client_ref)) {
            throw std::runtime_error("BAD_REQUEST");
        }
    }

    std::vector<std::vector<size_t>> children(folders.size());
    std::vector<size_t> indegree(folders.size(), 0);
    for (size_t i = 0; i < folders.size(); ++i) {
        if (!folders[i].parent_client_ref.has_value()) {
            continue;
        }
        auto parent = by_ref.find(*folders[i].parent_client_ref);
        if (parent == by_ref.end() || parent->second == i) {
            throw std::runtime_error("BAD_REQUEST");
        }
        children[parent->second].push_back(i);
        ++indegree[i];
    }

    std::queue<size_t> ready;
    for (size_t i = 0; i < indegree.size(); ++i) {
        if (indegree[i] == 0) ready.push(i);
    }

    std::vector<size_t> order;
    order.reserve(folders.size());
    std::vector<size_t> depth(folders.size(), 1);
    while (!ready.empty()) {
        const size_t current = ready.front();
        ready.pop();
        order.push_back(current);
        for (const size_t child : children[current]) {
            depth[child] = std::max(depth[child], depth[current] + 1);
            if (depth[child] > MAX_TREE_DEPTH) {
                throw std::runtime_error("BAD_REQUEST");
            }
            if (--indegree[child] == 0) ready.push(child);
        }
    }
    if (order.size() != folders.size()) {
        throw std::runtime_error("BAD_REQUEST");
    }
}

void normalize_active_pins(pqxx::work& txn, uint64_t user_id) {
    txn.exec(
        "WITH ordered AS ("
        "  SELECT p.user_id, p.folder_id, "
        "         ROW_NUMBER() OVER (ORDER BY p.position, p.created_at, p.folder_id) - 1 AS new_position "
        "  FROM pinned_folders p "
        "  JOIN folders f ON f.id = p.folder_id "
        "  WHERE p.user_id = $1 AND f.deleted_at IS NULL"
        ") "
        "UPDATE pinned_folders p SET position = ordered.new_position "
        "FROM ordered "
        "WHERE p.user_id = ordered.user_id AND p.folder_id = ordered.folder_id",
        pqxx::params{user_id}
    );
}

}

FolderManager::FolderManager(DatabasePool& pool)
    : pool_(pool) {}

uint64_t FolderManager::create_folder(uint64_t user_id,
                                      std::optional<uint64_t> parent_id,
                                      const std::string& encrypted_name,
                                      const std::string& name_hash,
                                      std::string* created_at,
                                      const std::optional<std::string>& encrypted_icon) {
    if (encrypted_icon.has_value() && encrypted_icon->size() > 1024) {
        throw std::runtime_error("BAD_REQUEST");
    }

    auto conn = pool_.acquire_connection();
    pqxx::work W(*conn);
    lock_user_folders(W, user_id);

    if (parent_id.has_value()) {
        auto parent_check = W.exec(
            "SELECT id FROM folders WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL",
            pqxx::params{parent_id.value(), user_id}
        );
        if (parent_check.empty()) {
            throw std::runtime_error("FORBIDDEN");
        }
    }

    pqxx::result res;

    try {
        const std::optional<std::string> icon_param =
            (encrypted_icon.has_value() && !encrypted_icon->empty()) ? encrypted_icon : std::nullopt;
        if (parent_id.has_value()) {
            res = W.exec(
                "INSERT INTO folders (user_id, parent_id, encrypted_name, name_hash, encrypted_icon) "
                "VALUES ($1, $2, $3, $4, $5) RETURNING id, "
                "to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"')",
                pqxx::params{user_id, parent_id.value(), encrypted_name, name_hash, icon_param}
            );
        } else {
            res = W.exec(
                "INSERT INTO folders (user_id, parent_id, encrypted_name, name_hash, encrypted_icon) "
                "VALUES ($1, NULL, $2, $3, $4) RETURNING id, "
                "to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"')",
                pqxx::params{user_id, encrypted_name, name_hash, icon_param}
            );
        }
        W.commit();
    } catch (const pqxx::unique_violation& e) {
        throw std::runtime_error("FOLDER_ALREADY_EXISTS");
    }

    if (created_at) *created_at = res[0][1].as<std::string>();
    return res[0][0].as<uint64_t>();
}

std::vector<BatchCreateFolderResult> FolderManager::batch_create_folders(
    uint64_t user_id,
    std::optional<uint64_t> root_parent_id,
    const std::vector<BatchCreateFolderItem>& folders) {
    validate_batch_structure(folders);

    std::unordered_map<std::string, size_t> by_ref;
    by_ref.reserve(folders.size());
    for (size_t i = 0; i < folders.size(); ++i) by_ref.emplace(folders[i].client_ref, i);

    std::vector<size_t> order;
    order.reserve(folders.size());
    std::vector<size_t> indegree(folders.size(), 0);
    std::vector<std::vector<size_t>> children(folders.size());
    for (size_t i = 0; i < folders.size(); ++i) {
        if (folders[i].parent_client_ref.has_value()) {
            const auto parent = by_ref.at(*folders[i].parent_client_ref);
            children[parent].push_back(i);
            ++indegree[i];
        }
    }
    std::queue<size_t> ready;
    for (size_t i = 0; i < folders.size(); ++i) if (indegree[i] == 0) ready.push(i);
    std::vector<size_t> depth(folders.size(), 1);
    while (!ready.empty()) {
        const size_t current = ready.front();
        ready.pop();
        order.push_back(current);
        for (const size_t child : children[current]) {
            depth[child] = std::max(depth[child], depth[current] + 1);
            if (--indegree[child] == 0) ready.push(child);
        }
    }

    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    lock_user_folders(txn, user_id);

    if (root_parent_id.has_value()) {
        const auto root = txn.exec(
            "SELECT user_id, deleted_at FROM folders WHERE id = $1",
            pqxx::params{*root_parent_id}
        );
        if (root.empty()) throw std::runtime_error("NOT_FOUND");
        if (root[0][0].as<uint64_t>() != user_id) throw std::runtime_error("FORBIDDEN");
        if (!root[0][1].is_null()) throw std::runtime_error("NOT_FOUND");
    }

    std::unordered_map<std::string, uint64_t> resolved_ids;
    std::unordered_set<std::string> request_names;
    resolved_ids.reserve(folders.size());
    request_names.reserve(folders.size());

    size_t max_depth = 1;
    for (const size_t d : depth) {
        max_depth = std::max(max_depth, d);
    }
    std::vector<std::vector<size_t>> levels(max_depth + 1);
    for (const size_t index : order) {
        levels[depth[index]].push_back(index);
    }

    std::unordered_map<std::string, BatchCreateFolderResult> results;
    results.reserve(folders.size());

    for (size_t lvl = 1; lvl <= max_depth; ++lvl) {
        const auto& level_indices = levels[lvl];
        if (level_indices.empty()) continue;

        std::vector<int64_t> check_pids;
        std::vector<std::string> check_hashes;
        check_pids.reserve(level_indices.size());
        check_hashes.reserve(level_indices.size());
        std::vector<std::optional<uint64_t>> level_parent_ids;
        level_parent_ids.reserve(level_indices.size());

        for (const size_t index : level_indices) {
            const auto& folder = folders[index];
            std::optional<uint64_t> parent_id;
            if (folder.parent_client_ref.has_value()) {
                parent_id = resolved_ids.at(*folder.parent_client_ref);
            } else {
                parent_id = root_parent_id;
            }
            const std::string logical_key =
                (parent_id.has_value() ? ("id:" + std::to_string(*parent_id)) : std::string("root")) +
                "\n" + folder.name_hash;
            if (!request_names.emplace(logical_key).second) {
                throw std::runtime_error("BAD_REQUEST");
            }
            level_parent_ids.push_back(parent_id);
            check_pids.push_back(parent_id.has_value() ? static_cast<int64_t>(*parent_id) : -1);
            check_hashes.push_back(folder.name_hash);
        }

        const auto existing_rows = txn.exec(
            "WITH req AS ("
            "  SELECT DISTINCT NULLIF(pid, -1) AS pid, nh "
            "  FROM UNNEST($2::bigint[], $3::text[]) AS t(pid, nh)"
            ") "
            "SELECT f.parent_id, f.name_hash, f.id "
            "FROM folders f "
            "JOIN req ON f.parent_id IS NOT DISTINCT FROM req.pid AND f.name_hash = req.nh "
            "WHERE f.user_id = $1 AND f.deleted_at IS NULL",
            pqxx::params{user_id, check_pids, check_hashes});

        std::unordered_map<std::string, uint64_t> existing_map;
        existing_map.reserve(existing_rows.size());
        for (const auto& row : existing_rows) {
            const std::string key =
                (row[0].is_null() ? std::string("root") : ("id:" + std::to_string(row[0].as<uint64_t>()))) +
                "\n" + row[1].as<std::string>();
            existing_map.emplace(key, row[2].as<uint64_t>());
        }

        std::vector<size_t> to_insert_indices;
        std::vector<int64_t> insert_pids;
        std::vector<std::string> insert_names;
        std::vector<std::string> insert_hashes;
        to_insert_indices.reserve(level_indices.size());
        insert_pids.reserve(level_indices.size());
        insert_names.reserve(level_indices.size());
        insert_hashes.reserve(level_indices.size());

        for (size_t pos = 0; pos < level_indices.size(); ++pos) {
            const size_t index = level_indices[pos];
            const auto& folder = folders[index];
            const std::optional<uint64_t> parent_id = level_parent_ids[pos];
            const std::string key =
                (parent_id.has_value() ? ("id:" + std::to_string(*parent_id)) : std::string("root")) +
                "\n" + folder.name_hash;
            const auto existing_it = existing_map.find(key);
            if (existing_it != existing_map.end()) {
                resolved_ids.emplace(folder.client_ref, existing_it->second);
                results.emplace(folder.client_ref, BatchCreateFolderResult{folder.client_ref, existing_it->second, false});
            } else {
                to_insert_indices.push_back(index);
                insert_pids.push_back(parent_id.has_value() ? static_cast<int64_t>(*parent_id) : -1);
                insert_names.push_back(folder.encrypted_name);
                insert_hashes.push_back(folder.name_hash);
            }
        }

        if (!to_insert_indices.empty()) {
            const auto inserted_rows = txn.exec(
                "INSERT INTO folders (user_id, parent_id, encrypted_name, name_hash) "
                "SELECT $1, NULLIF(t.pid, -1), t.enc_name, t.nh "
                "FROM UNNEST($2::bigint[], $3::text[], $4::text[]) WITH ORDINALITY AS t(pid, enc_name, nh, ord) "
                "ORDER BY t.ord "
                "RETURNING id",
                pqxx::params{user_id, insert_pids, insert_names, insert_hashes});
            for (size_t pos = 0; pos < to_insert_indices.size(); ++pos) {
                const auto& folder = folders[to_insert_indices[pos]];
                const auto id = inserted_rows[static_cast<pqxx::result::size_type>(pos)][0].as<uint64_t>();
                resolved_ids.emplace(folder.client_ref, id);
                results.emplace(folder.client_ref, BatchCreateFolderResult{folder.client_ref, id, true});
            }
        }
    }

    txn.commit();
    std::vector<BatchCreateFolderResult> response;
    response.reserve(folders.size());
    for (const auto& folder : folders) response.push_back(results.at(folder.client_ref));
    return response;
}

std::vector<std::string> FolderManager::delete_folder(uint64_t folder_id, uint64_t user_id, bool protect_uploads) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);

    lock_user_folders(txn, user_id);
    auto check = txn.exec(
        "SELECT id FROM folders WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL",
        pqxx::params{folder_id, user_id}
    );
    if (check.empty()) {
        throw std::runtime_error("NOT_FOUND");
    }

    if (protect_uploads) require_no_pending_folder_uploads(txn, to_pg_bigint_array({folder_id}), user_id);

    txn.exec(
        "WITH RECURSIVE folder_tree AS ( "
        "  SELECT id FROM folders WHERE id = $1 "
        "  UNION ALL "
        "  SELECT f.id FROM folders f INNER JOIN folder_tree ft ON f.parent_id = ft.id "
        ") "
        "UPDATE folders SET deleted_at = CURRENT_TIMESTAMP "
        "WHERE id IN (SELECT id FROM folder_tree) AND deleted_at IS NULL;",
        pqxx::params{folder_id}
    );

    auto file_res = txn.exec(
        "WITH RECURSIVE folder_tree AS ( "
        "  SELECT id FROM folders WHERE id = $1 "
        "  UNION ALL "
        "  SELECT f.id FROM folders f INNER JOIN folder_tree ft ON f.parent_id = ft.id "
        ") "
        "UPDATE files SET deleted_at = CURRENT_TIMESTAMP "
        "WHERE folder_id IN (SELECT id FROM folder_tree) AND deleted_at IS NULL "
        "RETURNING external_file_id;",
        pqxx::params{folder_id}
    );

    std::vector<std::string> external_files;
    for (const auto& row : file_res) {
        if (!row[0].is_null()) {
            external_files.push_back(row[0].as<std::string>());
        }
    }

    txn.commit();
    return external_files;
}

crow::json::wvalue FolderManager::get_folder_contents(int folder_id, int user_id,
                                                      int file_limit, int file_offset) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);

    if (folder_id != 0) {
        auto check = txn.exec(
            "SELECT id FROM folders WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL",
            pqxx::params{folder_id, user_id}
        );
        if (check.empty()) {
            throw std::runtime_error("NOT_FOUND");
        }
    }

    pqxx::result sub_rows;
    if (folder_id == 0) {
        sub_rows = txn.exec(
            "SELECT id, encrypted_name, encrypted_icon FROM folders WHERE parent_id IS NULL AND user_id = $1 AND deleted_at IS NULL",
            pqxx::params{user_id}
        );
    } else {
        sub_rows = txn.exec(
            "SELECT id, encrypted_name, encrypted_icon FROM folders WHERE parent_id = $1 AND user_id = $2 AND deleted_at IS NULL",
            pqxx::params{folder_id, user_id}
        );
    }

    std::vector<crow::json::wvalue> subfolders;
    for (const auto& row : sub_rows) {
        crow::json::wvalue item;
        item["id"] = row[0].as<int>();
        item["encrypted_name"] = row[1].as<std::string>();
        if (!row[2].is_null()) item["encrypted_icon"] = row[2].as<std::string>();
        subfolders.push_back(std::move(item));
    }

    pqxx::result file_rows;
    if (folder_id == 0) {
        file_rows = txn.exec(
            "SELECT id, encrypted_name, size_bytes, encrypted_fdk FROM files "
            "WHERE folder_id IS NULL AND user_id = $1 AND is_upload_complete = true AND deleted_at IS NULL "
            "ORDER BY id ASC LIMIT $2 OFFSET $3",
            pqxx::params{user_id, file_limit + 1, file_offset}
        );
    } else {
        file_rows = txn.exec(
            "SELECT id, encrypted_name, size_bytes, encrypted_fdk FROM files "
            "WHERE folder_id = $1 AND user_id = $2 AND is_upload_complete = true AND deleted_at IS NULL "
            "ORDER BY id ASC LIMIT $3 OFFSET $4",
            pqxx::params{folder_id, user_id, file_limit + 1, file_offset}
        );
    }

    std::vector<crow::json::wvalue> files;
    for (const auto& row : file_rows) {
        crow::json::wvalue item;
        item["id"] = row[0].as<int>();
        item["encrypted_name"] = row[1].as<std::string>();
        item["size_bytes"] = row[2].as<int64_t>();
        item["encrypted_fdk"] = row[3].as<std::string>();
        files.push_back(std::move(item));
    }

    const bool has_more = files.size() > static_cast<std::size_t>(file_limit);
    if (has_more) files.pop_back();

    txn.commit();

    crow::json::wvalue response;
    response["subfolders"] = std::move(subfolders);
    response["files"] = std::move(files);
    response["has_more"] = has_more;
    response["file_limit"] = file_limit;
    response["file_offset"] = file_offset;
    return response;
}

std::vector<crow::json::wvalue> FolderManager::get_all_folders(uint64_t user_id) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);

    auto folder_rows = txn.exec(
        "SELECT id, encrypted_name, parent_id, "
        "to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
        "to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
        "encrypted_icon "
        "FROM folders WHERE user_id = $1 AND deleted_at IS NULL",
        pqxx::params{user_id}
    );

    std::vector<crow::json::wvalue> folders;
    for (const auto& row : folder_rows) {
        crow::json::wvalue item;
        item["id"] = row[0].as<int>();
        item["encrypted_name"] = row[1].as<std::string>();
        if (!row[2].is_null()) {
            item["parent_id"] = row[2].as<int>();
        } else {
            item["parent_id"] = nullptr;
        }
        if (!row[3].is_null()) {
            item["created_at"] = row[3].as<std::string>();
        }
        if (!row[4].is_null()) item["updated_at"] = row[4].as<std::string>();
        if (!row[5].is_null()) item["encrypted_icon"] = row[5].as<std::string>();
        folders.push_back(std::move(item));
    }

    txn.commit();
    return folders;
}

void FolderManager::append_all_folders_json(uint64_t user_id, nanika::http::JsonBuffer& out, const std::string& ids) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);

    const std::string sql =
        "SELECT id, encrypted_name, parent_id, "
        "to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
        "to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
        "encrypted_icon "
        "FROM folders WHERE user_id = $1 AND deleted_at IS NULL";
    const auto folder_rows = ids.empty() ? txn.exec(sql, pqxx::params{user_id})
        : txn.exec(sql + " AND id=ANY($2::bigint[])", pqxx::params{user_id, ids});

    out.append_char('[');
    bool first = true;
    for (const auto& row : folder_rows) {
        if (!first) out.append_char(',');
        first = false;
        out.append_raw(R"({"id":)");
        out.append_int(row[0].as<int64_t>());
        out.append_raw(R"(,"encrypted_name":)");
        out.append_string(std::string_view(row[1].c_str(), row[1].size()));
        out.append_raw(R"(,"parent_id":)");
        if (row[2].is_null()) out.append_null();
        else out.append_int(row[2].as<int64_t>());
        if (!row[3].is_null()) {
            out.append_raw(R"(,"created_at":)");
            out.append_string(std::string_view(row[3].c_str(), row[3].size()));
        }
        if (!row[4].is_null()) {
            out.append_raw(R"(,"updated_at":)");
            out.append_string(std::string_view(row[4].c_str(), row[4].size()));
        }
        if (!row[5].is_null()) {
            out.append_raw(R"(,"encrypted_icon":)");
            out.append_string(std::string_view(row[5].c_str(), row[5].size()));
        }
        out.append_char('}');
    }
    out.append_char(']');

    txn.commit();
}

crow::json::wvalue FolderManager::update_folder(uint64_t folder_id, uint64_t user_id, const std::optional<std::string>& enc_name, const std::optional<std::string>& name_hash, const std::optional<uint64_t>& parent_id, const std::optional<std::string>& encrypted_icon, bool clear_icon,
    const std::optional<std::string>& previous_encrypted_name) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    auto result = nanika::drive::mutations::update_folder(txn, folder_id, user_id, enc_name, name_hash, parent_id, encrypted_icon, clear_icon, previous_encrypted_name);
    txn.commit();
    return result;
}

crow::json::wvalue nanika::drive::mutations::update_folder(pqxx::work& txn, uint64_t folder_id, uint64_t user_id, const std::optional<std::string>& enc_name, const std::optional<std::string>& name_hash, const std::optional<uint64_t>& parent_id, const std::optional<std::string>& encrypted_icon, bool clear_icon,
    const std::optional<std::string>& previous_encrypted_name) {
    if (encrypted_icon.has_value() && encrypted_icon->size() > 1024) {
        throw std::runtime_error("BAD_REQUEST");
    }


    if (parent_id.has_value()) {
        lock_user_folders(txn, user_id);
    }

    const std::string select_name =
        "SELECT encrypted_name FROM folders WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL";
    auto result = txn.exec(
        select_name + (previous_encrypted_name ? " FOR UPDATE" : ""),
        pqxx::params{folder_id, user_id}
    );
    if (result.empty()) throw std::runtime_error("NOT_FOUND");
    if (previous_encrypted_name && result[0][0].as<std::string>() != *previous_encrypted_name) {
        throw std::runtime_error("STALE_ITEM_NAME");
    }

    if (parent_id.has_value()) {
        if (parent_id.value() == folder_id) {
            throw std::runtime_error("BAD_REQUEST");
        }
        if (parent_id.value() != 0) { // 0 significa "Mover para a Raiz"
            auto parent_res = txn.exec(
                "SELECT id FROM folders WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL",
                pqxx::params{parent_id.value(), user_id}
            );
            if (parent_res.empty()) {
                throw std::runtime_error("FORBIDDEN");
            }

            auto circular_res = txn.exec(
                "WITH RECURSIVE folder_tree AS ("
                "  SELECT id, parent_id FROM folders WHERE id = $1 "
                "  UNION ALL "
                "  SELECT f.id, f.parent_id FROM folders f "
                "  INNER JOIN folder_tree ft ON f.id = ft.parent_id "
                ") "
                "SELECT 1 FROM folder_tree WHERE id = $2 LIMIT 1",
                pqxx::params{parent_id.value(), folder_id}
            );
            if (!circular_res.empty()) {
                throw std::runtime_error("BAD_REQUEST");
            }
        }
    }

    bool has_name = enc_name.has_value() && name_hash.has_value();
    bool has_parent = parent_id.has_value();

    const std::string updated_columns = "encrypted_name, name_hash, parent_id, "
        "to_char(COALESCE(updated_at, created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"')";
    pqxx::result res;
    if (has_name || has_parent) {
        if (has_parent) {
            if (parent_id.value() == 0) {
                if (has_name) {
                    res = txn.exec(
                        "UPDATE folders SET encrypted_name = $1, name_hash = $2, parent_id = NULL "
                        "WHERE id = $3 AND user_id = $4 "
                        "RETURNING " + updated_columns,
                        pqxx::params{enc_name.value(), name_hash.value(), folder_id, user_id}
                    );
                } else {
                    res = txn.exec(
                        "UPDATE folders SET parent_id = NULL WHERE id = $1 AND user_id = $2 "
                        "RETURNING " + updated_columns,
                        pqxx::params{folder_id, user_id}
                    );
                }
            } else {
                if (has_name) {
                    res = txn.exec(
                        "UPDATE folders SET encrypted_name = $1, name_hash = $2, parent_id = $3 "
                        "WHERE id = $4 AND user_id = $5 "
                        "RETURNING " + updated_columns,
                        pqxx::params{enc_name.value(), name_hash.value(), parent_id.value(), folder_id, user_id}
                    );
                } else {
                    res = txn.exec(
                        "UPDATE folders SET parent_id = $1 WHERE id = $2 AND user_id = $3 "
                        "RETURNING " + updated_columns,
                        pqxx::params{parent_id.value(), folder_id, user_id}
                    );
                }
            }
        } else {
            if (has_name) {
                res = txn.exec(
                    "UPDATE folders SET encrypted_name = $1, name_hash = $2 WHERE id = $3 AND user_id = $4 "
                    "RETURNING " + updated_columns,
                    pqxx::params{enc_name.value(), name_hash.value(), folder_id, user_id}
                );
            }
        }
    }

    if (clear_icon || encrypted_icon.has_value()) {
        const std::optional<std::string> icon_param =
            (clear_icon || encrypted_icon->empty()) ? std::nullopt : encrypted_icon;
        res = txn.exec(
            "UPDATE folders SET encrypted_icon = $1 WHERE id = $2 AND user_id = $3 "
            "RETURNING " + updated_columns,
            pqxx::params{icon_param, folder_id, user_id}
        );
    }

    if (res.empty()) {
        res = txn.exec(
            "SELECT " + updated_columns + " FROM folders WHERE id = $1",
            pqxx::params{folder_id}
        );
    }

    crow::json::wvalue ret;
    ret["encrypted_name"] = res[0][0].as<std::string>();
    ret["name_hash"] = res[0][1].as<std::string>();
    if (res[0][2].is_null()) ret["parent_id"] = nullptr;
    else ret["parent_id"] = res[0][2].as<int>();

    if (!res[0][3].is_null()) ret["updated_at"] = res[0][3].as<std::string>();
    return ret;
}

std::vector<std::string> FolderManager::restore_folder(uint64_t folder_id, uint64_t user_id,
    const std::string& encrypted_name, const std::string& replacement_hash) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    auto result = nanika::drive::mutations::restore_folder(txn, folder_id, user_id, encrypted_name, replacement_hash);
    txn.commit();
    return result;
}

std::vector<std::string> nanika::drive::mutations::restore_folder(pqxx::work& txn, uint64_t folder_id, uint64_t user_id,
    const std::string& encrypted_name, const std::string& replacement_hash) {

    lock_user_folders(txn, user_id);
    lock_trash_tree_authority(txn, folder_id, user_id);
    auto check = txn.exec(
        "SELECT id, parent_id, name_hash FROM folders "
        "WHERE id = $1 AND user_id = $2 AND deleted_at IS NOT NULL FOR UPDATE",
        pqxx::params{folder_id, user_id}
    );
    if (check.empty()) throw std::runtime_error("NOT_FOUND");

    const std::string name_hash = replacement_hash.empty() ? check[0][2].as<std::string>() : replacement_hash;

    std::optional<uint64_t> parent_id;
    if (!check[0][1].is_null()) {
        parent_id = check[0][1].as<uint64_t>();
        auto parent_check = txn.exec(
            "SELECT deleted_at FROM folders WHERE id = $1 AND user_id = $2",
            pqxx::params{*parent_id, user_id}
        );
        if (!parent_check.empty() && !parent_check[0][0].is_null()) {
            parent_id.reset();
        }
    }

    // Root uploads serialize on the user row. At other levels the existing
    // folder authority lock also coordinates upload and topology changes.
    txn.exec("SELECT id FROM users WHERE id = $1 FOR UPDATE", pqxx::params{user_id});
    const auto conflict = txn.exec(
        "SELECT 1 FROM folders WHERE user_id = $1 AND name_hash = $2 AND deleted_at IS NULL "
        "AND parent_id IS NOT DISTINCT FROM $3::bigint "
        "UNION ALL SELECT 1 FROM files WHERE user_id = $1 AND name_hash = $2 AND deleted_at IS NULL "
        "AND folder_id IS NOT DISTINCT FROM $3::bigint LIMIT 1",
        pqxx::params{user_id, name_hash, parent_id});
    if (!conflict.empty()) {
        throw std::runtime_error("FOLDER_ALREADY_EXISTS");
    }

    if (!parent_id.has_value()) {
        txn.exec(
            "UPDATE folders SET parent_id = NULL WHERE id = $1 AND user_id = $2",
            pqxx::params{folder_id, user_id});
    }

    if (!encrypted_name.empty()) {
        txn.exec("UPDATE folders SET encrypted_name = $1, name_hash = $2 WHERE id = $3 AND user_id = $4",
            pqxx::params{encrypted_name, name_hash, folder_id, user_id});
    }

    // A single trash operation gives the whole tree the same timestamp. Keep
    // descendants that were already in the trash in their separate groups.
    auto file_res = txn.exec(
        "WITH RECURSIVE folder_tree AS ("
        "  SELECT id, deleted_at FROM folders WHERE id = $1 "
        "  UNION ALL "
        "  SELECT f.id, f.deleted_at FROM folders f JOIN folder_tree ft "
        "  ON f.parent_id = ft.id AND f.deleted_at = ft.deleted_at"
        "), restored_folders AS ("
        "  UPDATE folders SET deleted_at = NULL WHERE id IN (SELECT id FROM folder_tree)"
        ") "
        "UPDATE files f SET deleted_at = NULL FROM folder_tree ft "
        "WHERE f.folder_id = ft.id AND f.deleted_at = ft.deleted_at "
        "AND f.is_external_cleanup_pending = FALSE RETURNING f.external_file_id",
        pqxx::params{folder_id});

    std::vector<std::string> external_files;
    for (const auto& row : file_res) {
        if (!row[0].is_null()) external_files.push_back(row[0].as<std::string>());
    }

    return external_files;
}



std::vector<std::string> FolderManager::hard_delete_folder(uint64_t folder_id, uint64_t user_id, class FileChunker* chunker) {
    std::vector<std::string> external_files;
    std::vector<uint64_t> local_file_ids;

    {
        auto conn = pool_.acquire_connection();
        pqxx::work txn(*conn);

        lock_trash_tree_authority(txn, folder_id, user_id);
        auto check = txn.exec(
            "SELECT id FROM folders "
            "WHERE id = $1 AND user_id = $2 AND deleted_at IS NOT NULL FOR UPDATE",
            pqxx::params{folder_id, user_id}
        );
        if (check.empty()) throw std::runtime_error("NOT_FOUND");

        const auto ids = to_pg_bigint_array({folder_id});
        const auto deleted_files_res = delete_trash_group_files(txn, ids, user_id);

        uint64_t freed_bytes = 0;
        for (const auto& row : deleted_files_res) {
            const auto fid = row[0].as<uint64_t>();
            const std::string provider = row[1].as<std::string>();
            const uint64_t size = row[2].as<uint64_t>();

            freed_bytes += (provider == "local") ? size : 2048;

            if (provider == "google_drive") {
                if (!row[3].is_null() && !row[4].is_null()) {
                    const std::string ext_file_id = row[3].as<std::string>();
                    external_files.push_back(ext_file_id);
                    txn.exec("INSERT INTO pending_external_deletions (external_file_id, external_storage_id) VALUES ($1, $2)",
                             pqxx::params{ext_file_id, row[4].as<uint64_t>()});
                }
            } else {
                local_file_ids.push_back(fid);
            }
        }

        if (freed_bytes > 0) {
            txn.exec("UPDATE users SET used_storage_bytes = GREATEST(0, used_storage_bytes - $1) WHERE id = $2",
                     pqxx::params{freed_bytes, user_id});
        }

        delete_trash_group_folders(txn, ids, user_id);

        txn.commit();
    }

    if (chunker) {
        for (const auto file_id : local_file_ids) {
            chunker->delete_file(file_id);
        }
    }
    return external_files;
}

BatchDeleteFolderResult FolderManager::batch_delete_folders(uint64_t user_id, const std::vector<int>& folder_ids, bool protect_uploads) {
    if (folder_ids.empty()) return {};

    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);

    lock_user_folders(txn, user_id);

    std::string arr_str = "{";
    for (size_t i = 0; i < folder_ids.size(); ++i) {
        arr_str += std::to_string(folder_ids[i]);
        if (i < folder_ids.size() - 1) arr_str += ",";
    }
    arr_str += "}";

    auto check_res = txn.exec(
        "SELECT id FROM folders WHERE id = ANY($1::int[]) AND user_id = $2 AND deleted_at IS NULL",
        pqxx::params{arr_str, user_id}
    );

    if (check_res.empty()) return {};

    std::string actual_arr = "{";
    int count = 0;
    for (const auto& row : check_res) {
        if (count > 0) actual_arr += ",";
        actual_arr += row[0].as<std::string>();
        count++;
    }
    actual_arr += "}";

    if (protect_uploads) require_no_pending_folder_uploads(txn, actual_arr, user_id);

    txn.exec(
        "WITH RECURSIVE folder_tree AS ( "
        "  SELECT id FROM folders WHERE id = ANY($1::int[]) "
        "  UNION ALL "
        "  SELECT f.id FROM folders f INNER JOIN folder_tree ft ON f.parent_id = ft.id "
        ") "
        "UPDATE folders SET deleted_at = CURRENT_TIMESTAMP "
        "WHERE id IN (SELECT id FROM folder_tree) AND deleted_at IS NULL;",
        pqxx::params{actual_arr}
    );

    auto file_res = txn.exec(
        "WITH RECURSIVE folder_tree AS ( "
        "  SELECT id FROM folders WHERE id = ANY($1::int[]) "
        "  UNION ALL "
        "  SELECT f.id FROM folders f INNER JOIN folder_tree ft ON f.parent_id = ft.id "
        ") "
        "UPDATE files SET deleted_at = CURRENT_TIMESTAMP "
        "WHERE folder_id IN (SELECT id FROM folder_tree) AND deleted_at IS NULL "
        "RETURNING external_file_id;",
        pqxx::params{actual_arr}
    );

    BatchDeleteFolderResult result;
    result.deleted_count = count;
    for (const auto& row : file_res) {
        if (!row[0].is_null()) {
            result.external_files.push_back(row[0].as<std::string>());
        }
    }

    txn.commit();
    return result;
}

BatchHardDeleteFolderResult FolderManager::batch_hard_delete_folders(uint64_t user_id, const std::vector<int>& folder_ids, FileChunker* chunker) {
    const auto normalized_ids = normalize_folder_ids(folder_ids);
    if (normalized_ids.empty()) return {};

    BatchHardDeleteFolderResult result;
    std::vector<uint64_t> local_file_ids;

    {
        auto conn = pool_.acquire_connection();
        pqxx::work txn(*conn);

        const auto arr_str = to_pg_bigint_array(normalized_ids);

        auto check_res = txn.exec(
            "SELECT id FROM folders WHERE id = ANY($1::bigint[]) AND user_id = $2 "
            "AND deleted_at IS NOT NULL ORDER BY id",
            pqxx::params{arr_str, user_id}
        );

        if (check_res.empty()) return {};

        std::vector<uint64_t> candidate_ids;
        candidate_ids.reserve(check_res.size());
        for (const auto& row : check_res) {
            candidate_ids.push_back(row[0].as<uint64_t>());
        }

        std::vector<uint64_t> authorities;
        authorities.reserve(candidate_ids.size());
        for (const auto candidate_id : candidate_ids) {
            if (const auto authority = find_trash_tree_authority(txn, candidate_id, user_id)) {
                authorities.push_back(*authority);
            }
        }
        std::sort(authorities.begin(), authorities.end());
        authorities.erase(std::unique(authorities.begin(), authorities.end()), authorities.end());
        for (const auto authority : authorities) {
            txn.exec(
                "SELECT id FROM folders "
                "WHERE id = $1 AND user_id = $2 AND deleted_at IS NOT NULL FOR UPDATE",
                pqxx::params{authority, user_id});
        }

        check_res = txn.exec(
            "SELECT id FROM folders WHERE id = ANY($1::bigint[]) AND user_id = $2 "
            "AND deleted_at IS NOT NULL ORDER BY id",
            pqxx::params{arr_str, user_id}
        );
        if (check_res.empty()) return {};

        std::vector<uint64_t> actual_ids;
        actual_ids.reserve(check_res.size());
        for (const auto& row : check_res) {
            actual_ids.push_back(row[0].as<uint64_t>());
        }
        const auto actual_arr = to_pg_bigint_array(actual_ids);

        const auto deleted_files_res = delete_trash_group_files(txn, actual_arr, user_id);

        result.deleted_count = static_cast<int>(actual_ids.size());
        uint64_t total_freed_bytes = 0;
        for (const auto& row : deleted_files_res) {
            const auto fid = row[0].as<uint64_t>();
            const std::string provider = row[1].as<std::string>();
            const uint64_t size = row[2].as<uint64_t>();

            const uint64_t freed_bytes = (provider == "local") ? size : 2048;
            total_freed_bytes += freed_bytes;

            if (provider == "google_drive") {
                if (!row[3].is_null() && !row[4].is_null()) {
                    const std::string ext_file_id = row[3].as<std::string>();
                    result.external_files.push_back(ext_file_id);
                    txn.exec("INSERT INTO pending_external_deletions (external_file_id, external_storage_id) VALUES ($1, $2)",
                             pqxx::params{ext_file_id, row[4].as<uint64_t>()});
                }
            } else {
                local_file_ids.push_back(fid);
            }
        }

        if (total_freed_bytes > 0) {
            txn.exec("UPDATE users SET used_storage_bytes = GREATEST(0, used_storage_bytes - $1) WHERE id = $2",
                     pqxx::params{total_freed_bytes, user_id});
        }

        delete_trash_group_folders(txn, actual_arr, user_id);

        txn.commit();
    }

    if (chunker) {
        for (const auto file_id : local_file_ids) {
            chunker->delete_file(file_id);
        }
    }
    return result;
}

std::vector<PinnedFolder> FolderManager::get_pinned_folders(uint64_t user_id) {
    auto conn = pool_.acquire_connection();
    pqxx::nontransaction txn(*conn);
    auto rows = txn.exec(
        "SELECT p.folder_id, p.position "
        "FROM pinned_folders p "
        "JOIN folders f ON f.id = p.folder_id "
        "WHERE p.user_id = $1 AND f.deleted_at IS NULL "
        "ORDER BY p.position, p.created_at, p.folder_id",
        pqxx::params{user_id}
    );

    std::vector<PinnedFolder> result;
    result.reserve(rows.size());
    for (const auto& row : rows) {
        result.push_back({row[0].as<uint64_t>(), row[1].as<int>()});
    }
    return result;
}

void FolderManager::pin_folder(uint64_t folder_id, uint64_t user_id) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    lock_user_pins(txn, user_id);

    auto folder = txn.exec(
        "SELECT user_id, deleted_at FROM folders WHERE id = $1 FOR SHARE",
        pqxx::params{folder_id}
    );
    if (folder.empty()) throw std::runtime_error("NOT_FOUND");
    if (folder[0][0].as<uint64_t>() != user_id) throw std::runtime_error("FORBIDDEN");
    if (!folder[0][1].is_null()) throw std::runtime_error("NOT_FOUND");

    auto existing = txn.exec(
        "SELECT 1 FROM pinned_folders WHERE user_id = $1 AND folder_id = $2",
        pqxx::params{user_id, folder_id}
    );
    if (!existing.empty()) {
        txn.commit();
        return;
    }

    auto next_position = txn.exec(
        "SELECT COALESCE(MAX(p.position) + 1, 0) "
        "FROM pinned_folders p JOIN folders f ON f.id = p.folder_id "
        "WHERE p.user_id = $1 AND f.deleted_at IS NULL",
        pqxx::params{user_id}
    )[0][0].as<int>();

    txn.exec(
        "INSERT INTO pinned_folders (user_id, folder_id, position) VALUES ($1, $2, $3) "
        "ON CONFLICT (user_id, folder_id) DO NOTHING",
        pqxx::params{user_id, folder_id, next_position}
    );
    txn.commit();
}

void FolderManager::unpin_folder(uint64_t folder_id, uint64_t user_id) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    lock_user_pins(txn, user_id);

    auto folder = txn.exec(
        "SELECT user_id, deleted_at FROM folders WHERE id = $1 FOR SHARE",
        pqxx::params{folder_id}
    );
    if (folder.empty()) throw std::runtime_error("NOT_FOUND");
    if (folder[0][0].as<uint64_t>() != user_id) throw std::runtime_error("FORBIDDEN");
    if (!folder[0][1].is_null()) throw std::runtime_error("NOT_FOUND");

    txn.exec(
        "DELETE FROM pinned_folders WHERE user_id = $1 AND folder_id = $2",
        pqxx::params{user_id, folder_id}
    );
    normalize_active_pins(txn, user_id);
    txn.commit();
}

void FolderManager::reorder_pinned_folders(uint64_t user_id, const std::vector<uint64_t>& folder_ids) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    lock_user_pins(txn, user_id);

    auto current_rows = txn.exec(
        "SELECT p.folder_id "
        "FROM pinned_folders p JOIN folders f ON f.id = p.folder_id "
        "WHERE p.user_id = $1 AND f.deleted_at IS NULL "
        "ORDER BY p.folder_id FOR UPDATE",
        pqxx::params{user_id}
    );

    std::vector<uint64_t> current_ids;
    current_ids.reserve(current_rows.size());
    for (const auto& row : current_rows) current_ids.push_back(row[0].as<uint64_t>());

    auto requested = folder_ids;
    auto sorted_current = current_ids;
    auto sorted_requested = requested;
    std::sort(sorted_current.begin(), sorted_current.end());
    std::sort(sorted_requested.begin(), sorted_requested.end());
    if (sorted_current != sorted_requested) throw std::runtime_error("BAD_REQUEST");

    if (!folder_ids.empty()) {
        txn.exec(
            "WITH requested AS ("
            "  SELECT folder_id, position - 1 AS position "
            "  FROM unnest($1::bigint[]) WITH ORDINALITY AS x(folder_id, position)"
            ") "
            "UPDATE pinned_folders p SET position = requested.position "
            "FROM requested "
            "WHERE p.user_id = $2 AND p.folder_id = requested.folder_id",
            pqxx::params{to_pg_bigint_array(folder_ids), user_id}
        );
    }
    txn.commit();
}
