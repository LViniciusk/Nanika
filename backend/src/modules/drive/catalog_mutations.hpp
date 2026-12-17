#pragma once
#include <crow_all.h>
#include <pqxx/pqxx>
#include <optional>
#include <string>
#include <vector>

class DatabasePool;

namespace nanika::drive {
crow::response mutate_batch(DatabasePool& pool, uint64_t owner, const std::string& payload);

namespace mutations {
crow::json::wvalue update_file(pqxx::work& txn, uint64_t file_id, uint64_t user_id,
    const std::optional<std::string>& enc_name, const std::optional<std::string>& name_hash,
    const std::optional<uint64_t>& folder_id, const std::optional<std::string>& encrypted_name_fdk,
    const std::optional<std::string>& previous_encrypted_name);
crow::json::wvalue update_folder(pqxx::work& txn, uint64_t folder_id, uint64_t user_id, const std::optional<std::string>& enc_name, const std::optional<std::string>& name_hash, const std::optional<uint64_t>& parent_id, const std::optional<std::string>& encrypted_icon, bool clear_icon,
    const std::optional<std::string>& previous_encrypted_name);
std::optional<std::string> restore_file(pqxx::work& txn, uint64_t file_id, uint64_t user_id,
    const std::string& encrypted_name, const std::string& name_hash,
    const std::optional<std::string>& encrypted_name_fdk);
std::vector<std::string> restore_folder(pqxx::work& txn, uint64_t folder_id, uint64_t user_id,
    const std::string& encrypted_name, const std::string& replacement_hash);
 } // namespace mutations
} // namespace nanika::drive
