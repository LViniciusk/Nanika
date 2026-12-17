#pragma once
#include <crow_all.h>
#include <optional>

class DatabasePool;

namespace nanika::drive {
struct TrashPage {
    uint64_t after_file = 0;
    uint64_t after_folder = 0;
    uint64_t limit = 500;
    std::optional<uint64_t> preview;
};

crow::json::wvalue read_trash_page(DatabasePool& pool, uint64_t owner, const TrashPage& page);
} // namespace nanika::drive
