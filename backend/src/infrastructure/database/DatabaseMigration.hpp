#pragma once

#include "DatabasePool.hpp"

class DatabaseMigration {
public:
    static bool run(DatabasePool& pool);
    static bool is_compatible(DatabasePool& pool);
};
