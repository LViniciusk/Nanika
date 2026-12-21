#include "PubshareManager.hpp"
#include "app/DeploymentConfig.hpp"

#include "infrastructure/database/DatabasePool.hpp"
#include "utils.hpp"
#include "shared/crypto/ScopedMemoryWipe.hpp"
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

const std::string item_columns = R"sql(
    id, public_id, parent_id, is_folder, name, mime_type, size_bytes, status,
    total_chunks, uploaded_chunks,
    to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    thumbnail_mime IS NOT NULL, COALESCE(icon, '')
)sql";

void validate_parent(pqxx::work& txn, std::optional<uint64_t> id) {
    if (!id) return;
    const auto rows = txn.exec(
        "SELECT is_folder FROM pubshare_items WHERE id = $1 AND status = 'ready' FOR KEY SHARE",
        pqxx::params{*id});
    if (rows.empty()) throw std::runtime_error("PARENT_NOT_FOUND");
    if (!rows[0][0].as<bool>()) throw std::runtime_error("PARENT_NOT_FOLDER");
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
    Config config;
    config.enabled = enabled_;
    config.max_file_bytes = max_file_bytes_;
    config.chunk_size = PubshareStorage::CHUNK_SIZE;

    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    const auto settings = txn.exec(
        "SELECT capacity_bytes, retention_days, used_bytes FROM pubshare_settings WHERE id = 1").one_row();
    config.capacity_bytes = settings[0].as<uint64_t>();
    config.retention_days = settings[1].as<int>();
    config.used_bytes = settings[2].as<uint64_t>();
    txn.commit();
    return config;
}

int PubshareManager::reconcile_settings() {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    const auto settings = txn.exec(
        "SELECT retention_days, used_bytes = (SELECT COALESCE(SUM(size_bytes), 0) "
        "FROM pubshare_items WHERE NOT is_folder) FROM pubshare_settings WHERE id = 1").one_row();
    if (!settings[1].as<bool>()) {
        // Only a discrepancy requires serialization. Recount *after* the lock
        // using a fresh READ COMMITTED snapshot so a concurrent reservation survives.
        txn.exec("SELECT id FROM pubshare_settings WHERE id = 1 FOR UPDATE");
        txn.exec("UPDATE pubshare_settings SET used_bytes = (SELECT COALESCE(SUM(size_bytes), 0) "
                 "FROM pubshare_items WHERE NOT is_folder) WHERE id = 1");
        std::cerr << "[Pubshare] Contador de armazenamento reconciliado.\n";
    }
    txn.commit();
    return settings[0].as<int>();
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
    const auto rows = txn.exec("SELECT " + item_columns +
        " FROM pubshare_items WHERE public_id = $1 AND status='ready'", pqxx::params{public_id});
    txn.commit();
    if (rows.empty()) return std::nullopt;
    return pubshare_item_from_row(rows.front());
}

PubshareManager::FolderPage PubshareManager::list_items(
    std::optional<uint64_t> parent_id, const std::string& search,
    int limit, bool mixed, const std::string& after_name, bool after_folder) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    txn.exec("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");

    FolderPage page;
    if (parent_id && after_name.empty()) {
        const auto path = txn.exec(
            "WITH RECURSIVE path(folder_id, prev, depth) AS ("
            "  SELECT id, parent_id, 0 FROM pubshare_items WHERE id=$1 AND is_folder AND status='ready'"
            "  UNION ALL SELECT p.id, p.parent_id, path.depth + 1"
            "  FROM pubshare_items p JOIN path ON p.id=path.prev WHERE p.is_folder AND p.status='ready'"
            ") CYCLE folder_id SET is_cycle USING trail SELECT " + item_columns +
            " FROM pubshare_items JOIN path ON id=path.folder_id WHERE NOT is_cycle ORDER BY path.depth DESC",
            pqxx::params{*parent_id});
        if (path.empty() || !path.front()[2].is_null()) throw std::runtime_error("PARENT_NOT_FOUND");
        for (const auto& row : path) page.ancestors.push_back(pubshare_item_from_row(row));
    }

    // Sibling names are unique on lower(name), including at the root. Carry
    // the value itself so deleting the boundary row never loses the cursor.
    const std::string order = mixed
        ? " AND ($4::text='' OR lower(name) > lower($4)) ORDER BY lower(name)"
        : " AND ($4::text='' OR (NOT is_folder, lower(name)) > (NOT $5::boolean, lower($4)))"
          " ORDER BY is_folder DESC, lower(name)";
    pqxx::params parameters{parent_id.value_or(0), limit + 1, trim_copy(search), after_name};
    if (!mixed) parameters.append(after_folder);
    const auto rows = txn.exec("SELECT " + item_columns +
        " FROM pubshare_items WHERE status='ready' AND (($1::bigint=0 AND parent_id IS NULL) OR parent_id=$1)"
        " AND ($3::text='' OR name ILIKE '%' || $3 || '%')" + order + " LIMIT $2", parameters);
    page.has_more = rows.size() > limit;
    page.items.reserve(rows.size());
    for (const auto& row : rows) {
        if (page.items.size() == static_cast<std::size_t>(limit)) break;
        page.items.push_back(pubshare_item_from_row(row));
    }
    if (!page.has_more && mixed) {
        // A valid non-root folder has at least the folder itself outside this page.
        page.has_other_folders = parent_id.has_value() ||
            !txn.exec("SELECT 1 FROM pubshare_items WHERE status='ready' AND parent_id IS NOT NULL LIMIT 1").empty();
    }
    txn.commit();
    return page;
}

std::vector<PubshareManager::Item> PubshareManager::list_page(
    uint64_t after_id, int limit, std::optional<uint64_t> exclude_parent) {
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    std::string sql = "SELECT " + item_columns + " FROM pubshare_items WHERE status = 'ready' AND id > $1";
    pqxx::params params{after_id, limit};
    if (exclude_parent) {
        sql += " AND parent_id IS DISTINCT FROM NULLIF($3::bigint, 0)";
        params.append(*exclude_parent);
    }
    const auto rows = txn.exec(sql + " ORDER BY id ASC LIMIT $2", params);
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
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    validate_parent(txn, parent_id);
    const auto rows = txn.exec(
        "INSERT INTO pubshare_items (public_id, parent_id, is_folder, name, mime_type, icon) "
        "VALUES ($1, $2, TRUE, $3, 'inode/directory', $4) "
        "ON CONFLICT (parent_id, lower(name)) DO NOTHING RETURNING " + item_columns,
        pqxx::params{new_public_id(), parent_id, normalized, icon_param});
    if (rows.empty()) throw std::runtime_error("NAME_CONFLICT");
    txn.commit();
    return pubshare_item_from_row(rows.front());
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
    validate_parent(txn, parent_id);
    // The INSERT trigger atomically reserves the bytes, including under concurrency.
    try {
        const auto rows = txn.exec(
            "INSERT INTO pubshare_items "
            "(public_id, parent_id, name, mime_type, size_bytes, total_chunks, status, "
            " upload_token_hash, encryption_key_wrapped) "
            "VALUES ($1, $2, $3, $4, $5, $6, 'uploading', $7, $8) "
            "ON CONFLICT (parent_id, lower(name)) DO NOTHING RETURNING " + item_columns,
            pqxx::params{new_public_id(), parent_id, normalized, safe_mime, size_bytes,
                         static_cast<int>(total_chunks), upload_token_hash, wrapped_key});
        if (rows.empty()) throw std::runtime_error("NAME_CONFLICT");
        txn.commit();
        return {pubshare_item_from_row(rows.front()), upload_token};
    } catch (const pqxx::sql_error& error) {
        if (error.sqlstate() == "NQ001") throw std::runtime_error("QUOTA_EXCEEDED");
        throw;
    }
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

    {
        auto conn = pool_.acquire_connection();
        pqxx::work txn(*conn);
        const auto state = txn.exec("SELECT id FROM pubshare_items "
                                    "WHERE id=$1 AND status='uploading' FOR UPDATE", pqxx::params{id});
        if (state.empty()) throw std::runtime_error("UPLOAD_NOT_READY");
        const auto added = txn.exec(
            "INSERT INTO pubshare_upload_chunks VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING 1",
            pqxx::params{id, chunk_index});
        if (!added.empty()) {
            txn.exec("UPDATE pubshare_items SET uploaded_chunks=uploaded_chunks+1, "
                     "updated_at=clock_timestamp() WHERE id=$1", pqxx::params{id});
            staged.publish();
            txn.commit();
            return;
        }
        txn.commit();
    }

    // A response may have been lost after commit. Never replace confirmed bytes.
    // The immutable block can be read without holding a connection or a row lock.
    std::string previous = storage_.read_portion(id, offset, expected, raw.wrapped_key);
    AuthDetail::ScopedMemoryWipe wipe(previous);
    if (previous != data) throw std::runtime_error("CHUNK_CONTENT_CONFLICT");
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

    auto staged = storage_.stage_thumbnail(id, data);
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    const auto updated = txn.exec(
        "UPDATE pubshare_items SET thumbnail_mime = $2, updated_at = clock_timestamp() "
        "WHERE id = $1 AND status='uploading' RETURNING id",
        pqxx::params{id, safe_mime});
    if (updated.empty()) throw std::runtime_error("UPLOAD_NOT_READY");
    staged.publish();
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
    const auto rows = txn.exec(
        "UPDATE pubshare_items SET status = 'ready', uploaded_chunks=total_chunks, upload_token_hash = NULL, "
        "completed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $1 RETURNING " +
        item_columns, pqxx::params{id});
    txn.commit();
    return pubshare_item_from_row(rows.front());
}

void PubshareManager::cancel_upload(uint64_t id, const std::string& upload_token) {
    const RawItem raw = load_raw(id);
    if (raw.item.status != "uploading") throw std::runtime_error("UPLOAD_NOT_READY");
    if (raw.upload_token_hash.empty() ||
        !constant_time_equal(raw.upload_token_hash, token_hash(upload_token))) {
        throw std::runtime_error("UPLOAD_TOKEN_INVALID");
    }

    {
        auto conn = pool_.acquire_connection();
        pqxx::work txn(*conn);
        const auto removed = txn.exec(
            "DELETE FROM pubshare_items WHERE id = $1 AND status = 'uploading' RETURNING id",
            pqxx::params{id});
        if (removed.empty()) throw std::runtime_error("UPLOAD_NOT_READY");
        txn.commit();
    }
    drain_pending_deletes();
}

PubshareManager::Item PubshareManager::update_item(uint64_t id, const ItemUpdate& update) {
    const auto name = update.name ? std::optional(normalize_name(*update.name)) : std::nullopt;
    const auto icon = update.icon ? sanitize_folder_icon(*update.icon) : std::string{};
    auto conn = pool_.acquire_connection();
    pqxx::work txn(*conn);
    if (update.move) {
        // Serialize topology edits so two concurrent moves cannot form a cycle.
        txn.exec("SELECT pg_advisory_xact_lock(hashtext('pubshare_topology'))");
        validate_parent(txn, update.parent_id);
        if (update.parent_id && !txn.exec(R"sql(
            WITH RECURSIVE ancestors(id, parent_id) AS (
                SELECT id, parent_id FROM pubshare_items WHERE id=$1
                UNION
                SELECT p.id, p.parent_id FROM pubshare_items p JOIN ancestors a ON p.id=a.parent_id
            ) SELECT 1 FROM ancestors WHERE id=$2
        )sql", pqxx::params{*update.parent_id, id}).empty()) throw std::runtime_error("BAD_REQUEST");
    }
    try {
        const auto rows = txn.exec(
            "UPDATE pubshare_items SET name = COALESCE($2, name), "
            "parent_id = CASE WHEN $3 THEN $4::bigint ELSE parent_id END, "
            "icon = CASE WHEN $5 THEN NULLIF($6, '') ELSE icon END, updated_at = clock_timestamp() "
            "WHERE id=$1 AND status='ready' RETURNING " + item_columns,
            pqxx::params{id, name, update.move, update.parent_id, update.icon.has_value(), icon});
        if (rows.empty()) throw std::runtime_error("NOT_FOUND");
        auto item = pubshare_item_from_row(rows.front());
        if (update.icon && !item.is_folder) throw std::runtime_error("BAD_REQUEST");
        txn.commit();
        return item;
    } catch (const pqxx::unique_violation&) {
        throw std::runtime_error("NAME_CONFLICT");
    }
}

void PubshareManager::remove_item(uint64_t id) {
    {
        auto conn = pool_.acquire_connection();
        pqxx::work txn(*conn);
        const auto rows = txn.exec(
            "DELETE FROM pubshare_items WHERE id = $1 RETURNING id", pqxx::params{id});
        if (rows.empty()) throw std::runtime_error("NOT_FOUND");
        txn.commit();
    }
    drain_pending_deletes();
}

void PubshareManager::drain_pending_deletes() noexcept {
    try {
        pqxx::result claimed;
        {
            auto conn = pool_.acquire_connection();
            pqxx::work txn(*conn);
            claimed = txn.exec(R"sql(
                WITH due AS (
                    SELECT item_id FROM pubshare_pending_deletes
                    WHERE next_attempt_at <= now()
                    ORDER BY next_attempt_at, item_id LIMIT 400 FOR UPDATE SKIP LOCKED
                )
                UPDATE pubshare_pending_deletes q
                SET attempts = q.attempts + 1,
                    next_attempt_at = now() + (1 << LEAST(q.attempts, 6)) * interval '1 minute'
                FROM due WHERE q.item_id=due.item_id RETURNING q.item_id
            )sql");
            txn.commit();
        }
        std::vector<uint64_t> done;
        for (const auto& row : claimed) {
            const auto id = row[0].as<uint64_t>();
            if (storage_.delete_item(id)) done.push_back(id);
        }
        if (done.empty()) return;
        auto conn = pool_.acquire_connection();
        pqxx::work txn(*conn);
        txn.exec("DELETE FROM pubshare_pending_deletes WHERE item_id = ANY($1::bigint[])",
                 pqxx::params{done});
        txn.commit();
    } catch (const std::exception&) {
        // The committed outbox is the recovery point, even if cleanup itself crashes.
        std::cerr << "[Pubshare] Limpeza de arquivos adiada.\n";
    }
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
    const int days = reconcile_settings();
    {
        auto conn = pool_.acquire_connection();
        pqxx::work txn(*conn);
        txn.exec(R"sql(
            WITH stale AS (
                SELECT id FROM pubshare_items WHERE status = 'uploading'
                  AND updated_at < now() - interval '2 hours'
                ORDER BY updated_at, id LIMIT 200 FOR UPDATE SKIP LOCKED
            )
            DELETE FROM pubshare_items p USING stale WHERE p.id=stale.id
        )sql");
        if (days > 0) {
            txn.exec(R"sql(
                WITH expired AS (
                    SELECT id FROM pubshare_items WHERE NOT is_folder AND status='ready'
                      AND completed_at < now() - make_interval(days => $1)
                    ORDER BY completed_at, id LIMIT 200 FOR UPDATE SKIP LOCKED
                )
                DELETE FROM pubshare_items p USING expired WHERE p.id=expired.id
            )sql", pqxx::params{days});
        }
        txn.commit();
    }
    drain_pending_deletes();
    storage_.remove_stale_stages();
}
