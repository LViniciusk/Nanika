#include "trash_page.hpp"
#include <limits>
#include "routes.hpp"
#include "FileManager.hpp"
#include "FolderManager.hpp"
#include "infrastructure/storage/FileChunker.hpp"
#include "shared/http/request_utils.hpp"

#include <exception>
#include <optional>
#include <sodium.h>
#include <string_view>

namespace nanika::drive {
namespace {

using http::valid_encrypted_share_name;

// The Drive client stores the 32-byte BLAKE2b name digest as unpadded Base64URL.
constexpr size_t NAME_HASH_ENCODED_LENGTH =
    sodium_base64_ENCODED_LEN(32, sodium_base64_VARIANT_URLSAFE_NO_PADDING) - 1;

struct RestoreName {
    std::string encrypted_name;
    std::string name_hash;
    std::optional<std::string> encrypted_name_fdk;
};

std::optional<RestoreName> parse_restore_name(const std::string& payload) {
    if (payload.empty()) return RestoreName{};
    const auto body = crow::json::load(payload);
    if (!body || body.t() != crow::json::type::Object) return std::nullopt;
    if (!body.has("encrypted_name") && !body.has("name_hash") && !body.has("encrypted_name_fdk")) return RestoreName{};
    if (!body.has("encrypted_name") || !body.has("name_hash") ||
        body["encrypted_name"].t() != crow::json::type::String ||
        body["name_hash"].t() != crow::json::type::String) return std::nullopt;
    const std::string encrypted_name = body["encrypted_name"].s();
    const std::string name_hash = body["name_hash"].s();
    if (encrypted_name.empty() || encrypted_name.size() > 64 * 1024 ||
        name_hash.size() != NAME_HASH_ENCODED_LENGTH ||
        name_hash.find_first_not_of("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_") != std::string::npos ||
        encrypted_name.find('\0') != std::string::npos) return std::nullopt;
    std::optional<std::string> encrypted_name_fdk;
    if (body.has("encrypted_name_fdk")) {
        if (body["encrypted_name_fdk"].t() != crow::json::type::String) return std::nullopt;
        encrypted_name_fdk = body["encrypted_name_fdk"].s();
        if (!valid_encrypted_share_name(*encrypted_name_fdk)) return std::nullopt;
    }
    return RestoreName{encrypted_name, name_hash, encrypted_name_fdk};
}

}  // namespace

crow::response Routes::handle_delete_file(const crow::request& req, int file_id) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) {
        return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    }
    uint64_t user_id = *user_id_opt;

    try {
        file_mgr_->delete_file(static_cast<uint64_t>(file_id), user_id);

        return crow::response(200, R"({"message":"Arquivo movido para a lixeira"})");

    } catch (const std::exception& e) {
        std::string msg = e.what();
        if (msg == "FILE_ALREADY_TRASHED") {
            return crow::response(409, R"({"code":"FILE_ALREADY_TRASHED","error":"Este arquivo já está na Lixeira."})");
        }
        if (msg == "NOT_FOUND") {
            return crow::response(404, R"({"error":"Arquivo nao encontrado"})");
        }
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_batch_delete(const crow::request& req) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) {
        return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    }
    uint64_t user_id = *user_id_opt;

    auto req_body = crow::json::load(req.body);
    if (!req_body || !req_body.has("file_ids") || req_body["file_ids"].t() != crow::json::type::List) {
        return crow::response(400, R"({"error":"Corpo da requisicao invalido, esperado array file_ids"})");
    }

    std::vector<int> file_ids;
    for (const auto& item : req_body["file_ids"]) {
        if (item.t() == crow::json::type::Number) {
            file_ids.push_back(item.i());
        }
    }

    if (file_ids.empty()) {
        return crow::response(400, R"({"error":"Array file_ids nao pode estar vazio"})");
    }

    if (file_ids.size() > 100) {
        return crow::response(400, R"({"error":"Limite máximo de 100 arquivos por lote excedido"})");
    }

    try {
        int affected = file_mgr_->batch_delete_files(user_id, file_ids);

        crow::json::wvalue res;
        res["message"] = "Arquivos movidos para a lixeira";
        res["deleted_count"] = affected;
        return crow::response(200, res);

    } catch (const std::exception& e) {
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_delete_folder(const crow::request& req, int folder_id) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) {
        return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    }
    uint64_t user_id = *user_id_opt;

    try {
        folder_mgr_->delete_folder(static_cast<uint64_t>(folder_id), user_id, req.url_params.get("protect_uploads") != nullptr);

        return crow::response(200, R"({"message":"Pasta movida para a lixeira"})");

    } catch (const std::exception& e) {
        std::string msg = e.what();
        if (msg == "FOLDER_UPLOAD_IN_PROGRESS") return crow::response(409, R"({"code":"FOLDER_UPLOAD_IN_PROGRESS","error":"Há arquivos sendo enviados para esta pasta. Aguarde ou cancele os envios antes de mover a pasta para a Lixeira."})");
        if (msg == "NOT_FOUND") return crow::response(404, R"({"error":"Pasta nao encontrada"})");
        if (msg == "FORBIDDEN") return crow::response(403, R"({"error":"Proibido"})");
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_trash_folder(const crow::request& req, int folder_id) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    uint64_t user_id = *user_id_opt;

    try {
        std::vector<std::string> ext_files = folder_mgr_->delete_folder(static_cast<uint64_t>(folder_id), user_id, req.url_params.get("protect_uploads") != nullptr);
        crow::json::wvalue res;
        res["message"] = "Pasta enviada para a lixeira";
        res["external_files"] = ext_files;
        return crow::response(200, res);
    } catch (const std::exception& e) {
        std::string msg = e.what();
        if (msg == "FOLDER_UPLOAD_IN_PROGRESS") return crow::response(409, R"({"code":"FOLDER_UPLOAD_IN_PROGRESS","error":"Há arquivos sendo enviados para esta pasta. Aguarde ou cancele os envios antes de mover a pasta para a Lixeira."})");
        if (msg == "NOT_FOUND") return crow::response(404, R"({"error":"Pasta nao encontrada"})");
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_trash_file(const crow::request& req, int file_id) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    uint64_t user_id = *user_id_opt;

    try {
        auto ext_file = file_mgr_->delete_file(static_cast<uint64_t>(file_id), user_id);
        crow::json::wvalue res;
        res["message"] = "Arquivo enviado para a lixeira";
        std::vector<std::string> ext_files;
        if (ext_file.has_value()) ext_files.push_back(*ext_file);
        res["external_files"] = ext_files;
        return crow::response(200, res);
    } catch (const std::exception& e) {
        std::string msg = e.what();
        if (msg == "FILE_ALREADY_TRASHED") {
            return crow::response(409, R"({"code":"FILE_ALREADY_TRASHED","error":"Este arquivo já está na Lixeira."})");
        }
        if (msg == "NOT_FOUND") return crow::response(404, R"({"error":"Arquivo nao encontrado"})");
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_restore_folder(const crow::request& req, int folder_id) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    uint64_t user_id = *user_id_opt;

    const auto name = parse_restore_name(req.body);
    if (!name) return crow::response(400, R"({"error":"Novo nome inválido"})");

    try {
        std::vector<std::string> ext_files = folder_mgr_->restore_folder(static_cast<uint64_t>(folder_id), user_id,
            name->encrypted_name, name->name_hash);
        crow::json::wvalue res;
        res["message"] = "Pasta restaurada com sucesso";
        res["external_files"] = ext_files;
        return crow::response(200, res);
    } catch (const pqxx::unique_violation&) {
        return crow::response(409, R"({"error":"Item já existe no destino"})");
    } catch (const std::exception& e) {
        std::string msg = e.what();
        if (msg == "NOT_FOUND")
            return crow::response(404, R"({"error":"Pasta nao encontrada na lixeira"})");

        if (msg == "FOLDER_ALREADY_EXISTS" || msg == "FILE_ALREADY_EXISTS") {
            return crow::response(409, R"({"error":"Item já existe no destino"})");
        }

        return crow::response(500, R"({"error":"Erro interno no servidor"})");
    }
}

crow::response Routes::handle_restore_file(const crow::request& req, int file_id) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    uint64_t user_id = *user_id_opt;

    const auto name = parse_restore_name(req.body);
    if (!name) return crow::response(400, R"({"error":"Novo nome inválido"})");

    try {
        auto ext_file = file_mgr_->restore_file(static_cast<uint64_t>(file_id), user_id,
            name->encrypted_name, name->name_hash, name->encrypted_name_fdk);
        crow::json::wvalue res;
        res["message"] = "Arquivo restaurado com sucesso";
        std::vector<std::string> ext_files;
        if (ext_file.has_value()) ext_files.push_back(*ext_file);
        res["external_files"] = ext_files;
        return crow::response(200, res);
    } catch (const std::exception& e) {
        std::string msg = e.what();
        if (msg == "NOT_FOUND") return crow::response(404, R"({"error":"Arquivo nao encontrado na lixeira"})");
        if (msg == "RESTORE_PARENT_UNAVAILABLE") return crow::response(409, R"({"error":"Restaure a pasta original primeiro.","code":"RESTORE_PARENT_UNAVAILABLE"})");
        if (msg == "FILE_ALREADY_EXISTS" || msg == "FOLDER_ALREADY_EXISTS") return crow::response(409, R"({"error":"Item já existe no destino"})");
        return crow::response(500, R"({"error":"Erro interno no servidor"})");
    }
}

crow::response Routes::handle_get_trash(const crow::request& req) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    uint64_t user_id = *user_id_opt;

    try {
        auto param = [&](const char* name, const char* fallback) {
            const auto raw = req.url_params.get(name);
            return http::parse_uint64_strict(raw ? raw : fallback);
        };
        const auto file = param("after_file","0");
        const auto folder = param("after_folder","0");
        const auto limit = param("page_size","500");
        const auto preview = param("preview_folder","0");
        constexpr auto max_id = static_cast<uint64_t>(std::numeric_limits<int64_t>::max());
        if (!file || *file > max_id || !folder || *folder > max_id || !limit || !*limit ||
            *limit > 500 || !preview || *preview > max_id)
            return crow::response(400, R"({"error":"Paginação inválida"})");
        TrashPage page{*file,*folder,*limit,std::nullopt};
        if (req.url_params.get("preview_folder")) page.preview = *preview;
        auto trash_contents = read_trash_page(*pool_,user_id,page);
        crow::response res(200, trash_contents.dump());
        res.set_header("Content-Type", "application/json");
        return res;
    } catch (const std::exception& e) {
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_empty_trash(const crow::request& req) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    uint64_t user_id = *user_id_opt;

    try {
        std::vector<std::string> ext_files = file_mgr_->empty_trash(user_id, chunker_);
        trigger_gc_cleanup();
        crow::json::wvalue res;
        res["message"] = "Lixeira esvaziada com sucesso";
        res["external_files"] = ext_files;
        return crow::response(200, res);
    } catch (const std::exception& e) {
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_hard_delete_file(const crow::request& req, int file_id) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    uint64_t user_id = *user_id_opt;

    try {
        auto ext_file = file_mgr_->hard_delete_file(static_cast<uint64_t>(file_id), user_id, chunker_);
        trigger_gc_cleanup();
        crow::json::wvalue res;
        res["message"] = "Arquivo deletado permanentemente";
        std::vector<std::string> ext_files;
        if (ext_file.has_value()) ext_files.push_back(*ext_file);
        res["external_files"] = ext_files;
        return crow::response(200, res);
    } catch (const std::exception& e) {
        std::string msg = e.what();
        if (msg == "NOT_FOUND") return crow::response(404, R"({"error":"Arquivo nao encontrado na lixeira"})");
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_batch_hard_delete(const crow::request& req) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    uint64_t user_id = *user_id_opt;

    auto req_body = crow::json::load(req.body);
    if (!req_body || !req_body.has("file_ids") || req_body["file_ids"].t() != crow::json::type::List) {
        return crow::response(400, R"({"error":"Corpo da requisicao invalido, esperado array file_ids"})");
    }

    std::vector<int> file_ids;
    for (const auto& item : req_body["file_ids"]) {
        if (item.t() == crow::json::type::Number) {
            file_ids.push_back(item.i());
        }
    }

    if (file_ids.empty()) return crow::response(400, R"({"error":"Array file_ids nao pode estar vazio"})");
    if (file_ids.size() > 100) return crow::response(400, R"({"error":"Limite máximo de 100 arquivos por lote excedido"})");

    try {
        auto result = file_mgr_->batch_hard_delete_files(user_id, file_ids, chunker_);
        trigger_gc_cleanup();
        crow::json::wvalue res;
        res["message"] = "Arquivos deletados permanentemente";
        res["deleted_count"] = result.deleted_count;
        res["external_files"] = result.external_files;
        return crow::response(200, res);
    } catch (const std::exception& e) {
        return crow::response(500, R"({"error":"Erro interno ao deletar arquivos"})");
    }
}

crow::response Routes::handle_batch_delete_folders(const crow::request& req) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    uint64_t user_id = *user_id_opt;

    auto req_body = crow::json::load(req.body);
    if (!req_body || !req_body.has("folder_ids") || req_body["folder_ids"].t() != crow::json::type::List) {
        return crow::response(400, R"({"error":"Corpo da requisicao invalido, esperado array folder_ids"})");
    }

    std::vector<int> folder_ids;
    for (const auto& item : req_body["folder_ids"]) {
        if (item.t() == crow::json::type::Number) {
            folder_ids.push_back(item.i());
        }
    }

    if (folder_ids.empty()) return crow::response(400, R"({"error":"Array folder_ids nao pode estar vazio"})");
    if (folder_ids.size() > 100) return crow::response(400, R"({"error":"Limite máximo de 100 pastas por lote excedido"})");

    try {
        auto result = folder_mgr_->batch_delete_folders(user_id, folder_ids, req.url_params.get("protect_uploads") != nullptr);
        crow::json::wvalue res;
        res["message"] = "Pastas enviadas para lixeira";
        res["deleted_count"] = result.deleted_count;
        res["external_files"] = result.external_files;
        return crow::response(200, res);
    } catch (const std::exception& e) {
        if (std::string_view(e.what()) == "FOLDER_UPLOAD_IN_PROGRESS") return crow::response(409, R"({"code":"FOLDER_UPLOAD_IN_PROGRESS","error":"Há arquivos sendo enviados para esta pasta. Aguarde ou cancele os envios antes de mover a pasta para a Lixeira."})");
        return crow::response(500, R"({"error":"Erro interno ao deletar pastas"})");
    }
}

crow::response Routes::handle_batch_hard_delete_folders(const crow::request& req) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    uint64_t user_id = *user_id_opt;

    auto req_body = crow::json::load(req.body);
    if (!req_body || !req_body.has("folder_ids") || req_body["folder_ids"].t() != crow::json::type::List) {
        return crow::response(400, R"({"error":"Corpo da requisicao invalido, esperado array folder_ids"})");
    }

    std::vector<int> folder_ids;
    for (const auto& item : req_body["folder_ids"]) {
        if (item.t() == crow::json::type::Number) {
            folder_ids.push_back(item.i());
        }
    }

    if (folder_ids.empty()) return crow::response(400, R"({"error":"Array folder_ids nao pode estar vazio"})");
    if (folder_ids.size() > 100) return crow::response(400, R"({"error":"Limite máximo de 100 pastas por lote excedido"})");

    try {
        auto result = folder_mgr_->batch_hard_delete_folders(user_id, folder_ids, chunker_);
        trigger_gc_cleanup();
        crow::json::wvalue res;
        res["message"] = "Pastas deletadas permanentemente";
        res["deleted_count"] = result.deleted_count;
        res["external_files"] = result.external_files;
        return crow::response(200, res);
    } catch (const std::exception& e) {
        return crow::response(500, R"({"error":"Erro interno ao deletar pastas"})");
    }
}

crow::response Routes::handle_hard_delete_folder(const crow::request& req, int folder_id) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    uint64_t user_id = *user_id_opt;

    try {
        std::vector<std::string> ext_files = folder_mgr_->hard_delete_folder(static_cast<uint64_t>(folder_id), user_id, chunker_);
        trigger_gc_cleanup();
        crow::json::wvalue res;
        res["message"] = "Pasta deletada permanentemente";
        res["external_files"] = ext_files;
        return crow::response(200, res);
    } catch (const std::exception& e) {
        std::string msg = e.what();
        if (msg == "NOT_FOUND") return crow::response(404, R"({"error":"Pasta nao encontrada na lixeira"})");
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

void Routes::register_trash(NanikaCrowApp& app) {
    CROW_ROUTE(app, "/files/batch-delete").methods(crow::HTTPMethod::Delete)
    ([this](const crow::request& req) {
        auto res = handle_batch_delete(req);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/files/<int>").methods(crow::HTTPMethod::Delete)
    ([this](const crow::request& req, int file_id) {
        auto res = handle_delete_file(req, file_id);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/folders/batch-delete").methods(crow::HTTPMethod::Delete)
    ([this](const crow::request& req) {
        auto res = handle_batch_delete_folders(req);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/folders/<int>").methods(crow::HTTPMethod::Delete)
    ([this](const crow::request& req, int folder_id) {
        auto res = handle_delete_folder(req, folder_id);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/trash").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req) {
        auto res = handle_get_trash(req);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/trash/empty").methods(crow::HTTPMethod::Delete)
    ([this](const crow::request& req) {
        auto res = handle_empty_trash(req);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/files/<int>/restore").methods(crow::HTTPMethod::Post)
    ([this](const crow::request& req, int file_id) {
        auto res = handle_restore_file(req, file_id);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/folders/<int>/restore").methods(crow::HTTPMethod::Post)
    ([this](const crow::request& req, int folder_id) {
        auto res = handle_restore_folder(req, folder_id);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/trash/files/batch-delete").methods(crow::HTTPMethod::Delete)
    ([this](const crow::request& req) {
        auto res = handle_batch_hard_delete(req);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/trash/folders/batch-delete").methods(crow::HTTPMethod::Delete)
    ([this](const crow::request& req) {
        auto res = handle_batch_hard_delete_folders(req);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/trash/files/<int>").methods(crow::HTTPMethod::Delete)
    ([this](const crow::request& req, int file_id) {
        auto res = handle_hard_delete_file(req, file_id);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/trash/folders/<int>").methods(crow::HTTPMethod::Delete)
    ([this](const crow::request& req, int folder_id) {
        auto res = handle_hard_delete_folder(req, folder_id);
        res.set_header("Content-Type", "application/json");
        return res;
    });
}

}  // namespace nanika::drive
