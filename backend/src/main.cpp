#include "app/bootstrap.hpp"

#include <string_view>

#ifdef NANIKA_AP06_LOCAL_TEST_SERVER
#include <iostream>
#endif

int main(int argc, char* argv[]) {
#ifdef NANIKA_AP06_LOCAL_TEST_SERVER
    if (argc == 2 && std::string_view(argv[1]) == "--version") {
        std::cout << "Nanika AP06 local laboratory R10-R3\n";
        return 0;
    }
#else
    if (argc == 2 && std::string_view(argv[1]) == "--check-schema") {
        return nanika::app::check_schema();
    }
#endif
    return nanika::app::run();
}
