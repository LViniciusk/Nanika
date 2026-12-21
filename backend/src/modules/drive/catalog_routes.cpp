#include "catalog_mutations.hpp"
#include "routes.hpp"
#include "FileManager.hpp"
#include "FolderManager.hpp"
#include "infrastructure/database/DatabasePool.hpp"
#include "shared/http/JsonBuffer.hpp"
#include "shared/http/request_utils.hpp"

#include <algorithm>
#include <exception>
#include <limits>
#include <optional>
#include <string_view>
#include <unordered_set>

namespace nanika::drive {
namespace {

using http::apply_sensitive_response_headers;
using http::parse_uint64_strict;
using http::valid_encrypted_share_name;

struct CatalogRevision {
    std::string token;
    bool delta = false;
    std::string files, folders, cursor;
};

struct Watermark {
    std::string stamp;
    uint64_t micros;
};

std::optional<Watermark> watermark(std::string_view token) {
    if (token.size() < 38 || token.size() > 55 || token[36] != '.') return std::nullopt;
    for (size_t i=0; i<36; ++i) {
        const bool separator = i==8 || i==13 || i==18 || i==23;
        if (separator ? token[i]!='-' : std::string_view("0123456789abcdef").find(token[i])==std::string_view::npos)
            return std::nullopt;
    }
    auto time = parse_uint64_strict(token.substr(37));
    if (!time) return std::nullopt;
    // Earlier timestamps sampled only whole seconds. Replaying the fraction
    // of a second is safe and avoids losing a public link expiry.
    if (*time < 10000000000ULL) *time *= 1000000;
    return Watermark{std::string(token.substr(0,36)), *time};
}

struct ChangeCursor {
    int kind = 0;
    uint64_t id = 0;
};

std::optional<ChangeCursor> change_cursor(std::string_view raw) {
    if (raw.size()<3 || raw[1]!='.' || (raw[0]!='0' && raw[0]!='1')) return std::nullopt;
    const auto id=parse_uint64_strict(raw.substr(2));
    if (!id || !*id || *id>static_cast<uint64_t>(std::numeric_limits<int64_t>::max()))
        return std::nullopt;
    return ChangeCursor{raw[0]-'0', *id};
}

// Fix the upper log revision AND the wall-clock cutoff for expirations. The
// IDs, including removals, drive pagination. The rows themselves are read live.
// A write after the cutoff will be replayed by the next refresh. Missing
// history anywhere in the window forces a fresh first page.
CatalogRevision catalog_revision(DatabasePool& pool, uint64_t owner, std::string_view since,
                                 const std::optional<Watermark>& until, ChangeCursor after,
                                 std::optional<uint64_t> scope) {
    auto conn = pool.acquire_connection();
    pqxx::work txn(*conn);
    const auto head = txn.exec(
        "SELECT stamp, (extract(epoch FROM statement_timestamp())*1000000)::bigint "
        "FROM drive_changes WHERE user_id=$1 ORDER BY revision DESC LIMIT 1",
        pqxx::params{owner}).one_row();
    const Watermark latest{head[0].as<std::string>(),head[1].as<uint64_t>()};
    const auto& stop = until ? *until : latest;
    const auto base = watermark(since);
    CatalogRevision result;
    result.token = latest.stamp + "." + std::to_string(latest.micros);
    if (!base || base->micros>stop.micros || stop.micros>latest.micros) return result;
    const auto changes = txn.exec(R"(
        WITH bounds AS (
            SELECT b.revision AS low, h.revision AS high
            FROM drive_changes b JOIN drive_changes h USING(user_id)
            WHERE b.user_id=$1 AND b.stamp=$2::uuid AND h.stamp=$3::uuid AND b.revision<=h.revision
        ), log AS MATERIALIZED (
            SELECT kind, ids FROM drive_changes
            WHERE user_id=$1 AND revision>(SELECT low FROM bounds) AND revision<=(SELECT high FROM bounds)
        ), items AS MATERIALIZED (
            SELECT CASE kind WHEN 'files' THEN 0 ELSE 1 END AS category, unnest(ids) AS id
            FROM log WHERE kind IN ('files','folders')
            UNION
            SELECT 0, f.id FROM shared_links s JOIN files f ON f.id=s.file_id
            WHERE f.user_id=$1 AND s.expires_at > to_timestamp($4::double precision / 1000000)
                              AND s.expires_at <= to_timestamp($5::double precision / 1000000)
        ), candidates AS MATERIALIZED (
            SELECT category,id FROM items WHERE (category,id)>($6::int,$7::bigint)
            ORDER BY category,id LIMIT 501
        ), page AS (
            SELECT category,id FROM candidates ORDER BY category,id LIMIT 500
        )
        SELECT ARRAY(SELECT id FROM page WHERE category=0 ORDER BY id),
               ARRAY(SELECT id FROM page WHERE category=1 ORDER BY id),
               (SELECT category||'.'||id FROM page WHERE (SELECT count(*) FROM candidates)>500
                    ORDER BY category DESC,id DESC LIMIT 1)
        FROM bounds
        WHERE (SELECT count(*) FROM log)=high-low
          AND NOT EXISTS(SELECT FROM log WHERE ids IS NULL OR kind NOT IN ('files','folders','pins'))
          AND ($7=0 OR EXISTS(SELECT FROM items WHERE category=$6 AND id=$7))
          AND ($8::bigint<0 OR (
                NOT EXISTS(SELECT FROM log WHERE kind<>'files')
                AND (NOT EXISTS(SELECT FROM items)
                     OR NOT EXISTS(SELECT FROM folders WHERE user_id=$1 AND deleted_at IS NULL
                         AND (parent_id=$8 OR ($8=0 AND parent_id IS NULL))))))
    )", pqxx::params{owner,base->stamp,stop.stamp,base->micros,stop.micros,after.kind,after.id,
                     scope ? static_cast<int64_t>(*scope) : int64_t{-1}});
    if (!changes.empty()) {
        result.delta = true;
        result.token = stop.stamp + "." + std::to_string(stop.micros);
        result.files = changes[0][0].as<std::string>();
        result.folders = changes[0][1].as<std::string>();
        if (!changes[0][2].is_null()) result.cursor = changes[0][2].as<std::string>();
    }
    txn.commit();
    return result;
}

struct FolderWindow {
    std::string folders, files;
    uint64_t file_after = 0, folder_after = 0;
    bool more = false, found = false;
};

// Only direct children advance the two cursors. Ancestors, pins and the first
// visible file in each child folder provide navigation and thumbnail context.
FolderWindow folder_window(DatabasePool& pool, uint64_t owner, uint64_t folder,
                           uint64_t file_after, uint64_t folder_after, int limit) {
    auto conn = pool.acquire_connection();
    pqxx::work txn(*conn);
    const auto row = txn.exec(R"(
        WITH RECURSIVE path AS (
            SELECT id,parent_id FROM folders WHERE user_id=$1 AND id=$2 AND deleted_at IS NULL
            UNION
            SELECT f.id,f.parent_id FROM folders f JOIN path p ON f.id=p.parent_id
            WHERE f.user_id=$1 AND f.deleted_at IS NULL
        ), children AS MATERIALIZED (
            SELECT id FROM folders WHERE user_id=$1 AND deleted_at IS NULL
                AND (parent_id=$2 OR ($2=0 AND parent_id IS NULL))
                AND id>$4 ORDER BY id LIMIT $5+1
        ), visible AS (
            SELECT id FROM children ORDER BY id LIMIT $5
        ), direct AS MATERIALIZED (
            SELECT id FROM files WHERE user_id=$1 AND is_upload_complete AND deleted_at IS NULL
                AND (folder_id=$2 OR ($2=0 AND folder_id IS NULL))
                AND id>$3 ORDER BY id LIMIT $5+1
        ), items AS (
            SELECT id FROM direct ORDER BY id LIMIT $5
        )
        SELECT ARRAY(
            SELECT id FROM visible
            UNION SELECT id FROM path WHERE $3=0 AND $4=0
            UNION SELECT f.id FROM pinned_folders pins JOIN folders f ON f.id=pins.folder_id
                  WHERE $3=0 AND $4=0 AND pins.user_id=$1 AND f.user_id=$1 AND f.deleted_at IS NULL
                    AND f.parent_id IS DISTINCT FROM nullif($2,0)
        ), ARRAY(
            SELECT id FROM items
            UNION SELECT cover.id FROM visible d CROSS JOIN LATERAL (
                SELECT id FROM files WHERE user_id=$1 AND folder_id=d.id AND NOT is_hidden
                    AND is_upload_complete AND deleted_at IS NULL ORDER BY id LIMIT 1
            ) cover
        ), coalesce((SELECT max(id) FROM items),$3),
           coalesce((SELECT max(id) FROM visible),$4),
           (SELECT count(*) FROM direct)>$5 OR (SELECT count(*) FROM children)>$5,
           $2=0 OR EXISTS (SELECT FROM path WHERE parent_id IS NULL)
    )", pqxx::params{owner,folder,file_after,folder_after,limit}).one_row();
    return {row[0].as<std::string>(),row[1].as<std::string>(),
            row[2].as<uint64_t>(),row[3].as<uint64_t>(),row[4].as<bool>(),row[5].as<bool>()};
}

void append_changed_ids(http::JsonBuffer& out, const std::string& ids) {
    // Only PostgreSQL bigint[] output reaches this serializer.
    out.append_char('[');
    out.append_raw(std::string_view(ids).substr(1, ids.size() - 2));
    out.append_char(']');
}

}  // namespace

crow::response Routes::handle_init_vault(const crow::request& req) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    uint64_t user_id = *user_id_opt;

    try {
        auto body = crow::json::load(req.body);
        if (!body || body.t() != crow::json::type::Object ||
            !body.has("vault_verification") ||
            body["vault_verification"].t() != crow::json::type::String ||
            body["vault_verification"].s().size() == 0 ||
            body["vault_verification"].s().size() > 16 * 1024) {
            return crow::response(400, R"({"error_code":"VAULT_VERIFICATION_INVALID","error":"vault_verification invalido"})");
        }
        const std::string vault_verification = body["vault_verification"].s();

        if (!body.has("operation") || body["operation"].t() != crow::json::type::String) {
            return crow::response(400, R"({"error_code":"INVALID_OPERATION","error":"Operacao invalida"})");
        }
        const std::string operation = body["operation"].s();
        if (operation != "create" && operation != "rotate") {
            return crow::response(400, R"({"error_code":"INVALID_OPERATION","error":"Operacao desconhecida"})");
        }

        std::string previous_vault_verification;
        if (operation == "rotate") {
            if (!body.has("previous_vault_verification") ||
                body["previous_vault_verification"].t() != crow::json::type::String ||
                body["previous_vault_verification"].s().size() == 0 ||
                body["previous_vault_verification"].s().size() > 16 * 1024) {
                return crow::response(400, R"({"error_code":"PREVIOUS_VAULT_VERIFICATION_INVALID","error":"previous_vault_verification invalido"})");
            }
            previous_vault_verification = body["previous_vault_verification"].s();
        }

        auto conn = pool_->acquire_connection();
        pqxx::work txn(*conn);

        if (operation == "create") {
            auto res = txn.exec(
                "UPDATE users SET is_vault_initialized = TRUE, vault_verification = $2 "
                "WHERE id = $1 AND (is_vault_initialized IS NOT TRUE OR vault_verification IS NULL)",
                pqxx::params{user_id, vault_verification}
            );
            if (res.affected_rows() == 0) {
                txn.abort();
                return crow::response(409, R"({"error_code":"VAULT_ALREADY_INITIALIZED","error":"Cofre ja inicializado"})");
            }
        } else {
            auto res = txn.exec(
                "UPDATE users SET is_vault_initialized = TRUE, vault_verification = $2 "
                "WHERE id = $1 AND is_vault_initialized = TRUE AND vault_verification = $3",
                pqxx::params{user_id, vault_verification, previous_vault_verification}
            );
            if (res.affected_rows() == 0) {
                txn.abort();
                return crow::response(409, R"({"error_code":"VAULT_ROTATION_CONFLICT","error":"Conflito na troca da frase: estado anterior invalido"})");
            }
        }

        txn.commit();
        return crow::response(204);
    } catch (const std::exception& e) {
        return crow::response(500, R"({"error":"Erro ao inicializar drive"})");
    }
}

crow::response Routes::handle_get_vault_verification(const crow::request& req) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    uint64_t user_id = *user_id_opt;

    try {
        auto conn = pool_->acquire_connection();
        pqxx::nontransaction ntxn(*conn);
        auto result = ntxn.exec(
            "SELECT vault_verification FROM users WHERE id = " + ntxn.quote(user_id)
        );
        if (result.empty() || result[0][0].is_null()) {
            auto response = crow::response(404, R"({"error":"Verificacao de drive nao configurada"})");
            apply_sensitive_response_headers(response);
            return response;
        }
        std::string verification = result[0][0].as<std::string>();
        crow::json::wvalue res;
        res["vault_verification"] = verification;
        auto response = crow::response(200, res);
        apply_sensitive_response_headers(response);
        return response;
    } catch (const std::exception& e) {
        auto response = crow::response(500, R"({"error":"Erro interno"})");
        apply_sensitive_response_headers(response);
        return response;
    }
}

crow::response Routes::handle_create_folder(const crow::request& req) {
    try {
        auto user_id_opt = authenticate_request(req);
        if (!user_id_opt) {
            return crow::response(401, R"({"error":"Token ausente ou invalido"})");
        }
        uint64_t user_id = *user_id_opt;

        auto body = crow::json::load(req.body);
        if (!body || !body.has("encrypted_name") || !body.has("name_hash")) {
            return crow::response(400, R"({"error":"JSON invalido"})");
        }

        std::string encrypted_name;
        std::string name_hash;
        std::optional<uint64_t> parent_id_opt;
        std::optional<std::string> encrypted_icon;

        try {
            encrypted_name = body["encrypted_name"].s();
            name_hash = body["name_hash"].s();

            if (body.has("parent_id") && body["parent_id"].t() != crow::json::type::Null) {
                parent_id_opt = static_cast<uint64_t>(body["parent_id"].i());
            }
            if (body.has("encrypted_icon") && body["encrypted_icon"].t() != crow::json::type::Null) {
                if (body["encrypted_icon"].t() != crow::json::type::String) {
                    return crow::response(400, R"({"error":"Tipagem JSON invalida"})");
                }
                const std::string raw_icon = body["encrypted_icon"].s();
                if (raw_icon.size() > 1024) {
                    return crow::response(400, R"({"error":"Requisicao invalida"})");
                }
                if (!raw_icon.empty()) encrypted_icon = raw_icon;
            }
        } catch (const std::runtime_error&) {
            return crow::response(400, R"({"error":"Tipos de dados invalidos no JSON"})");
        }

        std::string created_at;
        const uint64_t folder_id = folder_mgr_->create_folder(user_id, parent_id_opt, encrypted_name, name_hash, &created_at, encrypted_icon);
        crow::json::wvalue result;
        result["id"] = folder_id;
        result["message"] = "Pasta criada";
        result["created_at"] = created_at;
        return crow::response(201, result);

    } catch (const pqxx::unique_violation& e) {
        return crow::response(409, R"({"error":"Pasta já existe"})");
    } catch (const std::exception& e) {
        std::string msg = e.what();
        if (msg == "FORBIDDEN") {
            return crow::response(403, R"({"error":"Proibido"})");
        }
        if (msg == "FOLDER_ALREADY_EXISTS") {
            return crow::response(409, R"({"error":"Uma pasta com este nome já existe neste diretório"})");
        }
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_batch_create_folders(const crow::request& req) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");

    try {
        auto body = crow::json::load(req.body);
        if (!body || !body.has("root_parent_id") || !body.has("folders") || body["folders"].t() != crow::json::type::List) {
            return crow::response(400, R"({"error":"JSON invalido"})");
        }

        std::optional<uint64_t> root_parent_id;
        if (body.has("root_parent_id") && body["root_parent_id"].t() != crow::json::type::Null) {
            if (body["root_parent_id"].t() != crow::json::type::Number || body["root_parent_id"].i() <= 0) {
                return crow::response(400, R"({"error":"root_parent_id invalido"})");
            }
            root_parent_id = static_cast<uint64_t>(body["root_parent_id"].i());
        }

        std::vector<BatchCreateFolderItem> folders;
        auto folder_nodes = body["folders"];
        for (const auto& item : folder_nodes.lo()) {
            if (item.t() != crow::json::type::Object ||
                !item.has("client_ref") || !item.has("parent_client_ref") ||
                !item.has("encrypted_name") || !item.has("name_hash") ||
                item["client_ref"].t() != crow::json::type::String ||
                item["encrypted_name"].t() != crow::json::type::String ||
                item["name_hash"].t() != crow::json::type::String) {
                return crow::response(400, R"({"error":"Item de pasta invalido"})");
            }

            BatchCreateFolderItem folder;
            folder.client_ref = item["client_ref"].s();
            folder.encrypted_name = item["encrypted_name"].s();
            folder.name_hash = item["name_hash"].s();
            if (item["parent_client_ref"].t() != crow::json::type::Null) {
                if (item["parent_client_ref"].t() != crow::json::type::String) {
                    return crow::response(400, R"({"error":"parent_client_ref invalido"})");
                }
                folder.parent_client_ref = item["parent_client_ref"].s();
            }
            folders.push_back(std::move(folder));
        }

        const auto created = folder_mgr_->batch_create_folders(*user_id_opt, root_parent_id, folders);
        crow::json::wvalue response;
        std::vector<crow::json::wvalue> result_items;
        result_items.reserve(created.size());
        for (const auto& folder : created) {
            crow::json::wvalue item{
                {"client_ref", folder.client_ref},
                {"folder_id", folder.folder_id},
                {"created", folder.created}
            };
            result_items.push_back(std::move(item));
        }
        response["folders"] = std::move(result_items);
        return crow::response(200, response);
    } catch (const pqxx::unique_violation&) {
        return crow::response(409, R"({"error":"Uma pasta com este nome já existe neste diretório"})");
    } catch (const std::exception& e) {
        const std::string message = e.what();
        if (message == "FORBIDDEN") return crow::response(403, R"({"error":"Proibido"})");
        if (message == "NOT_FOUND") return crow::response(404, R"({"error":"Pasta nao encontrada"})");
        if (message == "FOLDER_ALREADY_EXISTS") return crow::response(409, R"({"error":"Uma pasta com este nome já existe neste diretório"})");
        if (message == "BAD_REQUEST") return crow::response(400, R"({"error":"Estrutura de pastas invalida"})");
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_get_pinned_folders(const crow::request& req) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");

    try {
        crow::json::wvalue body;
        std::vector<crow::json::wvalue> folders;
        for (const auto& pin : folder_mgr_->get_pinned_folders(*user_id_opt)) {
            crow::json::wvalue item;
            item["folder_id"] = pin.folder_id;
            item["position"] = pin.position;
            folders.push_back(std::move(item));
        }
        body["folders"] = std::move(folders);
        return crow::response(200, body);
    } catch (const std::exception&) {
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_pin_folder(const crow::request& req, int folder_id) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    if (folder_id <= 0) return crow::response(404, R"({"error":"Pasta nao encontrada"})");

    try {
        folder_mgr_->pin_folder(static_cast<uint64_t>(folder_id), *user_id_opt);
        return crow::response(204);
    } catch (const std::exception& e) {
        const std::string msg = e.what();
        if (msg == "FORBIDDEN") return crow::response(403, R"({"error":"Proibido"})");
        if (msg == "NOT_FOUND") return crow::response(404, R"({"error":"Pasta nao encontrada"})");
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_unpin_folder(const crow::request& req, int folder_id) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    if (folder_id <= 0) return crow::response(404, R"({"error":"Pasta nao encontrada"})");

    try {
        folder_mgr_->unpin_folder(static_cast<uint64_t>(folder_id), *user_id_opt);
        return crow::response(204);
    } catch (const std::exception& e) {
        const std::string msg = e.what();
        if (msg == "FORBIDDEN") return crow::response(403, R"({"error":"Proibido"})");
        if (msg == "NOT_FOUND") return crow::response(404, R"({"error":"Pasta nao encontrada"})");
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_reorder_pinned_folders(const crow::request& req) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");

    auto body = crow::json::load(req.body);
    if (!body || !body.has("folder_ids") || body["folder_ids"].t() != crow::json::type::List) {
        return crow::response(400, R"({"error":"folder_ids deve ser um array"})");
    }

    std::vector<uint64_t> folder_ids;
    std::unordered_set<uint64_t> seen;
    try {
        for (const auto& item : body["folder_ids"]) {
            if (item.t() != crow::json::type::Number || item.i() <= 0) {
                return crow::response(400, R"({"error":"folder_ids contem tipo invalido"})");
            }
            const auto folder_id = static_cast<uint64_t>(item.i());
            if (!seen.insert(folder_id).second) {
                return crow::response(400, R"({"error":"folder_ids nao pode conter duplicados"})");
            }
            folder_ids.push_back(folder_id);
        }
        folder_mgr_->reorder_pinned_folders(*user_id_opt, folder_ids);
        return crow::response(204);
    } catch (const std::exception& e) {
        if (std::string(e.what()) == "BAD_REQUEST") {
            return crow::response(400, R"({"error":"A ordem deve representar exatamente as pastas fixadas"})");
        }
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_list_folder_contents(const crow::request& req, int folder_id) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) {
        return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    }
    uint64_t user_id = *user_id_opt;

    int file_limit = 200;
    int file_offset = 0;
    try {
        if (const char* value = req.url_params.get("file_limit")) {
            file_limit = std::stoi(value);
            if (file_limit < 1) file_limit = 1;
            if (file_limit > 2000) file_limit = 2000;
        }
        if (const char* value = req.url_params.get("file_offset")) {
            file_offset = std::stoi(value);
            if (file_offset < 0) file_offset = 0;
        }
    } catch (const std::exception&) {
        return crow::response(400, R"({"error":"Parametros de paginacao invalidos"})");
    }

    try {
        auto contents = folder_mgr_->get_folder_contents(
            folder_id, static_cast<int>(user_id), file_limit, file_offset);
        crow::response res(200, contents.dump());
        res.set_header("Content-Type", "application/json");
        return res;
    } catch (const std::exception& e) {
        std::string msg = e.what();
        if (msg.find("NOT_FOUND") != std::string::npos) {
            return crow::response(404, R"({"error":"Pasta nao encontrada"})");
        }
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_get_tree(const crow::request& req) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) {
        return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    }
    uint64_t user_id = *user_id_opt;

    const char* raw_limit = req.url_params.get("file_limit");
    const char* raw_after_id = req.url_params.get("after_id");
    const auto raw_scope = req.url_params.get("folder_scope");
    const auto scope = raw_scope ? parse_uint64_strict(raw_scope) : std::nullopt;
    const auto raw_folder_after = req.url_params.get("after_folder_id");
    const auto folder_after = parse_uint64_strict(raw_folder_after ? raw_folder_after : "0");
    const char* raw_preview = req.url_params.get("preview_folder");
    const auto file_limit = parse_uint64_strict(raw_limit ? raw_limit : "50");
    const auto after_id = parse_uint64_strict(raw_after_id ? raw_after_id : "0");
    const auto preview_folder = raw_preview ? parse_uint64_strict(raw_preview) : std::nullopt;
    constexpr auto max_id = static_cast<uint64_t>(std::numeric_limits<int64_t>::max());
    if (req.url_params.get("file_offset") || req.url_params.get("offset") || req.url_params.get("limit") ||
        !file_limit || *file_limit == 0 || *file_limit > 500 || !after_id || *after_id > max_id ||
        (raw_preview && (!preview_folder || *preview_folder > max_id)) ||
        (raw_scope && (!scope || *scope > max_id || raw_preview)) ||
        !folder_after || *folder_after > max_id || (raw_folder_after && !scope)) {
        return crow::response(400, R"({"error":"Parametros de paginacao invalidos"})");
    }
    const int limit = static_cast<int>(*file_limit);
    const char* raw_include_folders = req.url_params.get("include_folders");
    const std::string_view include_option = raw_include_folders ? raw_include_folders : "true";
    if (include_option != "true" && include_option != "false") {
        return crow::response(400, R"({"error":"Parametro include_folders invalido"})");
    }
    const bool include_folders = include_option == "true";

    const auto since = req.url_params.get("since");
    const auto raw_until = req.url_params.get("until");
    const auto raw_cursor = req.url_params.get("after_change");
    const auto until = raw_until ? watermark(raw_until) : std::nullopt;
    const auto cursor = raw_cursor ? change_cursor(raw_cursor) : std::nullopt;
    if ((scope && !include_folders) ||
        ((raw_cursor || raw_until) && (!cursor || !until || !since || !watermark(since) ||
         !include_folders || *after_id || *folder_after || raw_preview))) {
        return crow::response(400, R"({"error":"Cursor de sincronizacao invalido"})");
    }
    try {
        nanika::http::JsonBuffer out(16384);
        CatalogRevision change;
        out.append_char('{');
        if (scope) {
            out.append_raw(R"("folder_scope":)");
            out.append_uint(*scope);
            out.append_char(',');
        }
        if (include_folders && !*after_id && !*folder_after) {
            change = catalog_revision(*pool_, user_id, since ? since : "", until,
                                      cursor.value_or(ChangeCursor{}), scope);
            out.append_raw(R"("revision":)");
            out.append_string(change.token);
            out.append_char(',');
            if (change.delta) {
                out.append_raw(R"("delta":true,"changed_files":)");
                append_changed_ids(out, change.files);
                out.append_raw(R"(,"changed_folders":)");
                append_changed_ids(out, change.folders);
                if (!change.cursor.empty()) {
                    out.append_raw(R"(,"delta_cursor":)");
                    out.append_string(change.cursor);
                }
                out.append_char(',');
            }
        }
        if (scope && !change.delta) {
            const auto window = folder_window(*pool_,user_id,*scope,*after_id,*folder_after,limit);
            if (!window.found) {
                out.append_raw(R"("folder_missing":true,"folders":[],"files":[],"has_more":false})");
                return crow::response(200,out.take());
            }
            change.files = window.files;
            change.folders = window.folders;
            if (window.more) {
                out.append_raw(R"("scope_cursor":{"files":)");
                out.append_uint(window.file_after);
                out.append_raw(R"(,"folders":)");
                out.append_uint(window.folder_after);
                out.append_raw("},");
            }
            out.append_raw(R"("has_more":)");
            out.append_bool(window.more);
            out.append_char(',');
        }
        out.append_raw(R"("folders":)");
        if (include_folders && change.folders != "{}") {
            folder_mgr_->append_all_folders_json(user_id, out, change.folders);
        } else {
            out.append_raw("[]");
        }

        bool has_more = false;
        out.append_raw(R"(,"files":)");
        if (change.files == "{}") out.append_raw("[]");
        else file_mgr_->append_user_files_paginated_json(
            user_id, change.delta ? 500 : limit, *after_id, change.delta ? scope : std::nullopt,
            out, scope || change.delta ? nullptr : &has_more, change.files);

        if (has_more && include_folders && preview_folder) {
            out.append_raw(R"(,"preview_files":)");
            file_mgr_->append_user_files_paginated_json(
                user_id, limit, 0, preview_folder, out);
        }
        if (!scope || change.delta) {
            out.append_raw(R"(,"has_more":)");
            out.append_bool(change.delta ? !change.cursor.empty() : has_more);
        }
        out.append_char('}');
        return crow::response(200, out.take());
    } catch (const std::exception&) {
        return crow::response(500, R"({"error":"Falha ao consultar catalogo"})");
    }
}

crow::response Routes::handle_update_file(const crow::request& req, int file_id) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    uint64_t user_id = *user_id_opt;

    auto body = crow::json::load(req.body);
    if (!body) return crow::response(400, R"({"error":"JSON invalido"})");

    std::optional<std::string> enc_name;
    std::optional<std::string> name_hash;
    std::optional<std::string> previous_encrypted_name;
    std::optional<std::string> encrypted_name_fdk;
    std::optional<uint64_t> folder_id;

    try {
        if (body.has("encrypted_name")) enc_name = body["encrypted_name"].s();
        if (body.has("name_hash")) name_hash = body["name_hash"].s();
        if (body.has("previous_encrypted_name")) {
            if (body["previous_encrypted_name"].t() != crow::json::type::String) {
                return crow::response(400, R"({"error":"Nome anterior inválido"})");
            }
            previous_encrypted_name = body["previous_encrypted_name"].s();
        }
        if (body.has("encrypted_name_fdk")) {
            if (body["encrypted_name_fdk"].t() != crow::json::type::String) {
                return crow::response(400, R"({"error":"Nome público cifrado inválido"})");
            }
            encrypted_name_fdk = body["encrypted_name_fdk"].s();
            if (!valid_encrypted_share_name(*encrypted_name_fdk)) {
                return crow::response(400, R"({"error":"Nome público cifrado inválido"})");
            }
        }
        if (body.has("folder_id")) {
            if (body["folder_id"].t() == crow::json::type::Null) {
                folder_id = 0; // 0 significa "Mover para a Raiz"
            } else {
                folder_id = static_cast<uint64_t>(body["folder_id"].i());
            }
        }

        crow::json::wvalue updated_json = file_mgr_->update_file(
            static_cast<uint64_t>(file_id), user_id, enc_name, name_hash, folder_id, encrypted_name_fdk, previous_encrypted_name);
        return crow::response(200, updated_json);
    } catch (const pqxx::unique_violation&) {
        return crow::response(409, R"({"error":"Um arquivo com este nome já existe nesta pasta"})");
    } catch (const std::exception& e) {
        std::string msg = e.what();
        if (msg == "STALE_ITEM_NAME") {
            return crow::response(409, R"({"code":"STALE_ITEM_NAME","error":"O item foi renomeado em outra sessão. Atualize a lista e tente novamente."})");
        }
        if (msg == "NOT_FOUND") return crow::response(404, R"({"error":"Nao encontrado"})");
        if (msg == "FORBIDDEN") return crow::response(403, R"({"error":"Proibido"})");
        if (msg == "BAD_REQUEST") return crow::response(400, R"({"error":"Requisicao invalida"})");
        if (msg == "FILE_ALREADY_EXISTS") return crow::response(409, R"({"error":"Um arquivo com este nome já existe nesta pasta"})");

        if (msg.find("type is not") != std::string::npos || msg.find("value is not") != std::string::npos || msg.find("json") != std::string::npos) {
            return crow::response(400, R"({"error":"Tipagem JSON invalida"})");
        }

        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_update_folder(const crow::request& req, int folder_id) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    uint64_t user_id = *user_id_opt;

    auto body = crow::json::load(req.body);
    if (!body) return crow::response(400, R"({"error":"JSON invalido"})");

    std::optional<std::string> enc_name;
    std::optional<std::string> name_hash;
    std::optional<std::string> previous_encrypted_name;
    std::optional<uint64_t> parent_id;
    std::optional<std::string> encrypted_icon;
    bool clear_icon = false;

    try {
        if (body.has("encrypted_name")) enc_name = body["encrypted_name"].s();
        if (body.has("name_hash")) name_hash = body["name_hash"].s();
        if (body.has("previous_encrypted_name")) {
            if (body["previous_encrypted_name"].t() != crow::json::type::String) {
                return crow::response(400, R"({"error":"Nome anterior inválido"})");
            }
            previous_encrypted_name = body["previous_encrypted_name"].s();
        }
        if (body.has("parent_id")) {
            if (body["parent_id"].t() == crow::json::type::Null) {
                parent_id = 0; // 0 significa "Mover para a Raiz"
            } else {
                parent_id = static_cast<uint64_t>(body["parent_id"].i());
            }
        }
        if (body.has("encrypted_icon")) {
            if (body["encrypted_icon"].t() == crow::json::type::Null) {
                clear_icon = true;
            } else if (body["encrypted_icon"].t() == crow::json::type::String) {
                const std::string raw_icon = body["encrypted_icon"].s();
                if (raw_icon.empty()) clear_icon = true;
                else encrypted_icon = raw_icon;
            } else {
                return crow::response(400, R"({"error":"Tipagem JSON invalida"})");
            }
        }

        crow::json::wvalue updated_json = folder_mgr_->update_folder(
            static_cast<uint64_t>(folder_id), user_id, enc_name, name_hash, parent_id, encrypted_icon, clear_icon, previous_encrypted_name);
        return crow::response(200, updated_json);
    } catch (const pqxx::unique_violation&) {
        return crow::response(409, R"({"error":"Uma pasta com este nome já existe neste diretório"})");
    } catch (const std::exception& e) {
        std::string msg = e.what();
        if (msg == "STALE_ITEM_NAME") {
            return crow::response(409, R"({"code":"STALE_ITEM_NAME","error":"O item foi renomeado em outra sessão. Atualize a lista e tente novamente."})");
        }
        if (msg == "NOT_FOUND") return crow::response(404, R"({"error":"Nao encontrado"})");
        if (msg == "FORBIDDEN") return crow::response(403, R"({"error":"Proibido"})");
        if (msg == "BAD_REQUEST") return crow::response(400, R"({"error":"Requisicao invalida"})");

        if (msg.find("type is not") != std::string::npos || msg.find("value is not") != std::string::npos || msg.find("json") != std::string::npos) {
            return crow::response(400, R"({"error":"Tipagem JSON invalida"})");
        }

        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_get_storage_tree(const crow::request& req) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    const char* provider_param = req.url_params.get("provider");
    if (!provider_param) return crow::response(400, R"({"error":"provider obrigatorio"})");

    try {
        std::optional<uint64_t> storage_id;
        std::optional<uint64_t> folder_id;
        if (const char* value = req.url_params.get("external_storage_id")) {
            const long long parsed = std::stoll(value);
            if (parsed <= 0) throw std::invalid_argument("INVALID_STORAGE_ID");
            storage_id = static_cast<uint64_t>(parsed);
        }
        if (const char* value = req.url_params.get("folder_id")) {
            const long long parsed = std::stoll(value);
            if (parsed <= 0) throw std::invalid_argument("INVALID_FOLDER_ID");
            folder_id = static_cast<uint64_t>(parsed);
        }
        int limit = req.url_params.get("file_limit") ? std::stoi(req.url_params.get("file_limit")) : 50;
        int offset = req.url_params.get("file_offset") ? std::stoi(req.url_params.get("file_offset")) : 0;
        auto response = file_mgr_->get_storage_tree(*user_id_opt, provider_param, storage_id, folder_id, limit, offset);
        return crow::response(200, response);
    } catch (const std::invalid_argument&) {
        return crow::response(400, R"({"error":"Parametros invalidos"})");
    } catch (const std::exception& error) {
        const std::string message = error.what();
        if (message == "STORAGE_NOT_FOUND" || message == "FOLDER_NOT_FOUND") {
            return crow::response(404, R"({"error":"Recurso nao encontrado"})");
        }
        return crow::response(500, R"({"error":"Erro ao listar armazenamento"})");
    }
}

void Routes::register_catalog(NanikaCrowApp& app) {
    CROW_ROUTE(app, "/tree/batch").methods(crow::HTTPMethod::Post)
    ([this](const crow::request& req) {
        const auto owner = authenticate_request(req);
        if (!owner) return crow::response(401);
        auto response = mutate_batch(*pool_, *owner, req.body);
        response.set_header("Content-Type", "application/json");
        return response;
    });

    CROW_ROUTE(app, "/folders").methods(crow::HTTPMethod::Post)
    ([this](const crow::request& req) {
        auto res = handle_create_folder(req);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/folders/batch-create").methods(crow::HTTPMethod::Post)
    ([this](const crow::request& req) {
        auto res = handle_batch_create_folders(req);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/folders/pinned").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req) {
        auto res = handle_get_pinned_folders(req);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/folders/pinned/order").methods(crow::HTTPMethod::Put)
    ([this](const crow::request& req) {
        auto res = handle_reorder_pinned_folders(req);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/folders/<int>/pin").methods(crow::HTTPMethod::Put)
    ([this](const crow::request& req, int folder_id) {
        return handle_pin_folder(req, folder_id);
    });

    CROW_ROUTE(app, "/folders/<int>/pin").methods(crow::HTTPMethod::Delete)
    ([this](const crow::request& req, int folder_id) {
        return handle_unpin_folder(req, folder_id);
    });

    CROW_ROUTE(app, "/folders/<int>/contents").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req, int folder_id) {
        auto res = handle_list_folder_contents(req, folder_id);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/tree").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req) {
        auto res = handle_get_tree(req);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/files/<int>").methods(crow::HTTPMethod::Put)
    ([this](const crow::request& req, int file_id) {
        auto res = handle_update_file(req, file_id);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/folders/<int>").methods(crow::HTTPMethod::Put)
    ([this](const crow::request& req, int folder_id) {
        auto res = handle_update_folder(req, folder_id);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/api/storage/tree").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req) {
        auto res = handle_get_storage_tree(req);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/api/vault/init").methods(crow::HTTPMethod::Post)
    ([this](const crow::request& req) {
        auto res = handle_init_vault(req);
        return res;
    });

    CROW_ROUTE(app, "/api/vault/verification").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req) {
        auto res = handle_get_vault_verification(req);
        res.set_header("Content-Type", "application/json");
        return res;
    });
}

}  // namespace nanika::drive
