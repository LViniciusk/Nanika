#include "routes.hpp"

#include "infrastructure/database/DatabasePool.hpp"
#include "modules/drive/FileManager.hpp"
#include "infrastructure/google_drive/GoogleDriveService.hpp"
#include "shared/http/request_utils.hpp"

#include <iostream>
#include <limits>

namespace nanika::google_drive {

using http::apply_sensitive_response_headers;
using http::parse_uint64_strict;

Routes::Routes(DatabasePool& pool, FileManager* files, GoogleDriveService* google,
               LocalStoragePolicy local_storage, http::AuthenticateRequest authenticate,
               std::function<bool()> local_uploads_enabled,
               std::function<void()> cleanup)
    : pool_(&pool), file_mgr_(files), gdrive_(google), local_storage_(local_storage),
      authenticate_(std::move(authenticate)),
      local_uploads_enabled_(std::move(local_uploads_enabled)), cleanup_(std::move(cleanup)) {}

std::optional<uint64_t> Routes::authenticate_request(const crow::request& req) const {
    return authenticate_ ? authenticate_(req) : std::nullopt;
}

bool Routes::is_local_uploads_enabled() const {
    return local_uploads_enabled_ && local_uploads_enabled_();
}

void Routes::trigger_gc_cleanup() {
    if (cleanup_) cleanup_();
}

crow::response Routes::handle_link_google_drive(const crow::request& req) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    uint64_t user_id = *user_id_opt;

    auto body = crow::json::load(req.body);
    if (!body || !body.has("auth_code") || !body.has("state")) {
        return crow::response(400, R"({"error":"JSON invalido, auth_code e state obrigatorios"})");
    }

    if (!gdrive_) {
        return crow::response(500, R"({"error":"Servico Google Drive nao configurado"})");
    }

    try {
        std::string auth_code = body["auth_code"].s();
        std::string state = body["state"].s();
        auto result = gdrive_->link_account(user_id, auth_code, state);

        crow::json::wvalue res;
        res["message"] = "Conta vinculada com sucesso";
        res["root_folder_id"] = result.root_folder_id;
        return crow::response(200, res);

    } catch (const std::invalid_argument& e) {
        std::string msg = e.what();
        if (msg == "INVALID_OAUTH_STATE") return crow::response(400, R"({"error":"State invalido ou expirado"})");
        return crow::response(400, R"({"error":"Parametros invalidos"})");
    } catch (const std::exception& e) {
        std::string msg = e.what();
        if (msg == "GOOGLE_DRIVE_NOT_LINKED") return crow::response(404, R"({"error":"Vínculo Google não encontrado"})");
        if (msg == "GOOGLE_REAUTH_ACCOUNT_MISMATCH") return crow::response(403, R"({"error":"Selecione a mesma conta Google que já está vinculada"})");
        if (msg == "GOOGLE_REAUTH_FOLDER_UNAVAILABLE") return crow::response(409, R"({"error":"O Google não concedeu acesso à pasta vinculada. Confira as permissões do Drive e tente de novo."})");
        if (msg == "GOOGLE_TOKEN_REFRESH_FAILED") return crow::response(502, R"({"error":"O Google não confirmou a nova credencial. Tente a reautorização novamente."})");
        if (msg == "GOOGLE_REAUTH_LINK_CHANGED") return crow::response(409, R"({"error":"O vínculo mudou durante a autorização. Volte ao Drive e tente de novo."})");
        if (msg == "GOOGLE_REFRESH_TOKEN_MISSING") return crow::response(400, R"({"error":"O Google não enviou uma credencial de renovação. Inicie a autorização novamente e confirme as permissões."})");
        if (msg == "ALREADY_LINKED") return crow::response(409, R"({"error":"Conta ja vinculada"})");
        if (msg == "LINK_IN_PROGRESS") return crow::response(409, R"({"error":"Vinculacao ja em andamento"})");
        if (msg == "LINK_CLAIM_LOST") return crow::response(409, R"({"error":"Autoridade da vinculacao expirada"})");
        if (msg == "GOOGLE_DRIVE_NOT_CONFIGURED") return crow::response(501, R"({"error":"Integracao nao configurada"})");
        if (msg == "GOOGLE_TOKEN_EXCHANGE_FAILED") return crow::response(400, R"({"error":"Falha ao trocar o codigo de autorizacao"})");
        if (msg == "GOOGLE_EMAIL_SCOPE_MISSING") return crow::response(400, R"({"error":"Escopo userinfo.email faltando"})");
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_generate_google_state(const crow::request& req) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    uint64_t user_id = *user_id_opt;

    if (!gdrive_) {
        return crow::response(500, R"({"error":"Servico Google Drive nao configurado"})");
    }

    std::optional<uint64_t> storage_id;
    if (const auto* raw_id = req.url_params.get("account_id")) {
        storage_id = parse_uint64_strict(raw_id);
        if (!storage_id || *storage_id == 0 || *storage_id > std::numeric_limits<int64_t>::max()) {
            return crow::response(400, R"({"error":"Conta Google inválida"})");
        }
    }

    try {
        crow::json::wvalue body;
        body["state"] = gdrive_->generate_oauth_state(user_id, storage_id);
        crow::response response(200, body);
        apply_sensitive_response_headers(response);
        return response;
    } catch (const std::exception& e) {
        if (std::string_view(e.what()) == "GOOGLE_DRIVE_NOT_LINKED") {
            return crow::response(404, R"({"error":"Vínculo Google não encontrado"})");
        }
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_get_google_accounts(const crow::request& req) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    uint64_t user_id = *user_id_opt;

    if (!gdrive_) {
        return crow::response(500, R"({"error":"Servico Google Drive nao configurado"})");
    }

    try {
        auto accounts = gdrive_->get_linked_accounts(user_id);

        crow::json::wvalue res;
        std::vector<crow::json::wvalue> acc_list;
        for (const auto& acc : accounts) {
            crow::json::wvalue acc_json;
            acc_json["id"] = acc.id;
            acc_json["account_email"] = acc.account_email;
            acc_json["account_picture"] = acc.account_picture;
            acc_json["root_folder_id"] = acc.root_folder_id;
            acc_json["status"] = acc.is_unlinking ? "unlinking" : "ready";
            acc_list.push_back(std::move(acc_json));
        }
        res["accounts"] = std::move(acc_list);

        return crow::response(200, res);

    } catch (const std::exception& e) {
        std::string msg = e.what();
        if (msg == "GOOGLE_DRIVE_NOT_LINKED") return crow::response(404, R"({"error":"Conta nao vinculada"})");
        if (msg == "GOOGLE_TOKEN_REFRESH_FAILED") return crow::response(502, R"({"error":"Falha ao atualizar o token"})");
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_get_storage_targets(const crow::request& req) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");

    try {
        uint64_t local_used = 0;
        uint64_t local_max = 0;
        {
            auto conn = pool_->acquire_connection();
            pqxx::work txn(*conn);
            const auto local = txn.exec(
                "SELECT used_storage_bytes, max_storage_bytes FROM users WHERE id = $1",
                pqxx::params{*user_id_opt});
            if (local.empty()) return crow::response(404, R"({"error":"Usuario nao encontrado"})");
            local_used = local[0][0].as<uint64_t>();
            local_max = local[0][1].as<uint64_t>();
            txn.commit();
        }

        const uint64_t effective_local_max = local_storage_.effective_max_bytes(local_max);

        std::vector<crow::json::wvalue> targets;
        if (is_local_uploads_enabled()) {
            crow::json::wvalue local_target;
            local_target["key"] = "local";
            local_target["provider"] = "local";
            local_target["label"] = "Local";
            local_target["external_storage_id"] = nullptr;
            local_target["used_bytes"] = local_used;
            local_target["max_bytes"] = effective_local_max;
            if (effective_local_max > 0) {
                local_target["available_bytes"] = effective_local_max > local_used ? effective_local_max - local_used : 0;
            } else {
                local_target["available_bytes"] = nullptr;
            }
            local_target["nanika_used_bytes"] = local_used;
            local_target["status"] = "ready";
            targets.push_back(std::move(local_target));
        }

        if (gdrive_) {
            for (const auto& storage : gdrive_->get_storage_targets(*user_id_opt)) {
                crow::json::wvalue target;
                target["key"] = "google:" + std::to_string(storage.id);
                target["provider"] = "google_drive";
                target["label"] = storage.account_email.empty() ? "Google Drive" : storage.account_email;
                target["external_storage_id"] = storage.id;
                target["account_email"] = storage.account_email;
                if (!storage.account_picture.empty()) target["account_picture"] = storage.account_picture;
                target["used_bytes"] = storage.used_bytes.has_value()
                    ? crow::json::wvalue(*storage.used_bytes) : crow::json::wvalue(nullptr);
                target["max_bytes"] = storage.max_bytes.has_value()
                    ? crow::json::wvalue(*storage.max_bytes) : crow::json::wvalue(nullptr);
                target["available_bytes"] = storage.available_bytes.has_value()
                    ? crow::json::wvalue(*storage.available_bytes) : crow::json::wvalue(nullptr);
                target["nanika_used_bytes"] = storage.nanika_used_bytes;
                target["status"] = storage.status;
                targets.push_back(std::move(target));
            }
        }

        crow::json::wvalue response;
        response["targets"] = std::move(targets);
        response["local_uploads_enabled"] = is_local_uploads_enabled();
        return crow::response(200, response);
    } catch (const std::exception&) {
        return crow::response(500, R"({"error":"Erro ao listar armazenamentos"})");
    }
}

crow::response Routes::handle_get_external_upload_recovery_context(const crow::request& req, int file_id) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    if (!file_mgr_) return crow::response(500, R"({"error":"Servico de armazenamento nao configurado"})");

    try {
        const auto file = file_mgr_->get_pending_google_recovery_file(static_cast<uint64_t>(file_id), *user_id_opt);
        crow::json::wvalue body;
        body["storage_provider"] = "google_drive";
        body["external_storage_id"] = static_cast<int64_t>(file.external_storage_id);
        body["name_hash"] = file.name_hash;
        auto response = crow::response(200, body);
        apply_sensitive_response_headers(response);
        return response;
    } catch (const std::exception& error) {
        const std::string code = error.what();
        if (code == "NOT_FOUND") return crow::response(404, R"({"error":"Arquivo nao encontrado"})");
        if (code == "UPLOAD_COMPLETE") return crow::response(409, R"({"error":"Upload ja finalizado"})");
        if (code == "STORAGE_PROVIDER_MISMATCH") return crow::response(400, R"({"error":"Arquivo nao pertence ao Google Drive"})");
        if (code == "STORAGE_NOT_FOUND") return crow::response(409, R"({"error":"Conta Google Drive indisponivel"})");
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_create_external_upload_session(const crow::request& req, int file_id) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    if (!file_mgr_ || !gdrive_) return crow::response(500, R"({"error":"Servico de armazenamento nao configurado"})");

    try {
        const auto file = file_mgr_->get_pending_google_recovery_file(static_cast<uint64_t>(file_id), *user_id_opt);
        const auto origin = req.get_header_value("Origin");
        if (!origin.empty() && !CustomCorsMiddleware::origin_allowed(origin)) {
            return crow::response(403, R"({"error":"Origem nao permitida"})");
        }
        if (!req.body.empty()) {
            const auto options = crow::json::load(req.body);
            if (!options || options.t() != crow::json::type::Object ||
                (options.size() && (options.size() != 1 || !options.has("refresh_only") ||
                 options["refresh_only"].t() != crow::json::type::True))) {
                return crow::response(400, R"({"error":"Opções de sessão inválidas"})");
            }
            if (options.has("refresh_only")) {
                // The pending file belongs to the authenticated account. Never trust a
                // browser-supplied storage ID or request a replacement upload URI here.
                gdrive_->invalidate_storage_caches({file.external_storage_id});
                crow::json::wvalue refreshed;
                refreshed["status"] = "refreshed";
                refreshed["access_token"] = gdrive_->get_access_token_for_storage(file.external_storage_id);
                crow::response response(200, refreshed);
                apply_sensitive_response_headers(response);
                return response;
            }
        }
        const auto matches = gdrive_->find_external_upload_targets(
            *user_id_opt, file.external_storage_id, static_cast<uint64_t>(file_id), file.size_bytes);
        if (matches.size() > 1) {
            return crow::response(409, R"({"error_code":"GOOGLE_UPLOAD_RECONCILIATION_AMBIGUOUS","error":"Mais de um upload externo valido foi encontrado"})");
        }

        crow::json::wvalue body;
        if (matches.size() == 1) {
            body["status"] = "completed";
            body["external_file_id"] = matches.front();
        } else {
            const auto session = gdrive_->create_upload_resumable_session(
                *user_id_opt, file.external_storage_id, static_cast<uint64_t>(file_id),
                file.size_bytes, file.name_hash, origin);
            body["status"] = "upload";
            body["session_uri"] = session.session_uri;
            body["access_token"] = session.access_token;
        }
        crow::response response(200, body);
        apply_sensitive_response_headers(response);
        return response;
    } catch (const std::exception& error) {
        const std::string code = error.what();
        if (code == "NOT_FOUND") return crow::response(404, R"({"error":"Arquivo nao encontrado"})");
        if (code == "UPLOAD_COMPLETE") return crow::response(409, R"({"error":"Upload ja finalizado"})");
        if (code == "STORAGE_PROVIDER_MISMATCH") return crow::response(400, R"({"error":"Arquivo nao pertence ao Google Drive"})");
        if (code == "STORAGE_NOT_FOUND" || code == "STORAGE_TARGET_NOT_FOUND" || code == "STORAGE_TARGET_UNAVAILABLE") {
            return crow::response(409, R"({"error":"Conta Google Drive indisponivel"})");
        }
        if (code == "GOOGLE_RECONCILIATION_FAILED") return crow::response(502, R"({"error":"Falha ao reconciliar upload no Google Drive"})");
        if (code == "GOOGLE_TOKEN_REFRESH_FAILED" || code == "GOOGLE_SESSION_FAILED") {
            return crow::response(502, R"({"error":"Falha ao criar sessao no Google Drive"})");
        }
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_cancel_external_upload(const crow::request& req, int file_id) {
    const auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    if (!file_mgr_) return crow::response(500, R"({"error":"Servico de armazenamento nao configurado"})");

    try {
        file_mgr_->mark_pending_google_upload_cancelled(static_cast<uint64_t>(file_id), *user_id_opt);
        trigger_gc_cleanup();
        crow::json::wvalue body;
        body["status"] = "cleanup_pending";
        crow::response response(202, body);
        apply_sensitive_response_headers(response);
        return response;
    } catch (const std::exception& error) {
        const std::string code = error.what();
        if (code == "NOT_FOUND") return crow::response(404, R"({"error":"Arquivo nao encontrado","error_code":"UPLOAD_NOT_FOUND"})");
        if (code == "STORAGE_PROVIDER_MISMATCH") return crow::response(400, R"({"error":"Arquivo nao pertence ao Google Drive"})");
        if (code == "UPLOAD_COMPLETE" || code == "EXTERNAL_UPLOAD_ALREADY_FINALIZED") {
            return crow::response(409, R"({"error":"Upload externo ja finalizado"})");
        }
        if (code == "STORAGE_NOT_FOUND") return crow::response(409, R"({"error":"Conta Google Drive indisponivel"})");
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_unlink_google_account(const crow::request& req, int account_id) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    uint64_t user_id = *user_id_opt;

    if (!gdrive_) {
        return crow::response(500, R"({"error":"Servico Google Drive nao configurado"})");
    }

    try {
        bool force = false;
        if (const char* raw_force = req.url_params.get("force")) {
            const std::string value(raw_force);
            force = value == "true" || value == "1";
        }
        gdrive_->unlink_account(user_id, static_cast<uint64_t>(account_id), force);
        trigger_gc_cleanup();

        crow::json::wvalue res;
        res["message"] = "Conta desvinculada com sucesso";
        return crow::response(200, res);

    } catch (const std::exception& e) {
        std::string msg = e.what();
        if (msg == "GOOGLE_DRIVE_NOT_LINKED") return crow::response(404, R"({"error":"Conta nao encontrada ou nao pertence ao usuario"})");
        if (msg == "ACCOUNT_HAS_ACTIVE_STORAGE_MOVES") return crow::response(409, R"({"error_code":"ACCOUNT_HAS_ACTIVE_STORAGE_MOVES","error":"A conta possui transferencias de armazenamento ativas"})");
        if (msg == "ACCOUNT_HAS_PENDING_CLEANUP") return crow::response(409, R"({"error_code":"ACCOUNT_HAS_PENDING_CLEANUP","error":"A conta possui limpeza externa pendente","can_force":true})");
        if (msg == "ACCOUNT_HAS_PENDING_UPLOADS") return crow::response(409, R"({"error_code":"ACCOUNT_HAS_PENDING_UPLOADS","error":"A conta possui uploads pendentes"})");
        std::cerr << "[GoogleDrive] falha inesperada ao desvincular conta: " << msg << "\n";
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_finalize_external_upload(const crow::request& req, int file_id) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    uint64_t user_id = *user_id_opt;

    auto body = crow::json::load(req.body);
    if (!body || !body.has("external_file_id") || body["external_file_id"].t() != crow::json::type::String) {
        return crow::response(400, R"({"error":"JSON invalido ou external_file_id ausente"})");
    }

    try {
        std::string external_file_id = body["external_file_id"].s();
        std::optional<uint64_t> storage;
        try {
            const auto file = file_mgr_->get_pending_google_recovery_file(file_id, user_id);
            storage = file.external_storage_id;
            if (!gdrive_) throw std::runtime_error("GOOGLE_UPLOAD_VERIFICATION_FAILED");
            if (!gdrive_->matches_upload_object(*storage, file.root_folder_id, file_id, file.size_bytes, external_file_id))
                throw std::runtime_error("FINALIZE_CONFLICT");
        } catch (const std::runtime_error& error) {
            if (std::string(error.what()) != "UPLOAD_COMPLETE") throw;
        }
        file_mgr_->finalize_external_upload(file_id, user_id, external_file_id, storage);

        return crow::response(200, R"({"message":"Upload externo finalizado com sucesso"})");

    } catch (const std::exception& e) {
        std::string msg = e.what();
        if (msg == "NOT_FOUND") return crow::response(404, R"({"error":"Arquivo nao encontrado"})");
        if (msg == "FORBIDDEN") return crow::response(403, R"({"error":"Sem permissao"})");
        if (msg == "GOOGLE_UPLOAD_VERIFICATION_FAILED" || msg == "GOOGLE_TOKEN_REFRESH_FAILED") return crow::response(502, R"({"error":"Falha ao verificar o arquivo no Google Drive"})");
        if (msg == "INVALID_STORAGE_PROVIDER" || msg == "STORAGE_PROVIDER_MISMATCH") return crow::response(400, R"({"error":"Arquivo nao configurado para armazenamento externo"})");
        if (msg == "ALREADY_COMPLETE") return crow::response(409, R"({"error":"Upload ja concluido"})");
        if (msg == "STORAGE_NOT_FOUND" || msg == "EXTERNAL_STORAGE_UNAVAILABLE" || msg == "FINALIZE_CONFLICT") {
            return crow::response(409, R"({"error_code":"EXTERNAL_UPLOAD_FINALIZE_CONFLICT","error":"O upload externo nao pode mais ser finalizado neste estado"})");
        }
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_get_google_sync_map(const crow::request& req, int account_id) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    uint64_t user_id = *user_id_opt;

    if (!gdrive_) {
        return crow::response(500, R"({"error":"Servico Google Drive nao configurado"})");
    }

    constexpr int max_limit = 1000;
    const char* raw_after = req.url_params.get("after_id");
    const char* raw_limit = req.url_params.get("limit");
    const bool paginated = raw_after || raw_limit;
    const auto after_id = raw_after ? parse_uint64_strict(raw_after) : std::optional<uint64_t>{0};
    const auto requested_limit = raw_limit ? parse_uint64_strict(raw_limit)
                                          : std::optional<uint64_t>{max_limit};
    if (!after_id || *after_id > static_cast<uint64_t>(std::numeric_limits<int64_t>::max()) ||
        !requested_limit || *requested_limit == 0 || *requested_limit > max_limit) {
        return crow::response(400, R"({"error":"Parametros de paginacao invalidos"})");
    }
    const auto limit = static_cast<int>(*requested_limit);

    try {
        auto map = file_mgr_->get_external_sync_map(
            user_id, static_cast<uint64_t>(account_id), *after_id,
            paginated ? std::optional<int>{limit + 1} : std::nullopt);

        crow::json::wvalue res;
        if (paginated) {
            const bool has_more = map.size() > static_cast<std::size_t>(limit);
            if (has_more) map.pop_back();
            res["has_more"] = has_more;
            res["next_after_id"] = has_more ? crow::json::wvalue(map.back().id) : crow::json::wvalue(nullptr);
        }
        std::vector<crow::json::wvalue> file_list;
        file_list.reserve(map.size());
        for (const auto& file : map) {
            crow::json::wvalue f_json;
            f_json["id"] = file.id;
            f_json["external_file_id"] = file.external_file_id;
            file_list.push_back(std::move(f_json));
        }
        res["files"] = std::move(file_list);

        return crow::response(200, res);

    } catch (const std::exception& e) {
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_google_sync_cleanup(const crow::request& req, int account_id) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    uint64_t user_id = *user_id_opt;

    auto body = crow::json::load(req.body);
    if (!body || !body.has("missing_external_ids") || body["missing_external_ids"].t() != crow::json::type::List) {
        return crow::response(400, R"({"error":"JSON invalido, missing_external_ids obrigatorio e deve ser uma lista"})");
    }

    std::vector<std::string> missing_ids;
    for (const auto& item : body["missing_external_ids"]) {
        if (item.t() == crow::json::type::String) {
            missing_ids.push_back(item.s());
        }
    }

    if (!gdrive_) {
        return crow::response(500, R"({"error":"Servico Google Drive nao configurado"})");
    }

    try {
        file_mgr_->cleanup_external_sync(user_id, static_cast<uint64_t>(account_id), missing_ids);
        return crow::response(200, R"({"message":"Sincronizacao concluida com sucesso"})");
    } catch (const std::exception& e) {
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

void Routes::register_upload_recovery(NanikaCrowApp& app) {
    CROW_ROUTE(app, "/files/<int>/external-upload-recovery-context").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req, int file_id) {
        auto res = handle_get_external_upload_recovery_context(req, file_id);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/files/<int>/external-upload-session").methods(crow::HTTPMethod::Post)
    ([this](const crow::request& req, int file_id) {
        auto res = handle_create_external_upload_session(req, file_id);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/files/<int>/external-upload-cancel").methods(crow::HTTPMethod::Post)
    ([this](const crow::request& req, int file_id) {
        auto res = handle_cancel_external_upload(req, file_id);
        res.set_header("Content-Type", "application/json");
        return res;
    });
}

void Routes::register_account_routes(NanikaCrowApp& app) {
    CROW_ROUTE(app, "/api/storage/google/generate-state").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req) {
        auto res = handle_generate_google_state(req);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/api/storage/google/link").methods(crow::HTTPMethod::Post)
    ([this](const crow::request& req) {
        auto res = handle_link_google_drive(req);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/api/storage/google/accounts").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req) {
        auto res = handle_get_google_accounts(req);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/api/storage/targets").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req) {
        auto res = handle_get_storage_targets(req);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/api/storage/google/accounts/<int>").methods(crow::HTTPMethod::Delete)
    ([this](const crow::request& req, int account_id) {
        auto res = handle_unlink_google_account(req, account_id);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/files/<int>/finalize-external").methods(crow::HTTPMethod::Post)
    ([this](const crow::request& req, int file_id) {
        auto res = handle_finalize_external_upload(req, file_id);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/api/storage/google/accounts/<int>/sync-map").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req, int account_id) {
        auto res = handle_get_google_sync_map(req, account_id);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/api/storage/google/accounts/<int>/sync-cleanup").methods(crow::HTTPMethod::Post)
    ([this](const crow::request& req, int account_id) {
        auto res = handle_google_sync_cleanup(req, account_id);
        res.set_header("Content-Type", "application/json");
        return res;
    });
}

}  // namespace nanika::google_drive
