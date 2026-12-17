#include "repository.hpp"

#include "infrastructure/database/DatabasePool.hpp"
#include "observability/Telemetry.hpp"
#include "utils.hpp"
#include "utils/RandomIds.hpp"

#include <array>
#include <chrono>
#include <mutex>
#include <unordered_map>

#include <pqxx/pqxx>
#include <sodium.h>

namespace nanika::sharing {
namespace {

std::string hash_share_password(const std::string& password) {
    if (sodium_init() < 0) throw std::runtime_error("SHARE_PASSWORD_HASH_FAILED");
    char hashed[crypto_pwhash_STRBYTES];
    if (crypto_pwhash_str(hashed, password.c_str(), password.size(),
                          crypto_pwhash_OPSLIMIT_INTERACTIVE,
                          crypto_pwhash_MEMLIMIT_INTERACTIVE) != 0) {
        throw std::runtime_error("SHARE_PASSWORD_HASH_FAILED");
    }
    return std::string(hashed);
}

bool verify_share_password(const std::string& stored_hash, const std::string& password) {
    if (stored_hash.empty()) return true;
    if (password.empty() || password.size() > 128) return false;
    return crypto_pwhash_str_verify(stored_hash.c_str(), password.c_str(), password.size()) == 0;
}

std::mutex share_password_cache_mutex;
std::unordered_map<std::string, std::chrono::steady_clock::time_point> share_password_cache;
constexpr auto SHARE_PASSWORD_CACHE_TTL = std::chrono::seconds(60);

std::string share_password_fingerprint(const std::string& password) {
    std::array<unsigned char, 16> digest{};
    crypto_generichash(digest.data(), digest.size(),
                       reinterpret_cast<const unsigned char*>(password.data()), password.size(),
                       nullptr, 0);
    static constexpr char hex[] = "0123456789abcdef";
    std::string result;
    result.reserve(digest.size() * 2);
    for (const unsigned char byte : digest) {
        result.push_back(hex[byte >> 4]);
        result.push_back(hex[byte & 0x0f]);
    }
    return result;
}

bool share_password_cached(const std::string& key) {
    const auto now = std::chrono::steady_clock::now();
    std::lock_guard<std::mutex> lock(share_password_cache_mutex);
    const auto found = share_password_cache.find(key);
    if (found == share_password_cache.end()) return false;
    if (found->second <= now) {
        share_password_cache.erase(found);
        return false;
    }
    return true;
}

void remember_share_password(const std::string& key) {
    const auto now = std::chrono::steady_clock::now();
    std::lock_guard<std::mutex> lock(share_password_cache_mutex);
    if (share_password_cache.size() > 5000) {
        for (auto it = share_password_cache.begin(); it != share_password_cache.end();) {
            if (it->second <= now) it = share_password_cache.erase(it);
            else ++it;
        }
    }
    share_password_cache[key] = now + SHARE_PASSWORD_CACHE_TTL;
}

bool verify_share_password_cached(const std::string& uuid,
                                  const std::string& stored_hash,
                                  const std::string& password) {
    if (stored_hash.empty()) return true;
    if (password.empty() || password.size() > 128) return false;
    const std::string key = uuid + ":" + stored_hash + ":" + share_password_fingerprint(password);
    if (share_password_cached(key)) return true;
    if (!verify_share_password(stored_hash, password)) return false;
    remember_share_password(key);
    return true;
}

}  // namespace

std::string Repository::share_file(uint64_t file_id, uint64_t user_id,
                                     const std::string& encrypted_name_fdk,
                                     const ShareOptions& options) {
    const std::optional<std::string> password_hash =
        options.password.has_value() && !options.password->empty()
            ? std::optional<std::string>(hash_share_password(*options.password))
            : std::nullopt;

    auto conn = pool_.acquire_connection();

    for (int attempts = 0; attempts < 3; ++attempts) {
        try {
            pqxx::work txn(*conn);
            const auto file = txn.exec(
                "SELECT storage_provider, is_upload_complete, external_file_id, external_storage_id FROM files "
                "WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL "
                "FOR SHARE",
                pqxx::params{file_id, user_id}
            );
            if (file.empty()) {
                throw std::runtime_error("NOT_FOUND");
            }
            const std::string provider = file[0][0].is_null() ? "local" : file[0][0].as<std::string>();
            if (provider == "google_drive") {
                const bool is_complete = !file[0][1].is_null() && file[0][1].as<bool>();
                const bool has_ext_id = !file[0][2].is_null() && !file[0][2].as<std::string>().empty();
                const bool has_ext_storage = !file[0][3].is_null();
                if (!is_complete || !has_ext_id || !has_ext_storage) {
                    throw std::runtime_error("SHARING_UNSUPPORTED_PROVIDER");
                }
            }

            std::string token = Base62Generator::generate(7);
            const auto result = txn.exec(
                "INSERT INTO shared_links (file_id, share_uuid, encrypted_name_fdk, hourly_changes, last_changed_at, "
                "expires_at, password_hash, max_downloads, download_count, access_count) "
                "VALUES ($1, $2, $3, 1, CURRENT_TIMESTAMP, "
                "  CASE WHEN $4::int IS NULL THEN NULL "
                "       ELSE CURRENT_TIMESTAMP + ($4::text || ' hours')::interval END, "
                "  $5, $6, 0, 0) "
                "ON CONFLICT (file_id) DO UPDATE SET "
                "    share_uuid = EXCLUDED.share_uuid, "
                "    encrypted_name_fdk = EXCLUDED.encrypted_name_fdk, "
                "    expires_at = EXCLUDED.expires_at, "
                "    password_hash = EXCLUDED.password_hash, "
                "    max_downloads = EXCLUDED.max_downloads, "
                "    download_count = 0, "
                "    access_count = 0, "
                "    last_accessed_at = NULL, "
                "    hourly_changes = CASE "
                "        WHEN shared_links.last_changed_at >= NOW() - INTERVAL '1 hour' THEN shared_links.hourly_changes + 1 "
                "        ELSE 1 "
                "    END, "
                "    last_changed_at = CURRENT_TIMESTAMP "
                "WHERE shared_links.expires_at <= CURRENT_TIMESTAMP "
                "AND (shared_links.last_changed_at < NOW() - INTERVAL '1 hour' "
                "   OR shared_links.hourly_changes < 10) "
                "RETURNING share_uuid",
                pqxx::params{file_id, token, encrypted_name_fdk,
                             options.expires_in_hours, password_hash, options.max_downloads}
            );
            if (result.empty()) {
                if (!txn.exec(
                    "SELECT 1 FROM shared_links WHERE file_id = $1 AND (expires_at IS NULL OR expires_at > CURRENT_TIMESTAMP)",
                    pqxx::params{file_id}).empty()) {
                    throw std::runtime_error("SHARE_ALREADY_EXISTS");
                }
                throw std::runtime_error("TOO_MANY_REQUESTS");
            }
            txn.exec(
                "DELETE FROM share_access_logs WHERE share_id = "
                "(SELECT id FROM shared_links WHERE file_id = $1)",
                pqxx::params{file_id});
            txn.commit();
            return result[0][0].as<std::string>();
        } catch (const pqxx::unique_violation&) {
            if (attempts == 2) {
                throw std::runtime_error("ERROR_GENERATING_SHARE_LINK");
            }
        }
    }
    throw std::runtime_error("ERROR_GENERATING_SHARE_LINK");
}

std::string Repository::update_share(uint64_t file_id, uint64_t user_id, const std::string& share_uuid,
                                      const ShareOptions& options, bool change_expiration,
                                      bool change_password, bool change_limit) {
    std::optional<std::string> password_hash;
    if (options.password) password_hash = hash_share_password(*options.password);

    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    const auto link = txn.exec(
        "SELECT s.id, s.download_count FROM shared_links s JOIN files f ON f.id = s.file_id "
        "WHERE f.id = $1 AND f.user_id = $2 AND f.deleted_at IS NULL AND s.share_uuid = $3 "
        "FOR SHARE OF f FOR UPDATE OF s",
        pqxx::params{file_id, user_id, share_uuid});
    if (link.empty()) throw std::runtime_error("NOT_FOUND");
    if (change_limit && options.max_downloads && *options.max_downloads < link[0][1].as<int>()) {
        throw std::runtime_error("SHARE_LIMIT_BELOW_USAGE");
    }
    if (change_expiration || change_password || change_limit) {
        const auto result = txn.exec(
            "UPDATE shared_links SET "
            "expires_at = CASE WHEN $2 THEN CURRENT_TIMESTAMP + $3::int * INTERVAL '1 hour' ELSE expires_at END, "
            "password_hash = CASE WHEN $4 THEN $5 ELSE password_hash END, "
            "max_downloads = CASE WHEN $6 THEN $7 ELSE max_downloads END, "
            "hourly_changes = CASE WHEN last_changed_at < NOW() - INTERVAL '1 hour' THEN 1 ELSE hourly_changes + 1 END, "
            "last_changed_at = CURRENT_TIMESTAMP WHERE id = $1 "
            "AND (last_changed_at < NOW() - INTERVAL '1 hour' OR hourly_changes < 10) RETURNING id",
            pqxx::params{link[0][0].as<uint64_t>(), change_expiration, options.expires_in_hours,
                         change_password, password_hash, change_limit, options.max_downloads});
        if (result.empty()) throw std::runtime_error("TOO_MANY_REQUESTS");
    }
    txn.commit();
    return share_uuid;
}

Repository::SharedFileInfo Repository::get_shared_file_info(const std::string& uuid,
                                                              const std::string& password,
                                                              ShareDownloadCount accounting,
                                                              const std::string& ip_prefix, const std::string& transfer_token) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);

    auto res = txn.exec(
        "SELECT s.id, s.password_hash, "
        "       (s.expires_at IS NOT NULL AND s.expires_at <= CURRENT_TIMESTAMP) AS expired, "
        "       s.max_downloads, s.download_count, f.id, f.encrypted_name, f.size_bytes, "
        "       f.storage_provider, f.external_storage_id, f.external_file_id "
        "FROM shared_links s "
        "JOIN files f ON s.file_id = f.id "
        "WHERE s.share_uuid = $1 "
        "AND (f.storage_provider = 'local' OR (f.storage_provider = 'google_drive' AND f.external_file_id IS NOT NULL AND f.external_storage_id IS NOT NULL)) "
        "AND f.deleted_at IS NULL AND f.is_upload_complete = TRUE",
        pqxx::params{uuid}
    );

    if (res.empty()) {
        throw std::runtime_error("NOT_FOUND");
    }
    if (res[0][2].as<bool>()) {
        throw std::runtime_error("SHARE_EXPIRED");
    }

    const std::string stored_password = res[0][1].is_null() ? "" : res[0][1].as<std::string>();
    if (!stored_password.empty() && !verify_share_password_cached(uuid, stored_password, password)) {
        throw std::runtime_error(password.empty() ? "SHARE_PASSWORD_REQUIRED" : "SHARE_PASSWORD_INVALID");
    }

    const uint64_t share_id = res[0][0].as<uint64_t>();
    const std::optional<int> max_downloads = res[0][3].is_null()
        ? std::nullopt : std::optional<int>(res[0][3].as<int>());
    int download_count = res[0][4].as<int>();
    const auto provider = res[0][8].is_null() ? std::string("local") : res[0][8].as<std::string>();
    const bool count_download = accounting == ShareDownloadCount::AnyProvider ||
        (accounting == ShareDownloadCount::LocalOnly && provider == "local");

    std::string admitted;
    if (!transfer_token.empty()) {
        if (transfer_token.size() != 36 || transfer_token.find_first_not_of("0123456789abcdef-") != std::string::npos ||
            txn.exec("UPDATE share_transfers SET expires_at=NOW()+INTERVAL '30 minutes' WHERE token::text=$1 "
                     "AND share_id=$2 AND share_uuid=$3 AND expires_at>NOW() RETURNING 1",
                     pqxx::params{transfer_token, share_id, uuid}).empty())
            throw std::runtime_error("SHARE_DOWNLOAD_LIMIT_REACHED");
        admitted = transfer_token;
    }
    if (count_download && admitted.empty()) {
        const auto updated = txn.exec(
            "UPDATE shared_links "
            "SET download_count = download_count + 1, "
            "    access_count = access_count + 1, "
            "    last_accessed_at = CURRENT_TIMESTAMP "
            "WHERE id = $1 AND (max_downloads IS NULL OR download_count < max_downloads) "
            "RETURNING download_count",
            pqxx::params{share_id});
        if (updated.empty()) {
            throw std::runtime_error("SHARE_DOWNLOAD_LIMIT_REACHED");
        }
        if (accounting == ShareDownloadCount::LocalOnly && max_downloads) {
            admitted = UuidUtils::generate_uuid_v4();
            txn.exec("INSERT INTO share_transfers VALUES ($1,$2,$3,NOW()+INTERVAL '30 minutes')",
                     pqxx::params{admitted, share_id, uuid});
        }
        download_count = updated[0][0].as<int>();
        txn.exec(
            "INSERT INTO share_access_logs (share_id, file_id, event, ip_prefix) "
            "VALUES ($1, $2, 'download', $3)",
            pqxx::params{share_id, res[0][5].as<uint64_t>(), ip_prefix});
        txn.exec(
            "DELETE FROM share_access_logs WHERE id IN ("
            "  SELECT id FROM share_access_logs WHERE share_id = $1 "
            "  ORDER BY created_at DESC, id DESC OFFSET 100)",
            pqxx::params{share_id});
    } else if (admitted.empty() && max_downloads.has_value() && download_count >= *max_downloads) {
        throw std::runtime_error("SHARE_DOWNLOAD_LIMIT_REACHED");
    }

    SharedFileInfo info;
    info.share_id = share_id;
    info.transfer_token = admitted;
    info.file_id = res[0][5].as<uint64_t>();
    info.encrypted_name = res[0][6].as<std::string>();
    info.size_bytes = res[0][7].as<size_t>();
    info.storage_provider = provider;
    if (!res[0][9].is_null()) info.external_storage_id = res[0][9].as<uint64_t>();
    if (!res[0][10].is_null()) info.external_file_id = res[0][10].as<std::string>();
    info.max_downloads = max_downloads;
    info.download_count = download_count;

    txn.commit();
    return info;
}








std::vector<crow::json::wvalue> Repository::list_shares(uint64_t file_id, uint64_t user_id) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);

    auto owner_check = txn.exec(
        "SELECT id FROM files WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL",
        pqxx::params{file_id, user_id}
    );
    if (owner_check.empty()) {
        throw std::runtime_error("NOT_FOUND");
    }

    auto res = txn.exec(
        "SELECT id, share_uuid, to_char(created_at, 'YYYY-MM-DD HH24:MI:SS'), "
        "       CASE WHEN expires_at IS NULL THEN NULL ELSE to_char(expires_at, 'YYYY-MM-DD HH24:MI:SS') END, "
        "       password_hash IS NOT NULL, max_downloads, download_count, access_count, "
        "       CASE WHEN last_accessed_at IS NULL THEN NULL ELSE to_char(last_accessed_at, 'YYYY-MM-DD HH24:MI:SS') END, "
        "       expires_at IS NULL OR expires_at > CURRENT_TIMESTAMP "
        "FROM shared_links WHERE file_id = $1",
        pqxx::params{file_id}
    );

    std::vector<crow::json::wvalue> shares;
    for (const auto& row : res) {
        crow::json::wvalue share;
        share["id"] = row[0].as<int>();
        share["share_id"] = row[1].as<std::string>();
        share["created_at"] = row[2].as<std::string>();
        share["expires_at"] = row[3].is_null() ? crow::json::wvalue(nullptr) : crow::json::wvalue(row[3].as<std::string>());
        share["password_protected"] = row[4].as<bool>();
        share["max_downloads"] = row[5].is_null() ? crow::json::wvalue(nullptr) : crow::json::wvalue(row[5].as<int>());
        share["download_count"] = row[6].as<int>();
        share["access_count"] = row[7].as<int>();
        share["last_accessed_at"] = row[8].is_null() ? crow::json::wvalue(nullptr) : crow::json::wvalue(row[8].as<std::string>());
        share["is_active"] = row[9].as<bool>();
        shares.push_back(std::move(share));
    }

    txn.commit();
    return shares;
}

std::optional<Repository::ExternalShareTarget> Repository::revoke_share(const std::string& share_uuid, uint64_t user_id) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);

    auto res = txn.exec(
        "SELECT f.id, f.storage_provider, f.external_storage_id, f.external_file_id FROM shared_links s "
        "JOIN files f ON s.file_id = f.id "
        "WHERE s.share_uuid = $1 AND f.user_id = $2",
        pqxx::params{share_uuid, user_id}
    );

    if (res.empty()) {
        throw std::runtime_error("NOT_FOUND");
    }

    std::optional<ExternalShareTarget> target;
    const std::string provider = res[0][1].is_null() ? "local" : res[0][1].as<std::string>();
    if (provider == "google_drive" && !res[0][2].is_null() && !res[0][3].is_null()) {
        target = ExternalShareTarget{res[0][2].as<uint64_t>(), res[0][3].as<std::string>()};
    }

    txn.exec(
        "DELETE FROM shared_links WHERE share_uuid = $1",
        pqxx::params{share_uuid}
    );

    txn.commit();
    return target;
}

std::optional<Repository::ExternalShareTarget> Repository::get_share_external_target_by_uuid(const std::string& share_uuid) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    auto res = txn.exec(
        "SELECT f.storage_provider, f.external_storage_id, f.external_file_id "
        "FROM shared_links s JOIN files f ON s.file_id = f.id "
        "WHERE s.share_uuid = $1",
        pqxx::params{share_uuid}
    );
    txn.commit();
    if (res.empty()) return std::nullopt;
    const std::string provider = res[0][0].is_null() ? "local" : res[0][0].as<std::string>();
    if (provider == "google_drive" && !res[0][1].is_null() && !res[0][2].is_null()) {
        return ExternalShareTarget{res[0][1].as<uint64_t>(), res[0][2].as<std::string>()};
    }
    return std::nullopt;
}

crow::json::wvalue Repository::get_shared_file_metadata(const std::string& uuid,
                                                         const std::string& password,
                                                         const std::string& ip_prefix) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);

    auto res = txn.exec(
        "SELECT s.id, s.encrypted_name_fdk, f.size_bytes, s.password_hash, "
        "       (s.expires_at IS NOT NULL AND s.expires_at <= CURRENT_TIMESTAMP) AS expired, "
        "       s.max_downloads, s.download_count, "
        "       CASE WHEN s.expires_at IS NULL THEN NULL ELSE to_char(s.expires_at, 'YYYY-MM-DD HH24:MI:SS') END, "
        "       f.id, f.storage_provider, f.external_file_id "
        "FROM shared_links s "
        "JOIN files f ON s.file_id = f.id "
        "WHERE s.share_uuid = $1 "
        "AND (f.storage_provider = 'local' OR (f.storage_provider = 'google_drive' AND f.external_file_id IS NOT NULL AND f.external_storage_id IS NOT NULL)) "
        "AND f.deleted_at IS NULL AND f.is_upload_complete = TRUE",
        pqxx::params{uuid}
    );

    if (res.empty()) {
        throw std::runtime_error("NOT_FOUND");
    }
    if (res[0][4].as<bool>()) {
        throw std::runtime_error("SHARE_EXPIRED");
    }

    const std::string stored_password = res[0][3].is_null() ? "" : res[0][3].as<std::string>();
    if (!stored_password.empty() && !verify_share_password_cached(uuid, stored_password, password)) {
        throw std::runtime_error(password.empty() ? "SHARE_PASSWORD_REQUIRED" : "SHARE_PASSWORD_INVALID");
    }

    const uint64_t share_id = res[0][0].as<uint64_t>();
    const uint64_t file_id = res[0][8].as<uint64_t>();
    const std::optional<int> max_downloads = res[0][5].is_null()
        ? std::nullopt : std::optional<int>(res[0][5].as<int>());
    const int download_count = res[0][6].as<int>();
    if (max_downloads.has_value() && download_count >= *max_downloads) {
        throw std::runtime_error("SHARE_DOWNLOAD_LIMIT_REACHED");
    }

    txn.exec(
        "UPDATE shared_links SET access_count = access_count + 1, "
        "last_accessed_at = CURRENT_TIMESTAMP WHERE id = $1",
        pqxx::params{share_id});
    txn.exec(
        "INSERT INTO share_access_logs (share_id, file_id, event, ip_prefix) "
        "VALUES ($1, $2, 'view', $3)",
        pqxx::params{share_id, file_id, ip_prefix});
    txn.exec(
        "DELETE FROM share_access_logs WHERE id IN ("
        "  SELECT id FROM share_access_logs WHERE share_id = $1 "
        "  ORDER BY created_at DESC, id DESC OFFSET 100)",
        pqxx::params{share_id});

    const std::string storage_provider = res[0][9].is_null() ? "local" : res[0][9].as<std::string>();
    NanikaTelemetry::set_file_provider(storage_provider);
    crow::json::wvalue meta;
    meta["encrypted_name"] = res[0][1].as<std::string>();
    meta["size_bytes"] = res[0][2].as<uint64_t>();
    meta["storage_provider"] = storage_provider;
    if (storage_provider == "google_drive" && !res[0][10].is_null()) {
        meta["external_file_id"] = res[0][10].as<std::string>();
        const std::string public_api_key = Utils::get().get_var("GOOGLE_PUBLIC_API_KEY", "");
        if (!public_api_key.empty()) {
            meta["google_api_key"] = public_api_key;
        }
    }
    meta["expires_at"] = res[0][7].is_null() ? crow::json::wvalue(nullptr) : crow::json::wvalue(res[0][7].as<std::string>());
    meta["downloads_remaining"] = max_downloads.has_value()
        ? crow::json::wvalue(*max_downloads - download_count)
        : crow::json::wvalue(nullptr);

    txn.commit();
    return meta;
}

crow::json::wvalue Repository::get_share_accesses(uint64_t file_id, uint64_t user_id) {
    auto conn = pool_.acquire_connection();
    pqxx::read_transaction txn(*conn);

    const auto rows = txn.exec(
        "SELECT s.share_uuid, s.download_count, s.access_count, l.event, l.ip_prefix, "
        "to_char(l.created_at, 'YYYY-MM-DD HH24:MI:SS') "
        "FROM files f LEFT JOIN shared_links s ON s.file_id = f.id "
        "LEFT JOIN LATERAL (SELECT id, event, ip_prefix, created_at FROM share_access_logs "
        "WHERE share_id = s.id ORDER BY created_at DESC, id DESC LIMIT 50) l ON true "
        "WHERE f.id = $1 AND f.user_id = $2 AND f.deleted_at IS NULL "
        "ORDER BY l.created_at DESC, l.id DESC",
        pqxx::params{file_id, user_id});
    if (rows.empty()) throw std::runtime_error("NOT_FOUND");

    crow::json::wvalue body;
    body["share"] = nullptr;
    std::vector<crow::json::wvalue> accesses;
    if (!rows[0][0].is_null()) {
        body["share"]["share_id"] = rows[0][0].as<std::string>();
        body["share"]["download_count"] = rows[0][1].as<int>();
        body["share"]["access_count"] = rows[0][2].as<int>();
        for (const auto& row : rows) {
            if (row[3].is_null()) continue;
            crow::json::wvalue item;
            item["event"] = row[3].as<std::string>();
            item["ip_prefix"] = row[4].is_null() ? "" : row[4].as<std::string>();
            item["created_at"] = row[5].as<std::string>();
            accesses.push_back(std::move(item));
        }
    }
    body["accesses"] = std::move(accesses);
    return body;
}

}  // namespace nanika::sharing
