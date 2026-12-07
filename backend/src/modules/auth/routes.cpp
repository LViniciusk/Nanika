#include "routes.hpp"
#include "AuthService.hpp"
#include "infrastructure/database/DatabasePool.hpp"
#include "shared/http/request_utils.hpp"
#include "utils/ClientIp.hpp"
#include "utils.hpp"

#include <algorithm>
#include <exception>
#include <utility>
#include <vector>

bool AuthHttpPolicy::secure_cookie_for_origin(std::string_view configured_origin) {
    return configured_origin.rfind("https://", 0) == 0;
}

namespace nanika::auth {
namespace {

using http::apply_sensitive_response_headers;
constexpr int AUTH_COOKIE_MAX_AGE_SECONDS = 86400;

std::string session_device_label(std::string_view agent) {
    const auto contains = [agent](std::string_view value) { return agent.find(value) != agent.npos; };
    std::string browser;
    if (contains("Edg/") || contains("EdgA/") || contains("EdgiOS/")) browser = "Edge";
    else if (contains("OPR/")) browser = "Opera";
    else if (contains("Firefox/") || contains("FxiOS/")) browser = "Firefox";
    else if (contains("Chrome/") || contains("CriOS/")) browser = "Chrome";
    else if (contains("Safari/")) browser = "Safari";

    std::string_view platform;
    if (contains("Android")) platform = "Android";
    else if (contains("iPhone")) platform = "iPhone";
    else if (contains("iPad")) platform = "iPad";
    else if (contains("Windows")) platform = "Windows";
    else if (contains("CrOS")) platform = "ChromeOS";
    else if (contains("Macintosh")) platform = "macOS";
    else if (contains("Linux")) platform = "Linux";

    if (browser.empty()) return std::string(platform);
    if (!platform.empty()) browser.append(" · ").append(platform);
    return browser;
}

std::string make_auth_cookie(const std::string& token, int max_age, bool secure) {
    std::string cookie = "jwt=" + token + "; HttpOnly; Path=/; Max-Age=" +
        std::to_string(max_age) + "; SameSite=Lax";
    if (secure) cookie += "; Secure";
    return cookie;
}

std::string make_session_cookie(const std::string& token, bool secure) {
    return make_auth_cookie(token, AUTH_COOKIE_MAX_AGE_SECONDS, secure);
}

std::string make_clearing_session_cookie(bool secure) {
    return make_auth_cookie("", 0, secure);
}

crow::response auth_password_capacity_response() {
    crow::response response(503, R"({"error_code":"AUTH_PASSWORD_CAPACITY","error":"Autenticacao ocupada. Tente novamente."})");
    response.set_header("Retry-After", "1");
    return response;
}
}  // namespace

Routes::Routes(DatabasePool& pool, AuthService& auth, bool trust_forwarded, std::string cookie_origin)
    : pool_(&pool), auth_(&auth), trust_forwarded_(trust_forwarded),
      auth_cookie_origin_(cookie_origin.empty()
          ? Utils::get().get_var("CORS_ORIGIN", "http://localhost:3000")
          : std::move(cookie_origin)) {}

std::optional<uint64_t> Routes::authenticate_request(const crow::request& req) const {
    auto auth_header = req.get_header_value("Authorization");
    if (auth_header.empty() || auth_header.rfind("Bearer ", 0) != 0) {
        return std::nullopt;
    }
    std::string token = auth_header.substr(7);
    return auth_->verify_token(token);
}

crow::response Routes::handle_register(const crow::request& req) {
    try {
        auto body = crow::json::load(req.body);
        if (!body) {
            return crow::response(400, R"({"error":"JSON invalido"})");
        }

        if (!body.has("username") || !body.has("email") || !body.has("password")) {
            return crow::response(400, R"({"error":"Campos obrigatorios ausentes"})");
        }

        const std::string client_ip = ClientIp::resolve(req, trust_forwarded_);
        std::string username;
        std::string email;
        std::string password;

        try {
            username = body["username"].s();
            email = body["email"].s();
            password = body["password"].s();
        } catch (const std::runtime_error&) {
            return crow::response(400, R"({"error":"Tipos de dados invalidos no JSON"})");
        }

        auth_->register_user(username, email, password, client_ip);

        // Somente no ambiente de dev (NANIKA_DEV_AUTO_VERIFY): a conta já está
        // verificada, então o frontend pode autenticar direto.
        if (Utils::get().get_var("NANIKA_DEV_AUTO_VERIFY", "") == "true") {
            return crow::response(201, R"({"message":"Usuario criado e verificado","auto_verified":true})");
        }

        return crow::response(201, R"({"message":"Usuario criado. Verifique seu e-mail"})");

    } catch (const pqxx::unique_violation&) {
        return crow::response(409, R"({"error":"Usuário já existe"})");
    } catch (const std::runtime_error& e) {
        std::string msg = e.what();
        if (msg == "AUTH_PASSWORD_CAPACITY") {
            return auth_password_capacity_response();
        }
        if (msg == "USER_ALREADY_EXISTS") {
            return crow::response(409, R"({"error":"Usuário já existe"})");
        }
        if (msg == "INVALID_EMAIL_FORMAT") {
            return crow::response(400, R"({"error":"Formato de e-mail invalido"})");
        }
        if (msg == "DISPOSABLE_EMAIL_LOCAL") {
            return crow::response(400, R"({"error":"E-mail descartavel nao permitido"})");
        }
        if (msg == "EMAIL_VALIDATION_REJECTED") {
            return crow::response(400, R"({"error_code":"EMAIL_VALIDATION_REJECTED","error":"E-mail nao aceito pela validacao"})");
        }
        if (msg == "TOO_MANY_ACCOUNTS_FROM_IP") {
            return crow::response(429, R"({"error":"Muitas contas criadas por esta rede recentemente. Tente novamente amanha."})");
        }
        if (msg == "VERIFICATION_EMAIL_DELIVERY_FAILED") {
            return crow::response(503, R"({"error_code":"VERIFICATION_EMAIL_DELIVERY_FAILED","error":"Não foi possível enviar o e-mail de verificação. Tente novamente."})");
        }
        if (msg == "VERIFICATION_EMAIL_RECOVERY_FAILED") {
            return crow::response(500, R"({"error":"Erro interno"})");
        }
        return crow::response(500, R"({"error":"Erro interno"})");

    } catch (const std::exception& e) {
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_login(const crow::request& req) {
    try {
        auto body = crow::json::load(req.body);
        if (!body) {
            return crow::response(400, R"({"error":"JSON invalido"})");
        }

        std::string username;
        std::string password;

        try {
            username = body["username"].s();
            password = body["password"].s();
        } catch (const std::runtime_error&) {
            return crow::response(400, R"({"error":"Tipos de dados invalidos no JSON"})");
        }
        int user_id = auth_->authenticate_user(username, password);

        std::string token = auth_->generate_token(user_id, session_device_label(req.get_header_value("User-Agent")));
        crow::response res(200, R"({"message":"Login efetuado", "token":")" + token + R"("})");
        res.set_header("Set-Cookie", make_session_cookie(
            token, AuthHttpPolicy::secure_cookie_for_origin(auth_cookie_origin_)));
        apply_sensitive_response_headers(res);
        return res;

    } catch (const std::runtime_error& e) {
        std::string msg = e.what();
        if (msg == "AUTH_PASSWORD_CAPACITY") {
            return auth_password_capacity_response();
        }
        if (msg == "INVALID_CREDENTIALS") {
            return crow::response(401, R"({"error":"Credenciais invalidas"})");
        }
        if (msg == "EMAIL_NOT_VERIFIED") {
            return crow::response(403, R"({"error":"Conta nao verificada. Verifique seu e-mail"})");
        }
        return crow::response(500, R"({"error":"Erro interno"})");

    } catch (const std::exception& e) {
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_logout(const crow::request& req) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) {
        return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    }

    auto auth_header = req.get_header_value("Authorization");
    std::string token = auth_header.substr(7);
    std::string jti = auth_->extract_jti(token);

    try {
        if (!jti.empty()) {
            auth_->logout_local(jti);
        }

        crow::response res(200, R"({"message":"Logout local realizado com sucesso"})");
        res.set_header("Set-Cookie", make_clearing_session_cookie(
            AuthHttpPolicy::secure_cookie_for_origin(auth_cookie_origin_)));
        apply_sensitive_response_headers(res);
        return res;
    } catch (const std::exception&) {
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_logout_global(const crow::request& req) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) {
        return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    }
    uint64_t user_id = *user_id_opt;

    try {
        auto conn = pool_->acquire_connection();
        pqxx::work txn(*conn);
        txn.exec(
            "UPDATE users SET token_version = token_version + 1 WHERE id = $1",
            pqxx::params{user_id}
        );
        txn.exec("DELETE FROM user_sessions WHERE user_id = $1", pqxx::params{user_id});
        txn.commit();
        auth_->invalidate_user_sessions(user_id);

        crow::response res(200, R"({"message":"Logout global realizado com sucesso"})");
        res.set_header("Set-Cookie", make_clearing_session_cookie(
            AuthHttpPolicy::secure_cookie_for_origin(auth_cookie_origin_)));
        apply_sensitive_response_headers(res);
        return res;
    } catch (const std::exception& e) {
        return crow::response(500, R"({"error":"Erro interno ao realizar logout global"})");
    }
}

crow::response Routes::handle_list_sessions(const crow::request& req) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    const uint64_t user_id = *user_id_opt;

    std::string current_jti;
    const auto auth_header = req.get_header_value("Authorization");
    if (auth_header.rfind("Bearer ", 0) == 0) {
        current_jti = auth_->extract_jti(auth_header.substr(7));
    }

    try {
        auto conn = pool_->acquire_connection();
        pqxx::work txn(*conn);
        const auto rows = txn.exec(
            "SELECT session_id, to_char(created_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), device_label "
            "FROM user_sessions WHERE user_id = $1 "
            "ORDER BY created_at DESC, session_id DESC",
            pqxx::params{user_id});
        txn.commit();

        std::vector<crow::json::wvalue> sessions;
        sessions.reserve(rows.size());
        for (const auto& row : rows) {
            crow::json::wvalue item;
            const std::string id = row[0].as<std::string>();
            item["id"] = id;
            item["created_at"] = row[1].is_null() ? "" : row[1].as<std::string>();
            item["current"] = !current_jti.empty() && id == current_jti;
            if (!row[2].is_null()) item["device_label"] = row[2].as<std::string>();
            sessions.push_back(std::move(item));
        }

        crow::json::wvalue body;
        body["sessions"] = std::move(sessions);
        auto response = crow::response(200, body);
        response.set_header("Content-Type", "application/json");
        apply_sensitive_response_headers(response);
        return response;
    } catch (const std::exception&) {
        auto response = crow::response(500, R"({"error":"Erro ao listar sessoes"})");
        response.set_header("Content-Type", "application/json");
        apply_sensitive_response_headers(response);
        return response;
    }
}

crow::response Routes::handle_revoke_session(const crow::request& req, const std::string& session_id) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    const uint64_t user_id = *user_id_opt;

    if (session_id.empty() || session_id.size() > 64) {
        return crow::response(400, R"({"error":"Sessao invalida"})");
    }

    std::string current_jti;
    const auto auth_header = req.get_header_value("Authorization");
    if (auth_header.rfind("Bearer ", 0) == 0) {
        current_jti = auth_->extract_jti(auth_header.substr(7));
    }
    if (!current_jti.empty() && session_id == current_jti) {
        return crow::response(400, R"({"error":"Nao e possivel revogar a sessao atual"})");
    }

    try {
        auto conn = pool_->acquire_connection();
        pqxx::work txn(*conn);
        const auto rows = txn.exec(
            "SELECT 1 FROM user_sessions WHERE session_id = $1 AND user_id = $2",
            pqxx::params{session_id, user_id});
        if (rows.empty()) return crow::response(404, R"({"error":"Sessao nao encontrada"})");
        txn.commit();

        auth_->logout_local(session_id);
        return crow::response(204);
    } catch (const std::exception&) {
        return crow::response(500, R"({"error":"Erro ao revogar sessao"})");
    }
}

crow::response Routes::handle_google_login(const crow::request& req) {
    auto req_json = crow::json::load(req.body);
    if (!req_json) {
        return crow::response(400, R"({"error": "JSON Invalido"})");
    }

    if (!req_json.has("id_token") || req_json["id_token"].t() != crow::json::type::String) {
        return crow::response(400, R"({"error": "id_token obrigatorio e deve ser uma string"})");
    }

    if (!req_json.has("nonce") || req_json["nonce"].t() != crow::json::type::String) {
        return crow::response(400, R"({"error": "nonce obrigatorio e deve ser uma string"})");
    }

    std::string id_token = req_json["id_token"].s();
    std::string nonce = req_json["nonce"].s();

    try {
        int user_id = auth_->handle_google_login(id_token, nonce);
        std::string jwt_token = auth_->generate_token(user_id, session_device_label(req.get_header_value("User-Agent")));
        
        crow::json::wvalue res_body;
        res_body["token"] = jwt_token;
        crow::response res(200, res_body);
        res.set_header("Set-Cookie", make_session_cookie(
            jwt_token, AuthHttpPolicy::secure_cookie_for_origin(auth_cookie_origin_)));
        apply_sensitive_response_headers(res);
        return res;
    } catch (const std::invalid_argument& e) {
        return crow::response(400, R"({"error": "Falha na autenticacao com o provedor."})");
    } catch (const std::runtime_error& e) {
        std::string err_msg = e.what();
        if (err_msg == "GOOGLE_API_UNAVAILABLE") {
            return crow::response(502, R"({"error": "Servico de autenticacao indisponivel no momento."})");
        } else if (err_msg == "ACCOUNT_EXISTS_WITH_DIFFERENT_PROVIDER") {
            return crow::response(409, R"({"error": "Erro interno."})");
        }
        
        std::cerr << "[Google Login Error] Falha interna durante o login." << std::endl;
        return crow::response(500, R"({"error": "Erro interno durante a autenticacao."})");
    }
}

crow::response Routes::handle_refresh(const crow::request& req) {
    try {
        auto cookie_header = req.get_header_value("Cookie");
        std::string token_from_cookie;

        size_t pos = cookie_header.find("jwt=");
        if (pos != std::string::npos) {
            size_t end_pos = cookie_header.find(";", pos);
            if (end_pos == std::string::npos) {
                token_from_cookie = cookie_header.substr(pos + 4);
            } else {
                token_from_cookie = cookie_header.substr(pos + 4, end_pos - pos - 4);
            }
        }

        if (token_from_cookie.empty()) {
            return crow::response(401, R"({"error": "Sessao invalida ou expirada."})");
        }

        const auto refreshed = auth_->refresh_token(token_from_cookie);
        if (!refreshed) {
            return crow::response(401, R"({"error": "Sessao invalida ou expirada."})");
        }

        crow::json::wvalue res_body;
        res_body["token"] = *refreshed;
        crow::response res(200, res_body);
        res.set_header("Set-Cookie", make_session_cookie(
            *refreshed, AuthHttpPolicy::secure_cookie_for_origin(auth_cookie_origin_)));
        apply_sensitive_response_headers(res);
        return res;
    } catch (const std::exception&) {
        return crow::response(500, R"({"error": "Erro interno"})");
    }
}

crow::response Routes::handle_verify_email(const crow::request& req) {
    try {
        char* token_raw = req.url_params.get("token");
        if (token_raw == nullptr || std::string(token_raw).empty()) {
            return crow::response(400, R"({"error":"Token ausente"})");
        }

        auth_->verify_email(token_raw);
        return crow::response(200, R"({"message":"Conta ativada"})");
    } catch (const std::runtime_error& e) {
        std::string msg = e.what();
        if (msg == "INVALID_OR_EXPIRED_TOKEN") {
            return crow::response(400, R"({"error":"Token invalido ou expirado"})");
        }
        return crow::response(500, R"({"error":"Erro interno"})");
    } catch (const std::exception&) {
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

void Routes::register_routes(NanikaCrowApp& app) {
    CROW_ROUTE(app, "/register").methods(crow::HTTPMethod::Post)
    ([this](const crow::request& req) {
        auto res = handle_register(req);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/login").methods(crow::HTTPMethod::Post)
    ([this](const crow::request& req) {
        auto res = handle_login(req);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/logout").methods(crow::HTTPMethod::Post)
    ([this](const crow::request& req) {
        auto res = handle_logout(req);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/logout/global").methods(crow::HTTPMethod::Post)
    ([this](const crow::request& req) {
        auto res = handle_logout_global(req);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/sessions").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req) {
        return handle_list_sessions(req);
    });

    CROW_ROUTE(app, "/sessions/<string>").methods(crow::HTTPMethod::Delete)
    ([this](const crow::request& req, const std::string& session_id) {
        return handle_revoke_session(req, session_id);
    });

    CROW_ROUTE(app, "/api/auth/google").methods(crow::HTTPMethod::Post)
    ([this](const crow::request& req) {
        auto res = handle_google_login(req);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/api/auth/refresh").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req) {
        auto res = handle_refresh(req);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/verify").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req) {
        auto res = handle_verify_email(req);
        res.set_header("Content-Type", "application/json");
        return res;
    });
}

}  // namespace nanika::auth
