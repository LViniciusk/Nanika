#include "catalog_mutations.hpp"
#include "infrastructure/database/DatabasePool.hpp"
#include "shared/http/request_utils.hpp"
#include "shared/http/JsonBuffer.hpp"
#include <algorithm>
#include <set>

namespace nanika::drive {
namespace {
struct Item {
    bool folder;
    int64_t id;
    std::optional<std::string> previous, name, hash, public_name;
};

int64_t positive_id(const crow::json::rvalue& value) {
    if (value.t() != crow::json::type::Number || value.nt() == crow::json::num_type::Floating_point ||
        value.i() <= 0) throw std::invalid_argument("id");
    return value.i();
}

std::string text_field(const crow::json::rvalue& item, const char* field) {
    std::string value = item[field].s();
    if (!http::valid_encrypted_share_name(value)) throw std::invalid_argument(field);
    return value;
}

crow::response conflict() {
    return crow::response(409, R"({"error":"Um item já existe no destino ou foi alterado. O lote foi desfeito."})");
}

// Build the database input strictly from parsed items. This also avoids
// interpreting duplicate JSON keys differently in Crow and PostgreSQL.
std::string file_move_input(const std::vector<Item>& items) {
    http::JsonBuffer input(4096);
    input.append_char('[');
    for (size_t i=0; i<items.size(); ++i) {
        if (i) input.append_char(',');
        input.append_raw(R"({"id":)");
        input.append_int(items[i].id);
        input.append_raw(R"(,"previous":)");
        input.append_string(*items[i].previous);
        input.append_raw(R"(,"pos":)");
        input.append_uint(i);
        input.append_char('}');
    }
    input.append_char(']');
    return input.take();
}

// Call after acquiring the per-account advisory and user locks. Lock rows
// in ID order, validate the complete selection, then perform a single update.
// The two partial unique indexes remain authoritative for file collisions.
crow::response move_files(pqxx::work& txn, uint64_t owner, uint64_t target,
                          const std::string& input, size_t count) {
    const auto rows = txn.exec(R"(
        WITH requested AS MATERIALIZED (
            SELECT * FROM jsonb_to_recordset($2::jsonb) AS i(id bigint, previous text, pos int)
        ), destination AS MATERIALIZED (
            SELECT id FROM folders WHERE id=$3::bigint AND user_id=$1 AND deleted_at IS NULL FOR SHARE
        ), selected AS MATERIALIZED (
            SELECT f.id,f.encrypted_name,f.name_hash,f.folder_id,f.updated_at,f.created_at,i.previous,i.pos
            FROM requested i JOIN files f ON f.id=i.id
            WHERE f.user_id=$1 AND f.deleted_at IS NULL
            ORDER BY f.id FOR UPDATE OF f
        ), validation AS MATERIALIZED (
            SELECT CASE
              WHEN $3<>0 AND NOT EXISTS(SELECT FROM destination) THEN 404
              WHEN (SELECT count(*) FROM selected)<>(SELECT count(*) FROM requested) THEN 404
              WHEN EXISTS(SELECT FROM selected WHERE encrypted_name<>previous) THEN 409
              WHEN EXISTS(SELECT FROM selected s JOIN folders d ON d.name_hash=s.name_hash
                  WHERE d.user_id=$1 AND d.deleted_at IS NULL
                  AND (d.parent_id=$3 OR ($3=0 AND d.parent_id IS NULL))) THEN 409
              ELSE 200 END AS status
        ), moved AS (
            UPDATE files f SET folder_id=nullif($3,0)
            FROM selected s WHERE f.id=s.id AND f.user_id=$1 AND f.deleted_at IS NULL
                AND s.folder_id IS DISTINCT FROM nullif($3,0)
                AND (SELECT status FROM validation)=200
            RETURNING f.id,f.updated_at
        )
        SELECT v.status,s.id,s.encrypted_name,s.name_hash,
               to_char(coalesce(m.updated_at,s.updated_at,s.created_at) AT TIME ZONE 'UTC',
                       'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
               m.id IS NOT NULL OR s.folder_id IS NOT DISTINCT FROM nullif($3,0)
        FROM validation v LEFT JOIN selected s ON v.status=200 LEFT JOIN moved m ON m.id=s.id
        ORDER BY s.pos
    )", pqxx::params{owner,input,target});
    if (rows[0][0].as<int>()==404) throw std::runtime_error("NOT_FOUND");
    if (rows[0][0].as<int>()!=200 || static_cast<size_t>(rows.size())!=count) return conflict();
    std::vector<crow::json::wvalue> results;
    results.reserve(count);
    for (const auto& row : rows) {
        if (!row[5].as<bool>()) return conflict();
        crow::json::wvalue result;
        result["kind"]="file";
        result["id"]=row[1].as<int64_t>();
        result["encrypted_name"]=row[2].as<std::string>();
        result["name_hash"]=row[3].as<std::string>();
        if (target) result["folder_id"]=target;
        else result["folder_id"]=nullptr;
        if (!row[4].is_null()) result["updated_at"]=row[4].as<std::string>();
        results.push_back(std::move(result));
    }
    txn.commit();
    crow::json::wvalue response;
    response["items"]=std::move(results);
    return crow::response(200,response);
}
} // namespace

crow::response mutate_batch(DatabasePool& pool, uint64_t owner, const std::string& payload) {
    if (payload.size() > 1024 * 1024) return crow::response(413);
    std::vector<Item> items;
    std::string action;
    std::optional<uint64_t> target;
    try {
        const auto root = crow::json::load(payload);
        if (!root) throw std::invalid_argument("body");
        action = root["action"].s();
        if (action != "move" && action != "rename" && action != "restore")
            throw std::invalid_argument("action");
        if (action == "move") {
            const auto& parent = root["target"];
            target = parent.t() == crow::json::type::Null ? 0 : positive_id(parent);
        }
        const auto& list = root["items"];
        if (list.t() != crow::json::type::List || !list.size() || list.size() > 100)
            throw std::invalid_argument("items");
        std::set<std::pair<bool, int64_t>> seen;
        for (const auto& row : list) {
            Item item{};
            const std::string kind = row["kind"].s();
            if (kind != "folder" && kind != "file") throw std::invalid_argument("kind");
            item.folder = kind == "folder";
            item.id = positive_id(row["id"]);
            if (!seen.emplace(item.folder, item.id).second) throw std::invalid_argument("duplicate");
            if (action != "restore") item.previous = text_field(row, "previous_encrypted_name");
            if (action == "rename") {
                item.name = text_field(row, "encrypted_name");
                item.hash = text_field(row, "name_hash");
                if (item.hash->size() > 128) throw std::invalid_argument("hash");
                if (!item.folder && row.has("encrypted_name_fdk"))
                    item.public_name = text_field(row, "encrypted_name_fdk");
            }
            items.push_back(std::move(item));
        }
    } catch (const std::exception&) {
        return crow::response(400, R"({"error":"Lote inválido"})");
    }

    try {
        const bool files_only = action=="move" &&
            std::none_of(items.begin(), items.end(), [](const Item& item) { return item.folder; });
        const std::string input = files_only ? file_move_input(items) : std::string{};
        auto conn = pool.acquire_connection();
        pqxx::work txn(*conn);
        txn.exec("SELECT pg_advisory_xact_lock($1::bigint)", pqxx::params{owner});
        txn.exec("SELECT id FROM users WHERE id=$1 FOR UPDATE", pqxx::params{owner});
        if (files_only) return move_files(txn, owner, *target, input, items.size());
        std::vector<crow::json::wvalue> results;
        for (const auto& item : items) {
            crow::json::wvalue result;
            if (action == "restore") {
                if (item.folder) mutations::restore_folder(txn, item.id, owner, {}, {});
                else mutations::restore_file(txn, item.id, owner, {}, {}, std::nullopt);
            } else if (item.folder) {
                result = mutations::update_folder(txn, item.id, owner, item.name, item.hash, target,
                                                  std::nullopt, false, item.previous);
            } else {
                result = mutations::update_file(txn, item.id, owner, item.name, item.hash, target,
                                                item.public_name, item.previous);
            }
            result["id"] = item.id;
            result["kind"] = item.folder ? "folder" : "file";
            results.push_back(std::move(result));
        }
        // Separate unique indexes protect each kind. Also check collisions across kinds.
        if (action != "restore" && !txn.exec(R"(
            WITH changed AS (
                SELECT kind, id FROM jsonb_to_recordset($2::jsonb->'items') AS i(kind text, id bigint)
            )
            SELECT 1 FROM changed c JOIN files f ON f.user_id=$1 AND f.id=c.id
                JOIN folders d ON d.user_id=$1 AND d.name_hash=f.name_hash
                AND d.parent_id IS NOT DISTINCT FROM f.folder_id AND d.deleted_at IS NULL
            WHERE c.kind='file' AND f.deleted_at IS NULL
            UNION ALL
            SELECT 1 FROM changed c JOIN folders d ON d.user_id=$1 AND d.id=c.id
                JOIN files f ON f.user_id=$1 AND f.name_hash=d.name_hash
                AND f.folder_id IS NOT DISTINCT FROM d.parent_id AND f.deleted_at IS NULL
            WHERE c.kind='folder' AND d.deleted_at IS NULL LIMIT 1
        )", pqxx::params{owner,payload}).empty()) return conflict();
        crow::json::wvalue response;
        response["items"] = std::move(results);
        txn.commit();
        return crow::response(200, response);
    } catch (const pqxx::unique_violation&) {
        return conflict();
    } catch (const std::exception& e) {
        const std::string_view reason = e.what();
        if (reason == "NOT_FOUND" || reason == "FORBIDDEN")
            return crow::response(404, R"({"error":"Item ou destino indisponível. O lote foi desfeito."})");
        if (reason == "BAD_REQUEST") return crow::response(400, R"({"error":"Destino inválido"})");
        if (reason == "RESTORE_PARENT_UNAVAILABLE")
            return crow::response(409, R"({"error":"Restaure a pasta original primeiro."})");
        if (reason == "STALE_ITEM_NAME" || reason == "FILE_ALREADY_EXISTS" || reason == "FOLDER_ALREADY_EXISTS")
            return conflict();
        return crow::response(500, R"({"error":"Falha ao processar o lote. Atualize a lista."})");
    }
}
} // namespace nanika::drive
