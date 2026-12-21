#include "routes.hpp"

#include "modules/drive/FileManager.hpp"
#include "infrastructure/google_drive/GoogleDriveService.hpp"
#include "shared/http/request_utils.hpp"
#include "infrastructure/storage/FileChunker.hpp"
#include "utils.hpp"
#include "utils/ClientIp.hpp"

#include <algorithm>
#include <iostream>

#include <nlohmann/json.hpp>
#include <sodium.h>

namespace nanika::sharing {
namespace {

using http::apply_sensitive_response_headers;

constexpr size_t MAX_SHARE_PASSWORD_BYTES = 128;

std::optional<std::string> share_request_password(const crow::request& req) {
    if (req.headers.count("X-Share-Password") != 0) return std::nullopt;
    const auto encoded = req.get_header_value("X-Share-Password-UTF8");
    if (encoded.empty()) return std::string{};
    constexpr auto encoded_limit =
        sodium_base64_ENCODED_LEN(MAX_SHARE_PASSWORD_BYTES, sodium_base64_VARIANT_URLSAFE_NO_PADDING) - 1;
    if (encoded.size() > encoded_limit) return std::nullopt;
    unsigned char bytes[MAX_SHARE_PASSWORD_BYTES];
    size_t size = 0;
    if (sodium_base642bin(bytes, sizeof(bytes), encoded.data(), encoded.size(), nullptr, &size,
                          nullptr, sodium_base64_VARIANT_URLSAFE_NO_PADDING) != 0) {
        return std::nullopt;
    }
    return std::string(reinterpret_cast<const char*>(bytes), size);
}

std::string approximate_ip(const std::string& ip) {
    asio::error_code error;
    const auto address = asio::ip::make_address(ip, error);
    if (error) return "unknown";
    if (address.is_v4()) {
        const auto network = address.to_v4().to_uint() & 0xffffff00u;
        return asio::ip::address_v4(network).to_string() + "/24";
    }
    const auto ipv6 = address.to_v6();
    auto bytes = ipv6.to_bytes();
    if (ipv6.is_v4_mapped()) {
        const asio::ip::address_v4::bytes_type network{bytes[12], bytes[13], bytes[14], 0};
        return asio::ip::address_v4(network).to_string() + "/24";
    }
    std::fill(bytes.begin() + 8, bytes.end(), 0);
    return asio::ip::address_v6(bytes).to_string() + "/64";
}

}  // namespace

Routes::Routes(DatabasePool& pool, FileManager* files, FileChunker* chunker, GoogleDriveService* google,
               http::AuthenticateRequest authenticate, std::function<void()> cleanup, bool trust_forwarded,
               bool allow_google_share_proxy)
    : repository_(std::in_place, pool), file_mgr_(files), chunker_(chunker), gdrive_(google),
      authenticate_(std::move(authenticate)), cleanup_(std::move(cleanup)), trust_forwarded_(trust_forwarded),
      allow_google_share_proxy_(allow_google_share_proxy) {}

std::optional<uint64_t> Routes::authenticate_request(const crow::request& req) const {
    return authenticate_ ? authenticate_(req) : std::nullopt;
}

void Routes::trigger_gc_cleanup() {
    if (cleanup_) cleanup_();
}

crow::response Routes::handle_share_file(const crow::request& req, int file_id) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    uint64_t user_id = *user_id_opt;

    try {
        const auto body = nlohmann::json::parse(req.body, nullptr, false);
        if (!body.is_object()) {
            return crow::response(400, R"({"error":"Opcoes de compartilhamento invalidas"})");
        }
        const bool updating = body.contains("update_share_id");
        if (updating && (!body["update_share_id"].is_string() || body["update_share_id"].get_ref<const std::string&>().empty())) {
            return crow::response(400, R"({"error":"Identificador de compartilhamento invalido"})");
        }
        if (!updating && (!body.contains("encrypted_name_fdk") || !body["encrypted_name_fdk"].is_string() ||
            body["encrypted_name_fdk"].get_ref<const std::string&>().empty())) {
            return crow::response(400, R"({"error":"encrypted_name_fdk e obrigatorio"})");
        }
        const bool has_create_option = body.contains("create_only");
        if ((updating && has_create_option) ||
            (!updating && (!has_create_option || body["create_only"] != true))) {
            return crow::response(400, R"({"error":"Use create_only: true para criar um link."})");
        }

        Repository::ShareOptions options;
        if (body.contains("expires_in_hours") && !body["expires_in_hours"].is_null()) {
            const auto& value = body["expires_in_hours"];
            const auto hours = value.is_number_integer() ? value.get<int64_t>() : 0;
            if (hours < 1 || hours > 24 * 365) {
                return crow::response(400, R"({"error":"Expiracao invalida"})");
            }
            options.expires_in_hours = static_cast<int>(hours);
        }
        if (body.contains("password") && !body["password"].is_null()) {
            if (!body["password"].is_string()) return crow::response(400, R"({"error":"Senha inválida"})");
            const auto& password = body["password"].get_ref<const std::string&>();
            if (password.size() > MAX_SHARE_PASSWORD_BYTES) {
                return crow::response(400, R"({"error":"Senha muito longa"})");
            }
            if (!password.empty()) {
                const auto first = password.find_first_not_of(" \t\r\n\f\v");
                const auto last = password.find_last_not_of(" \t\r\n\f\v");
                const auto length = first == std::string::npos ? 0 : std::count_if(
                    password.begin() + first, password.begin() + last + 1,
                    [](unsigned char ch) { return (ch & 0xc0) != 0x80; });
                if (length < 8) return crow::response(400, R"({"error":"Use pelo menos 8 caracteres para a senha do link."})");
                options.password = password;
            }
        }
        if (body.contains("max_downloads") && !body["max_downloads"].is_null()) {
            const auto& value = body["max_downloads"];
            const auto count = value.is_number_integer() ? value.get<int64_t>() : 0;
            if (count < 1 || count > 100000) {
                return crow::response(400, R"({"error":"Limite de downloads invalido"})");
            }
            options.max_downloads = static_cast<int>(count);
        }

        if (updating) {
            crow::json::wvalue res;
            res["share_uuid"] = repository_->update_share(
                static_cast<uint64_t>(file_id), user_id, body["update_share_id"].get_ref<const std::string&>(), options,
                body.contains("expires_in_hours"),
                body.contains("password") && (options.password.has_value() || body["password"].is_null()),
                body.contains("max_downloads"));
            trigger_gc_cleanup();
            return crow::response(200, res);
        }

        const auto download_meta = file_mgr_->get_download_metadata(static_cast<uint64_t>(file_id), user_id);
        const auto publish = [&]() { return repository_->share_file(
            static_cast<uint64_t>(file_id), user_id, body["encrypted_name_fdk"].get_ref<const std::string&>(), options); };
        std::string uuid;
        if (download_meta.storage_provider == "google_drive") {
            if (!gdrive_ || !download_meta.is_upload_complete ||
                !download_meta.external_storage_id.has_value() ||
                !download_meta.external_file_id.has_value() ||
                download_meta.external_file_id->empty()) {
                return crow::response(422, R"({"error":"Compartilhamento publico nao esta disponivel para este arquivo do Google Drive.","code":"GOOGLE_DRIVE_SHARING_UNSUPPORTED"})");
            }
            uuid = gdrive_->publish_public_share(*download_meta.external_storage_id, *download_meta.external_file_id, publish);
            trigger_gc_cleanup();
        } else {
            uuid = publish();
        }
        crow::json::wvalue res;
        res["share_uuid"] = uuid;
        return crow::response(200, res);
    } catch (const std::exception& e) {
        std::string msg = e.what();
        if (msg == "NOT_FOUND") return crow::response(404, R"({"error":"Arquivo nao encontrado"})");
        if (msg == "TOO_MANY_REQUESTS") return crow::response(429, R"({"error":"Muitas alteracoes de compartilhamento. Tente novamente mais tarde."})");
        if (msg == "SHARE_ALREADY_EXISTS") return crow::response(409, R"({"code":"SHARE_ALREADY_EXISTS","error":"Já existe um link para este arquivo. Confira o link atual antes de alterar as opções."})");
        if (msg == "SHARE_LIMIT_BELOW_USAGE") return crow::response(409, R"({"code":"SHARE_LIMIT_BELOW_USAGE","error":"O limite não pode ser menor do que a quantidade de downloads já realizados."})");
        if (msg == "SHARING_UNSUPPORTED_PROVIDER") {
            return crow::response(422, R"({"error":"Compartilhamento publico nao esta disponivel para arquivos armazenados no Google Drive.","code":"GOOGLE_DRIVE_SHARING_UNSUPPORTED"})");
        }
        trigger_gc_cleanup();
        if (msg == "GOOGLE_PERMISSION_FAILED" || msg == "GOOGLE_TOKEN_REFRESH_FAILED" || msg == "STORAGE_NOT_FOUND") {
            return crow::response(502, R"({"error":"Não foi possível liberar a permissão de leitura pública no Google Drive.","code":"GOOGLE_DRIVE_PERMISSION_FAILED"})");
        }
        std::cerr << "Exception in handle_share_file: " << msg << std::endl;
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_list_shares(const crow::request& req, int file_id) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    uint64_t user_id = *user_id_opt;

    try {
        auto shares = repository_->list_shares(static_cast<uint64_t>(file_id), user_id);
        crow::json::wvalue res = std::move(shares);
        return crow::response(200, res);
    } catch (const std::exception& e) {
        std::string msg = e.what();
        if (msg == "NOT_FOUND") return crow::response(404, R"({"error":"Arquivo nao encontrado"})");
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_revoke_share(const crow::request& req, const std::string& uuid) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    uint64_t user_id = *user_id_opt;

    try {
        const auto ext_target = repository_->revoke_share(uuid, user_id);
        if (ext_target.has_value() && gdrive_) {
            gdrive_->reconcile_share_permission(ext_target->external_storage_id, ext_target->external_file_id);
        }
        return crow::response(200, R"({"success":true})");
    } catch (const std::exception& e) {
        std::string msg = e.what();
        if (msg == "GOOGLE_PERMISSION_FAILED" || msg == "GOOGLE_TOKEN_REFRESH_FAILED") {
            trigger_gc_cleanup();
            return crow::response(202, R"({"success":true,"provider_revocation_pending":true})");
        }
        if (msg == "NOT_FOUND") return crow::response(404, R"({"error":"Link nao encontrado ou nao pertence ao utilizador"})");
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_get_share_metadata(const crow::request& req, const std::string& uuid) {
    const auto password = share_request_password(req);
    if (!password) {
        return crow::response(400, R"({"error":"Senha invalida"})");
    }
    const std::string ip_prefix = approximate_ip(ClientIp::resolve(req, trust_forwarded_));
    try {
        auto meta = repository_->get_shared_file_metadata(uuid, *password, ip_prefix);
        auto response = crow::response(200, meta);
        response.set_header("Content-Type", "application/json");
        apply_sensitive_response_headers(response);
        return response;
    } catch (const std::exception& e) {
        const std::string msg = e.what();
        if (msg == "NOT_FOUND") return crow::response(404, R"({"error":"Link de compartilhamento expirado ou inexistente"})");
        if (msg == "SHARE_EXPIRED" || msg == "SHARE_DOWNLOAD_LIMIT_REACHED") {
            if (gdrive_ && file_mgr_) {
                try {
                    const auto ext_target = repository_->get_share_external_target_by_uuid(uuid);
                    if (ext_target.has_value()) {
                        gdrive_->reconcile_share_permission(ext_target->external_storage_id, ext_target->external_file_id);
                    }
                } catch (...) {}
            }
            if (msg == "SHARE_EXPIRED") return crow::response(410, R"({"error":"Este link expirou","code":"SHARE_EXPIRED"})");
            return crow::response(410, R"({"error":"O limite de downloads deste link foi atingido","code":"SHARE_DOWNLOAD_LIMIT_REACHED"})");
        }
        if (msg == "SHARE_PASSWORD_REQUIRED") return crow::response(401, R"({"error":"Este link exige uma senha","code":"SHARE_PASSWORD_REQUIRED"})");
        if (msg == "SHARE_PASSWORD_INVALID") return crow::response(401, R"({"error":"Senha incorreta","code":"SHARE_PASSWORD_INVALID"})");
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_get_share_accesses(const crow::request& req, int file_id) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    try {
        auto body = repository_->get_share_accesses(static_cast<uint64_t>(file_id), *user_id_opt);
        auto response = crow::response(200, body);
        response.set_header("Content-Type", "application/json");
        return response;
    } catch (const std::exception& e) {
        if (std::string(e.what()) == "NOT_FOUND") return crow::response(404, R"({"error":"Arquivo nao encontrado"})");
        return crow::response(500, R"({"error":"Erro ao carregar acessos"})");
    }
}

crow::response Routes::handle_count_shared_download(const crow::request& req, const std::string& uuid) {
    const auto password = share_request_password(req);
    if (!password) return crow::response(400, R"({"error":"Senha inválida"})");
    const std::string ip_prefix = approximate_ip(ClientIp::resolve(req, trust_forwarded_));
    try {
        const auto info = repository_->get_shared_file_info(
            uuid, *password, Repository::ShareDownloadCount::AnyProvider, ip_prefix);
        if (info.max_downloads.has_value() && info.download_count >= *info.max_downloads &&
            info.storage_provider == "google_drive" && info.external_storage_id.has_value() &&
            info.external_file_id.has_value() && gdrive_) {
            gdrive_->reconcile_share_permission(*info.external_storage_id, *info.external_file_id);
        }
        return crow::response(200, R"({"counted":true})");
    } catch (const std::exception& e) {
        const std::string msg = e.what();
        if (msg == "NOT_FOUND") return crow::response(404, R"({"error":"Link nao encontrado"})");
        if (msg == "SHARE_EXPIRED" || msg == "SHARE_DOWNLOAD_LIMIT_REACHED") {
            if (gdrive_ && file_mgr_) {
                try {
                    const auto ext_target = repository_->get_share_external_target_by_uuid(uuid);
                    if (ext_target.has_value()) {
                        gdrive_->reconcile_share_permission(ext_target->external_storage_id, ext_target->external_file_id);
                    }
                } catch (...) {}
            }
            if (msg == "SHARE_EXPIRED") return crow::response(410, R"({"error":"Este link expirou","code":"SHARE_EXPIRED"})");
            return crow::response(410, R"({"error":"O limite de downloads deste link foi atingido","code":"SHARE_DOWNLOAD_LIMIT_REACHED"})");
        }
        if (msg == "SHARE_PASSWORD_REQUIRED") return crow::response(401, R"({"error":"Este link exige uma senha","code":"SHARE_PASSWORD_REQUIRED"})");
        if (msg == "SHARE_PASSWORD_INVALID") return crow::response(401, R"({"error":"Senha incorreta","code":"SHARE_PASSWORD_INVALID"})");
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_get_shared_file(const crow::request& req, const std::string& uuid) {
    auto sanitize_header_filename = [](const std::string& name) {
        std::string safe_name = name;
        for (char& c : safe_name) {
            if (c == '\r' || c == '\n' || c == '"' || static_cast<unsigned char>(c) < 32 || static_cast<unsigned char>(c) == 127) {
                c = '_';
            }
        }
        return safe_name;
    };

    const std::string cors_origin = Utils::get().get_var("CORS_ORIGIN", "http://localhost:3000");
    auto set_share_headers = [&cors_origin, &sanitize_header_filename](crow::response& res, const std::string& encrypted_name, size_t content_length) {
        res.set_header("Content-Type", "application/octet-stream");
        res.set_header("Accept-Ranges", "bytes");
        res.set_header("Cache-Control", "private, no-store");
        res.set_header("Content-Length", std::to_string(content_length));
        res.set_header("Access-Control-Allow-Origin", cors_origin);
        res.set_header("Access-Control-Allow-Headers", "Range, X-Share-Password-UTF8, X-Share-Download, X-Share-Transfer");
        res.set_header("Access-Control-Expose-Headers", "Content-Range, Content-Length, Accept-Ranges, Content-Disposition, X-Share-Transfer");

        std::string safe_name = sanitize_header_filename(encrypted_name);
        res.set_header("Content-Disposition", "attachment; filename=\"" + safe_name + "\"");
    };

    try {
        const auto password = share_request_password(req);
        if (!password) return crow::response(400, R"({"error":"Senha inválida"})");
        const auto accounting = req.get_header_value("X-Share-Download") == "1"
            ? Repository::ShareDownloadCount::LocalOnly : Repository::ShareDownloadCount::None;
        const std::string ip_prefix = approximate_ip(ClientIp::resolve(req, trust_forwarded_));
        const auto transfer = req.get_header_value("X-Share-Transfer");
        auto info = repository_->get_shared_file_info(uuid, *password, Repository::ShareDownloadCount::None, ip_prefix, transfer);
        const auto admit = [&](crow::response& response) {
            if (accounting == Repository::ShareDownloadCount::LocalOnly && info.storage_provider == "local" && transfer.empty()) {
                const auto admitted = repository_->get_shared_file_info(uuid, *password, accounting, ip_prefix);
                if (!admitted.transfer_token.empty()) response.set_header("X-Share-Transfer", admitted.transfer_token);
            }
        };
        NanikaTelemetry::set_file_provider(info.storage_provider);

        const bool google = info.storage_provider == "google_drive";
        if (google && info.max_downloads && info.download_count >= *info.max_downloads) {
            return crow::response(410, R"({"error":"O limite de downloads deste link foi atingido","code":"SHARE_DOWNLOAD_LIMIT_REACHED"})");
        }
        if (google && !allow_google_share_proxy_) {
            crow::response response(409, R"({"error":"Abra este arquivo diretamente no Google Drive.","code":"GOOGLE_SHARE_DIRECT_ONLY"})");
            response.set_header("Content-Type", "application/json");
            apply_sensitive_response_headers(response);
            return response;
        }
        if (google && (!gdrive_ || !info.external_storage_id || !info.external_file_id)) {
            return crow::response(502, R"({"error":"O arquivo está indisponível no Google Drive."})");
        }
        const size_t total_size = google ? info.size_bytes : chunker_->get_file_size(info.file_id);
        const auto read_range = [&](size_t start, size_t length) {
            if (!google) return chunker_->read_file_portion(info.file_id, start, length);
            if (length == 0) return std::string{};
            return gdrive_->read_shared_range(*info.external_storage_id, *info.external_file_id, start, length, total_size);
        };
        std::string encrypted_name = info.encrypted_name;

        std::string range_header = req.get_header_value("Range");

        constexpr size_t MAX_FULL_DOWNLOAD_SIZE = 4 * 1024 * 1024; // 4MB

        if (range_header.empty()) {
            if (total_size > MAX_FULL_DOWNLOAD_SIZE) {
                return crow::response(400, R"({"error":"Arquivo muito grande para download sincrono. Use Range requests."})");
            }
            std::string content = google ? read_range(0, total_size) : chunker_->read_entire_file(info.file_id);
            const size_t content_size = content.size();
            crow::response res(200, std::move(content));
            admit(res);
            set_share_headers(res, encrypted_name, content_size);
            return res;
        }

        std::string prefix = "bytes=";
        if (range_header.find(prefix) != 0) {
            return crow::response(416);
        }

        std::string range_val = range_header.substr(prefix.length());
        size_t dash_pos = range_val.find('-');
        if (dash_pos == std::string::npos) {
            return crow::response(416);
        }

        std::string start_str = range_val.substr(0, dash_pos);
        std::string end_str = range_val.substr(dash_pos + 1);

        size_t start = 0;
        size_t end = total_size - 1;

        try {
            if (start_str.empty() && !end_str.empty()) {
                size_t suffix_length = std::stoull(end_str);
                if (suffix_length == 0) {
                    crow::response res(416);
                    res.set_header("Content-Range", "bytes */" + std::to_string(total_size));
                    return res;
                }
                if (suffix_length >= total_size) {
                    start = 0;
                    end = total_size - 1;
                } else {
                    start = total_size - suffix_length;
                    end = total_size - 1;
                }
            } else if (!start_str.empty()) {
                start = std::stoull(start_str);
                if (!end_str.empty()) {
                    end = std::stoull(end_str);
                }
            }
        } catch (const std::exception&) {
            crow::response res(416);
            res.set_header("Content-Range", "bytes */" + std::to_string(total_size));
            return res;
        }

        if (start >= total_size) {
            crow::response res(416);
            res.set_header("Content-Range", "bytes */" + std::to_string(total_size));
            return res;
        }

        if (end >= total_size) {
            end = total_size - 1;
        }

        if (start > end) {
            crow::response res(416);
            res.set_header("Content-Range", "bytes */" + std::to_string(total_size));
            return res;
        }

        size_t length = end - start + 1;
        if (length > 4194320) {
            return crow::response(400, R"({"error":"Range solicitado excede o limite de 4.194.320 bytes por requisicao."})");
        }
        std::string data = read_range(start, length);
        const size_t data_size = data.size();

        crow::response res(206, std::move(data));
        res.set_header("Content-Range", "bytes " + std::to_string(start) + "-" + std::to_string(end) + "/" + std::to_string(total_size));
        if (data_size != length) throw std::runtime_error("NOT_FOUND_ON_DISK");
        admit(res);
        set_share_headers(res, encrypted_name, data_size);

        return res;

    } catch (const std::exception& e) {
        std::string msg = e.what();
        if (msg == "GOOGLE_SHARED_RANGE_FAILED" || msg == "GOOGLE_TOKEN_REFRESH_FAILED" ||
            msg == "STORAGE_NOT_FOUND" || msg == "STORAGE_TARGET_UNAVAILABLE") {
            return crow::response(502, R"({"error":"Não foi possível ler o arquivo no Google Drive."})");
        }
        if (msg == "NOT_FOUND" || msg == "NOT_FOUND_ON_DISK") {
            return crow::response(404, R"({"error":"Link invalido ou arquivo nao encontrado no armazenamento"})");
        }
        if (msg == "SHARE_EXPIRED") {
            return crow::response(410, R"({"error":"Este link expirou","code":"SHARE_EXPIRED"})");
        }
        if (msg == "SHARE_PASSWORD_REQUIRED") {
            return crow::response(401, R"({"error":"Este link exige uma senha","code":"SHARE_PASSWORD_REQUIRED"})");
        }
        if (msg == "SHARE_PASSWORD_INVALID") {
            return crow::response(401, R"({"error":"Senha incorreta","code":"SHARE_PASSWORD_INVALID"})");
        }
        if (msg == "SHARE_DOWNLOAD_LIMIT_REACHED") {
            return crow::response(410, R"({"error":"O limite de downloads deste link foi atingido","code":"SHARE_DOWNLOAD_LIMIT_REACHED"})");
        }
        if (msg.find("IO_RESOURCE_EXHAUSTED") != std::string::npos) {
            return crow::response(503, R"({"error":"Service Unavailable - IO Resource Exhausted"})");
        }
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

void Routes::register_routes(NanikaCrowApp& app) {
    CROW_ROUTE(app, "/files/<int>/share").methods(crow::HTTPMethod::Post)
    ([this](const crow::request& req, int file_id) {
        auto res = handle_share_file(req, file_id);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/files/<int>/shares").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req, int file_id) {
        auto res = handle_list_shares(req, file_id);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/files/<int>/share/accesses").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req, int file_id) {
        return handle_get_share_accesses(req, file_id);
    });

    CROW_ROUTE(app, "/shares/<string>").methods(crow::HTTPMethod::Delete)
    ([this](const crow::request& req, std::string uuid) {
        auto res = handle_revoke_share(req, uuid);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/share/<string>").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req, std::string uuid) {
        auto res = handle_get_share_metadata(req, uuid);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/share/<string>/download-count").methods(crow::HTTPMethod::Post)
    ([this](const crow::request& req, const std::string& uuid) {
        auto res = handle_count_shared_download(req, uuid);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/share/<string>/download").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req, std::string uuid) {
        auto res = handle_get_shared_file(req, uuid);
        return res;
    });
}

}  // namespace nanika::sharing
