#include "routes.hpp"
#include "KasumiVaultService.hpp"

#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

namespace nanika::kasumi {

Routes::Routes(KasumiVaultService* vault, bool enabled, http::AuthenticateRequest authenticate_request)
    : kasumi_vault_(vault), enabled_(enabled), authenticate_request_(std::move(authenticate_request)) {}

crow::response Routes::handle_kasumi_config(const crow::request& req) {
    auto user_id_opt = authenticate_request_(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");

    crow::json::wvalue body;
    const bool configured = enabled_ && kasumi_vault_ && kasumi_vault_->is_configured();
    body["enabled"] = enabled_;
    body["configured"] = configured;
    body["service_account_email"] = configured ? kasumi_vault_->service_account_email() : "";
    crow::response res(200, body);
    res.set_header("Content-Type", "application/json");
    res.set_header("Cache-Control", "no-store");
    return res;
}

crow::response Routes::handle_kasumi_list_vaults(const crow::request& req) {
    auto user_id_opt = authenticate_request_(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    if (!kasumi_vault_) return crow::response(503, R"({"error":"Leitor Kasumi indisponivel"})");

    try {
        const auto vaults = kasumi_vault_->list_vaults(*user_id_opt);
        std::vector<crow::json::wvalue> items;
        items.reserve(vaults.size());
        for (const auto& v : vaults) {
            crow::json::wvalue item;
            item["id"] = v.id;
            item["name"] = v.name;
            item["root_folder_id"] = v.root_folder_id;
            item["created_at"] = v.created_at;
            if (!v.icon_color.empty()) item["icon_color"] = v.icon_color;
            items.push_back(std::move(item));
        }
        crow::json::wvalue body;
        body["vaults"] = std::move(items);
        crow::response res(200, body);
        res.set_header("Content-Type", "application/json");
        res.set_header("Cache-Control", "no-store");
        return res;
    } catch (const std::exception&) {
        return crow::response(500, R"({"error":"Erro ao listar cofres Kasumi"})");
    }
}

crow::response Routes::handle_kasumi_link_vault(const crow::request& req) {
    auto user_id_opt = authenticate_request_(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    if (!kasumi_vault_ || !kasumi_vault_->is_configured()) {
        return crow::response(503, R"({"error":"Service Account do Kasumi nao configurada"})");
    }

    const auto payload = crow::json::load(req.body);
    if (!payload || payload.t() != crow::json::type::Object ||
        !payload.has("folder") || payload["folder"].t() != crow::json::type::String) {
        return crow::response(400, R"({"error":"Informe o link ou ID da pasta do Google Drive"})");
    }

    const std::string folder_input = payload["folder"].s();
    std::string vault_name;
    if (payload.has("name") && payload["name"].t() == crow::json::type::String) {
        vault_name = payload["name"].s();
    }
    std::string icon_color;
    if (payload.has("icon_color") && payload["icon_color"].t() == crow::json::type::String) {
        icon_color = payload["icon_color"].s();
    }

    try {
        const auto linked = kasumi_vault_->link_vault(*user_id_opt, vault_name, folder_input, icon_color);
        crow::json::wvalue body;
        body["id"] = linked.id;
        body["name"] = linked.name;
        body["root_folder_id"] = linked.root_folder_id;
        body["created_at"] = linked.created_at;
        if (!linked.icon_color.empty()) body["icon_color"] = linked.icon_color;
        crow::response res(201, body);
        res.set_header("Content-Type", "application/json");
        res.set_header("Cache-Control", "no-store");
        return res;
    } catch (const std::runtime_error& err) {
        const std::string code = err.what();
        if (code == "INVALID_FOLDER_ID" || code == "NOT_A_FOLDER") {
            return crow::response(400, R"({"error":"Link ou ID de pasta invalido"})");
        }
        if (code == "FOLDER_NOT_ACCESSIBLE") {
            return crow::response(403, R"({"error":"Pasta inacessivel pela Service Account. Compartilhe como Leitor primeiro."})");
        }
        if (code == "VAULT_ALREADY_LINKED") {
            return crow::response(409, R"({"error":"Este cofre Kasumi ja esta vinculado"})");
        }
        if (code == "KASUMI_SA_NOT_CONFIGURED") {
            return crow::response(503, R"({"error":"Service Account nao configurada"})");
        }
        return crow::response(502, R"({"error":"Falha ao consultar Google Drive"})");
    } catch (const std::exception&) {
        return crow::response(500, R"({"error":"Erro ao vincular cofre Kasumi"})");
    }
}

crow::response Routes::handle_kasumi_delete_vault(const crow::request& req, int vault_id) {
    auto user_id_opt = authenticate_request_(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    if (vault_id <= 0) return crow::response(400, R"({"error":"ID invalido"})");
    if (!kasumi_vault_) return crow::response(503, R"({"error":"Leitor Kasumi indisponivel"})");

    try {
        if (!kasumi_vault_->delete_vault(*user_id_opt, static_cast<uint64_t>(vault_id))) {
            return crow::response(404, R"({"error":"Cofre nao encontrado"})");
        }
        return crow::response(204);
    } catch (const std::exception&) {
        return crow::response(500, R"({"error":"Erro ao remover cofre Kasumi"})");
    }
}

crow::response Routes::handle_kasumi_warm_paths(const crow::request& req, int vault_id) {
    const auto owner = authenticate_request_(req);
    if (!owner) return crow::response(401);
    if (!kasumi_vault_ || !kasumi_vault_->is_configured()) return crow::response(503);
    if (vault_id <= 0 || req.body.size() > 4096) return crow::response(400);
    try {
        const auto payload = crow::json::load(req.body);
        using crow::json::type;
        if (!payload || payload.t() != type::Object ||
            !payload.has("scope") || payload["scope"].t() != type::String ||
            !payload.has("sequence") || payload["sequence"].t() != type::Number ||
            payload["sequence"].nt() != crow::json::num_type::Unsigned_integer ||
            !payload.has("objects") || payload["objects"].t() != type::List ||
            payload["objects"].size() > 48) return crow::response(400);
        std::vector<std::string> names;
        for (const auto& item : payload["objects"]) {
            if (item.t() != type::String) return crow::response(400);
            names.emplace_back(item.s());
        }
        const auto sequence = payload["sequence"].u();
        if (!sequence || sequence > 9007199254740991ULL) return crow::response(400);
        const bool accepted = kasumi_vault_->queue_paths(*owner, static_cast<uint64_t>(vault_id),
                                                         payload["scope"].s(), sequence, names);
        auto response = accepted ? crow::response(202, "{}") : crow::response(204);
        if (accepted) response.set_header("Content-Type", "application/json");
        response.set_header("Cache-Control", "no-store");
        return response;
    } catch (const std::exception& err) {
        if (std::string_view(err.what()) == "VAULT_NOT_FOUND") return crow::response(404);
        if (std::string_view(err.what()) == "INVALID_PATH") return crow::response(400);
        return crow::response(503);
    }
}

crow::response Routes::handle_kasumi_list_objects(const crow::request& req, int vault_id) {
    auto user_id_opt = authenticate_request_(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    if (vault_id <= 0) return crow::response(400, R"({"error":"ID invalido"})");
    if (!kasumi_vault_ || !kasumi_vault_->is_configured()) {
        return crow::response(503, R"({"error":"Service Account do Kasumi nao configurada"})");
    }

    const char* raw_prefix = req.url_params.get("prefix");
    const std::string prefix = raw_prefix ? std::string(raw_prefix) : "";

    try {
        const auto entries = kasumi_vault_->list_prefix(*user_id_opt, static_cast<uint64_t>(vault_id), prefix);
        std::vector<crow::json::wvalue> items;
        items.reserve(entries.size());
        for (const auto& entry : entries) {
            crow::json::wvalue item;
            item["name"] = entry.name;
            item["path"] = entry.path;
            item["size_bytes"] = entry.size_bytes;
            item["is_folder"] = entry.is_folder;
            items.push_back(std::move(item));
        }
        crow::json::wvalue body;
        body["entries"] = std::move(items);
        crow::response res(200, body);
        res.set_header("Content-Type", "application/json");
        res.set_header("Cache-Control", "no-store");
        return res;
    } catch (const std::runtime_error& err) {
        const std::string code = err.what();
        if (code == "INVALID_PATH") return crow::response(400, R"({"error":"Prefixo invalido"})");
        if (code == "VAULT_NOT_FOUND" || code == "OBJECT_NOT_FOUND") {
            return crow::response(404, R"({"error":"Prefixo ou cofre nao encontrado"})");
        }
        return crow::response(502, R"({"error":"Falha ao listar objetos no Google Drive"})");
    } catch (const std::exception&) {
        return crow::response(500, R"({"error":"Erro ao listar objetos do cofre"})");
    }
}

crow::response Routes::handle_kasumi_get_object(const crow::request& req, int vault_id, bool prefix_only) {
    auto user_id_opt = authenticate_request_(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    if (vault_id <= 0) return crow::response(400, R"({"error":"ID invalido"})");
    if (!kasumi_vault_ || !kasumi_vault_->is_configured()) {
        return crow::response(503, R"({"error":"Service Account do Kasumi nao configurada"})");
    }

    const char* raw_path = req.url_params.get("path");
    if (!raw_path) return crow::response(400, R"({"error":"Parametro path obrigatorio"})");

    try {
        auto result = kasumi_vault_->download_object(
            *user_id_opt, static_cast<uint64_t>(vault_id), raw_path, prefix_only);
        crow::response res(200, std::move(result.body));
        res.set_header("Content-Type", result.content_type);
        res.set_header("Cache-Control", "no-store");
        return res;
    } catch (const std::runtime_error& err) {
        const std::string code = err.what();
        if (code == "INVALID_PATH") return crow::response(400, R"({"error":"Caminho invalido"})");
        if (code == "VAULT_NOT_FOUND" || code == "OBJECT_NOT_FOUND") {
            return crow::response(404, R"({"error":"Objeto ou cofre nao encontrado"})");
        }
        return crow::response(502, R"({"error":"Falha ao baixar objeto no Google Drive"})");
    } catch (const std::exception&) {
        return crow::response(500, R"({"error":"Erro ao baixar objeto do cofre"})");
    }
}

void Routes::register_routes(NanikaCrowApp& app) {
    CROW_ROUTE(app, "/api/self-hosted/kasumi/config").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req) { return handle_kasumi_config(req); });

    CROW_ROUTE(app, "/api/self-hosted/kasumi/vaults").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req) { return handle_kasumi_list_vaults(req); });

    CROW_ROUTE(app, "/api/self-hosted/kasumi/vaults").methods(crow::HTTPMethod::Post)
    ([this](const crow::request& req) { return handle_kasumi_link_vault(req); });

    CROW_ROUTE(app, "/api/self-hosted/kasumi/vaults/<int>").methods(crow::HTTPMethod::Delete)
    ([this](const crow::request& req, int vault_id) {
        return handle_kasumi_delete_vault(req, vault_id);
    });

    CROW_ROUTE(app, "/api/self-hosted/kasumi/vaults/<int>/warm").methods(crow::HTTPMethod::Post)
    ([this](const crow::request& req, int vault_id) {
        return handle_kasumi_warm_paths(req, vault_id);
    });

    CROW_ROUTE(app, "/api/self-hosted/kasumi/vaults/<int>/list").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req, int vault_id) {
        return handle_kasumi_list_objects(req, vault_id);
    });

    CROW_ROUTE(app, "/api/self-hosted/kasumi/vaults/<int>/object").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req, int vault_id) {
        return handle_kasumi_get_object(req, vault_id);
    });

    CROW_ROUTE(app, "/api/self-hosted/kasumi/vaults/<int>/object-prefix").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req, int vault_id) {
        return handle_kasumi_get_object(req, vault_id, true);
    });
}

}  // namespace nanika::kasumi
