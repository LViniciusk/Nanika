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
    std::string files, folders;
};

// Capture a lower bound before reading any page. A write racing a page is
// replayed idempotently on the following refresh. Never lease a second connection.
CatalogRevision catalog_revision(DatabasePool& pool, uint64_t owner, std::string_view since) {
    auto conn = pool.acquire_connection();
    pqxx::work txn(*conn);
    const auto head = txn.exec(
        "SELECT stamp, revision, floor(extract(epoch FROM now()))::bigint FROM drive_changes "
        "WHERE user_id=$1 ORDER BY revision DESC LIMIT 1", pqxx::params{owner}).one_row();
    CatalogRevision result;
    result.token = head[0].as<std::string>() + "." + head[2].as<std::string>();
    if (since.size() < 38 || since.size() > 49 || since[36] != '.') return result;
    const auto epoch = parse_uint64_strict(since.substr(37));
    if (!epoch || *epoch > head[2].as<uint64_t>()) return result;
    const auto changes = txn.exec(R"(
        WITH base AS (
            SELECT revision FROM drive_changes WHERE user_id=$1 AND stamp::text=$2
        ), log AS (
            SELECT kind, ids FROM drive_changes
            WHERE user_id=$1 AND revision > (SELECT revision FROM base) AND revision <= $3
        ), items AS (
            SELECT kind, unnest(ids) AS id FROM log
            UNION
            SELECT 'files', f.id FROM shared_links s JOIN files f ON f.id=s.file_id
            WHERE f.user_id=$1 AND s.expires_at BETWEEN to_timestamp($4) AND now()
        )
        SELECT coalesce(array_agg(id) FILTER (WHERE kind='files'), '{}'),
               coalesce(array_agg(id) FILTER (WHERE kind='folders'), '{}')
        FROM items HAVING count(*) <= 500 AND EXISTS (SELECT FROM base)
             AND NOT EXISTS (SELECT FROM log WHERE ids IS NULL)
    )", pqxx::params{owner, std::string(since.substr(0,36)), head[1].as<int64_t>(), *epoch});
    if (!changes.empty()) {
        result.delta = true;
        result.files = changes[0][0].as<std::string>();
        result.folders = changes[0][1].as<std::string>();
    }
    txn.commit();
    return result;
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
    const char* raw_preview = req.url_params.get("preview_folder");
    const auto file_limit = parse_uint64_strict(raw_limit ? raw_limit : "50");
    const auto after_id = parse_uint64_strict(raw_after_id ? raw_after_id : "0");
    const auto preview_folder = raw_preview ? parse_uint64_strict(raw_preview) : std::nullopt;
    constexpr auto max_id = static_cast<uint64_t>(std::numeric_limits<int64_t>::max());
    if (req.url_params.get("file_offset") || req.url_params.get("offset") || req.url_params.get("limit") ||
        !file_limit || *file_limit == 0 || *file_limit > 500 || !after_id || *after_id > max_id ||
        (raw_preview && (!preview_folder || *preview_folder > max_id))) {
        return crow::response(400, R"({"error":"Parametros de paginacao invalidos"})");
    }
    const int limit = static_cast<int>(*file_limit);
    const char* raw_include_folders = req.url_params.get("include_folders");
    const std::string_view include_option = raw_include_folders ? raw_include_folders : "true";
    if (include_option != "true" && include_option != "false") {
        return crow::response(400, R"({"error":"Parametro include_folders invalido"})");
    }
    const bool include_folders = include_option == "true";

    try {
        nanika::http::JsonBuffer out(16384);
        CatalogRevision change;
        out.append_char('{');
        if (include_folders && !*after_id) {
            const auto since = req.url_params.get("since");
            change = catalog_revision(*pool_, user_id, since ? since : "");
            out.append_raw(R"("revision":)");
            out.append_string(change.token);
            out.append_char(',');
            if (change.delta) {
                out.append_raw(R"("delta":true,"changed_files":)");
                append_changed_ids(out, change.files);
                out.append_raw(R"(,"changed_folders":)");
                append_changed_ids(out, change.folders);
                out.append_char(',');
            }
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
            user_id, change.delta ? 500 : limit, *after_id, std::nullopt, out, &has_more, change.files);

        if (has_more && include_folders && preview_folder) {
            out.append_raw(R"(,"preview_files":)");
            file_mgr_->append_user_files_paginated_json(
                user_id, limit, 0, preview_folder, out);
        }
        out.append_raw(R"(,"has_more":)");
        out.append_bool(has_more);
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
