#pragma once

#include "app/CrowApp.hpp"

#include <cstdint>
#include <optional>
#include <string>
#include <string_view>

class AuthService;
class DatabasePool;

namespace AuthHttpPolicy {
bool secure_cookie_for_origin(std::string_view configured_origin);
}

namespace nanika::auth {

class Routes {
public:
    Routes() = default;
    Routes(DatabasePool& pool, AuthService& auth, bool trust_forwarded,
           std::string cookie_origin);

    void register_routes(NanikaCrowApp& app);
    std::optional<uint64_t> authenticate_request(const crow::request& req) const;

    crow::response handle_register(const crow::request& req);
    crow::response handle_login(const crow::request& req);
    crow::response handle_logout(const crow::request& req);
    crow::response handle_logout_global(const crow::request& req);
    crow::response handle_list_sessions(const crow::request& req);
    crow::response handle_revoke_session(const crow::request& req, const std::string& session_id);
    crow::response handle_google_login(const crow::request& req);
    crow::response handle_refresh(const crow::request& req);
    crow::response handle_verify_email(const crow::request& req);

private:
    DatabasePool* pool_ = nullptr;
    AuthService* auth_ = nullptr;
    bool trust_forwarded_ = false;
    std::string auth_cookie_origin_;
};

}  // namespace nanika::auth
