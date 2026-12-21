#include "catalog_mutations.hpp"
#include "FileManager.hpp"
#include "infrastructure/database/DatabasePool.hpp"
#include "shared/http/JsonBuffer.hpp"
#include <pqxx/pqxx>

namespace {
inline std::string_view field_sv(const pqxx::field& field) {
    return std::string_view(field.c_str(), field.size());
}

pqxx::result query_user_files_paginated(
    pqxx::work& txn, uint64_t user_id, int fetch_limit, uint64_t after_id,
    std::optional<uint64_t> preview_folder, const std::string& ids = {}) {
    const std::string query =
        "SELECT id, folder_id, encrypted_name, size_bytes, encrypted_fdk, storage_provider, "
        "proxy_external_file_id, proxy_size_bytes, proxy_encrypted_fdk, is_hidden, external_storage_id, "
        "to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
        "to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
        "EXISTS (SELECT 1 FROM shared_links s WHERE s.file_id = f.id "
        "AND (s.expires_at IS NULL OR s.expires_at > CURRENT_TIMESTAMP)) FROM files f "
        "WHERE user_id = $1 AND is_upload_complete = true AND deleted_at IS NULL ";
    // Direct folder deltas must remove a file moved out of this scope,
    // even if the same file still exists elsewhere in the account.
    if (!ids.empty() && preview_folder) {
        return txn.exec(query + "AND id=ANY($2::bigint[]) AND folder_id IS NOT DISTINCT FROM nullif($3::bigint,0) ORDER BY id",
                        pqxx::params{user_id, ids, *preview_folder});
    }
    if (!ids.empty()) return txn.exec(query + "AND id=ANY($2::bigint[]) ORDER BY id", pqxx::params{user_id, ids});
    if (preview_folder) {
        const std::string parent = *preview_folder == 0 ? "IS NULL" : "= $3";
        const std::string active = " AND user_id=$1 AND NOT is_hidden AND is_upload_complete AND deleted_at IS NULL ";
        const auto sql = query + "AND id IN ((SELECT id FROM files WHERE folder_id " + parent + active +
            "ORDER BY id LIMIT $2) UNION ALL (SELECT sample.id FROM folders d CROSS JOIN LATERAL "
            "(SELECT id FROM files WHERE folder_id=d.id " + active + "ORDER BY id LIMIT 1) sample "
            "WHERE d.user_id=$1 AND d.deleted_at IS NULL AND d.parent_id " + parent + " ORDER BY d.id LIMIT $2)) ORDER BY id";
        return *preview_folder == 0 ? txn.exec(sql, pqxx::params{user_id, fetch_limit})
                                    : txn.exec(sql, pqxx::params{user_id, fetch_limit, *preview_folder});
    }
    return txn.exec(query + "AND id > $3 ORDER BY id ASC LIMIT $2",
                    pqxx::params{user_id, fetch_limit, after_id});
}
}  // namespace

std::vector<crow::json::wvalue> FileManager::get_user_files_paginated(
    uint64_t user_id, int limit, uint64_t after_id,
    std::optional<uint64_t> preview_folder) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    pqxx::result result = query_user_files_paginated(
        txn, user_id, limit, after_id, preview_folder);

    std::vector<crow::json::wvalue> files;
    files.reserve(result.size());
    for (const auto& row : result) {
        crow::json::wvalue item;
        item["id"] = row[0].as<uint64_t>();

        if (row[1].is_null()) {
            item["folder_id"] = nullptr;
        } else {
            item["folder_id"] = row[1].as<int>();
        }

        item["encrypted_name"] = row[2].as<std::string>();
        item["size_bytes"] = row[3].as<int64_t>();
        item["encrypted_fdk"] = row[4].as<std::string>();
        item["storage_provider"] = row[5].as<std::string>();

        if (!row[6].is_null()) item["proxy_external_file_id"] = row[6].as<std::string>();
        if (!row[7].is_null()) item["proxy_size_bytes"] = row[7].as<int64_t>();
        if (!row[8].is_null()) item["proxy_encrypted_fdk"] = row[8].as<std::string>();
        item["is_hidden"] = row[9].as<bool>();
        item["external_storage_id"] = row[10].is_null()
            ? crow::json::wvalue(nullptr)
            : crow::json::wvalue(row[10].as<int64_t>());
        if (!row[11].is_null()) item["created_at"] = row[11].as<std::string>();
        if (!row[12].is_null()) item["updated_at"] = row[12].as<std::string>();
        item["has_active_public_share"] = row[13].as<bool>();

        files.push_back(std::move(item));
    }

    txn.commit();
    return files;
}

std::size_t FileManager::append_user_files_paginated_json(
    uint64_t user_id, int limit, uint64_t after_id,
    std::optional<uint64_t> preview_folder, nanika::http::JsonBuffer& out,
    bool* has_more_out, const std::string& ids) {
    const int fetch_limit = has_more_out ? limit + 1 : limit;
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    const pqxx::result result = query_user_files_paginated(
        txn, user_id, fetch_limit, after_id, preview_folder, ids);

    const std::size_t limit_cap = limit > 0 ? static_cast<std::size_t>(limit) : 0;
    const bool has_more = has_more_out != nullptr && result.size() > limit_cap;
    if (has_more_out) *has_more_out = has_more;
    const std::size_t count = has_more ? limit_cap : static_cast<std::size_t>(result.size());

    out.append_char('[');
    for (std::size_t idx = 0; idx < count; ++idx) {
        if (idx > 0) out.append_char(',');
        const auto& row = result[static_cast<pqxx::result::size_type>(idx)];
        out.append_raw(R"({"id":)");
        out.append_uint(row[0].as<uint64_t>());

        out.append_raw(R"(,"folder_id":)");
        if (row[1].is_null()) out.append_null();
        else out.append_int(row[1].as<int64_t>());

        out.append_raw(R"(,"encrypted_name":)");
        out.append_string(field_sv(row[2]));

        out.append_raw(R"(,"size_bytes":)");
        out.append_int(row[3].as<int64_t>());

        out.append_raw(R"(,"encrypted_fdk":)");
        out.append_string(field_sv(row[4]));

        out.append_raw(R"(,"storage_provider":)");
        out.append_string(field_sv(row[5]));

        if (!row[6].is_null()) {
            out.append_raw(R"(,"proxy_external_file_id":)");
            out.append_string(field_sv(row[6]));
        }
        if (!row[7].is_null()) {
            out.append_raw(R"(,"proxy_size_bytes":)");
            out.append_int(row[7].as<int64_t>());
        }
        if (!row[8].is_null()) {
            out.append_raw(R"(,"proxy_encrypted_fdk":)");
            out.append_string(field_sv(row[8]));
        }

        out.append_raw(R"(,"is_hidden":)");
        out.append_bool(row[9].as<bool>());

        out.append_raw(R"(,"external_storage_id":)");
        if (row[10].is_null()) out.append_null();
        else out.append_int(row[10].as<int64_t>());

        if (!row[11].is_null()) {
            out.append_raw(R"(,"created_at":)");
            out.append_string(field_sv(row[11]));
        }
        if (!row[12].is_null()) {
            out.append_raw(R"(,"updated_at":)");
            out.append_string(field_sv(row[12]));
        }

        out.append_raw(R"(,"has_active_public_share":)");
        out.append_bool(row[13].as<bool>());
        out.append_char('}');
    }
    out.append_char(']');

    txn.commit();
    return count;
}

crow::json::wvalue FileManager::get_storage_tree(uint64_t user_id,
                                                 const std::string& provider,
                                                 std::optional<uint64_t> external_storage_id,
                                                 std::optional<uint64_t> folder_id,
                                                 int limit, int offset) {
    if (provider != "local" && provider != "google_drive") throw std::invalid_argument("INVALID_PROVIDER");
    if (limit < 1 || limit > 100 || offset < 0) throw std::invalid_argument("INVALID_PAGINATION");
    if (provider == "local" && external_storage_id.has_value()) throw std::invalid_argument("LOCAL_STORAGE_ID_FORBIDDEN");
    if (provider == "google_drive" && !external_storage_id.has_value()) throw std::invalid_argument("EXTERNAL_STORAGE_ID_REQUIRED");

    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);

    if (external_storage_id.has_value()) {
        auto storage = txn.exec(
            "SELECT 1 FROM user_external_storages WHERE id = $1 AND user_id = $2 AND provider = 'google_drive'",
            pqxx::params{*external_storage_id, user_id});
        if (storage.empty()) throw std::runtime_error("STORAGE_NOT_FOUND");
    }
    if (folder_id.has_value()) {
        auto folder = txn.exec(
            "SELECT 1 FROM folders WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL",
            pqxx::params{*folder_id, user_id});
        if (folder.empty()) throw std::runtime_error("FOLDER_NOT_FOUND");
    }

    const std::string folder_predicate = "(($4::BIGINT = 0 AND f.parent_id IS NULL) OR ($4::BIGINT <> 0 AND f.parent_id = $4))";
    const std::string file_folder_predicate = "(($4::BIGINT = 0 AND fi.folder_id IS NULL) OR ($4::BIGINT <> 0 AND fi.folder_id = $4))";
    const int64_t storage_id = external_storage_id.has_value() ? static_cast<int64_t>(*external_storage_id) : 0;
    const int64_t current_folder = folder_id.has_value() ? static_cast<int64_t>(*folder_id) : 0;

    auto folder_rows = txn.exec(
        "WITH RECURSIVE subtree(root_id, id) AS ("
        " SELECT f.id, f.id FROM folders f WHERE f.user_id = $1 AND f.deleted_at IS NULL AND " + folder_predicate +
        " UNION ALL"
        " SELECT s.root_id, child.id FROM folders child JOIN subtree s ON child.parent_id = s.id"
        " WHERE child.user_id = $1 AND child.deleted_at IS NULL"
        ")"
        " SELECT f.id, f.parent_id, f.encrypted_name, "
        "to_char(COALESCE(f.updated_at, f.created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"')"
        " FROM folders f WHERE f.user_id = $1 AND f.deleted_at IS NULL AND " + folder_predicate +
        " AND EXISTS (SELECT 1 FROM subtree s JOIN files sf ON sf.folder_id = s.id"
        "   WHERE s.root_id = f.id AND sf.user_id = $1 AND sf.storage_provider = $2"
        "   AND (($2 = 'local' AND sf.external_storage_id IS NULL) OR ($2 = 'google_drive' AND sf.external_storage_id = $3))"
        "   AND sf.is_upload_complete = TRUE AND sf.is_hidden = FALSE AND sf.deleted_at IS NULL)"
        " ORDER BY f.id",
        pqxx::params{user_id, provider, storage_id, current_folder});

    auto count_rows = txn.exec(
        "SELECT COUNT(*) FROM files fi WHERE fi.user_id = $1 AND fi.storage_provider = $2"
        " AND (($2 = 'local' AND fi.external_storage_id IS NULL) OR ($2 = 'google_drive' AND fi.external_storage_id = $3))"
        " AND " + file_folder_predicate +
        " AND fi.is_upload_complete = TRUE AND fi.is_hidden = FALSE AND fi.deleted_at IS NULL",
        pqxx::params{user_id, provider, storage_id, current_folder});
    const int64_t total_files = count_rows[0][0].as<int64_t>();

    auto file_rows = txn.exec(
        "SELECT fi.id, fi.folder_id, fi.encrypted_name, fi.size_bytes, fi.encrypted_fdk, fi.storage_provider, fi.external_storage_id, fi.is_hidden, "
        "to_char(COALESCE(fi.updated_at, fi.created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'),"
        " EXISTS (SELECT 1 FROM shared_links s WHERE s.file_id = fi.id "
        "AND (s.expires_at IS NULL OR s.expires_at > CURRENT_TIMESTAMP))"
        " FROM files fi WHERE fi.user_id = $1 AND fi.storage_provider = $2"
        " AND (($2 = 'local' AND fi.external_storage_id IS NULL) OR ($2 = 'google_drive' AND fi.external_storage_id = $3))"
        " AND " + file_folder_predicate +
        " AND fi.is_upload_complete = TRUE AND fi.is_hidden = FALSE AND fi.deleted_at IS NULL"
        " ORDER BY fi.id LIMIT $5 OFFSET $6",
        pqxx::params{user_id, provider, storage_id, current_folder, limit, offset});

    std::vector<crow::json::wvalue> folders;
    for (const auto& row : folder_rows) {
        crow::json::wvalue item;
        item["id"] = row[0].as<int64_t>();
        item["parent_id"] = row[1].is_null() ? crow::json::wvalue(nullptr) : crow::json::wvalue(row[1].as<int64_t>());
        item["encrypted_name"] = row[2].as<std::string>();
        if (!row[3].is_null()) item["updated_at"] = row[3].as<std::string>();
        folders.push_back(std::move(item));
    }

    std::vector<crow::json::wvalue> files;
    for (const auto& row : file_rows) {
        crow::json::wvalue item;
        item["id"] = row[0].as<int64_t>();
        item["folder_id"] = row[1].is_null() ? crow::json::wvalue(nullptr) : crow::json::wvalue(row[1].as<int64_t>());
        item["encrypted_name"] = row[2].as<std::string>();
        item["size_bytes"] = row[3].as<int64_t>();
        item["encrypted_fdk"] = row[4].as<std::string>();
        item["storage_provider"] = row[5].as<std::string>();
        item["external_storage_id"] = row[6].is_null() ? crow::json::wvalue(nullptr) : crow::json::wvalue(row[6].as<int64_t>());
        item["is_hidden"] = row[7].as<bool>();
        if (!row[8].is_null()) item["updated_at"] = row[8].as<std::string>();
        item["has_active_public_share"] = row[9].as<bool>();
        files.push_back(std::move(item));
    }

    crow::json::wvalue response;
    response["target"]["provider"] = provider;
    response["target"]["external_storage_id"] = external_storage_id.has_value()
        ? crow::json::wvalue(static_cast<int64_t>(*external_storage_id)) : crow::json::wvalue(nullptr);
    response["current_folder_id"] = folder_id.has_value()
        ? crow::json::wvalue(static_cast<int64_t>(*folder_id)) : crow::json::wvalue(nullptr);
    response["folders"] = std::move(folders);
    response["files"] = std::move(files);
    response["total_files"] = total_files;
    response["has_more"] = offset + static_cast<int>(file_rows.size()) < total_files;
    response["file_limit"] = limit;
    response["file_offset"] = offset;
    txn.commit();
    return response;
}

crow::json::wvalue FileManager::update_file(uint64_t file_id, uint64_t user_id,
    const std::optional<std::string>& enc_name, const std::optional<std::string>& name_hash,
    const std::optional<uint64_t>& folder_id, const std::optional<std::string>& encrypted_name_fdk,
    const std::optional<std::string>& previous_encrypted_name) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    auto result = nanika::drive::mutations::update_file(txn, file_id, user_id, enc_name, name_hash, folder_id, encrypted_name_fdk, previous_encrypted_name);
    txn.commit();
    return result;
}

crow::json::wvalue nanika::drive::mutations::update_file(pqxx::work& txn, uint64_t file_id, uint64_t user_id,
    const std::optional<std::string>& enc_name, const std::optional<std::string>& name_hash,
    const std::optional<uint64_t>& folder_id, const std::optional<std::string>& encrypted_name_fdk,
    const std::optional<std::string>& previous_encrypted_name) {

    const std::string select_name =
        "SELECT encrypted_name FROM files WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL";
    auto result = txn.exec(
        select_name + (previous_encrypted_name ? " FOR UPDATE" : ""),
        pqxx::params{file_id, user_id}
    );
    if (result.empty()) throw std::runtime_error("NOT_FOUND");
    if (previous_encrypted_name && result[0][0].as<std::string>() != *previous_encrypted_name) {
        throw std::runtime_error("STALE_ITEM_NAME");
    }

    if (folder_id.has_value() && folder_id.value() != 0) {
        auto folder_res = txn.exec(
            "SELECT id FROM folders WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL FOR SHARE",
            pqxx::params{folder_id.value(), user_id}
        );
        if (folder_res.empty()) {
            throw std::runtime_error("FORBIDDEN");
        }
    }

    bool has_name = enc_name.has_value() && name_hash.has_value();
    bool has_folder = folder_id.has_value();

    if ((!has_name && !has_folder) || (encrypted_name_fdk && !has_name)) {
        throw std::runtime_error("BAD_REQUEST");
    }

    const std::string updated_columns = "encrypted_name, name_hash, folder_id, "
        "to_char(COALESCE(updated_at, created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"')";
    pqxx::result res;
    if (has_folder) {
        if (folder_id.value() == 0) {
            if (has_name) {
                res = txn.exec(
                    "UPDATE files SET encrypted_name = $1, name_hash = $2, folder_id = NULL "
                    "WHERE id = $3 AND user_id = $4 "
                    "RETURNING " + updated_columns,
                    pqxx::params{enc_name.value(), name_hash.value(), file_id, user_id}
                );
            } else {
                res = txn.exec(
                    "UPDATE files SET folder_id = NULL WHERE id = $1 AND user_id = $2 "
                    "RETURNING " + updated_columns,
                    pqxx::params{file_id, user_id}
                );
            }
        } else {
            if (has_name) {
                res = txn.exec(
                    "UPDATE files SET encrypted_name = $1, name_hash = $2, folder_id = $3 "
                    "WHERE id = $4 AND user_id = $5 "
                    "RETURNING " + updated_columns,
                    pqxx::params{enc_name.value(), name_hash.value(), folder_id.value(), file_id, user_id}
                );
            } else {
                res = txn.exec(
                    "UPDATE files SET folder_id = $1 WHERE id = $2 AND user_id = $3 "
                    "RETURNING " + updated_columns,
                    pqxx::params{folder_id.value(), file_id, user_id}
                );
            }
        }
    } else {
        res = txn.exec(
            "UPDATE files SET encrypted_name = $1, name_hash = $2 WHERE id = $3 AND user_id = $4 "
            "RETURNING " + updated_columns,
            pqxx::params{enc_name.value(), name_hash.value(), file_id, user_id}
        );
    }

    if (res.empty()) {
        throw std::runtime_error("NOT_FOUND");
    }

    if (encrypted_name_fdk) {
        txn.exec("UPDATE shared_links SET encrypted_name_fdk = $1 WHERE file_id = $2",
                 pqxx::params{*encrypted_name_fdk, file_id});
    }

    crow::json::wvalue ret;
    ret["encrypted_name"] = res[0][0].as<std::string>();
    ret["name_hash"] = res[0][1].as<std::string>();

    if (res[0][2].is_null()) {
        ret["folder_id"] = nullptr;
    } else {
        ret["folder_id"] = res[0][2].as<int>();
    }

    if (!res[0][3].is_null()) ret["updated_at"] = res[0][3].as<std::string>();
    return ret;
}

crow::json::wvalue FileManager::get_user_quota(uint64_t user_id) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    auto res = txn.exec("SELECT used_storage_bytes, max_files, file_count FROM users WHERE id = $1", pqxx::params{user_id});
    if (res.empty()) throw std::runtime_error("NOT_FOUND");
    crow::json::wvalue json;
    json["used_bytes"] = res[0][0].as<uint64_t>();
    json["max_bytes"] = local_storage_policy_.quota_override_bytes.has_value()
        ? *local_storage_policy_.quota_override_bytes
        : 0ULL;
    json["used_files"] = res[0][2].as<uint64_t>();
    json["max_files"] = res[0][1].as<uint64_t>();
    txn.commit();
    return json;
}

std::string FileManager::get_file_name(uint64_t file_id, uint64_t user_id) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    auto result = txn.exec(
        "SELECT encrypted_name FROM files WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL",
        pqxx::params{file_id, user_id}
    );
    txn.commit();
    if (result.empty()) {
        throw std::runtime_error("NOT_FOUND");
    }
    return result[0][0].as<std::string>();
}
