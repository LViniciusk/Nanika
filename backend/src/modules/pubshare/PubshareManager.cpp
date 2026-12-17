#include "PubshareManager.hpp"
#include "app/DeploymentConfig.hpp"

#include "infrastructure/database/DatabasePool.hpp"
#include "utils.hpp"
#include "utils/RandomIds.hpp"

#include <pqxx/pqxx>
#include <sodium.h>

#include <algorithm>
#include <cctype>
#include <filesystem>
#include <limits>
#include <sstream>
#include <stdexcept>

namespace {

uint64_t env_u64(const std::string& key, uint64_t fallback) {
    try {
        const std::string raw = Utils::get().get_var(key, "");
        if (raw.empty()) return fallback;
        const auto value = std::stoull(raw);
        return value > 0 ? value : fallback;
    } catch (...) {
        return fallback;
    }
}

std::string pubshare_root() {
    const std::string configured = Utils::get().get_var("PUBSHARE_ROOT", "");
    if (!configured.empty()) return configured;

    const std::string storage = Utils::get().get_var("NANIKA_STORAGE_PATH", "./nanika_storage");
    return (std::filesystem::path(storage) / "pubshare").string();
}

std::string hash_token(const std::string& token) {
    if (sodium_init() < 0) throw std::runtime_error("PUBshare_HASH_FAILED");
    unsigned char digest[crypto_generichash_BYTES];
    crypto_generichash(
        digest, sizeof(digest),
        reinterpret_cast<const unsigned char*>(token.data()), token.size(),
        nullptr, 0);
    static constexpr char hex[] = "0123456789abcdef";
    std::string result;
    result.reserve(sizeof(digest) * 2);
    for (const unsigned char byte : digest) {
        result.push_back(hex[byte >> 4]);
        result.push_back(hex[byte & 0x0f]);
    }
    return result;
}

bool constant_time_equal(const std::string& a, const std::string& b) {
    if (a.size() != b.size()) return false;
    return sodium_memcmp(a.data(), b.data(), a.size()) == 0;
}

std::string trim_copy(const std::string& value) {
    size_t begin = 0;
    size_t end = value.size();
    while (begin < end && std::isspace(static_cast<unsigned char>(value[begin]))) ++begin;
    while (end > begin && std::isspace(static_cast<unsigned char>(value[end - 1]))) --end;
    return value.substr(begin, end - begin);
}


std::string sanitize_folder_icon(const std::string& raw) {
    const std::string trimmed = trim_copy(raw);
    if (trimmed.empty() || trimmed.size() > 64) return {};
    for (const char c : trimmed) {
        const unsigned char byte = static_cast<unsigned char>(c);
        const bool ok = (byte >= 'a' && byte <= 'z') ||
                        (byte >= '0' && byte <= '9') ||
                        byte == '-' || byte == ':';
        if (!ok) return {};
    }
    return trimmed;
}

PubshareManager::Item pubshare_item_from_row(const pqxx::row& row) {
    PubshareManager::Item item;
    item.id = row[0].as<uint64_t>();
    item.public_id = row[1].as<std::string>();
    if (!row[2].is_null()) item.parent_id = row[2].as<uint64_t>();
    item.is_folder = row[3].as<bool>();
    item.name = row[4].as<std::string>();
    item.mime_type = row[5].as<std::string>();
    item.size_bytes = row[6].as<uint64_t>();
    item.status = row[7].as<std::string>();
    item.total_chunks = row[8].as<int>();
    item.uploaded_chunks = row[9].as<int>();
    item.created_at = row[10].as<std::string>();
    item.updated_at = row[11].as<std::string>();
    item.has_thumbnail = row.size() > 12 && !row[12].is_null() && row[12].as<bool>();
    if (row.size() > 13 && !row[13].is_null()) item.icon = row[13].as<std::string>();
    return item;
}

}  // namespace

PubshareManager::PubshareManager(DatabasePool& pool)
    : pool_(pool),
      storage_(pubshare_root(), Utils::get().get_var("PUBSHARE_MASTER_KEY", "")),
      max_file_bytes_(env_u64("PUBSHARE_MAX_FILE_BYTES", 10ULL * 1024 * 1024 * 1024)),
      enabled_(DeploymentConfig::pubshare_enabled_from_environment() &&
               storage_.configured()) {
    if (DeploymentConfig::pubshare_enabled_from_environment() && !storage_.configured()) {
        std::cerr << "[PUBSHARE] PUBSHARE_MASTER_KEY ausente/invalida; criptografia desabilitada.\n";
    }
}

PubshareManager::Config PubshareManager::get_config() {
    maybe_cleanup();

    Config config;
    config.enabled = enabled_;
    config.max_file_bytes = max_file_bytes_;
    config.chunk_size = PubshareStorage::CHUNK_SIZE;

    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    const auto settings = txn.exec(
        "SELECT capacity_bytes, retention_days FROM pubshare_settings WHERE id = 1");
    if (!settings.empty()) {
        config.capacity_bytes = settings[0][0].as<uint64_t>();
        config.retention_days = settings[0][1].as<int>();
    }
    txn.commit();
    config.used_bytes = used_bytes();
    return config;
}

uint64_t PubshareManager::used_bytes() {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    const auto rows = txn.exec(
        "SELECT COALESCE(SUM(size_bytes), 0) FROM pubshare_items "
        "WHERE is_folder = FALSE AND status IN ('uploading', 'ready')");
    txn.commit();
    return rows[0][0].as<uint64_t>();
}

int PubshareManager::retention_days() {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    const auto rows = txn.exec("SELECT retention_days FROM pubshare_settings WHERE id = 1");
    txn.commit();
    return rows.empty() ? 0 : rows[0][0].as<int>();
}

PubshareManager::RawItem PubshareManager::load_raw(uint64_t id) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    const auto rows = txn.exec(
        "SELECT id, public_id, parent_id, is_folder, name, mime_type, size_bytes, status, "
        "       total_chunks, uploaded_chunks, upload_token_hash, encryption_key_wrapped, "
        "       to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
        "       to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
        "       thumbnail_mime, COALESCE(icon, '') "
        "FROM pubshare_items WHERE id = $1",
        pqxx::params{id});
    txn.commit();
    if (rows.empty()) throw std::runtime_error("NOT_FOUND");

    RawItem raw;
    const auto& row = rows[0];
    raw.item.id = row[0].as<uint64_t>();
    raw.item.public_id = row[1].as<std::string>();
    if (!row[2].is_null()) raw.item.parent_id = row[2].as<uint64_t>();
    raw.item.is_folder = row[3].as<bool>();
    raw.item.name = row[4].as<std::string>();
    raw.item.mime_type = row[5].as<std::string>();
    raw.item.size_bytes = row[6].as<uint64_t>();
    raw.item.status = row[7].as<std::string>();
    raw.item.total_chunks = row[8].as<int>();
    raw.item.uploaded_chunks = row[9].as<int>();
    raw.upload_token_hash = row[10].is_null() ? "" : row[10].as<std::string>();
    raw.wrapped_key = row[11].is_null() ? "" : row[11].as<std::string>();
    raw.item.created_at = row[12].as<std::string>();
    raw.item.updated_at = row[13].as<std::string>();
    raw.thumbnail_mime = row[14].is_null() ? "" : row[14].as<std::string>();
    raw.item.has_thumbnail = !raw.thumbnail_mime.empty();
    raw.item.icon = row[15].is_null() ? "" : row[15].as<std::string>();
    return raw;
}

std::optional<PubshareManager::Item> PubshareManager::get_item(uint64_t id) {
    try {
        return load_raw(id).item;
    } catch (const std::runtime_error& error) {
        if (std::string(error.what()) == "NOT_FOUND") return std::nullopt;
        throw;
    }
}

std::optional<PubshareManager::Item> PubshareManager::get_item_by_public_id(const std::string& public_id) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    const auto rows = txn.exec(
        "SELECT id FROM pubshare_items WHERE public_id = $1",
        pqxx::params{public_id});
    txn.commit();
    if (rows.empty()) return std::nullopt;
    return get_item(rows[0][0].as<uint64_t>());
}

std::vector<PubshareManager::Item> PubshareManager::list_items(
    std::optional<uint64_t> parent_id, const std::string& search) {
    maybe_cleanup();

    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);

    const std::string select =
        "SELECT id, public_id, parent_id, is_folder, name, mime_type, size_bytes, status, "
        "       total_chunks, uploaded_chunks, "
        "       to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
        "       to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
        "       (thumbnail_mime IS NOT NULL) AS has_thumbnail, "
        "       COALESCE(icon, '') "
        "FROM pubshare_items WHERE status = 'ready' ";

    pqxx::result rows;
    const std::string term = trim_copy(search);
    if (parent_id.has_value()) {
        if (term.empty()) {
            rows = txn.exec(select + "AND parent_id = $1 ORDER BY is_folder DESC, lower(name) ASC LIMIT 1000",
                            pqxx::params{*parent_id});
        } else {
            rows = txn.exec(select + "AND parent_id = $1 AND name ILIKE $2 "
                                    "ORDER BY is_folder DESC, lower(name) ASC LIMIT 1000",
                            pqxx::params{*parent_id, "%" + term + "%"});
        }
    } else {
        if (term.empty()) {
            rows = txn.exec(select + "AND parent_id IS NULL ORDER BY is_folder DESC, lower(name) ASC LIMIT 1000");
        } else {
            rows = txn.exec(select + "AND parent_id IS NULL AND name ILIKE $1 "
                                    "ORDER BY is_folder DESC, lower(name) ASC LIMIT 1000",
                            pqxx::params{"%" + term + "%"});
        }
    }
    txn.commit();

    std::vector<Item> items;
    items.reserve(rows.size());
    for (const auto& row : rows) items.push_back(pubshare_item_from_row(row));
    return items;
}

std::vector<PubshareManager::Item> PubshareManager::list_page(uint64_t after_id, int limit) {
    maybe_cleanup();

    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    const auto rows = txn.exec(
        "SELECT id, public_id, parent_id, is_folder, name, mime_type, size_bytes, status, "
        "       total_chunks, uploaded_chunks, "
        "       to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
        "       to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
        "       (thumbnail_mime IS NOT NULL) AS has_thumbnail, "
        "       COALESCE(icon, '') "
        "FROM pubshare_items WHERE status = 'ready' "
        "AND id > $1 ORDER BY id ASC LIMIT $2", pqxx::params{after_id, limit});
    txn.commit();

    std::vector<Item> items;
    items.reserve(rows.size());
    for (const auto& row : rows) items.push_back(pubshare_item_from_row(row));
    return items;
}

std::vector<PubshareManager::Item> PubshareManager::list_folders() {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    const auto rows = txn.exec(
        "SELECT id, public_id, parent_id, name, "
        "       to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
        "       to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
        "       COALESCE(icon, '') "
        "FROM pubshare_items WHERE is_folder = TRUE AND status = 'ready' "
        "ORDER BY lower(name) ASC");
    txn.commit();

    std::vector<Item> result;
    result.reserve(rows.size());
    for (const auto& row : rows) {
        Item item;
        item.id = row[0].as<uint64_t>();
        item.public_id = row[1].as<std::string>();
        if (!row[2].is_null()) item.parent_id = row[2].as<uint64_t>();
        item.is_folder = true;
        item.name = row[3].as<std::string>();
        item.mime_type = "inode/directory";
        item.status = "ready";
        item.created_at = row[4].as<std::string>();
        item.updated_at = row[5].as<std::string>();
        if (!row[6].is_null()) item.icon = row[6].as<std::string>();
        result.push_back(std::move(item));
    }
    return result;
}

std::vector<PubshareManager::Item> PubshareManager::breadcrumbs(std::optional<uint64_t> folder_id) {
    if (!folder_id.has_value()) return {};

    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    const auto rows = txn.exec(
        "WITH RECURSIVE path AS ("
        "  SELECT id, parent_id, name, 0 AS depth FROM pubshare_items WHERE id = $1 AND is_folder = TRUE"
        "  UNION ALL"
        "  SELECT p.id, p.parent_id, p.name, path.depth + 1 "
        "  FROM pubshare_items p JOIN path ON p.id = path.parent_id"
        ") SELECT id, name FROM path ORDER BY depth DESC",
        pqxx::params{*folder_id});
    txn.commit();

    std::vector<Item> result;
    result.reserve(rows.size());
    for (const auto& row : rows) {
        Item item;
        item.id = row[0].as<uint64_t>();
        item.is_folder = true;
        item.name = row[1].as<std::string>();
        result.push_back(std::move(item));
    }
    return result;
}

std::string PubshareManager::normalize_name(const std::string& name) const {
    const std::string trimmed = trim_copy(name);
    if (trimmed.empty() || trimmed.size() > 255 || trimmed.back() == '.') throw std::runtime_error("BAD_REQUEST");
    for (const unsigned char c : trimmed) {
        if (c < 0x20 || c == 0x7f || c == '/' || c == '\\') {
            throw std::runtime_error("BAD_REQUEST");
        }
    }
    return trimmed;
}

void PubshareManager::validate_parent(std::optional<uint64_t> parent_id) {
    if (!parent_id.has_value()) return;
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    const auto rows = txn.exec(
        "SELECT is_folder FROM pubshare_items WHERE id = $1 AND status = 'ready'",
        pqxx::params{*parent_id});
    txn.commit();
    if (rows.empty()) throw std::runtime_error("PARENT_NOT_FOUND");
    if (!rows[0][0].as<bool>()) throw std::runtime_error("PARENT_NOT_FOLDER");
}

void PubshareManager::ensure_name_available(const std::string& name,
                                            std::optional<uint64_t> parent_id,
                                            std::optional<uint64_t> ignore_id) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    pqxx::result rows;
    if (parent_id.has_value() && ignore_id.has_value()) {
        rows = txn.exec(
            "SELECT id FROM pubshare_items "
            "WHERE parent_id = $1 AND lower(name) = lower($2) AND status = 'ready' AND id <> $3",
            pqxx::params{*parent_id, name, *ignore_id});
    } else if (parent_id.has_value()) {
        rows = txn.exec(
            "SELECT id FROM pubshare_items "
            "WHERE parent_id = $1 AND lower(name) = lower($2) AND status = 'ready'",
            pqxx::params{*parent_id, name});
    } else if (ignore_id.has_value()) {
        rows = txn.exec(
            "SELECT id FROM pubshare_items "
            "WHERE parent_id IS NULL AND lower(name) = lower($1) AND status = 'ready' AND id <> $2",
            pqxx::params{name, *ignore_id});
    } else {
        rows = txn.exec(
            "SELECT id FROM pubshare_items "
            "WHERE parent_id IS NULL AND lower(name) = lower($1) AND status = 'ready'",
            pqxx::params{name});
    }
    txn.commit();
    if (!rows.empty()) throw std::runtime_error("NAME_CONFLICT");
}

std::string PubshareManager::new_public_id() {
    return Base62Generator::generate(24);
}

std::string PubshareManager::token_hash(const std::string& token) const {
    return hash_token(token);
}

PubshareManager::Item PubshareManager::create_folder(const std::string& name,
                                                     std::optional<uint64_t> parent_id,
                                                     const std::string& icon) {
    if (!enabled_) throw std::runtime_error("PUBSHARE_DISABLED");
    const std::string normalized = normalize_name(name);
    const std::string safe_icon = sanitize_folder_icon(icon);
    const std::optional<std::string> icon_param =
        safe_icon.empty() ? std::nullopt : std::optional<std::string>(safe_icon);
    validate_parent(parent_id);
    ensure_name_available(normalized, parent_id);

    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    pqxx::result rows;
    if (parent_id.has_value()) {
        rows = txn.exec(
            "INSERT INTO pubshare_items "
            "(public_id, parent_id, is_folder, name, mime_type, size_bytes, status, icon) "
            "VALUES ($1, $2, TRUE, $3, 'inode/directory', 0, 'ready', $4) RETURNING id",
            pqxx::params{new_public_id(), *parent_id, normalized, icon_param});
    } else {
        rows = txn.exec(
            "INSERT INTO pubshare_items "
            "(public_id, parent_id, is_folder, name, mime_type, size_bytes, status, icon) "
            "VALUES ($1, NULL, TRUE, $2, 'inode/directory', 0, 'ready', $3) RETURNING id",
            pqxx::params{new_public_id(), normalized, icon_param});
    }
    const uint64_t id = rows[0][0].as<uint64_t>();
    txn.commit();
    return load_raw(id).item;
}

PubshareManager::UploadInit PubshareManager::init_upload(
    const std::string& name, const std::string& mime_type,
    uint64_t size_bytes, std::optional<uint64_t> parent_id) {
    if (!enabled_) throw std::runtime_error("PUBSHARE_DISABLED");
    const std::string normalized = normalize_name(name);
    if (size_bytes == 0) throw std::runtime_error("BAD_REQUEST");
    if (size_bytes > max_file_bytes_) throw std::runtime_error("FILE_TOO_LARGE");

    std::string safe_mime = trim_copy(mime_type);
    if (safe_mime.empty() || safe_mime.size() > 255) safe_mime = "application/octet-stream";
    for (const unsigned char c : safe_mime) {
        if (c < 0x20 || c == 0x7f || c == '"' || c == '\\') {
            safe_mime = "application/octet-stream";
            break;
        }
    }

    validate_parent(parent_id);
    ensure_name_available(normalized, parent_id);

    const uint64_t total_chunks = (size_bytes + PubshareStorage::CHUNK_SIZE - 1) /
                                  PubshareStorage::CHUNK_SIZE;
    if (total_chunks > static_cast<uint64_t>(std::numeric_limits<int>::max())) {
        throw std::runtime_error("FILE_TOO_LARGE");
    }

    const std::string upload_token = Base62Generator::generate(40);
    const std::string upload_token_hash = token_hash(upload_token);
    const std::string wrapped_key = storage_.generate_wrapped_key();

    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    txn.exec("SELECT pg_advisory_xact_lock(hashtext('pubshare_quota'))");

    const auto settings = txn.exec(
        "SELECT capacity_bytes FROM pubshare_settings WHERE id = 1");
    const uint64_t capacity = settings.empty()
        ? 10ULL * 1024 * 1024 * 1024 : settings[0][0].as<uint64_t>();
    const auto used_rows = txn.exec(
        "SELECT COALESCE(SUM(size_bytes), 0) FROM pubshare_items "
        "WHERE is_folder = FALSE AND status IN ('uploading', 'ready')");
    const uint64_t used = used_rows[0][0].as<uint64_t>();
    if (used > capacity || size_bytes > capacity - used) {
        throw std::runtime_error("QUOTA_EXCEEDED");
    }

    pqxx::result rows;
    if (parent_id.has_value()) {
        rows = txn.exec(
            "INSERT INTO pubshare_items "
            "(public_id, parent_id, is_folder, name, mime_type, size_bytes, total_chunks, "
            " uploaded_chunks, status, upload_token_hash, encryption_key_wrapped) "
            "VALUES ($1, $2, FALSE, $3, $4, $5, $6, 0, 'uploading', $7, $8) RETURNING id",
            pqxx::params{new_public_id(), *parent_id, normalized, safe_mime, size_bytes,
                         static_cast<int>(total_chunks), upload_token_hash, wrapped_key});
    } else {
        rows = txn.exec(
            "INSERT INTO pubshare_items "
            "(public_id, parent_id, is_folder, name, mime_type, size_bytes, total_chunks, "
            " uploaded_chunks, status, upload_token_hash, encryption_key_wrapped) "
            "VALUES ($1, NULL, FALSE, $2, $3, $4, $5, 0, 'uploading', $6, $7) RETURNING id",
            pqxx::params{new_public_id(), normalized, safe_mime, size_bytes,
                         static_cast<int>(total_chunks), upload_token_hash, wrapped_key});
    }
    const uint64_t id = rows[0][0].as<uint64_t>();
    txn.commit();

    return {load_raw(id).item, upload_token};
}

void PubshareManager::write_chunk(uint64_t id, int chunk_index, const std::string& data,
                                  const std::string& upload_token) {
    const RawItem raw = load_raw(id);
    if (raw.item.is_folder) throw std::runtime_error("BAD_REQUEST");
    if (raw.item.status != "uploading") throw std::runtime_error("UPLOAD_NOT_READY");
    if (raw.upload_token_hash.empty() ||
        !constant_time_equal(raw.upload_token_hash, token_hash(upload_token))) {
        throw std::runtime_error("UPLOAD_TOKEN_INVALID");
    }
    if (chunk_index < 0 || chunk_index >= raw.item.total_chunks) {
        throw std::runtime_error("BAD_REQUEST");
    }

    if (raw.wrapped_key.empty()) throw std::runtime_error("PUBSHARE_ENCRYPTION_NOT_CONFIGURED");
    const uint64_t offset = static_cast<uint64_t>(chunk_index) * PubshareStorage::CHUNK_SIZE;
    const uint64_t expected = std::min<uint64_t>(
        PubshareStorage::CHUNK_SIZE, raw.item.size_bytes - offset);
    if (data.size() != expected) throw std::runtime_error("BAD_REQUEST");

    // Prepara o conteúdo cifrado antes de obter a conexão. O nome definitivo
    // só pode ser publicado durante a transação que autoriza o chunk.
    auto staged = storage_.stage_chunk(id, chunk_index, data, raw.wrapped_key);

    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    const auto state = txn.exec("SELECT id FROM pubshare_items "
                                "WHERE id=$1 AND status='uploading' FOR UPDATE", pqxx::params{id});
    if (state.empty()) throw std::runtime_error("UPLOAD_NOT_READY");
    txn.exec("WITH added AS (INSERT INTO pubshare_upload_chunks VALUES ($1,$2) "
             "ON CONFLICT DO NOTHING RETURNING 1) UPDATE pubshare_items SET "
             "uploaded_chunks=uploaded_chunks+(SELECT count(*) FROM added), updated_at=CURRENT_TIMESTAMP WHERE id=$1",
             pqxx::params{id, chunk_index});
    staged.publish();
    txn.commit();
}

void PubshareManager::write_thumbnail(uint64_t id, const std::string& data,
                                      const std::string& mime_type,
                                      const std::string& upload_token) {
    const RawItem raw = load_raw(id);
    if (raw.item.is_folder) throw std::runtime_error("BAD_REQUEST");
    if (raw.item.status != "uploading") throw std::runtime_error("UPLOAD_NOT_READY");
    if (raw.upload_token_hash.empty() ||
        !constant_time_equal(raw.upload_token_hash, token_hash(upload_token))) {
        throw std::runtime_error("UPLOAD_TOKEN_INVALID");
    }
    if (data.empty() || data.size() > 1024 * 1024) {
        throw std::runtime_error("THUMBNAIL_TOO_LARGE");
    }

    std::string safe_mime = trim_copy(mime_type);
    const size_t separator = safe_mime.find(';');
    if (separator != std::string::npos) safe_mime = trim_copy(safe_mime.substr(0, separator));
    if (safe_mime != "image/webp" && safe_mime != "image/jpeg" &&
        safe_mime != "image/png") {
        throw std::runtime_error("BAD_REQUEST");
    }

    storage_.write_thumbnail(id, data);

    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    txn.exec(
        "UPDATE pubshare_items SET thumbnail_mime = $2, updated_at = CURRENT_TIMESTAMP "
        "WHERE id = $1",
        pqxx::params{id, safe_mime});
    txn.commit();
}

std::optional<PubshareManager::Thumbnail> PubshareManager::read_thumbnail(uint64_t id) {
    const RawItem raw = load_raw(id);
    if (raw.item.is_folder || raw.item.status != "ready" || raw.thumbnail_mime.empty()) {
        return std::nullopt;
    }
    if (!storage_.has_thumbnail(id)) return std::nullopt;
    return Thumbnail{raw.thumbnail_mime, storage_.read_thumbnail(id)};
}

PubshareManager::Item PubshareManager::complete_upload(uint64_t id,
                                                       const std::string& upload_token) {
    const RawItem raw = load_raw(id);
    if (raw.item.is_folder) throw std::runtime_error("BAD_REQUEST");
    if (raw.item.status != "uploading") throw std::runtime_error("UPLOAD_NOT_READY");
    if (raw.upload_token_hash.empty() ||
        !constant_time_equal(raw.upload_token_hash, token_hash(upload_token))) {
        throw std::runtime_error("UPLOAD_TOKEN_INVALID");
    }
    // Verifica os chunks em disco antes de adquirir conexao e lock FOR UPDATE.
    for (int index = 0; index < raw.item.total_chunks; ++index) {
        if (!storage_.has_chunk(id, index)) throw std::runtime_error("UPLOAD_INCOMPLETE");
    }

    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    const auto locked = txn.exec(
        "SELECT uploaded_chunks, total_chunks "
        "FROM pubshare_items WHERE id=$1 AND status='uploading' FOR UPDATE",
        pqxx::params{id});
    if (locked.empty()) throw std::runtime_error("UPLOAD_NOT_READY");
    if (locked[0][0].as<int>() < locked[0][1].as<int>()) throw std::runtime_error("UPLOAD_INCOMPLETE");
    txn.exec("DELETE FROM pubshare_upload_chunks WHERE item_id=$1", pqxx::params{id});
    txn.exec(
        "UPDATE pubshare_items SET status = 'ready', uploaded_chunks=total_chunks, upload_token_hash = NULL, "
        "completed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $1",
        pqxx::params{id});
    txn.commit();
    return load_raw(id).item;
}

void PubshareManager::cancel_upload(uint64_t id, const std::string& upload_token) {
    const RawItem raw = load_raw(id);
    if (raw.item.status != "uploading") throw std::runtime_error("UPLOAD_NOT_READY");
    if (raw.upload_token_hash.empty() ||
        !constant_time_equal(raw.upload_token_hash, token_hash(upload_token))) {
        throw std::runtime_error("UPLOAD_TOKEN_INVALID");
    }

    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    const auto removed = txn.exec(
        "DELETE FROM pubshare_items WHERE id = $1 AND status = 'uploading' RETURNING id",
        pqxx::params{id});
    if (removed.empty()) throw std::runtime_error("UPLOAD_NOT_READY");
    txn.commit();
    delete_storage_file(id);
}

void PubshareManager::rename_item(uint64_t id, const std::string& name) {
    const RawItem raw = load_raw(id);
    const std::string normalized = normalize_name(name);
    ensure_name_available(normalized, raw.item.parent_id, id);

    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    txn.exec(
        "UPDATE pubshare_items SET name = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1",
        pqxx::params{id, normalized});
    txn.commit();
}

void PubshareManager::update_folder_icon(uint64_t id, const std::string& icon) {
    const RawItem raw = load_raw(id);
    if (!raw.item.is_folder) {
        throw std::runtime_error("BAD_REQUEST");
    }
    const std::string safe_icon = sanitize_folder_icon(icon);
    const std::optional<std::string> icon_param =
        safe_icon.empty() ? std::nullopt : std::optional<std::string>(safe_icon);

    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    txn.exec(
        "UPDATE pubshare_items SET icon = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1",
        pqxx::params{id, icon_param});
    txn.commit();
}

void PubshareManager::move_item(uint64_t id, std::optional<uint64_t> parent_id) {
    const RawItem raw = load_raw(id);
    validate_parent(parent_id);
    if (parent_id.has_value()) {
        if (*parent_id == id) throw std::runtime_error("BAD_REQUEST");
        auto conn = pool_.acquire_connection();
        pqxx::work txn(*conn);
        const auto rows = txn.exec(
            "WITH RECURSIVE descendants AS ("
            "  SELECT id FROM pubshare_items WHERE id = $1"
            "  UNION ALL"
            "  SELECT i.id FROM pubshare_items i JOIN descendants d ON i.parent_id = d.id"
            ") SELECT 1 FROM descendants WHERE id = $2",
            pqxx::params{id, *parent_id});
        txn.commit();
        if (!rows.empty()) throw std::runtime_error("BAD_REQUEST");
    }
    ensure_name_available(raw.item.name, parent_id, id);

    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    if (parent_id.has_value()) {
        txn.exec(
            "UPDATE pubshare_items SET parent_id = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1",
            pqxx::params{id, *parent_id});
    } else {
        txn.exec(
            "UPDATE pubshare_items SET parent_id = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = $1",
            pqxx::params{id});
    }
    txn.commit();
}

void PubshareManager::delete_storage_file(uint64_t id) noexcept {
    try {
        storage_.delete_item(id);
    } catch (...) {
    }
}

void PubshareManager::remove_item(uint64_t id) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    const auto rows = txn.exec(
        "WITH RECURSIVE subtree AS ("
        "  SELECT id, is_folder FROM pubshare_items WHERE id = $1"
        "  UNION ALL"
        "  SELECT i.id, i.is_folder FROM pubshare_items i JOIN subtree s ON i.parent_id = s.id"
        ") SELECT id, is_folder FROM subtree",
        pqxx::params{id});
    if (rows.empty()) throw std::runtime_error("NOT_FOUND");

    std::vector<uint64_t> file_ids;
    for (const auto& row : rows) {
        if (!row[1].as<bool>()) file_ids.push_back(row[0].as<uint64_t>());
    }
    txn.exec("DELETE FROM pubshare_items WHERE id = $1", pqxx::params{id});
    txn.commit();

    for (const uint64_t file_id : file_ids) delete_storage_file(file_id);
}

std::string PubshareManager::read_portion(uint64_t id, uint64_t offset, uint64_t length) {
    return read_portion(open_readable_file(id), offset, length);
}

PubshareManager::ReadableFile::ReadableFile(Item item, std::string wrapped_key)
    : item_(std::move(item)), wrapped_key_(std::move(wrapped_key)) {}

PubshareManager::ReadableFile PubshareManager::open_readable_file(uint64_t id) {
    RawItem raw = load_raw(id);
    if (raw.item.is_folder || raw.item.status != "ready") {
        throw std::runtime_error("NOT_FOUND");
    }
    return ReadableFile(std::move(raw.item), std::move(raw.wrapped_key));
}

std::string PubshareManager::read_portion(const ReadableFile& file, uint64_t offset, uint64_t length) {
    if (file.wrapped_key_.empty()) throw std::runtime_error("PUBSHARE_ENCRYPTION_NOT_CONFIGURED");
    return storage_.read_portion(file.item().id, offset, length, file.wrapped_key_);
}

uint64_t PubshareManager::file_size(uint64_t id) {
    const RawItem raw = load_raw(id);
    if (raw.item.is_folder || raw.item.status != "ready") {
        throw std::runtime_error("NOT_FOUND");
    }
    return raw.item.size_bytes;
}


void PubshareManager::set_retention_days(int days) {
    if (days < 0 || days > 3650) throw std::runtime_error("BAD_REQUEST");
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    txn.exec(
        "UPDATE pubshare_settings SET retention_days = $1, updated_at = CURRENT_TIMESTAMP WHERE id = 1",
        pqxx::params{days});
    txn.commit();
}

bool PubshareManager::is_admin(uint64_t user_id) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    const auto rows = txn.exec(
        "SELECT username FROM users WHERE id = $1 AND deleted_at IS NULL",
        pqxx::params{user_id});
    txn.commit();
    if (rows.empty()) return false;

    const std::string username = rows[0][0].as<std::string>();
    const std::string configured = Utils::get().get_var("PUBSHARE_ADMIN_USERNAMES", "");
    std::stringstream stream(configured);
    std::string entry;
    while (std::getline(stream, entry, ',')) {
        if (trim_copy(entry) == username) return true;
    }
    return false;
}

void PubshareManager::run_cleanup() {
    const int days = retention_days();
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);

    std::vector<uint64_t> expired_files;
    const auto stale = txn.exec(
        "SELECT id FROM pubshare_items WHERE status = 'uploading' "
        "AND created_at < CURRENT_TIMESTAMP - INTERVAL '2 hours' LIMIT 200");
    for (const auto& row : stale) expired_files.push_back(row[0].as<uint64_t>());

    if (days > 0) {
        const auto expired = txn.exec(
            "SELECT id FROM pubshare_items WHERE is_folder = FALSE AND status = 'ready' "
            "AND completed_at IS NOT NULL "
            "AND completed_at < CURRENT_TIMESTAMP - ($1::text || ' days')::interval "
            "LIMIT 200",
            pqxx::params{days});
        for (const auto& row : expired) expired_files.push_back(row[0].as<uint64_t>());
    }

    if (!expired_files.empty()) {
        txn.exec("DELETE FROM pubshare_items WHERE id = ANY($1::bigint[])",
                 pqxx::params{expired_files});
    }
    txn.commit();

    for (const uint64_t id : expired_files) delete_storage_file(id);
}

void PubshareManager::maybe_cleanup() {
    std::lock_guard<std::mutex> lock(cleanup_mutex_);
    const auto now = std::chrono::steady_clock::now();
    if (last_cleanup_.time_since_epoch().count() != 0 &&
        now - last_cleanup_ < std::chrono::minutes(5)) {
        return;
    }
    last_cleanup_ = now;
    try {
        run_cleanup();
    } catch (...) {
    }
}
