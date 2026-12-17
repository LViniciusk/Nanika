#include "KasumiVaultService.hpp"
#include "infrastructure/database/DatabasePool.hpp"
#include "observability/Telemetry.hpp"

#include <jwt-cpp/jwt.h>
#include <nlohmann/json.hpp>
#include <pqxx/pqxx>

#include <algorithm>
#include <cctype>
#include <cstdio>
#include <fstream>
#include <iostream>
#include <sstream>
#include <stdexcept>

namespace {

constexpr const char* GOOGLE_FOLDER_MIME = "application/vnd.google-apps.folder";
constexpr auto TOKEN_REFRESH_MARGIN = std::chrono::seconds(300);
constexpr auto PATH_CACHE_TTL = std::chrono::seconds(1800);
constexpr size_t PATH_CACHE_MAX_ENTRIES = 65536;
constexpr size_t MAX_RELATIVE_PATH_DEPTH = 16;
constexpr size_t MAX_COMPONENT_LEN = 256;
constexpr auto OBJECT_CACHE_TTL = std::chrono::seconds(60);
constexpr size_t OBJECT_CACHE_BYTES = 64 * 1024 * 1024;
constexpr size_t OBJECT_CACHE_MAX_BODY_BYTES = 8 * 1024 * 1024;
constexpr size_t OBJECT_CACHE_MAX_ENTRIES = 256;
constexpr size_t OBJECT_MAX_SHARED_FETCHES = 32;
// One Kasumi header, one block prefix and tag, and up to 1 MiB of ciphertext.
constexpr size_t OBJECT_PREFIX_MAX_BYTES = 57 + 5 + 16 + 1024 * 1024;

bool is_safe_drive_id(std::string_view value) {
    if (value.size() < 10 || value.size() > 256) return false;
    return std::all_of(value.begin(), value.end(), [](unsigned char ch) {
        return std::isalnum(ch) || ch == '_' || ch == '-';
    });
}

std::string trim_copy(std::string_view input) {
    size_t start = 0;
    while (start < input.size() && std::isspace(static_cast<unsigned char>(input[start]))) {
        ++start;
    }
    size_t end = input.size();
    while (end > start && std::isspace(static_cast<unsigned char>(input[end - 1]))) {
        --end;
    }
    return std::string(input.substr(start, end - start));
}

std::string url_encode(std::string_view value) {
    static constexpr char hex[] = "0123456789ABCDEF";
    std::string encoded;
    encoded.reserve(value.size() * 2);
    for (unsigned char ch : value) {
        if (std::isalnum(ch) || ch == '-' || ch == '_' || ch == '.' || ch == '~') {
            encoded.push_back(static_cast<char>(ch));
        } else {
            encoded.push_back('%');
            encoded.push_back(hex[ch >> 4]);
            encoded.push_back(hex[ch & 0x0f]);
        }
    }
    return encoded;
}

std::string escape_drive_query_literal(std::string_view literal) {
    std::string out;
    out.reserve(literal.size() + 4);
    for (char ch : literal) {
        if (ch == '\\' || ch == '\'') {
            out.push_back('\\');
        }
        out.push_back(ch);
    }
    return out;
}

std::string join_cache_key(const std::string& root_id, const std::vector<std::string>& segments) {
    std::string key = root_id;
    for (const auto& seg : segments) {
        key.push_back('/');
        key.append(seg);
    }
    return key;
}

} // namespace

KasumiVaultService::KasumiVaultService(DatabasePool& pool, std::string sa_key_file)
    : pool_(pool) {
    if (sa_key_file.empty()) {
        return;
    }

    try {
        std::ifstream file(sa_key_file, std::ios::binary);
        if (!file.is_open()) {
            std::cerr << "[KasumiVault] Could not open Service Account key file: "
                      << sa_key_file << "\n";
            return;
        }

        const auto json = nlohmann::json::parse(file);
        if (!json.is_object() ||
            json.value("type", "") != "service_account" ||
            !json.contains("client_email") || !json["client_email"].is_string() ||
            !json.contains("private_key") || !json["private_key"].is_string()) {
            std::cerr << "[KasumiVault] Invalid Service Account JSON structure.\n";
            return;
        }

        client_email_ = json["client_email"].get<std::string>();
        private_key_pem_ = json["private_key"].get<std::string>();
        if (json.contains("private_key_id") && json["private_key_id"].is_string()) {
            private_key_id_ = json["private_key_id"].get<std::string>();
        }
        if (json.contains("token_uri") && json["token_uri"].is_string()) {
            const std::string uri = json["token_uri"].get<std::string>();
            if (uri.rfind("https://", 0) == 0) {
                token_uri_ = uri;
            }
        }

        if (client_email_.empty() || private_key_pem_.empty()) {
            std::cerr << "[KasumiVault] Missing client_email or private_key in SA JSON.\n";
            return;
        }

        configured_ = true;
    } catch (const std::exception& err) {
        std::cerr << "[KasumiVault] Failed to parse Service Account JSON: "
                  << err.what() << "\n";
        configured_ = false;
        client_email_.clear();
        private_key_pem_.clear();
    }
}

std::optional<std::string> KasumiVaultService::extract_folder_id(std::string_view input) {
    std::string trimmed = trim_copy(input);
    if (trimmed.empty()) return std::nullopt;

    if (is_safe_drive_id(trimmed)) {
        return trimmed;
    }

    const size_t folders_pos = trimmed.find("/folders/");
    if (folders_pos != std::string::npos) {
        if (trimmed.rfind("https://drive.google.com/", 0) != 0) {
            return std::nullopt;
        }
        std::string_view rest(trimmed);
        rest.remove_prefix(folders_pos + 9);
        const size_t stop = rest.find_first_of("?/#");
        if (stop != std::string_view::npos) {
            rest = rest.substr(0, stop);
        }
        if (is_safe_drive_id(rest)) {
            return std::string(rest);
        }
    }
    return std::nullopt;
}

std::optional<std::vector<std::string>> KasumiVaultService::parse_relative_path(
    std::string_view path,
    bool allow_empty) {
    if (path.empty()) {
        if (allow_empty) return std::vector<std::string>{};
        return std::nullopt;
    }

    if (path.front() == '/') return std::nullopt;
    for (unsigned char ch : path) {
        if (ch < 32 || ch == 127 || ch == '\\') {
            return std::nullopt;
        }
    }

    // Trim trailing slash only when allow_empty (prefixes like "ab12cd34/heads/")
    if (allow_empty && path.back() == '/') {
        path.remove_suffix(1);
        if (path.empty()) return std::vector<std::string>{};
    } else if (!allow_empty && path.back() == '/') {
        return std::nullopt;
    }

    std::vector<std::string> segments;
    size_t start = 0;
    while (start <= path.size()) {
        const size_t slash = path.find('/', start);
        const std::string_view seg = slash == std::string_view::npos
            ? path.substr(start)
            : path.substr(start, slash - start);

        if (seg.empty() || seg == "." || seg == ".." || seg.size() > MAX_COMPONENT_LEN) {
            return std::nullopt;
        }
        segments.emplace_back(seg);
        if (segments.size() > MAX_RELATIVE_PATH_DEPTH) {
            return std::nullopt;
        }
        if (slash == std::string_view::npos) break;
        start = slash + 1;
    }

    return segments;
}

cpr::Response KasumiVaultService::make_post_request(const std::string& url,
                                                     const cpr::Payload& payload) const {
    return cpr::Post(
        cpr::Url{url},
        payload,
        cpr::Timeout{15000}
    );
}

cpr::Response KasumiVaultService::make_get_request(const std::string& url,
                                                    const cpr::Header& headers,
                                                    int timeout_ms,
                                                    std::size_t max_body_bytes) const {
    thread_local cpr::Session full_session;
    thread_local cpr::Session bounded_session;
    auto& session = max_body_bytes == 0 ? full_session : bounded_session;
    session.SetUrl(cpr::Url{url});
    session.SetHeader(headers);
    session.SetTimeout(cpr::Timeout{timeout_ms});
    if (max_body_bytes == 0) return session.Get();

    std::string body;
    session.SetWriteCallback(cpr::WriteCallback{[&](std::string_view bytes, intptr_t) {
        if (bytes.size() > max_body_bytes - body.size()) return false;
        body.append(bytes);
        return true;
    }});
    auto response = session.Get();
    session.SetWriteCallback(cpr::WriteCallback{});
    response.text = std::move(body);
    return response;
}

std::string KasumiVaultService::get_access_token() {
    if (!configured_) {
        throw std::runtime_error("KASUMI_SA_NOT_CONFIGURED");
    }

    const auto now = std::chrono::steady_clock::now();
    {
        std::lock_guard<std::mutex> lock(token_mutex_);
        if (!cached_access_token_.empty() && now + TOKEN_REFRESH_MARGIN < token_expires_at_) {
            return cached_access_token_;
        }
    }

    const auto sys_now = std::chrono::system_clock::now();
    const auto sys_exp = sys_now + std::chrono::seconds(3600);

    auto builder = jwt::create()
        .set_type("JWT")
        .set_issuer(client_email_)
        .set_audience(token_uri_)
        .set_issued_at(sys_now)
        .set_expires_at(sys_exp)
        .set_payload_claim(
            "scope",
            jwt::claim(std::string("https://www.googleapis.com/auth/drive.readonly")));

    if (!private_key_id_.empty()) {
        builder.set_key_id(private_key_id_);
    }

    const std::string assertion = builder.sign(
        jwt::algorithm::rs256("", private_key_pem_, "", ""));

    const cpr::Response res = make_post_request(
        token_uri_,
        cpr::Payload{
            {"grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer"},
            {"assertion", assertion},
        });

    if (res.status_code != 200) {
        throw std::runtime_error("KASUMI_SA_TOKEN_EXCHANGE_FAILED");
    }

    const auto body = nlohmann::json::parse(res.text, nullptr, false);
    if (body.is_discarded() || !body.contains("access_token") || !body["access_token"].is_string()) {
        throw std::runtime_error("KASUMI_SA_TOKEN_EXCHANGE_FAILED");
    }

    const std::string token = body["access_token"].get<std::string>();
    const int expires_in = body.value("expires_in", 3600);
    const auto valid_secs = std::clamp(expires_in, 60, 7200);

    {
        std::lock_guard<std::mutex> lock(token_mutex_);
        cached_access_token_ = token;
        token_expires_at_ = std::chrono::steady_clock::now() + std::chrono::seconds(valid_secs);
    }

    return token;
}

namespace {

std::string sanitize_icon_color(const std::string& raw) {
    size_t start = 0;
    size_t end = raw.size();
    while (start < end && std::isspace(static_cast<unsigned char>(raw[start]))) ++start;
    while (end > start && std::isspace(static_cast<unsigned char>(raw[end - 1]))) --end;
    const std::string trimmed = raw.substr(start, end - start);
    if (trimmed.empty() || trimmed.size() > 64) return {};
    for (const char c : trimmed) {
        const unsigned char b = static_cast<unsigned char>(c);
        const bool ok = (b >= 'a' && b <= 'z') || (b >= '0' && b <= '9') || b == '-' || b == ':';
        if (!ok) return {};
    }
    return trimmed;
}

}  // namespace

std::vector<KasumiVaultRecord> KasumiVaultService::list_vaults(uint64_t user_id) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    const auto rows = txn.exec(
        "SELECT id, name, root_folder_id, created_at::text, COALESCE(icon_color, '') "
        "FROM kasumi_vaults WHERE user_id = $1 ORDER BY id ASC",
        pqxx::params{user_id});
    txn.commit();

    std::vector<KasumiVaultRecord> result;
    result.reserve(rows.size());
    for (const auto& row : rows) {
        result.push_back(KasumiVaultRecord{
            row[0].as<uint64_t>(),
            row[1].as<std::string>(),
            row[2].as<std::string>(),
            row[3].as<std::string>(),
            row[4].as<std::string>(),
        });
    }
    return result;
}

KasumiVaultRecord KasumiVaultService::link_vault(uint64_t user_id,
                                                 const std::string& name,
                                                 const std::string& folder_id_or_url,
                                                 const std::string& icon_color) {
    if (!configured_) {
        throw std::runtime_error("KASUMI_SA_NOT_CONFIGURED");
    }

    const auto folder_id_opt = extract_folder_id(folder_id_or_url);
    if (!folder_id_opt.has_value()) {
        throw std::runtime_error("INVALID_FOLDER_ID");
    }
    const std::string& root_folder_id = *folder_id_opt;

    const std::string access_token = get_access_token();
    const std::string meta_url =
        "https://www.googleapis.com/drive/v3/files/" + url_encode(root_folder_id) +
        "?fields=id,name,mimeType,trashed&supportsAllDrives=true";

    const cpr::Response meta_res = make_get_request(
        meta_url,
        cpr::Header{{"Authorization", "Bearer " + access_token}},
        15000);

    if (meta_res.status_code == 404 || meta_res.status_code == 403) {
        throw std::runtime_error("FOLDER_NOT_ACCESSIBLE");
    }
    if (meta_res.status_code != 200) {
        throw std::runtime_error("GOOGLE_DRIVE_ERROR");
    }

    const auto meta_json = nlohmann::json::parse(meta_res.text, nullptr, false);
    if (meta_json.is_discarded() ||
        meta_json.value("trashed", false) ||
        meta_json.value("mimeType", "") != GOOGLE_FOLDER_MIME) {
        throw std::runtime_error("NOT_A_FOLDER");
    }

    std::string effective_name = trim_copy(name);
    if (effective_name.empty()) {
        effective_name = trim_copy(meta_json.value("name", "Kasumi Vault"));
    }
    if (effective_name.empty()) {
        effective_name = "Kasumi Vault";
    }
    if (effective_name.size() > 120) {
        effective_name.resize(120);
    }

    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    const auto dup = txn.exec(
        "SELECT id FROM kasumi_vaults WHERE user_id = $1 AND root_folder_id = $2",
        pqxx::params{user_id, root_folder_id});
    if (!dup.empty()) {
        throw std::runtime_error("VAULT_ALREADY_LINKED");
    }

    const std::string safe_color = sanitize_icon_color(icon_color);
    const std::optional<std::string> color_param =
        safe_color.empty() ? std::nullopt : std::optional<std::string>(safe_color);

    const auto inserted = txn.exec(
        "INSERT INTO kasumi_vaults (user_id, name, root_folder_id, icon_color) "
        "VALUES ($1, $2, $3, $4) RETURNING id, name, root_folder_id, created_at::text, COALESCE(icon_color, '')",
        pqxx::params{user_id, effective_name, root_folder_id, color_param});
    txn.commit();

    return KasumiVaultRecord{
        inserted[0][0].as<uint64_t>(),
        inserted[0][1].as<std::string>(),
        inserted[0][2].as<std::string>(),
        inserted[0][3].as<std::string>(),
        inserted[0][4].as<std::string>(),
    };
}

bool KasumiVaultService::delete_vault(uint64_t user_id, uint64_t vault_id) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    const auto res = txn.exec(
        "DELETE FROM kasumi_vaults WHERE id = $1 AND user_id = $2 RETURNING id",
        pqxx::params{vault_id, user_id});
    txn.commit();
    return !res.empty();
}

std::string KasumiVaultService::get_vault_root_folder_id(uint64_t user_id, uint64_t vault_id) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    const auto rows = txn.exec(
        "SELECT root_folder_id FROM kasumi_vaults WHERE id = $1 AND user_id = $2",
        pqxx::params{vault_id, user_id});
    txn.commit();
    if (rows.empty()) {
        throw std::runtime_error("VAULT_NOT_FOUND");
    }
    return rows[0][0].as<std::string>();
}

std::optional<KasumiVaultService::PathCacheEntry> KasumiVaultService::get_cached_path(
    const std::string& cache_key) {
    const auto now = std::chrono::steady_clock::now();
    std::lock_guard<std::mutex> lock(path_cache_mutex_);
    const auto it = path_cache_.find(cache_key);
    if (it == path_cache_.end()) return std::nullopt;
    if (it->second.expires_at <= now) {
        path_cache_.erase(it);
        return std::nullopt;
    }
    return it->second;
}

void KasumiVaultService::put_cached_path(const std::string& cache_key, const PathCacheEntry& entry) {
    std::lock_guard<std::mutex> lock(path_cache_mutex_);
    if (path_cache_.size() >= PATH_CACHE_MAX_ENTRIES) {
        const auto now = std::chrono::steady_clock::now();
        for (auto it = path_cache_.begin(); it != path_cache_.end();) {
            if (it->second.expires_at <= now) it = path_cache_.erase(it);
            else ++it;
        }
        if (path_cache_.size() >= PATH_CACHE_MAX_ENTRIES) {
            path_cache_.clear();
        }
    }
    path_cache_[cache_key] = entry;
}

void KasumiVaultService::warm_folder_cache(const std::string& root_folder_id,
                                             const std::string& folder_id,
                                             const std::vector<std::string>& folder_segments,
                                             const std::string& access_token) {
    const auto key = join_cache_key(root_folder_id, folder_segments);
    std::shared_future<void> pending;
    std::promise<void> producer;
    {
        std::lock_guard<std::mutex> lock(folder_warm_mutex_);
        const auto it = warmed_folders_.find(key);
        if (it != warmed_folders_.end() && it->second > std::chrono::steady_clock::now()) return;
        auto flight = warming_folders_.emplace(key, producer.get_future().share());
        if (!flight.second) pending = flight.first->second;
    }
    if (pending.valid()) { pending.get(); return; }
    try {
        if (fetch_folder_paths(root_folder_id, folder_id, folder_segments, access_token))
            remember_warm_folder(key);
        std::lock_guard<std::mutex> lock(folder_warm_mutex_);
        producer.set_value();
        warming_folders_.erase(key);
    } catch (...) {
        std::lock_guard<std::mutex> lock(folder_warm_mutex_);
        producer.set_exception(std::current_exception());
        warming_folders_.erase(key);
        throw;
    }
}

void KasumiVaultService::remember_warm_folder(const std::string& key) {
    std::lock_guard<std::mutex> lock(folder_warm_mutex_);
    const auto now = std::chrono::steady_clock::now();
    if (now >= next_warm_prune_ || warmed_folders_.size() >= PATH_CACHE_MAX_ENTRIES) {
        for (auto it = warmed_folders_.begin(); it != warmed_folders_.end();)
            it = it->second <= now ? warmed_folders_.erase(it) : std::next(it);
        if (warmed_folders_.size() >= PATH_CACHE_MAX_ENTRIES) warmed_folders_.clear();
        next_warm_prune_ = now + std::chrono::minutes(1);
    }
    warmed_folders_[key] = now + PATH_CACHE_TTL;
}

bool KasumiVaultService::fetch_folder_paths(const std::string& root_folder_id,
                                             const std::string& folder_id,
                                             const std::vector<std::string>& folder_segments,
                                             const std::string& access_token) {
    const std::string base_query =
        "'" + escape_drive_query_literal(folder_id) + "' in parents and trashed = false";
    std::string page_token;
    const auto expires_at = std::chrono::steady_clock::now() + PATH_CACHE_TTL;

    for (int page = 0; page < 3; ++page) {
        std::string url =
            "https://www.googleapis.com/drive/v3/files?q=" + url_encode(base_query) +
            "&fields=nextPageToken,files(id,name,mimeType)&pageSize=1000"
            "&supportsAllDrives=true&includeItemsFromAllDrives=true";
        if (!page_token.empty()) {
            url += "&pageToken=" + url_encode(page_token);
        }

        const cpr::Response res = make_get_request(
            url,
            cpr::Header{{"Authorization", "Bearer " + access_token}},
            30000);
        if (res.status_code != 200) {
            return false;
        }

        const auto json = nlohmann::json::parse(res.text, nullptr, false);
        if (json.is_discarded() || !json.contains("files") || !json["files"].is_array()) {
            return false;
        }

        for (const auto& item : json["files"]) {
            const std::string id = item.value("id", "");
            const std::string item_name = item.value("name", "");
            if (id.empty() || item_name.empty()) continue;

            std::vector<std::string> child_segments = folder_segments;
            child_segments.push_back(item_name);
            put_cached_path(
                join_cache_key(root_folder_id, child_segments),
                PathCacheEntry{
                    id,
                    item.value("mimeType", "") == GOOGLE_FOLDER_MIME,
                    expires_at,
                });
        }

        if (!json.contains("nextPageToken") || !json["nextPageToken"].is_string()) {
            break;
        }
        page_token = json["nextPageToken"].get<std::string>();
        if (page_token.empty()) break;
    }

    return true;
}

KasumiVaultService::PathCacheEntry KasumiVaultService::resolve_path_entry(
    const std::string& root_folder_id,
    const std::vector<std::string>& segments,
    const std::string& access_token) {
    if (segments.empty()) {
        return PathCacheEntry{
            root_folder_id,
            true,
            std::chrono::steady_clock::now() + PATH_CACHE_TTL,
        };
    }

    // Walk backward from the deepest prefix present in cache
    std::string current_parent_id = root_folder_id;
    bool current_is_folder = true;
    size_t start_index = 0;

    for (size_t prefix_len = segments.size(); prefix_len > 0; --prefix_len) {
        std::vector<std::string> sub(segments.begin(), segments.begin() + prefix_len);
        const auto cached = get_cached_path(join_cache_key(root_folder_id, sub));
        if (cached.has_value()) {
            current_parent_id = cached->file_id;
            current_is_folder = cached->is_folder;
            start_index = prefix_len;
            break;
        }
    }

    if (start_index == segments.size()) {
        return PathCacheEntry{
            current_parent_id,
            current_is_folder,
            std::chrono::steady_clock::now() + PATH_CACHE_TTL,
        };
    }

    if (!current_is_folder) {
        throw std::runtime_error("OBJECT_NOT_FOUND");
    }

    std::vector<std::string> built(segments.begin(), segments.begin() + start_index);
    for (size_t i = start_index; i < segments.size(); ++i) {
        const std::string& seg = segments[i];
        if (i + 1 == segments.size()) {
            warm_folder_cache(root_folder_id, current_parent_id, built, access_token);
            std::vector<std::string> target_segments = built;
            target_segments.push_back(seg);
            const auto warmed = get_cached_path(join_cache_key(root_folder_id, target_segments));
            if (warmed.has_value()) {
                return *warmed;
            }
        }

        const std::string query =
            "'" + escape_drive_query_literal(current_parent_id) + "' in parents and name = '" +
            escape_drive_query_literal(seg) + "' and trashed = false";
        const std::string url =
            "https://www.googleapis.com/drive/v3/files?q=" + url_encode(query) +
            "&fields=files(id,name,mimeType)&pageSize=2&supportsAllDrives=true&includeItemsFromAllDrives=true";

        const cpr::Response res = make_get_request(
            url,
            cpr::Header{{"Authorization", "Bearer " + access_token}},
            15000);

        if (res.status_code != 200) {
            throw std::runtime_error("GOOGLE_DRIVE_ERROR");
        }

        const auto json = nlohmann::json::parse(res.text, nullptr, false);
        if (json.is_discarded() || !json.contains("files") || !json["files"].is_array() ||
            json["files"].empty()) {
            throw std::runtime_error("OBJECT_NOT_FOUND");
        }

        const auto& first = json["files"][0];
        current_parent_id = first.value("id", "");
        if (current_parent_id.empty()) {
            throw std::runtime_error("OBJECT_NOT_FOUND");
        }
        current_is_folder = (first.value("mimeType", "") == GOOGLE_FOLDER_MIME);

        built.push_back(seg);
        put_cached_path(
            join_cache_key(root_folder_id, built),
            PathCacheEntry{
                current_parent_id,
                current_is_folder,
                std::chrono::steady_clock::now() + PATH_CACHE_TTL,
            });

        if (i + 1 < segments.size() && !current_is_folder) {
            throw std::runtime_error("OBJECT_NOT_FOUND");
        }
    }

    return PathCacheEntry{
        current_parent_id,
        current_is_folder,
        std::chrono::steady_clock::now() + PATH_CACHE_TTL,
    };
}

std::vector<KasumiObjectEntry> KasumiVaultService::list_prefix(uint64_t user_id,
                                                               uint64_t vault_id,
                                                               const std::string& prefix) {
    if (!configured_) {
        throw std::runtime_error("KASUMI_SA_NOT_CONFIGURED");
    }

    const auto segments_opt = parse_relative_path(prefix, true);
    if (!segments_opt.has_value()) {
        throw std::runtime_error("INVALID_PATH");
    }

    const std::string root_folder_id = get_vault_root_folder_id(user_id, vault_id);
    const std::string access_token = get_access_token();
    const PathCacheEntry target = resolve_path_entry(root_folder_id, *segments_opt, access_token);

    if (!target.is_folder) {
        throw std::runtime_error("INVALID_PATH");
    }

    std::string normalized_prefix;
    for (const auto& seg : *segments_opt) {
        if (!normalized_prefix.empty()) normalized_prefix.push_back('/');
        normalized_prefix.append(seg);
    }

    std::vector<KasumiObjectEntry> entries;
    std::string page_token;
    const std::string base_query =
        "'" + escape_drive_query_literal(target.file_id) + "' in parents and trashed = false";

    for (int page = 0; page < 100; ++page) {
        std::string url =
            "https://www.googleapis.com/drive/v3/files?q=" + url_encode(base_query) +
            "&fields=nextPageToken,files(id,name,mimeType,size)&pageSize=1000"
            "&supportsAllDrives=true&includeItemsFromAllDrives=true";
        if (!page_token.empty()) {
            url += "&pageToken=" + url_encode(page_token);
        }

        const cpr::Response res = make_get_request(
            url,
            cpr::Header{{"Authorization", "Bearer " + access_token}},
            30000);

        if (res.status_code != 200) {
            throw std::runtime_error("GOOGLE_DRIVE_ERROR");
        }

        const auto json = nlohmann::json::parse(res.text, nullptr, false);
        if (json.is_discarded() || !json.contains("files") || !json["files"].is_array()) {
            throw std::runtime_error("GOOGLE_DRIVE_ERROR");
        }

        for (const auto& item : json["files"]) {
            const std::string id = item.value("id", "");
            const std::string item_name = item.value("name", "");
            if (id.empty() || item_name.empty()) continue;

            const bool is_folder = (item.value("mimeType", "") == GOOGLE_FOLDER_MIME);
            uint64_t size_bytes = 0;
            if (!is_folder && item.contains("size")) {
                try {
                    if (item["size"].is_string()) {
                        size_bytes = std::stoull(item["size"].get<std::string>());
                    } else if (item["size"].is_number_unsigned()) {
                        size_bytes = item["size"].get<uint64_t>();
                    }
                } catch (...) {
                    size_bytes = 0;
                }
            }

            const std::string full_path =
                normalized_prefix.empty() ? item_name : (normalized_prefix + "/" + item_name);

            std::vector<std::string> child_segments = *segments_opt;
            child_segments.push_back(item_name);
            put_cached_path(
                join_cache_key(root_folder_id, child_segments),
                PathCacheEntry{
                    id,
                    is_folder,
                    std::chrono::steady_clock::now() + PATH_CACHE_TTL,
                });

            entries.push_back(KasumiObjectEntry{
                item_name,
                full_path,
                size_bytes,
                is_folder,
            });
        }

        if (!json.contains("nextPageToken") || !json["nextPageToken"].is_string()) {
            break;
        }
        page_token = json["nextPageToken"].get<std::string>();
        if (page_token.empty()) break;
    }

    remember_warm_folder(join_cache_key(root_folder_id, *segments_opt));

    return entries;
}

KasumiDownloadResult KasumiVaultService::download_object(uint64_t user_id,
                                                         uint64_t vault_id,
                                                         const std::string& relative_path,
                                                         bool prefix_only) {
    if (!configured_) {
        throw std::runtime_error("KASUMI_SA_NOT_CONFIGURED");
    }

    const auto segments_opt = parse_relative_path(relative_path, false);
    if (!segments_opt.has_value()) {
        throw std::runtime_error("INVALID_PATH");
    }

    const std::string root_folder_id = get_vault_root_folder_id(user_id, vault_id);
    const auto& segments = *segments_opt;
    // Cache only immutable, content-addressed objects. Lookup above still checks ownership.
    if (segments.size() == 1 && segments.front().size() == 64 &&
        std::all_of(segments.front().begin(), segments.front().end(), [](unsigned char ch) {
            return std::isxdigit(ch) != 0;
        })) {
        const std::string cache_key = std::to_string(user_id) + ":" + std::to_string(vault_id) +
            ":" + root_folder_id + ":" + segments.front();
        if (!prefix_only) {
            auto data = read_cached_ciphertext(cache_key, root_folder_id, segments);
            return {*data, "application/octet-stream"};
        }
        Ciphertext data;
        {
            std::lock_guard<std::mutex> lock(object_cache_mutex_);
            const auto cached = object_cache_.find(cache_key);
            if (cached != object_cache_.end() && cached->second.expires_at > std::chrono::steady_clock::now()) {
                data = cached->second.data;
            }
        }
        if (data) return {data->substr(0, OBJECT_PREFIX_MAX_BYTES), "application/octet-stream"};
    }
    return {fetch_ciphertext(root_folder_id, segments, prefix_only), "application/octet-stream"};
}

std::string KasumiVaultService::fetch_ciphertext(const std::string& root_folder_id,
                                                const std::vector<std::string>& segments,
                                                bool prefix_only) {
    const std::string access_token = get_access_token();
    const auto resolve_start = NanikaTelemetry::Clock::now();
    const PathCacheEntry target = resolve_path_entry(root_folder_id, segments, access_token);
    NanikaTelemetry::observe("kasumi_object_resolve", "success", resolve_start);

    if (target.is_folder) {
        throw std::runtime_error("INVALID_PATH");
    }

    const std::string url =
        "https://www.googleapis.com/drive/v3/files/" + url_encode(target.file_id) +
        "?alt=media&supportsAllDrives=true";

    const auto fetch_start = NanikaTelemetry::Clock::now();
    cpr::Header headers{{"Authorization", "Bearer " + access_token}};
    if (prefix_only) {
        headers["Range"] = "bytes=0-" + std::to_string(OBJECT_PREFIX_MAX_BYTES - 1);
    }
    // Largest supported Kasumi commit plus encrypted framing (64 one-MiB blocks).
    constexpr size_t full_limit = 64 * 1024 * 1024 + 64 * 21 + 57;
    const size_t limit = prefix_only ? OBJECT_PREFIX_MAX_BYTES : full_limit;
    auto res = make_get_request(url, headers, prefix_only ? 10000 : 120000, limit);
    const bool success = res.status_code == 200 || (prefix_only && res.status_code == 206);
    const bool bounded = res.error.code == cpr::ErrorCode::OK && !res.text.empty() &&
        res.text.size() <= limit &&
        (res.status_code != 206 || res.header["Content-Range"].compare(0, 8, "bytes 0-") == 0);

    NanikaTelemetry::observe(prefix_only ? "kasumi_google_object_prefix" : "kasumi_google_object",
                             success && bounded ? "success" : "error",
                             fetch_start, res.status_code);
    if (res.status_code == 404) {
        throw std::runtime_error("OBJECT_NOT_FOUND");
    }
    if (!success || !bounded) {
        throw std::runtime_error("GOOGLE_DRIVE_ERROR");
    }

    return std::move(res.text);
}

KasumiVaultService::Ciphertext KasumiVaultService::read_cached_ciphertext(
    const std::string& cache_key, const std::string& root_folder_id,
    const std::vector<std::string>& segments) {
    std::optional<std::promise<Ciphertext>> producer;
    std::shared_future<Ciphertext> pending;
    const auto started = NanikaTelemetry::Clock::now();
    {
        std::lock_guard<std::mutex> lock(object_cache_mutex_);
        const auto cached = object_cache_.find(cache_key);
        if (cached != object_cache_.end() && cached->second.expires_at > started) {
            NanikaTelemetry::observe("kasumi_object_cache", "hit", started);
            return cached->second.data;
        }
        const auto in_flight = object_fetches_.find(cache_key);
        if (in_flight != object_fetches_.end()) {
            pending = in_flight->second;
        } else if (object_fetches_.size() < OBJECT_MAX_SHARED_FETCHES) {
            producer.emplace();
            object_fetches_.emplace(cache_key, producer->get_future().share());
        }
    }
    if (pending.valid()) {
        auto data = pending.get();
        NanikaTelemetry::observe("kasumi_object_cache", "shared", started);
        return data;
    }
    if (!producer) return std::make_shared<const std::string>(fetch_ciphertext(root_folder_id, segments));

    try {
        auto data = std::make_shared<const std::string>(fetch_ciphertext(root_folder_id, segments));
        std::lock_guard<std::mutex> lock(object_cache_mutex_);
        cache_ciphertext(cache_key, data);
        producer->set_value(data);
        object_fetches_.erase(cache_key);
        NanikaTelemetry::observe("kasumi_object_cache", "miss", started);
        return data;
    } catch (...) {
        std::lock_guard<std::mutex> lock(object_cache_mutex_);
        producer->set_exception(std::current_exception());
        object_fetches_.erase(cache_key);
        throw;
    }
}

void KasumiVaultService::cache_ciphertext(const std::string& cache_key, const Ciphertext& data) {
    if (data->empty() || data->size() > OBJECT_CACHE_MAX_BODY_BYTES) return;
    const auto now = std::chrono::steady_clock::now();
    for (auto entry = object_cache_.begin(); entry != object_cache_.end();) {
        if (entry->second.expires_at > now) {
            ++entry;
        } else {
            object_cache_bytes_ -= entry->second.data->size();
            entry = object_cache_.erase(entry);
        }
    }
    while (object_cache_bytes_ + data->size() > OBJECT_CACHE_BYTES ||
           object_cache_.size() >= OBJECT_CACHE_MAX_ENTRIES) {
        const auto oldest = std::min_element(object_cache_.begin(), object_cache_.end(),
            [](const auto& lhs, const auto& rhs) { return lhs.second.expires_at < rhs.second.expires_at; });
        object_cache_bytes_ -= oldest->second.data->size();
        object_cache_.erase(oldest);
    }
    object_cache_.emplace(cache_key, ObjectCacheEntry{data, now + OBJECT_CACHE_TTL});
    object_cache_bytes_ += data->size();
}
