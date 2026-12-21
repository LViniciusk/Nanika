#include "routes.hpp"
#include "UsersManager.hpp"
#include "infrastructure/google_drive/GoogleDriveService.hpp"
#include "infrastructure/database/DatabasePool.hpp"
#include "modules/drive/FileManager.hpp"
#include "modules/auth/AuthService.hpp"
#include "utils.hpp"
#include "utils/RandomIds.hpp"

#include <cctype>
#include <cstddef>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <optional>
#include <string>
#include <string_view>
#include <utility>

namespace nanika::users {
namespace {

constexpr std::size_t MAX_PROFILE_IMAGE_BYTES = 5 * 1024 * 1024;
constexpr std::string_view AVATAR_ROUTE_PREFIX = "/backend/users/avatars/";

struct AvatarFormat {
    std::string_view ext;
    std::string_view mime;
};

std::optional<uint64_t> authenticated_user(const http::AuthenticateRequest& authenticate,
                                             const crow::request& request) {
    return authenticate ? authenticate(request) : std::nullopt;
}

std::optional<AvatarFormat> detect_avatar_image(std::string_view data) {
    if (data.size() >= 8 && std::memcmp(data.data(), "\x89PNG\r\n\x1a\n", 8) == 0) {
        return AvatarFormat{"png", "image/png"};
    }
    if (data.size() >= 3 &&
        static_cast<unsigned char>(data[0]) == 0xFF &&
        static_cast<unsigned char>(data[1]) == 0xD8 &&
        static_cast<unsigned char>(data[2]) == 0xFF) {
        return AvatarFormat{"jpg", "image/jpeg"};
    }
    if (data.size() >= 12 &&
        std::memcmp(data.data(), "RIFF", 4) == 0 &&
        std::memcmp(data.data() + 8, "WEBP", 4) == 0) {
        return AvatarFormat{"webp", "image/webp"};
    }
    if (data.size() >= 6 &&
        (std::memcmp(data.data(), "GIF87a", 6) == 0 ||
         std::memcmp(data.data(), "GIF89a", 6) == 0)) {
        return AvatarFormat{"gif", "image/gif"};
    }
    return std::nullopt;
}

std::optional<std::string_view> avatar_mime_for_filename(std::string_view name) {
    if (name.size() < 6 || name[0] != 'u') return std::nullopt;
    const std::size_t underscore = name.find('_');
    if (underscore == std::string_view::npos || underscore == 1) return std::nullopt;
    for (std::size_t i = 1; i < underscore; ++i) {
        if (!std::isdigit(static_cast<unsigned char>(name[i]))) return std::nullopt;
    }
    const std::size_t dot = name.rfind('.');
    if (dot == std::string_view::npos || dot <= underscore + 1) return std::nullopt;
    const std::string_view id_part = name.substr(underscore + 1, dot - underscore - 1);
    if (id_part.size() < 8 || id_part.size() > 64) return std::nullopt;
    for (const char ch : id_part) {
        const unsigned char uch = static_cast<unsigned char>(ch);
        if (!std::isxdigit(uch) && ch != '-') return std::nullopt;
    }
    const std::string_view ext = name.substr(dot + 1);
    if (ext == "png") return "image/png";
    if (ext == "jpg") return "image/jpeg";
    if (ext == "webp") return "image/webp";
    if (ext == "gif") return "image/gif";
    return std::nullopt;
}

std::filesystem::path avatars_directory() {
    std::string storage;
    if (const char* env_storage = std::getenv("NANIKA_STORAGE_PATH"); env_storage && *env_storage) {
        storage = env_storage;
        if (!storage.empty() && storage.back() == '\r') storage.pop_back();
    } else {
        storage = Utils::get().get_var("NANIKA_STORAGE_PATH", "./nanika_storage");
    }
    if (storage.empty()) storage = "./nanika_storage";
    return std::filesystem::path(storage) / "avatars";
}

void remove_local_avatar_if_managed(const std::string& avatar_url) {
    if (avatar_url.size() <= AVATAR_ROUTE_PREFIX.size()) return;
    if (avatar_url.compare(0, AVATAR_ROUTE_PREFIX.size(), AVATAR_ROUTE_PREFIX) != 0) return;
    const std::string_view filename = std::string_view(avatar_url).substr(AVATAR_ROUTE_PREFIX.size());
    if (!avatar_mime_for_filename(filename).has_value()) return;
    std::error_code ec;
    std::filesystem::remove(avatars_directory() / std::string(filename), ec);
}

}  // namespace

Routes::Routes(DatabasePool& pool, AuthService& auth, FileManager* files, GoogleDriveService* google_drive,
               http::AuthenticateRequest authenticate_request, std::function<void()> cleanup)
    : pool_(&pool), auth_(&auth), file_mgr_(files), gdrive_(google_drive),
      authenticate_request_(std::move(authenticate_request)), trigger_gc_cleanup_(std::move(cleanup)) {}

crow::response Routes::handle_update_profile(const crow::request& req) {
    auto user_id_opt = authenticated_user(authenticate_request_, req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    uint64_t user_id = *user_id_opt;

    auto body = crow::json::load(req.body);
    if (!body) return crow::response(400, R"({"error":"JSON invalido"})");

    std::string full_name = body.has("full_name") ? body["full_name"].s() : std::string("");
    std::string avatar_url = body.has("avatar_url") ? body["avatar_url"].s() : std::string("");

    try {
        auto conn = pool_->acquire_connection();
        pqxx::work txn(*conn);
        txn.exec(
            "UPDATE users SET full_name = $1, avatar_url = $2 WHERE id = $3",
            pqxx::params{full_name, avatar_url, user_id}
        );
        txn.commit();

        crow::json::wvalue res;
        res["status"] = "success";
        res["full_name"] = full_name;
        res["avatar_url"] = avatar_url;
        return crow::response(200, res);
    } catch (const std::exception&) {
        return crow::response(500, R"({"error":"Erro ao atualizar perfil"})");
    }
}

crow::response Routes::handle_get_quota(const crow::request& req) {
    auto user_id_opt = authenticated_user(authenticate_request_, req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    uint64_t user_id = *user_id_opt;

    try {
        crow::json::wvalue res = file_mgr_->get_user_quota(user_id);

        uint64_t gd_used = 0;
        uint64_t gd_max = 0;
        if (gdrive_) {
            auto q_pair = gdrive_->get_total_quota(user_id);
            gd_used = q_pair.first;
            gd_max = q_pair.second;
        }
        res["gdrive_used_bytes"] = gd_used;
        res["gdrive_max_bytes"] = gd_max;

        return crow::response(200, res);
    } catch (const std::exception&) {
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_get_trash_retention(const crow::request& req) {
    auto user_id_opt = authenticated_user(authenticate_request_, req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    try {
        auto conn = pool_->acquire_connection();
        pqxx::work txn(*conn);
        const auto rows = txn.exec(
            "SELECT trash_retention_days FROM users WHERE id = $1",
            pqxx::params{*user_id_opt});
        txn.commit();
        if (rows.empty()) return crow::response(404, R"({"error":"Usuario nao encontrado"})");
        crow::json::wvalue body;
        body["days"] = rows[0][0].as<int>();
        return crow::response(200, body);
    } catch (const std::exception&) {
        return crow::response(500, R"({"error":"Erro ao carregar retencao da lixeira"})");
    }
}

crow::response Routes::handle_set_trash_retention(const crow::request& req) {
    auto user_id_opt = authenticated_user(authenticate_request_, req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    auto body = crow::json::load(req.body);
    if (!body || !body.has("days") || body["days"].t() != crow::json::type::Number) {
        return crow::response(400, R"({"error":"Retencao invalida"})");
    }
    const auto number_type = body["days"].nt();
    if (number_type != crow::json::num_type::Signed_integer &&
        number_type != crow::json::num_type::Unsigned_integer) {
        return crow::response(400, R"({"error":"Retencao invalida"})");
    }
    const int days = body["days"].i();
    if (days != 7 && days != 30 && days != 90) {
        return crow::response(400, R"({"error":"Use 7, 30 ou 90 dias"})");
    }
    try {
        auto conn = pool_->acquire_connection();
        pqxx::work txn(*conn);
        txn.exec(
            "UPDATE users SET trash_retention_days = $1 WHERE id = $2",
            pqxx::params{days, *user_id_opt});
        txn.commit();
        crow::json::wvalue response_body;
        response_body["days"] = days;
        return crow::response(200, response_body);
    } catch (const std::exception&) {
        return crow::response(500, R"({"error":"Erro ao salvar retencao da lixeira"})");
    }
}

crow::response Routes::handle_delete_user(const crow::request& req) {
    auto user_id_opt = authenticated_user(authenticate_request_, req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    uint64_t user_id = *user_id_opt;

    try {
        std::string previous_avatar;
        {
            auto conn = pool_->acquire_connection();
            pqxx::work txn(*conn);
            const auto rows = txn.exec("SELECT avatar_url FROM users WHERE id = $1", pqxx::params{user_id});
            txn.commit();
            if (!rows.empty() && !rows[0][0].is_null()) {
                previous_avatar = rows[0][0].as<std::string>();
            }
        }
        UsersManager users_mgr(*pool_);
        users_mgr.delete_user(user_id);
        auth_->invalidate_user_sessions(user_id);
        remove_local_avatar_if_managed(previous_avatar);
        if (trigger_gc_cleanup_) trigger_gc_cleanup_();
        return crow::response(200, R"({"message":"Conta encerrada com sucesso"})");
    } catch (const std::exception&) {
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_update_profile_pic(const crow::request& req) {
    try {
        auto user_id_opt = authenticated_user(authenticate_request_, req);
        if (!user_id_opt) {
            return crow::response(401, R"({"error":"Token ausente ou invalido"})");
        }
        uint64_t user_id = *user_id_opt;

        std::string content_type = req.get_header_value("Content-Type");
        if (content_type.find("multipart/form-data") == std::string::npos) {
            return crow::response(400, R"({"error":"Apenas multipart/form-data eh suportado"})");
        }

        crow::multipart::message msg(req);
        std::string image_data;
        bool found_image = false;

        for (const auto& part : msg.parts) {
            auto it = part.headers.find("Content-Disposition");
            if (it == part.headers.end()) {
                it = part.headers.find("content-disposition");
            }

            if (it != part.headers.end()) {
                auto name_it = it->second.params.find("name");
                if (name_it != it->second.params.end() && name_it->second == "image") {
                    image_data = part.body;
                    found_image = true;
                    break;
                }
            }
        }

        if (!found_image || image_data.empty()) {
            return crow::response(400, R"({"error":"Arquivo de imagem nao encontrado"})");
        }

        if (image_data.size() > MAX_PROFILE_IMAGE_BYTES) {
            return crow::response(413, R"({"error":"Imagem excede o limite de 5 MiB"})");
        }

        const auto format = detect_avatar_image(image_data);
        if (!format.has_value()) {
            return crow::response(400, R"({"error":"Formato de imagem nao suportado"})");
        }

        const std::string filename =
            "u" + std::to_string(user_id) + "_" + UuidUtils::generate_uuid_v4() + "." + std::string(format->ext);
        const std::filesystem::path dir = avatars_directory();
        const std::filesystem::path tmp_path = dir / (".tmp_" + filename);
        const std::filesystem::path final_path = dir / filename;

        std::error_code ec;
        std::filesystem::create_directories(dir, ec);
        if (ec) {
            return crow::response(500, R"({"error":"Erro ao preparar diretorio de avatar"})");
        }

        {
            std::ofstream out(tmp_path, std::ios::binary | std::ios::trunc);
            if (!out.is_open()) {
                return crow::response(500, R"({"error":"Erro ao gravar arquivo de avatar"})");
            }
            out.write(image_data.data(), static_cast<std::streamsize>(image_data.size()));
            out.flush();
            if (!out.good()) {
                out.close();
                std::filesystem::remove(tmp_path, ec);
                return crow::response(500, R"({"error":"Erro ao gravar arquivo de avatar"})");
            }
        }

        std::filesystem::rename(tmp_path, final_path, ec);
        if (ec) {
            std::filesystem::remove(tmp_path, ec);
            return crow::response(500, R"({"error":"Erro ao finalizar arquivo de avatar"})");
        }

        const std::string avatar_url = std::string(AVATAR_ROUTE_PREFIX) + filename;
        std::string previous_avatar;
        try {
            auto conn = pool_->acquire_connection();
            pqxx::work txn(*conn);
            const auto existing = txn.exec("SELECT avatar_url FROM users WHERE id = $1", pqxx::params{user_id});
            if (!existing.empty() && !existing[0][0].is_null()) {
                previous_avatar = existing[0][0].as<std::string>();
            }
            txn.exec("UPDATE users SET avatar_url = $1 WHERE id = $2", pqxx::params{avatar_url, user_id});
            txn.commit();
        } catch (const std::exception&) {
            std::filesystem::remove(final_path, ec);
            return crow::response(500, R"({"error":"Erro ao salvar a url da imagem"})");
        }

        remove_local_avatar_if_managed(previous_avatar);

        crow::json::wvalue res;
        res["status"] = "success";
        res["avatar_url"] = avatar_url;
        return crow::response(200, res);
    } catch (const std::exception&) {
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_get_avatar(const std::string& filename) {
    const auto mime = avatar_mime_for_filename(filename);
    if (!mime.has_value()) {
        return crow::response(400, R"({"error":"Nome de avatar invalido"})");
    }

    const std::filesystem::path file_path = avatars_directory() / filename;
    std::error_code ec;
    if (!std::filesystem::is_regular_file(file_path, ec)) {
        return crow::response(404, R"({"error":"Avatar nao encontrado"})");
    }

    std::ifstream in(file_path, std::ios::binary | std::ios::ate);
    if (!in.is_open()) {
        return crow::response(500, R"({"error":"Erro ao ler avatar"})");
    }
    const auto end_pos = in.tellg();
    if (end_pos < 0 || static_cast<std::size_t>(end_pos) > MAX_PROFILE_IMAGE_BYTES) {
        return crow::response(500, R"({"error":"Erro ao ler avatar"})");
    }
    std::string content(static_cast<std::size_t>(end_pos), '\0');
    in.seekg(0, std::ios::beg);
    if (!content.empty() && !in.read(content.data(), static_cast<std::streamsize>(content.size()))) {
        return crow::response(500, R"({"error":"Erro ao ler avatar"})");
    }

    crow::response res(200, std::move(content));
    res.set_header("Content-Type", std::string(*mime));
    res.set_header("X-Content-Type-Options", "nosniff");
    res.set_header("Content-Security-Policy", "default-src 'none'; sandbox");
    res.set_header("Cache-Control", "public, max-age=31536000, immutable");
    return res;
}

void Routes::register_routes(NanikaCrowApp& app) {
    CROW_ROUTE(app, "/users/me/trash-retention").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req) {
        auto res = handle_get_trash_retention(req);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/users/me/trash-retention").methods(crow::HTTPMethod::Put)
    ([this](const crow::request& req) {
        auto res = handle_set_trash_retention(req);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/users/me/quota").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req) {
        auto res = handle_get_quota(req);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/users/me").methods(crow::HTTPMethod::Delete)
    ([this](const crow::request& req) {
        auto res = handle_delete_user(req);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/users/me/profile-pic").methods(crow::HTTPMethod::Post)
    ([this](const crow::request& req) {
        auto res = handle_update_profile_pic(req);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/users/avatars/<string>").methods(crow::HTTPMethod::Get)
    ([this](const std::string& filename) {
        return handle_get_avatar(filename);
    });

    CROW_ROUTE(app, "/users/me/profile").methods(crow::HTTPMethod::Put)
    ([this](const crow::request& req) {
        auto res = handle_update_profile(req);
        res.set_header("Content-Type", "application/json");
        return res;
    });
}

}  // namespace nanika::users
